"use strict";

/**
 * Antigravity 一键切号 / 带 RT 启动控制器（desktop/antigravity-switch.cjs）。
 *
 * 同时兼容两种安装形态：
 * 1. Antigravity 1.x（VS Code 内核版，存在 `%APPDATA%\Antigravity\User\globalStorage\state.vscdb`）：
 *    - 零外部依赖原生 Protobuf 编解码 `antigravityUnifiedStateSync.oauthToken` + `antigravityAuthStatus`；
 *    - 刷新目标账号最新 AT 后自动备份 `state.vscdb`（保留最近 3 份）并直写切号、拉起 `Antigravity.exe`；
 *    - 支持 `--user-data-dir=<data/ag-instances/<id>>` 独立多实例并行启动；
 *    - 支持从本机 `state.vscdb` 反向读取当前登录账号的 RT 导入工作台。
 * 2. Antigravity 2.0（桌面新版，无旧 `state.vscdb`）：
 *    - 自动联动 `default-chrome.cjs` 将目标账号设为系统默认 Chrome 数据，再拉起 `Antigravity.exe`，
 *      点击「通过 Google 继续」时秒弹已登录对应账号的浏览器，一气呵成。
 */

const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const STATE_FILE = "antigravity-switch-state.json";
const OAUTH_TOPIC_KEY = "antigravityUnifiedStateSync.oauthToken";
const AUTH_STATUS_KEY = "antigravityAuthStatus";
const OAUTH_SENTINEL_KEY = "oauthTokenInfoSentinelKey";
const MAX_VSCDB_BACKUPS = 3;

// ---------------------------------------------------------------- 纯 Node Protobuf Wire 编解码器

function encodeVarint(rawValue) {
  let n = typeof rawValue === "bigint" ? rawValue : BigInt(Math.max(0, Math.floor(Number(rawValue) || 0)));
  if (n < 0n) n = 0n;
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  throw new Error("Protobuf varint 数据损坏或截断。");
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNum, payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeFieldString(fieldNum, text) {
  return encodeFieldBytes(fieldNum, Buffer.from(String(text || ""), "utf8"));
}

function parseProtobufFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const tagNum = Number(tag.value);
    const fieldNum = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.nextOffset;
      out.push({ fieldNum, wireType, value: v.value });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const n = Number(len.value);
      if (n < 0 || pos + n > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + n) });
      pos += n;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

/**
 * 编码 OAuthTokenInfo Protobuf：
 *   1: access_token (string)
 *   2: token_type   (string, "Bearer")
 *   3: refresh_token (string)
 *   4: expiry       (Timestamp { 1: seconds })
 */
function encodeOAuthTokenInfo({ accessToken = "", tokenType = "Bearer", refreshToken = "", expiresAtSec = 0 } = {}) {
  const parts = [];
  if (accessToken) parts.push(encodeFieldString(1, accessToken));
  if (tokenType) parts.push(encodeFieldString(2, tokenType));
  if (refreshToken) parts.push(encodeFieldString(3, refreshToken));
  const sec = Math.floor(Number(expiresAtSec) || 0);
  if (sec > 0) {
    const tsMsg = encodeFieldVarint(1, sec);
    parts.push(encodeFieldBytes(4, tsMsg));
  }
  return Buffer.concat(parts);
}

function decodeOAuthTokenInfo(buf) {
  const fields = parseProtobufFields(buf);
  const info = { accessToken: "", tokenType: "Bearer", refreshToken: "", expiresAtSec: 0 };
  for (const f of fields) {
    if (f.fieldNum === 1 && f.wireType === 2) info.accessToken = f.value.toString("utf8");
    else if (f.fieldNum === 2 && f.wireType === 2) info.tokenType = f.value.toString("utf8");
    else if (f.fieldNum === 3 && f.wireType === 2) info.refreshToken = f.value.toString("utf8");
    else if (f.fieldNum === 4 && f.wireType === 2) {
      const tsFields = parseProtobufFields(f.value);
      const secField = tsFields.find((tf) => tf.fieldNum === 1 && tf.wireType === 0);
      if (secField) info.expiresAtSec = Number(secField.value);
    } else if (f.fieldNum === 4 && f.wireType === 0) {
      info.expiresAtSec = Number(f.value);
    }
  }
  return info;
}

