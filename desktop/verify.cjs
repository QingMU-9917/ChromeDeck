"use strict";

/**
 * 反重力验证启动器：
 * 1. 自动定位 google-qr-sms-helper 扩展目录（优先读取用户本机 C:\Users\<user>\chrome-ext\google-qr-sms-helper，
 *    也兼容 Chrome 默认配置记录与内置随包副本）。
 * 2. 拉起该账号专属隔离 Chrome Profile（按需开启扩展加载通道，绝不污染系统默认浏览器），
 *    经浏览器级 CDP `Extensions.loadUnpacked` 即时加载并启用 google-qr-sms-helper，
 *    再导航至 `https://console.cloud.google.com/` 并立即断开连接（不驻留页面调试器）。
 * 3. 普通「打开 / 授权」不开启此插件，互不干扰。
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ANTIGRAVITY_VERIFY_URL = "https://console.cloud.google.com/";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readManifestIfValid(dirPath) {
  if (!dirPath) return null;
  const normalized = path.normalize(String(dirPath).trim());
  const manifestFile = path.join(normalized, "manifest.json");
  if (!fs.existsSync(manifestFile)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    if (!manifest || typeof manifest !== "object" || !manifest.manifest_version) return null;
    return {
      path: normalized,
      name: String(manifest.name || "google-qr-sms-helper"),
      version: String(manifest.version || ""),
      description: String(manifest.description || ""),
      manifestVersion: Number(manifest.manifest_version) || 3,
    };
  } catch {
    return null;
  }
}

function findHelperFromChromePrefs() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return "";
  const spFile = path.join(localAppData, "Google", "Chrome", "User Data", "Default", "Secure Preferences");
  if (!fs.existsSync(spFile)) return "";
  try {
    const json = JSON.parse(fs.readFileSync(spFile, "utf8"));
    const settings = json?.extensions?.settings || {};
    for (const entry of Object.values(settings)) {
      const p = String(entry?.path || "");
      if (p && /google-qr-sms-helper/i.test(p) && path.isAbsolute(p)) {
        return p;
      }
    }
  } catch { /* ignore */ }
  return "";
}

function resolveQrSmsHelperDir(options = {}) {
  const candidates = [
    options.overrideDir || process.env.CAW_QR_SMS_HELPER_DIR || "",
    path.join(os.homedir(), "chrome-ext", "google-qr-sms-helper"),
    findHelperFromChromePrefs(),
    options.dataDirectory ? path.join(options.dataDirectory, "extensions", "google-qr-sms-helper") : "",
    path.join(__dirname, "..", "extensions", "google-qr-sms-helper"),
  ].filter(Boolean);

  const seen = new Set();
  for (const dir of candidates) {
    const key = path.normalize(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const info = readManifestIfValid(dir);
    if (info) return info;
  }
  return null;
}

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function cdpSend(wsUrl, method, params = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`Chrome 扩展通信超时（${method}）`));
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ""));
        if (msg.id === 1) {
          if (msg.error) finish(new Error(msg.error.message || JSON.stringify(msg.error)));
          else finish(null, msg.result);
        }
      } catch (err) {
        finish(err);
      }
    });
    ws.addEventListener("error", () => finish(new Error("无法连接到 Chrome 扩展调试通道。")));
  });
}

async function fetchJson(url, timeoutMs = 2000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

async function waitForBrowserVersion(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
      if (ver?.webSocketDebuggerUrl) return ver;
    } catch { /* retry */ }
    await sleep(220);
  }
  throw new Error("等待 Chrome 启动扩展通道超时，请重试。");
}

