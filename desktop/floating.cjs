"use strict";

/**
 * 账号置顶小浮窗控制器（Electron 原生无边框半透明置顶窗口）。
 *
 * 拉起某个账号的独立 Chrome（或点击「浮窗」）时自动停靠在屏幕右上角，
 * 展示该账号一键复制的邮箱、密码、实时 2FA 动态码（含倒计时）与原密钥、辅助邮箱，
 * 内置 5sim 一键取号 / 自动轮询 6 位短信验证码 / 换号退费面板，
 * 并支持透明度调节、置顶切换、折叠收起、一键切换上下号与发起/查看授权状态。
 */

let _electron = null;
function getElectron() {
  if (!_electron) _electron = require("electron");
  return _electron;
}
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const FLOAT_W = 448;
const FLOAT_H_EXPANDED = 556;
const FLOAT_H_COMPACT = 46;

/**
 * Windows Electron 下对 `resizable: false` 的无边框窗口直接调用 `setSize()` 会被 Win32 DWM 静默忽略，
 * 导致内容折叠但外层残留 556px 空白框。此处先临时允许缩放、设好最小高度，再用 setBounds 精确调整高度后锁回。
 */
function resizeFloatingWindow(targetWin, height) {
  if (!targetWin || (typeof targetWin.isDestroyed === "function" && targetWin.isDestroyed())) return false;
  const nextH = Math.max(FLOAT_H_COMPACT, Math.floor(Number(height) || FLOAT_H_EXPANDED));
  if (typeof targetWin.setResizable === "function") targetWin.setResizable(true);
  if (typeof targetWin.setMinimumSize === "function") targetWin.setMinimumSize(FLOAT_W, FLOAT_H_COMPACT);
  if (typeof targetWin.getBounds === "function" && typeof targetWin.setBounds === "function") {
    const b = targetWin.getBounds();
    targetWin.setBounds({ x: Math.floor(b.x || 0), y: Math.floor(b.y || 0), width: FLOAT_W, height: nextH }, false);
  } else if (typeof targetWin.setSize === "function") {
    targetWin.setSize(FLOAT_W, nextH);
  }
  if (typeof targetWin.setResizable === "function") targetWin.setResizable(false);
  return true;
}