/**
 * 编码 Antigravity 1.x `antigravityUnifiedStateSync.oauthToken` 的外层 Base64 Protobuf 信封：
 *   Outer { 1: TopicEntry { 1: "oauthTokenInfoSentinelKey", 2: TopicValue { 1: base64(OAuthTokenInfo) } } }
 */
function encodeUnifiedOAuthTopic(tokenInfo) {
  const innerB64 = encodeOAuthTokenInfo(tokenInfo).toString("base64");
  const topicValue = encodeFieldString(1, innerB64);
  const topicEntry = Buffer.concat([
    encodeFieldString(1, OAUTH_SENTINEL_KEY),
    encodeFieldBytes(2, topicValue),
  ]);
  const outer = encodeFieldBytes(1, topicEntry);
  return outer.toString("base64");
}

function decodeUnifiedOAuthTopic(base64Payload) {
  const raw = String(base64Payload || "").trim();
  if (!raw) return null;
  const outerBuf = Buffer.from(raw, "base64");
  if (outerBuf.length === 0) return null;

  try {
    const outerFields = parseProtobufFields(outerBuf);
    for (const f of outerFields) {
      if (f.wireType !== 2) continue;
      const entryFields = parseProtobufFields(f.value);
      const keyField = entryFields.find((ef) => ef.fieldNum === 1 && ef.wireType === 2);
      const valField = entryFields.find((ef) => ef.fieldNum === 2 && ef.wireType === 2);
      const keyText = keyField ? keyField.value.toString("utf8") : "";
      if (keyText === OAUTH_SENTINEL_KEY && valField) {
        const valFields = parseProtobufFields(valField.value);
        const b64Field = valFields.find((vf) => vf.fieldNum === 1 && vf.wireType === 2);
        if (b64Field) {
          const innerBuf = Buffer.from(b64Field.value.toString("utf8"), "base64");
          const parsed = decodeOAuthTokenInfo(innerBuf);
          if (parsed.refreshToken || parsed.accessToken) return parsed;
        }
      }
    }
    // 兼容直接存储 OAuthTokenInfo 的变体
    const direct = decodeOAuthTokenInfo(outerBuf);
    if (direct.refreshToken || direct.accessToken) return direct;
  } catch { /* fallback to regex scan */ }

  const plain = outerBuf.toString("utf8");
  const rtM = plain.match(/\b(1\/\/[0-9A-Za-z\-_]{20,})\b/);
  const atM = plain.match(/\b(ya29\.[0-9A-Za-z\-_.]{20,})\b/);
  if (rtM || atM) {
    return {
      accessToken: atM ? atM[1] : "",
      tokenType: "Bearer",
      refreshToken: rtM ? rtM[1] : "",
      expiresAtSec: 0,
    };
  }
  return null;
}

// ---------------------------------------------------------------- 环境探测与数据库读写

function defaultAntigravityExeCandidates(customExePath = "") {
  const localAppData = process.env.LOCALAPPDATA || "";
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";
  const progFiles86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    String(customExePath || "").trim(),
    localAppData ? path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe") : "",
    path.join(progFiles, "Antigravity", "Antigravity.exe"),
    path.join(progFiles86, "Antigravity", "Antigravity.exe"),
  ].filter(Boolean);
}

function defaultVscdbCandidates(customVscdbPath = "") {
  const appData = process.env.APPDATA || "";
  return [
    String(customVscdbPath || "").trim(),
    appData ? path.join(appData, "Antigravity", "User", "globalStorage", "state.vscdb") : "",
    appData ? path.join(appData, "Antigravity IDE", "User", "globalStorage", "state.vscdb") : "",
  ].filter(Boolean);
}

