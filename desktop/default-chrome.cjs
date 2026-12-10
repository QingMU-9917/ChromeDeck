"use strict";

/**
 * 系统默认 Chrome 数据一键热切与无损还原模块（desktop/default-chrome.cjs）。
 *
 * 设计要点：
 * 1. Windows 系统 Chrome 的 `Local State` 与 `Default/Network/Cookies` 强绑定加密密钥，
 *    必须成对迁移，绝不能只拷 `Default/` 导致登录态全部失效。
 * 2. 首次接管前以同卷原子重命名将原始 `%LOCALAPPDATA%\Google\Chrome\User Data` 备份为
 *    `User Data.__chromedeck_origin__`（毫秒级、零双倍空间、且后续切换绝不覆盖原始备份）。
 * 3. 复制账号数据时只同步登录态核心文件与目录，自动剔除 Cache / GPUCache / Code Cache 等百兆缓存，
 *    切换耗时压在 1–2 秒；恢复或换号时支持可选回写新登录态到原账号隔离目录。
 */

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const STATE_FILE = "default-chrome-state.json";
const ORIGIN_SUFFIX = ".__chromedeck_origin__";

const TOP_LEVEL_FILES = ["Local State", "First Run"];
const DEFAULT_INCLUDE_ENTRIES = [
  "Network",
  "Preferences",
  "Secure Preferences",
  "Web Data",
  "Web Data-journal",
  "Login Data",
  "Login Data-journal",
  "Login Data For Account",
  "Login Data For Account-journal",
  "Cookies",
  "Cookies-journal",
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "Extensions",
  "Local Extension Settings",
  "Sync Extension Settings",
  "Extension Rules",
  "Extension State",
  "Bookmarks",
  "Bookmarks.bak",
  "DIPS",
  "DIPS-wal",
  "Affiliation Database",
  "Account Web Data",
];

const SKIP_BASENAMES = new Set([
  "cache",
  "code cache",
  "gpucache",
  "grshadercache",
  "shadercache",
  "dawngraphitecache",
  "dawnwebgpucache",
  "cachestorage",
  "blob_storage",
  "crashpad",
  "browsermetrics",
  "lock",
  "lockfile",
  "singletonlock",
  "singletoncookie",
  "singletonsocket",
  "parent.lock",
  "device bound sessions",
  "device bound sessions-journal",
  "cookies-journal",
]);

function classifyDefaultBrowserProgId(progId, command = "") {
  const id = String(progId || "").trim();
  const cmd = String(command || "").toLowerCase();
  if (/^ChromeHTML/i.test(id) || cmd.includes("\\google\\chrome\\application\\chrome.exe")) {
    return { progId: id, name: "Google Chrome", isChrome: true };
  }
  if (/^MSEdgeHTM/i.test(id) || cmd.includes("\\msedge.exe")) {
    return { progId: id, name: "Microsoft Edge", isChrome: false };
  }
  if (/^BraveHTML/i.test(id) || cmd.includes("\\brave.exe")) {
    return { progId: id, name: "Brave", isChrome: false };
  }
  if (/^FirefoxURL/i.test(id) || cmd.includes("\\firefox.exe")) {
    return { progId: id, name: "Firefox", isChrome: false };
  }
  if (/ego/i.test(id) || cmd.includes("\\ego.exe")) {
    return { progId: id, name: "ego 浏览器", isChrome: false };
  }
  return { progId: id, name: id || "未知浏览器", isChrome: false };
}

function detectSystemDefaultBrowserWin() {
  if (process.platform !== "win32") {
    return { progId: "", name: "", isChrome: true };
  }
  try {
    const out = execFileSync(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"],
      { encoding: "utf8", windowsHide: true, timeout: 3000 },
    );
    const m = out.match(/ProgId\s+REG_SZ\s+(.+)/i);
    const progId = m ? m[1].trim() : "";
    let command = "";
    if (progId) {
      try {
        const cmdOut = execFileSync(
          "reg.exe",
          ["query", `HKCR\\${progId}\\shell\\open\\command`, "/ve"],
          { encoding: "utf8", windowsHide: true, timeout: 3000 },
        );
        const cm = cmdOut.match(/REG_(?:EXPAND_)?SZ\s+(.+)/i);
        if (cm) command = cm[1].trim();
      } catch { /* ignore */ }
    }
    return classifyDefaultBrowserProgId(progId, command);
  } catch {
    return { progId: "", name: "", isChrome: true };
  }
}

function shouldCopyPath(srcPath) {
  const base = path.basename(String(srcPath || "")).toLowerCase();
  if (!base) return false;
  if (SKIP_BASENAMES.has(base)) return false;
  if (base.startsWith("singleton") || base.endsWith(".tmp") || base.endsWith(".lock")) return false;
  return true;
}

function defaultChromeUserDataDir() {
  const localAppData = process.env.LOCALAPPDATA || "";
  if (!localAppData) return "";
  return path.join(localAppData, "Google", "Chrome", "User Data");
}

function originBackupDirFor(userDataDir) {
  const normalized = path.resolve(String(userDataDir || ""));
  return path.join(path.dirname(normalized), path.basename(normalized) + ORIGIN_SUFFIX);
}