function createFloatingController({ icon, getPayloadForAccount, getAccountIds, getAccountList, initialPrefs, onPrefsChange }) {
  const htmlPath = path.join(__dirname, "..", "src", "renderer", "floating.html");
  const htmlUrl = pathToFileURL(htmlPath).href;
  const preloadPath = path.join(__dirname, "floating-preload.cjs");

  let win = null;
  let currentAccountId = "";
  let opacity = Number.isFinite(Number(initialPrefs?.opacity))
    ? Math.max(0.55, Math.min(1.0, Number(initialPrefs.opacity)))
    : 0.96;
  let alwaysOnTop = initialPrefs?.alwaysOnTop !== false;
  let runningOnly = Boolean(initialPrefs?.runningOnly);
  let savedX = Number.isFinite(Number(initialPrefs?.x)) ? Math.floor(Number(initialPrefs.x)) : null;
  let savedY = Number.isFinite(Number(initialPrefs?.y)) ? Math.floor(Number(initialPrefs.y)) : null;
  let compact = Boolean(initialPrefs?.compact);
  let moveSaveTimer = null;

  function emitPrefs() {
    if (typeof onPrefsChange !== "function") return;
    try {
      onPrefsChange({ x: savedX, y: savedY, opacity, alwaysOnTop, runningOnly, compact });
    } catch { /* ignore */ }
  }

  function resolveNavigableIds() {
    if (typeof getAccountList === "function") {
      const items = getAccountList();
      if (runningOnly) {
        const runningIds = items.filter((a) => a.running).map((a) => a.id);
        if (runningIds.length > 0) return runningIds;
      }
      return items.map((a) => a.id);
    }
    return getAccountIds();
  }

  function isPositionVisible(x, y) {
    if (x == null || y == null) return false;
    try {
      return getElectron().screen.getAllDisplays().some((d) => {
        const wa = d.workArea;
        return x >= wa.x - 80 && x <= wa.x + wa.width - 80 && y >= wa.y - 20 && y <= wa.y + wa.height - 40;
      });
    } catch {
      return false;
    }
  }

  function isAllowedSender(senderUrl) {
    if (!senderUrl) return false;
    return process.platform === "win32"
      ? senderUrl.toLowerCase() === htmlUrl.toLowerCase()
      : senderUrl === htmlUrl;
  }

  function buildCurrentState() {
    const allIds = getAccountIds();
    if (!allIds.length) return null;
    const navIds = resolveNavigableIds();
    const ids = navIds.length > 0 ? navIds : allIds;
    if (!currentAccountId || !allIds.includes(currentAccountId)) {
      currentAccountId = ids[0];
    }
    const payload = getPayloadForAccount(currentAccountId);
    if (!payload) return null;
    const navIdx = ids.indexOf(currentAccountId);
    const index = navIdx >= 0 ? navIdx : allIds.indexOf(currentAccountId);
    const total = navIdx >= 0 ? ids.length : allIds.length;
    const runningCount = typeof getAccountList === "function"
      ? getAccountList().filter((a) => a.running).length
      : 0;
    return {
      ...payload,
      index,
      total,
      allTotal: allIds.length,
      runningCount,
      runningOnly,
      opacity,
      alwaysOnTop,
      compact,
    };
  }

  function pushState() {
    if (!win || win.isDestroyed()) return null;
    try {
      const next = buildCurrentState();
      if (!next) {
        close();
        return null;
      }
      win.webContents.send("account-workspace:floating-state", next);
      return next;
    } catch {
      return null;
    }
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win;
    const { BrowserWindow, screen } = getElectron();
    const workArea = screen.getPrimaryDisplay().workArea;
    const fallbackX = Math.max(workArea.x + 12, workArea.x + workArea.width - FLOAT_W - 20);
    const fallbackY = workArea.y + 20;
    const x = isPositionVisible(savedX, savedY) ? savedX : fallbackX;
    const y = isPositionVisible(savedX, savedY) ? savedY : fallbackY;
    const hiddenMode = process.env.CHROME_ACCOUNT_WORKSPACE_TEST_HIDDEN === "1";

    win = new BrowserWindow({
      title: "账号小浮窗",
      width: FLOAT_W,
      height: compact ? FLOAT_H_COMPACT : FLOAT_H_EXPANDED,
      minWidth: FLOAT_W,
      minHeight: FLOAT_H_COMPACT,
      x,
      y,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      alwaysOnTop,
      skipTaskbar: false,
      show: !hiddenMode,
      backgroundColor: "#f3f7f5",
      icon,
      webPreferences: {
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.setOpacity(opacity);
    win.setAlwaysOnTop(alwaysOnTop, "screen-saver");
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.loadFile(htmlPath);
    win.webContents.once("did-finish-load", () => pushState());
    win.on("move", () => {
      if (!win || win.isDestroyed()) return;
      const b = win.getBounds();
      savedX = b.x;
      savedY = b.y;
      if (moveSaveTimer) clearTimeout(moveSaveTimer);
      moveSaveTimer = setTimeout(() => emitPrefs(), 350);
    });
    win.on("closed", () => {
      if (moveSaveTimer) { clearTimeout(moveSaveTimer); moveSaveTimer = null; }
      win = null;
    });
    return win;
  }

  function openForAccount(accountId, options = {}) {
    currentAccountId = String(accountId || "");
    if (!currentAccountId) throw new Error("缺少账号标识。");
    const w = ensureWindow();
    if (compact) {
      compact = false;
      resizeFloatingWindow(w, FLOAT_H_EXPANDED);
      emitPrefs();
    }
    if (process.env.CHROME_ACCOUNT_WORKSPACE_TEST_HIDDEN !== "1") {
      if (options.focus) {
        w.show();
        w.focus();
      } else {
        w.showInactive();
      }
    }
    w.setAlwaysOnTop(alwaysOnTop, "screen-saver");
    pushState();
    return { opened: true, accountId: currentAccountId };
  }

  function stepAccount(delta) {
    const ids = resolveNavigableIds();
    if (ids.length === 0) return { accountId: "" };
    const idx = ids.indexOf(currentAccountId);
    const nextIdx = idx === -1 ? 0 : (idx + delta + ids.length) % ids.length;
    currentAccountId = ids[nextIdx];
    pushState();
    return { accountId: currentAccountId };
  }

  function selectAccount(accountId) {
    const id = String(accountId || "");
    const allIds = getAccountIds();
    if (!id || !allIds.includes(id)) return { accountId: currentAccountId };
    currentAccountId = id;
    pushState();
    return { accountId: currentAccountId };
  }

  function toggleRunningOnly(force) {
    runningOnly = typeof force === "boolean" ? force : !runningOnly;
    emitPrefs();
    pushState();
    return { runningOnly };
  }

  function listAccounts() {
    if (typeof getAccountList === "function") return getAccountList();
    return getAccountIds().map((id) => ({ id, email: id, name: "", running: false }));
  }

  function setOpacity(next) {
    opacity = Math.max(0.55, Math.min(1.0, Math.round(Number(next) * 100) / 100));
    if (win && !win.isDestroyed()) win.setOpacity(opacity);
    emitPrefs();
    pushState();
    return { opacity };
  }

  function togglePin() {
    alwaysOnTop = !alwaysOnTop;
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? "screen-saver" : "normal");
    }
    emitPrefs();
    pushState();
    return { alwaysOnTop };
  }

  function toggleCompact() {
    compact = !compact;
    if (win && !win.isDestroyed()) {
      resizeFloatingWindow(win, compact ? FLOAT_H_COMPACT : FLOAT_H_EXPANDED);
    }
    emitPrefs();
    pushState();
    return { compact };
  }

  function close() {
    if (win && !win.isDestroyed()) win.close();
    win = null;
    return { closed: true };
  }

  function forwardOAuthEvent(payload) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send("account-workspace:oauth-event", payload); } catch { /* ignore */ }
      pushState();
    }
  }

  function forwardAutofillEvent(payload) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send("account-workspace:autofill-event", payload); } catch { /* ignore */ }
      pushState();
    }
  }

  return {
    isAllowedSender,
    openForAccount,
    buildCurrentState,
    pushState,
    stepAccount,
    selectAccount,
    toggleRunningOnly,
    listAccounts,
    setOpacity,
    togglePin,
    toggleCompact,
    close,
    forwardOAuthEvent,
    forwardAutofillEvent,
    getCurrentAccountId: () => currentAccountId,
    getWindow: () => (win && !win.isDestroyed() ? win : null),
  };
}

module.exports = {
  createFloatingController,
  resizeFloatingWindow,
  FLOAT_W,
  FLOAT_H_EXPANDED,
  FLOAT_H_COMPACT,
};