function createVerifyController({ browser }) {
  const activePorts = new Map();

  function clearAccount(accountId) {
    activePorts.delete(String(accountId || ""));
  }

  function getActivePort(accountId) {
    return activePorts.get(String(accountId || ""))?.port || 0;
  }

  /**
   * 验证通过后自动卸载/停用当前运行窗口里已加载的扩展，防止扩展常驻影响后续登录或付款中心访问。
   */
  async function disableExtension(accountId) {
    const key = String(accountId || "");
    const tracked = activePorts.get(key);
    if (!tracked) return { ok: false, skipped: true, reason: "no_active_session" };

    let uninstalled = false;
    let error = "";
    try {
      const ver = await fetchJson(`http://127.0.0.1:${tracked.port}/json/version`, 1500);
      if (ver?.webSocketDebuggerUrl && tracked.extensionId && tracked.extensionId !== "loaded-via-cli") {
        await cdpSend(ver.webSocketDebuggerUrl, "Extensions.uninstall", { id: tracked.extensionId }, 4000);
        uninstalled = true;
      }
    } catch (err) {
      error = String(err?.message || err);
    } finally {
      activePorts.delete(key);
    }

    return {
      ok: uninstalled,
      uninstalled,
      extensionId: tracked.extensionId || "",
      error,
    };
  }

  async function verifyAntigravity({ account, profileDir, bridgeProxyUrl = "", dataDirectory = "", targetUrl = ANTIGRAVITY_VERIFY_URL, overrideExtDir = "", browserOptions = {} }) {
    if (!account?.id) throw new Error("缺少账号信息。");
    const extInfo = resolveQrSmsHelperDir({ dataDirectory, overrideDir: overrideExtDir });
    if (!extInfo) {
      throw new Error(
        "未找到 google-qr-sms-helper 插件目录。请确认 C:\\Users\\<用户名>\\chrome-ext\\google-qr-sms-helper 存在且包含 manifest.json。",
      );
    }

    const accountId = String(account.id);
    let restartedWindow = false;

    // 情况 1：该账号的 Chrome 已在运行
    if (browser.isProfileRunning(profileDir)) {
      const tracked = activePorts.get(accountId);
      if (tracked?.port) {
        try {
          const ver = await fetchJson(`http://127.0.0.1:${tracked.port}/json/version`, 1500);
          if (ver?.webSocketDebuggerUrl) {
            let extId = tracked.extensionId || "";
            try {
              const loadRes = await cdpSend(ver.webSocketDebuggerUrl, "Extensions.loadUnpacked", { path: extInfo.path });
              extId = loadRes?.id || extId;
            } catch (err) {
              if (!tracked.loadedViaFlag) throw err;
            }
            await sleep(220);
            await cdpSend(ver.webSocketDebuggerUrl, "Target.createTarget", { url: targetUrl });
            activePorts.set(accountId, {
              port: tracked.port,
              extensionId: extId,
              extensionPath: extInfo.path,
              loadedViaFlag: tracked.loadedViaFlag,
            });
            return {
              ok: true,
              reusedWindow: true,
              restartedWindow: false,
              port: tracked.port,
              extensionId: extId,
              extensionName: extInfo.name,
              extensionPath: extInfo.path,
              url: targetUrl,
            };
          }
        } catch {
          activePorts.delete(accountId);
        }
      }

      // Chrome 之前由普通「打开 / 授权」启动（未带扩展加载通道）：先优雅关闭（完整保留登录态 Cookie），再无缝重拉开启插件
      await browser.closeProfile(profileDir);
      const releaseDeadline = Date.now() + 6000;
      while (Date.now() < releaseDeadline && browser.isProfileRunning(profileDir)) {
        await sleep(200);
      }
      if (browser.isProfileRunning(profileDir)) {
        throw new Error("该账号原有 Chrome 窗口未能及时退出，请手动关闭后再点「验证反重力」。");
      }
      restartedWindow = true;
    }

    // 情况 2：启动该账号隔离 Chrome/Fingerprint-Chromium，兼容两种扩展加载机制：
    // - Fingerprint-Chromium / Ungoogled-Chromium：通过 --load-extension 即时加载
    // - 官方品牌 Chrome 137+：通过浏览器级 CDP Extensions.loadUnpacked 即时加载
    const port = await allocateFreePort();
    browser.launchProfile(profileDir, account, {
      ...browserOptions,
      networkMode: account.networkMode,
      bridgeProxyUrl,
      launchUrl: "about:blank",
      extraArgs: [
        `--remote-debugging-port=${port}`,
        "--enable-unsafe-extension-debugging",
        `--load-extension=${extInfo.path}`,
      ],
    });

    const ver = await waitForBrowserVersion(port, 15000);
    let extensionId = "";
    let loadedViaFlag = false;
    try {
      const loadRes = await cdpSend(ver.webSocketDebuggerUrl, "Extensions.loadUnpacked", { path: extInfo.path });
      extensionId = loadRes?.id || "";
    } catch (cdpErr) {
      // Ungoogled/Fingerprint-Chromium 148 等版本由 --load-extension 承载，核对扩展目标已激活即可
      await sleep(300);
      const extTargets = await fetchJson(`http://127.0.0.1:${port}/json`, 3000).catch(() => []);
      const hit = Array.isArray(extTargets)
        ? extTargets.find((t) => String(t.url || "").startsWith("chrome-extension://"))
        : null;
      if (hit) {
        const m = String(hit.url).match(/^chrome-extension:\/\/([a-z]{32})/i);
        extensionId = m ? m[1] : "loaded-via-cli";
        loadedViaFlag = true;
      } else {
        throw cdpErr;
      }
    }

    // 给 MV3 Service Worker 留 350ms 注册 declarativeNetRequest 规则，确保首个请求即命中插件
    await sleep(350);

    const targets = await fetchJson(`http://127.0.0.1:${port}/json`, 3000);
    const initialPage = Array.isArray(targets)
      ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
      : null;

    if (initialPage) {
      await cdpSend(initialPage.webSocketDebuggerUrl, "Page.navigate", { url: targetUrl });
      try { await cdpSend(initialPage.webSocketDebuggerUrl, "Page.bringToFront", {}); } catch { /* ignore */ }
    } else {
      await cdpSend(ver.webSocketDebuggerUrl, "Target.createTarget", { url: targetUrl });
    }

    activePorts.set(accountId, {
      port,
      extensionId,
      extensionPath: extInfo.path,
      loadedViaFlag,
    });

    return {
      ok: true,
      reusedWindow: false,
      restartedWindow,
      port,
      extensionId,
      extensionName: extInfo.name,
      extensionPath: extInfo.path,
      url: targetUrl,
    };
  }

  return {
    verifyAntigravity,
    disableExtension,
    clearAccount,
    getActivePort,
  };
}