function normalizeForCompare(p) {
  return path.resolve(String(p || "")).replace(/[\\/]+$/, "").toLowerCase();
}

function listDefaultChromePidsWin(userDataDir) {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 6000 },
    ).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const targetNorm = normalizeForCompare(userDataDir);
    const pids = [];
    for (const proc of list) {
      const pid = Number(proc?.ProcessId);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const cmd = String(proc?.CommandLine || "");
      // 跳过子进程带 --type=（只检查主进程/所有默认进程都按 user-data-dir 判定）
      const m = cmd.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
      if (!m) {
        // 未显式指定 --user-data-dir → 就是系统默认 Chrome
        pids.push(pid);
      } else {
        const dir = m[1] || m[2] || m[3] || "";
        if (dir && normalizeForCompare(dir) === targetNorm) {
          pids.push(pid);
        }
      }
    }
    return pids;
  } catch {
    return [];
  }
}

function killPidsWin(pids) {
  if (process.platform !== "win32" || !Array.isArray(pids) || pids.length === 0) return;
  for (const pid of pids) {
    try {
      execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 4000,
      });
    } catch { /* process may have already exited */ }
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // short wait during process shutdown
  }
}

function copySafe(src, dst) {
  if (!fs.existsSync(src)) return 0;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    let copied = 0;
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name);
      if (!shouldCopyPath(s)) continue;
      const d = path.join(dst, ent.name);
      if (ent.isDirectory()) {
        copied += copySafe(s, d);
      } else if (ent.isFile()) {
        try {
          fs.copyFileSync(s, d);
          copied += 1;
        } catch { /* skip transiently locked non-critical files */ }
      }
    }
    return copied;
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return 1;
  }
  return 0;
}

/**
 * 将源 Profile 目录的登录态核心文件（Local State + 精简 Default/）同步到目标目录。
 */
function copyLoginStateTree(srcProfileDir, dstUserDataDir) {
  if (!srcProfileDir || !fs.existsSync(srcProfileDir)) {
    throw new Error("源账号浏览器 Profile 目录不存在，请先打开或登录一次该账号。");
  }
  fs.mkdirSync(dstUserDataDir, { recursive: true });
  let filesCopied = 0;

  for (const topFile of TOP_LEVEL_FILES) {
    const s = path.join(srcProfileDir, topFile);
    if (fs.existsSync(s) && fs.statSync(s).isFile()) {
      fs.copyFileSync(s, path.join(dstUserDataDir, topFile));
      filesCopied += 1;
    }
  }

  const srcDefault = path.join(srcProfileDir, "Default");
  const dstDefault = path.join(dstUserDataDir, "Default");
  if (fs.existsSync(srcDefault) && fs.statSync(srcDefault).isDirectory()) {
    fs.mkdirSync(dstDefault, { recursive: true });
    for (const entryName of DEFAULT_INCLUDE_ENTRIES) {
      const s = path.join(srcDefault, entryName);
      if (!fs.existsSync(s)) continue;
      filesCopied += copySafe(s, path.join(dstDefault, entryName));
    }
  }
  return { filesCopied };
}