function findExistingFile(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch { /* ignore */ }
  }
  return "";
}

function readAuthFromVscdb(vscdbPath) {
  if (!vscdbPath || !fs.existsSync(vscdbPath)) return null;
  const tmpCopy = path.join(os.tmpdir(), `cdeck-ag-read-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.vscdb`);
  let db = null;
  try {
    fs.copyFileSync(vscdbPath, tmpCopy);
    db = new DatabaseSync(tmpCopy, { readOnly: true });
    const getVal = (key) => {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key);
      if (!row || row.value == null) return "";
      return Buffer.isBuffer(row.value) ? row.value.toString("utf8") : String(row.value);
    };
    const oauthRaw = getVal(OAUTH_TOPIC_KEY);
    const statusRaw = getVal(AUTH_STATUS_KEY);
    let email = "";
    let name = "";
    if (statusRaw) {
      try {
        const parsed = JSON.parse(statusRaw);
        email = String(parsed?.email || parsed?.user?.email || "").trim().toLowerCase();
        name = String(parsed?.name || parsed?.user?.name || "").trim();
      } catch { /* ignore */ }
    }
    const tokenInfo = oauthRaw ? decodeUnifiedOAuthTopic(oauthRaw) : null;
    if (!email && !tokenInfo?.refreshToken && !tokenInfo?.accessToken) return null;
    return {
      email,
      name,
      refreshToken: tokenInfo?.refreshToken || "",
      accessToken: tokenInfo?.accessToken || "",
      expiresAtSec: Number(tokenInfo?.expiresAtSec) || 0,
    };
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpCopy)) fs.unlinkSync(tmpCopy); } catch { /* ignore */ }
  }
}