function findManifestRoot(dirPath) {
  const direct = readManifestIfValid(dirPath);
  if (direct) return direct;
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "__MACOSX") continue;
      const nested = readManifestIfValid(path.join(dirPath, ent.name));
      if (nested) return nested;
    }
  } catch { /* ignore */ }
  return null;
}

function listInstalledExtensions(dataDirectory, customDir = "") {
  const active = resolveQrSmsHelperDir({ dataDirectory, overrideDir: customDir });
  const extRoot = dataDirectory ? path.join(dataDirectory, "extensions") : "";
  const items = [];
  const seen = new Set();

  if (extRoot && fs.existsSync(extRoot)) {
    try {
      for (const ent of fs.readdirSync(extRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const full = path.join(extRoot, ent.name);
        const info = readManifestIfValid(full);
        if (!info) continue;
        const key = path.normalize(info.path).toLowerCase();
        seen.add(key);
        items.push({
          ...info,
          folderName: ent.name,
          managed: true,
          active: Boolean(active && path.normalize(active.path).toLowerCase() === key),
        });
      }
    } catch { /* ignore */ }
  }

  if (active) {
    const key = path.normalize(active.path).toLowerCase();
    if (!seen.has(key)) {
      items.unshift({
        ...active,
        folderName: path.basename(active.path),
        managed: false,
        active: true,
      });
    }
  }

  return { active, items, extensionsRoot: extRoot };
}

function sanitizeExtFolderName(name) {
  const clean = String(name || "custom-ext")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "custom-ext";
}

function installExtensionFromDirectory(sourceDir, dataDirectory) {
  if (!dataDirectory) throw new Error("缺少工作台数据目录。");
  const info = findManifestRoot(sourceDir);
  if (!info) {
    throw new Error("所选目录中未找到有效的 Chrome 扩展 manifest.json。");
  }
  const extRoot = path.join(dataDirectory, "extensions");
  fs.mkdirSync(extRoot, { recursive: true });
  const folderName = sanitizeExtFolderName(path.basename(info.path) || info.name);
  const targetDir = path.join(extRoot, folderName);
  const srcResolved = path.resolve(info.path);
  const dstResolved = path.resolve(targetDir);
  if (srcResolved.toLowerCase() !== dstResolved.toLowerCase()) {
    fs.rmSync(dstResolved, { recursive: true, force: true });
    fs.cpSync(srcResolved, dstResolved, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".git" && path.basename(src) !== "HANDOFF.md",
    });
  }
  return readManifestIfValid(dstResolved);
}

function installExtensionFromZip(zipFilePath, dataDirectory) {
  if (!zipFilePath || !fs.existsSync(zipFilePath)) {
    throw new Error("扩展压缩包不存在。");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdeck-ext-zip-"));
  try {
    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force",
          zipFilePath,
          tmpDir,
        ],
        { windowsHide: true, timeout: 30000 },
      );
    } else {
      execFileSync("unzip", ["-o", zipFilePath, "-d", tmpDir], { timeout: 30000 });
    }
    return installExtensionFromDirectory(tmpDir, dataDirectory);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function removeInstalledExtension(extPath, dataDirectory) {
  if (!extPath || !dataDirectory) throw new Error("参数不完整。");
  const base = path.resolve(path.join(dataDirectory, "extensions"));
  const target = path.resolve(String(extPath));
  if (!target.toLowerCase().startsWith((base + path.sep).toLowerCase())) {
    throw new Error("仅允许删除工作台托管目录（data/extensions/）下的扩展。");
  }
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  return { removed: true, path: target };
}

module.exports = {
  ANTIGRAVITY_VERIFY_URL,
  resolveQrSmsHelperDir,
  readManifestIfValid,
  findManifestRoot,
  listInstalledExtensions,
  installExtensionFromDirectory,
  installExtensionFromZip,
  removeInstalledExtension,
  createVerifyController,
};