function createDefaultChromeManager({
  dataDirectory,
  userDataDir = "",
  listRunningPids = null,
  killPids = null,
  detectSystemDefaultBrowser = null,
} = {}) {
  const effectiveUserDataDir = String(userDataDir || defaultChromeUserDataDir()).trim();
  const statePath = path.join(dataDirectory, STATE_FILE);
  const findPids = typeof listRunningPids === "function"
    ? () => listRunningPids(effectiveUserDataDir)
    : () => listDefaultChromePidsWin(effectiveUserDataDir);
  const doKillPids = typeof killPids === "function" ? killPids : killPidsWin;
  const doDetectDefaultBrowser = typeof detectSystemDefaultBrowser === "function"
    ? detectSystemDefaultBrowser
    : detectSystemDefaultBrowserWin;

  function readState() {
    if (!fs.existsSync(statePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeState(stateObj) {
    if (!stateObj) {
      if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
      return;
    }
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stateObj, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, statePath);
  }

  function ensureChromeStopped(forceClose) {
    let pids = findPids();
    if (pids.length === 0) return { closedCount: 0 };
    if (!forceClose) {
      const err = new Error(`检测到系统默认 Chrome 正在运行（${pids.length} 个进程），请先关闭系统默认 Chrome 或允许工作台一键安全关闭后再切换。`);
      err.code = "DEFAULT_CHROME_RUNNING";
      throw err;
    }
    doKillPids(pids);
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      pids = findPids();
      if (pids.length === 0) break;
      sleepSync(250);
    }
    if (pids.length > 0) {
      throw new Error("系统默认 Chrome 仍有进程未退出，请手动关闭全部系统 Chrome 窗口后重试。");
    }
    return { closedCount: 1 };
  }

  function getStatus() {
    const st = readState();
    const originBackupPath = effectiveUserDataDir ? originBackupDirFor(effectiveUserDataDir) : "";
    const hasOriginBackup = Boolean(originBackupPath && fs.existsSync(originBackupPath));
    const runningPids = effectiveUserDataDir ? findPids() : [];
    const systemDefaultBrowser = doDetectDefaultBrowser();
    return {
      available: Boolean(effectiveUserDataDir),
      active: Boolean(st?.activeAccountId),
      activeAccountId: st?.activeAccountId || "",
      activeEmail: st?.activeEmail || "",
      activeEngine: st?.activeEngine || "",
      activeSourceProfileDir: st?.activeSourceProfileDir || "",
      activatedAt: st?.activatedAt || "",
      userDataDir: effectiveUserDataDir,
      originBackupPath,
      hasOriginBackup,
      defaultChromeRunning: runningPids.length > 0,
      systemDefaultBrowser,
    };
  }

  /**
   * 将指定账号的隔离 Profile 设为系统默认 Chrome 数据。
   */
  function activateAccount({ account, sourceProfileDir, writeBackPrevious = false, forceClose = false } = {}) {
    if (!effectiveUserDataDir) {
      throw new Error("未检测到 Windows 系统默认 Chrome User Data 目录。");
    }
    if (!account?.id || !account?.email) {
      throw new Error("缺少目标账号信息。");
    }
    if (!sourceProfileDir || !fs.existsSync(sourceProfileDir)) {
      throw new Error(`账号 ${account.email} 尚未生成浏览器登录数据，请先「打开」或「后台自动登录」一次。`);
    }

    ensureChromeStopped(forceClose);

    const originBackupPath = originBackupDirFor(effectiveUserDataDir);
    const curState = readState();

    // 若之前已经接管为另一个账号且用户要求回写改动，先写回上一个账号的隔离目录
    let wroteBackPrevious = false;
    if (
      writeBackPrevious &&
      curState?.activeAccountId &&
      curState.activeSourceProfileDir &&
      fs.existsSync(effectiveUserDataDir)
    ) {
      copyLoginStateTree(effectiveUserDataDir, curState.activeSourceProfileDir);
      wroteBackPrevious = true;
    }

    // 首次接管：原子备份原始系统默认 Chrome User Data（绝不覆盖已存在的原始备份！）
    let createdOriginBackup = false;
    if (!fs.existsSync(originBackupPath)) {
      if (fs.existsSync(effectiveUserDataDir)) {
        fs.renameSync(effectiveUserDataDir, originBackupPath);
        createdOriginBackup = true;
      } else {
        fs.mkdirSync(originBackupPath, { recursive: true });
        createdOriginBackup = true;
      }
    } else if (fs.existsSync(effectiveUserDataDir)) {
      // 原始备份已安全保存，当前 User Data 是之前切换的账号副本，安全清空重建
      fs.rmSync(effectiveUserDataDir, { recursive: true, force: true });
    }

    const { filesCopied } = copyLoginStateTree(sourceProfileDir, effectiveUserDataDir);

    const nextState = {
      activeAccountId: account.id,
      activeEmail: account.email,
      activeEngine: account.browserEngine || "chrome",
      activeSourceProfileDir: path.resolve(sourceProfileDir),
      activatedAt: new Date().toISOString(),
      userDataDir: effectiveUserDataDir,
      originBackupPath,
    };
    writeState(nextState);

    return {
      ok: true,
      createdOriginBackup,
      wroteBackPrevious,
      filesCopied,
      status: getStatus(),
    };
  }

  /**
   * 100% 无损恢复原始系统默认 Chrome 数据。
   */
  function restoreOriginal({ writeBackCurrent = false, forceClose = false } = {}) {
    if (!effectiveUserDataDir) {
      throw new Error("未检测到 Windows 系统默认 Chrome User Data 目录。");
    }
    const originBackupPath = originBackupDirFor(effectiveUserDataDir);
    const curState = readState();
    if (!fs.existsSync(originBackupPath)) {
      writeState(null);
      throw new Error("未找到原始默认 Chrome 备份目录（可能已恢复或从未切换过）。");
    }

    ensureChromeStopped(forceClose);

    let wroteBackCurrent = false;
    if (
      writeBackCurrent &&
      curState?.activeSourceProfileDir &&
      fs.existsSync(effectiveUserDataDir)
    ) {
      copyLoginStateTree(effectiveUserDataDir, curState.activeSourceProfileDir);
      wroteBackCurrent = true;
    }

    if (fs.existsSync(effectiveUserDataDir)) {
      fs.rmSync(effectiveUserDataDir, { recursive: true, force: true });
    }
    fs.renameSync(originBackupPath, effectiveUserDataDir);
    writeState(null);

    return {
      ok: true,
      wroteBackCurrent,
      restoredFrom: originBackupPath,
      status: getStatus(),
    };
  }

  return {
    getStatus,
    activateAccount,
    restoreOriginal,
    userDataDir: effectiveUserDataDir,
    statePath,
  };
}

module.exports = {
  createDefaultChromeManager,
  copyLoginStateTree,
  defaultChromeUserDataDir,
  originBackupDirFor,
  shouldCopyPath,
  classifyDefaultBrowserProgId,
  detectSystemDefaultBrowserWin,
  STATE_FILE,
  ORIGIN_SUFFIX,
};