function backupVscdb(vscdbPath) {
  if (!fs.existsSync(vscdbPath)) return "";
  const dir = path.dirname(vscdbPath);
  const base = path.basename(vscdbPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const bakPath = path.join(dir, `${base}.cdeck-bak-${stamp}`);
  fs.copyFileSync(vscdbPath, bakPath);

  // 仅保留最新 3 份备份，避免无限膨胀
  try {
    const baks = fs.readdirSync(dir)
      .filter((f) => f.startsWith(`${base}.cdeck-bak-`))
      .sort()
      .reverse();
    for (const old of baks.slice(MAX_VSCDB_BACKUPS)) {
      try { fs.unlinkSync(path.join(dir, old)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return bakPath;
}

function writeOAuthToVscdb(vscdbPath, { email, name = "", accessToken, refreshToken, expiresAtSec = 0 }) {
  fs.mkdirSync(path.dirname(vscdbPath), { recursive: true });
  const backupPath = fs.existsSync(vscdbPath) ? backupVscdb(vscdbPath) : "";
  const encodedTopic = encodeUnifiedOAuthTopic({
    accessToken,
    tokenType: "Bearer",
    refreshToken,
    expiresAtSec: expiresAtSec || Math.floor(Date.now() / 1000) + 3500,
  });
  const authStatusJson = JSON.stringify({
    email: String(email || "").trim().toLowerCase(),
    name: String(name || "").trim(),
    authenticated: true,
    updatedAt: new Date().toISOString(),
  });

  const db = new DatabaseSync(vscdbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    const stmt = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");
    db.exec("BEGIN IMMEDIATE");
    stmt.run(OAUTH_TOPIC_KEY, encodedTopic);
    stmt.run(AUTH_STATUS_KEY, authStatusJson);
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
  return { backupPath, vscdbPath };
}

function listAntigravityPidsWin() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
    ).trim();
    if (!out) return [];
    return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function killAntigravityWin() {
  if (process.platform !== "win32") return;
  try {
    execFileSync("taskkill.exe", ["/IM", "Antigravity.exe", "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
  } catch { /* already stopped */ }
}

function defaultSpawnAntigravity(exePath, args = []) {
  const child = spawn(exePath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid || 0 };
}

function createAntigravitySwitcher({
  dataDirectory,
  getCustomExePath = () => "",
  vscdbPathOverride = "",
  defaultChromeManager = null,
  listPids = null,
  killApp = null,
  launchExe = null,
} = {}) {
  const stateFile = path.join(dataDirectory, STATE_FILE);
  const findPids = typeof listPids === "function" ? listPids : listAntigravityPidsWin;
  const doKill = typeof killApp === "function" ? killApp : killAntigravityWin;
  const doLaunch = typeof launchExe === "function" ? launchExe : defaultSpawnAntigravity;

  function readLastState() {
    if (!fs.existsSync(stateFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeLastState(obj) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, stateFile);
  }

  function detectEnvironment() {
    const exePath = findExistingFile(defaultAntigravityExeCandidates(getCustomExePath()));
    const vscdbPath = findExistingFile(defaultVscdbCandidates(vscdbPathOverride));
    let mode = "not_installed";
    if (vscdbPath) mode = "vscdb_1x";
    else if (exePath) mode = "v2_desktop";

    const vscdbAuth = vscdbPath ? readAuthFromVscdb(vscdbPath) : null;
    const saved = readLastState();
    const activeEmail = vscdbAuth?.email || saved?.activeEmail || "";
    const activeAccountId = (vscdbAuth?.email && saved?.activeEmail && vscdbAuth.email.toLowerCase() !== saved.activeEmail.toLowerCase())
      ? ""
      : (saved?.activeAccountId || "");
    const running = findPids().length > 0;

    return {
      mode,
      exePath,
      vscdbPath,
      installed: Boolean(exePath || vscdbPath),
      supportsDirectSwitch: Boolean(vscdbPath),
      supportsMultiInstance: Boolean(exePath && vscdbPath),
      supportsDefaultChromeSwitch: Boolean(defaultChromeManager?.getStatus()?.available),
      running,
      activeEmail,
      activeAccountId,
      lastSwitchedAt: saved?.switchedAt || "",
      lastStrategy: saved?.strategy || "",
    };
  }

  function readCurrentAuth() {
    const env = detectEnvironment();
    if (!env.vscdbPath) {
      throw new Error("未检测到 Antigravity 1.x 本地状态库（state.vscdb），无法直接读取当前 RT。");
    }
    const auth = readAuthFromVscdb(env.vscdbPath);
    if (!auth || !auth.refreshToken) {
      throw new Error("Antigravity state.vscdb 中未读取到有效的 refresh_token。");
    }
    return auth;
  }

  /**
   * 执行切号并启动 Antigravity。
   * @param {object} opts
   * @param {object} opts.account 账号记录
   * @param {string} opts.accessToken 刷新后的有效 access_token（1.x 模式需要）
   * @param {string} opts.refreshToken refresh_token（1.x 模式需要）
   * @param {number} opts.expiresAtSec access_token 过期秒时间戳
   * @param {string} opts.sourceProfileDir 账号隔离浏览器 Profile（2.0 默认 Chrome 联动模式需要）
   * @param {"auto"|"vscdb_inject"|"multi_instance"|"default_chrome_launch"} opts.strategy
   * @param {boolean} opts.forceClose 是否允许关闭运行中的主程序 / 默认 Chrome
   * @param {boolean} opts.launch 是否自动拉起 Antigravity.exe（默认 true）
   */
  function switchAndLaunch({
    account,
    accessToken = "",
    refreshToken = "",
    expiresAtSec = 0,
    sourceProfileDir = "",
    strategy = "auto",
    forceClose = true,
    launch = true,
  } = {}) {
    if (!account?.id || !account?.email) {
      throw new Error("缺少目标账号信息。");
    }
    const env = detectEnvironment();
    let effectiveStrategy = strategy;
    if (effectiveStrategy === "auto") {
      if (env.vscdbPath && refreshToken) effectiveStrategy = "vscdb_inject";
      else effectiveStrategy = "default_chrome_launch";
    }

    let backupPath = "";
    let launchedPid = 0;
    let instanceDir = "";
    let defaultChromeResult = null;

    if (effectiveStrategy === "vscdb_inject") {
      if (!env.vscdbPath) {
        throw new Error("本机未找到 Antigravity 1.x state.vscdb，请改用「联动默认 Chrome 启动（2.0 模式）」。");
      }
      if (!refreshToken) {
        throw new Error(`账号 ${account.email} 尚未保存 RT，请先授权或导入 RT。`);
      }
      if (findPids().length > 0) {
        if (!forceClose) {
          const err = new Error("Antigravity 正在运行，需先关闭以避免覆盖切号写入。");
          err.code = "ANTIGRAVITY_RUNNING";
          throw err;
        }
        doKill();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && findPids().length > 0) {
          const end = Date.now() + 200;
          while (Date.now() < end) { /* wait */ }
        }
      }
      const wRes = writeOAuthToVscdb(env.vscdbPath, {
        email: account.email,
        name: account.name || "",
        accessToken,
        refreshToken,
        expiresAtSec,
      });
      backupPath = wRes.backupPath;
      if (launch && env.exePath) {
        launchedPid = doLaunch(env.exePath, [])?.pid || 0;
      }
    } else if (effectiveStrategy === "multi_instance") {
      if (launch && !env.exePath) {
        throw new Error("未检测到 Antigravity.exe，请在全局设置里配置 Antigravity 可执行文件路径。");
      }
      if (!refreshToken) {
        throw new Error(`账号 ${account.email} 尚未保存 RT，无法创建带 RT 的独立多实例。`);
      }
      instanceDir = path.join(dataDirectory, "ag-instances", account.id);
      const instVscdb = path.join(instanceDir, "User", "globalStorage", "state.vscdb");
      writeOAuthToVscdb(instVscdb, {
        email: account.email,
        name: account.name || "",
        accessToken,
        refreshToken,
        expiresAtSec,
      });
      if (launch) {
        launchedPid = doLaunch(env.exePath, [`--user-data-dir=${instanceDir}`])?.pid || 0;
      }
    } else if (effectiveStrategy === "default_chrome_launch") {
      if (!defaultChromeManager) {
        throw new Error("默认 Chrome 切换控制器未初始化。");
      }
      defaultChromeResult = defaultChromeManager.activateAccount({
        account,
        sourceProfileDir,
        writeBackPrevious: false,
        forceClose,
      });
      if (launch && env.exePath) {
        launchedPid = doLaunch(env.exePath, [])?.pid || 0;
      }
    } else {
      throw new Error(`不支持的切号策略：${effectiveStrategy}`);
    }

    writeLastState({
      activeAccountId: account.id,
      activeEmail: account.email,
      strategy: effectiveStrategy,
      switchedAt: new Date().toISOString(),
    });

    return {
      ok: true,
      strategy: effectiveStrategy,
      email: account.email,
      backupPath,
      instanceDir,
      launched: Boolean(launchedPid),
      launchedPid,
      exePath: env.exePath,
      defaultChromeResult,
      env: detectEnvironment(),
    };
  }

  return {
    detectEnvironment,
    readCurrentAuth,
    switchAndLaunch,
    stateFile,
  };
}

module.exports = {
  createAntigravitySwitcher,
  encodeVarint,
  decodeVarint,
  encodeOAuthTokenInfo,
  decodeOAuthTokenInfo,
  encodeUnifiedOAuthTopic,
  decodeUnifiedOAuthTopic,
  readAuthFromVscdb,
  writeOAuthToVscdb,
  OAUTH_TOPIC_KEY,
  AUTH_STATUS_KEY,
  OAUTH_SENTINEL_KEY,
};
