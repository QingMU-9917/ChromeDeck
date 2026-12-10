"use strict";

/**
 * Antigravity 一键切号 / 无感热切 / 多开控制器（desktop/antigravity-switch.cjs）。
 *
 * 融合 Cockpit Tools 与 Antigravity-Manager (Antigravity Tools) 生产实践：
 * 1. Antigravity 2.0+（桌面原生版 / 系统凭据模式）：
 *    - 通过 Win32 advapi32.dll `CredWriteW` / `CredReadW` 直接读写 Windows 凭据管理器
 *      `gemini:antigravity`（UTF-8 JSON，自动校验 ≤ 2560B 限制，切完回读校验）；
 *    - 同步原子写入文件回退凭据 `~/.gemini/jetski-standalone-oauth-token`（以及已存在的
 *      `~/.gemini/antigravity/antigravity-oauth-token`、`~/.gemini/antigravity-cli/antigravity-oauth-token`）；
 *    - 同步更新 `%APPDATA%\Antigravity\app_storage.json` 消除 Terms of Service / Onboarding 弹窗；
 *    - 运行中默认采用「无感热切」：先写全链路凭据 → 仅重启后台 `language_server.exe` 子进程 →
 *      立即补写防旧子进程回写，宿主 supervisor 约 1.5–2 秒原地重载新号，不关主窗口不丢会话；
 *    - 支持「仅切换不启动」、「完整重启切号」以及 2.0 真正独立多开（`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
 *      + 独立 `USERPROFILE` + `--user-data-dir`）；
 *    - 支持直接读取 `gemini:antigravity` 实时识别当前激活账号，并反向导入当前 RT。
 * 2. Antigravity 1.x / IDE（VS Code 内核版 `state.vscdb`）：
 *    - 零依赖原生 Protobuf 编解码 `antigravityUnifiedStateSync.oauthToken`（同时写入
 *      `oauthTokenInfoSentinelKey` + `authStateWithContextSentinelKey` 修复重定向回登录页问题）；
 *    - 同步写入 `antigravityUnifiedStateSync.userStatus`、`antigravityAuthStatus`、`cloudcode.userState`、
 *      `antigravityOnboarding`、`agy/jetski.onboarding.*`，并清理旧 `jetskiStateSync.agentManagerInitState`；
 *    - 自动设置 SQLite `busy_timeout = 2000` 并保留最近 3 份滚动备份。
 */

const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const STATE_FILE = "antigravity-switch-state.json";
const OAUTH_TOPIC_KEY = "antigravityUnifiedStateSync.oauthToken";
const USER_STATUS_TOPIC_KEY = "antigravityUnifiedStateSync.userStatus";
const AUTH_STATUS_KEY = "antigravityAuthStatus";
const CLOUDCODE_USER_STATE_KEY = "cloudcode.userState";
const OAUTH_SENTINEL_KEY = "oauthTokenInfoSentinelKey";
const AUTH_STATE_SENTINEL_KEY = "authStateWithContextSentinelKey";
const USER_STATUS_SENTINEL_KEY = "userStatusSentinelKey";
const MAX_VSCDB_BACKUPS = 3;

const CRED_TARGET = "gemini:antigravity";
const CRED_USER = "antigravity";
const CRED_MAX_BYTES = 5 * 512; // Windows CRED_MAX_CREDENTIAL_BLOB_SIZE = 2560
const DESKTOP_FALLBACK_FILE = "jetski-standalone-oauth-token";
const FILE_STORAGE_ENV = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";

const fileStorageProbeCache = new Map();
const exeVersionProbeCache = new Map();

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
    const start = pos;
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const tagNum = Number(tag.value);
    const fieldNum = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.nextOffset;
      out.push({ fieldNum, wireType, value: v.value, raw: buf.subarray(start, pos) });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const n = Number(len.value);
      if (n < 0 || pos + n > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + n), raw: buf.subarray(start, pos + n) });
      pos += n;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + 8), raw: buf.subarray(start, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      out.push({ fieldNum, wireType, value: buf.subarray(pos, pos + 4), raw: buf.subarray(start, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

function normalizeConsumerGcpTos(email, isGcpTos = false) {
  const lower = String(email || "").trim().toLowerCase();
  if (lower.endsWith("@gmail.com") || lower.endsWith("@googlemail.com")) return false;
  return Boolean(isGcpTos);
}

/**
 * 编码 OAuthTokenInfo Protobuf：
 *   1: access_token (string)
 *   2: token_type   (string, "Bearer")
 *   3: refresh_token (string)
 *   4: expiry       (Timestamp { 1: seconds, 2: nanos=0 })
 *   5: id_token     (optional string)
 *   6: is_gcp_tos   (optional varint bool)
 */
function encodeOAuthTokenInfo({
  accessToken = "",
  tokenType = "Bearer",
  refreshToken = "",
  expiresAtSec = 0,
  idToken = "",
  isGcpTos = false,
  email = "",
} = {}) {
  const parts = [];
  if (accessToken) parts.push(encodeFieldString(1, accessToken));
  if (tokenType) parts.push(encodeFieldString(2, tokenType));
  if (refreshToken) parts.push(encodeFieldString(3, refreshToken));
  const sec = Math.floor(Number(expiresAtSec) || 0);
  if (sec > 0) {
    const tsMsg = Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, 0)]);
    parts.push(encodeFieldBytes(4, tsMsg));
  }
  if (idToken) parts.push(encodeFieldString(5, String(idToken).trim()));
  if (normalizeConsumerGcpTos(email, isGcpTos)) parts.push(encodeFieldVarint(6, 1));
  return Buffer.concat(parts);
}

function decodeOAuthTokenInfo(buf) {
  const fields = parseProtobufFields(buf);
  const info = { accessToken: "", tokenType: "Bearer", refreshToken: "", expiresAtSec: 0, idToken: "" };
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
    } else if (f.fieldNum === 5 && f.wireType === 2) {
      info.idToken = f.value.toString("utf8");
    }
  }
  return info;
}

function encodeUnifiedTopicEntry(sentinelKey, payloadBuf, { base64Wrap = true } = {}) {
  const valStr = base64Wrap
    ? (Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "")).toString("base64")
    : (Buffer.isBuffer(payloadBuf) ? payloadBuf.toString("utf8") : String(payloadBuf || ""));
  const row = encodeFieldString(1, valStr);
  const entry = Buffer.concat([
    encodeFieldString(1, sentinelKey),
    encodeFieldBytes(2, row),
  ]);
  return encodeFieldBytes(1, entry);
}

function removeUnifiedTopicEntries(topicBuf, keysToRemove) {
  if (!Buffer.isBuffer(topicBuf) || topicBuf.length === 0) return Buffer.alloc(0);
  const dropSet = new Set(keysToRemove || []);
  const kept = [];
  try {
    const fields = parseProtobufFields(topicBuf);
    for (const f of fields) {
      if (f.fieldNum === 1 && f.wireType === 2) {
        const entryFields = parseProtobufFields(f.value);
        const keyField = entryFields.find((ef) => ef.fieldNum === 1 && ef.wireType === 2);
        const keyText = keyField ? keyField.value.toString("utf8") : "";
        if (dropSet.has(keyText)) continue;
      }
      kept.push(f.raw);
    }
    return Buffer.concat(kept);
  } catch {
    return Buffer.alloc(0);
  }
}

/**
 * 编码 Antigravity 1.x `antigravityUnifiedStateSync.oauthToken` 的外层 Base64 Protobuf 信封：
 *   Outer { 1: TopicEntry { 1: "oauthTokenInfoSentinelKey", 2: TopicValue { 1: base64(OAuthTokenInfo) } } }
 */
function encodeUnifiedOAuthTopic(tokenInfo) {
  const oauthBytes = encodeOAuthTokenInfo(tokenInfo);
  const entry = encodeUnifiedTopicEntry(OAUTH_SENTINEL_KEY, oauthBytes, { base64Wrap: true });
  return entry.toString("base64");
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
      idToken: "",
    };
  }
  return null;
}

// ---------------------------------------------------------------- Antigravity 2.0 系统凭据（gemini:antigravity）

function formatExpiryRfc3339Micros(expiresAtSec) {
  const sec = Number(expiresAtSec) > 10_000_000_000
    ? Math.floor(Number(expiresAtSec) / 1000)
    : Math.floor(Number(expiresAtSec) || 0);
  const ms = sec > 0 ? sec * 1000 : Date.now() + 3599 * 1000;
  const iso = new Date(ms).toISOString(); // 2026-12-10T19:32:01.000Z
  return iso.replace(/\.(\d{3})Z$/, ".$1000Z");
}

function buildSystemCredentialPayload({
  email = "",
  accessToken = "",
  refreshToken = "",
  expiresAtSec = 0,
  idToken = "",
  includeIdToken = true,
  maxBytes = CRED_MAX_BYTES,
} = {}) {
  if (!String(refreshToken || "").trim()) {
    throw new Error("缺少 refresh_token，无法构造 Antigravity 系统凭据。");
  }
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanIdToken = includeIdToken ? String(idToken || "").trim() : "";
  const makeObj = (withIdToken) => {
    const obj = {
      token: {
        access_token: String(accessToken || ""),
        token_type: "Bearer",
        refresh_token: String(refreshToken || ""),
        expiry: formatExpiryRfc3339Micros(expiresAtSec),
        expires_in: 3599,
      },
      auth_method: "consumer",
    };
    if (cleanEmail) obj.id_token_email = cleanEmail;
    if (withIdToken && cleanIdToken) obj.id_token = cleanIdToken;
    return obj;
  };

  let serialized = JSON.stringify(makeObj(Boolean(cleanIdToken)));
  if (maxBytes > 0 && Buffer.byteLength(serialized, "utf8") > maxBytes && cleanIdToken) {
    // 超过 Windows CRED_MAX_CREDENTIAL_BLOB_SIZE (2560B) 时省略可选 id_token
    serialized = JSON.stringify(makeObj(false));
  }
  if (maxBytes > 0 && Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new Error(`ANTIGRAVITY_WINDOWS_CREDENTIAL_TOO_LARGE: 凭据大小 ${Buffer.byteLength(serialized, "utf8")}B 超过 Windows 2560B 限制。`);
  }
  return serialized;
}

function parseSystemCredentialPayload(rawSecret) {
  let text = String(rawSecret || "").trim();
  if (!text) return null;
  if (text.startsWith("go-keyring-base64:")) {
    text = Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8").trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const tok = parsed?.token || {};
  const refreshToken = String(tok.refresh_token || "").trim();
  const accessToken = String(tok.access_token || "").trim();
  if (!refreshToken && !accessToken) return null;
  let expiresAtSec = 0;
  if (tok.expiry) {
    const ms = Date.parse(String(tok.expiry));
    if (Number.isFinite(ms) && ms > 0) expiresAtSec = Math.floor(ms / 1000);
  }
  return {
    email: String(parsed?.id_token_email || "").trim().toLowerCase(),
    name: "",
    refreshToken,
    accessToken,
    tokenType: String(tok.token_type || "Bearer"),
    expiresAtSec,
    authMethod: String(parsed?.auth_method || "consumer"),
    idToken: String(parsed?.id_token || ""),
  };
}

function readWindowsCredential(targetName = CRED_TARGET) {
  if (process.platform !== "win32") return null;
  const psScript = `
$target = [Console]::In.ReadToEnd().Trim()
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CdeckWinCredRead {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr credPtr);
  public static string ReadB64(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "NOT_FOUND";
      throw new Exception("CredRead failed win32=" + err);
    }
    try {
      var c = Marshal.PtrToStructure<CREDENTIAL>(p);
      byte[] raw = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(c.CredentialBlob, raw, 0, (int)c.CredentialBlobSize);
      }
      return "OK:" + Convert.ToBase64String(raw);
    } finally { CredFree(p); }
  }
}
"@
[Console]::Out.Write([CdeckWinCredRead]::ReadB64($target))
`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { encoding: "utf8", input: String(targetName || ""), windowsHide: true, timeout: 8000 },
  ).trim();
  if (!out || out === "NOT_FOUND") return null;
  if (out.startsWith("OK:")) {
    return Buffer.from(out.slice(3), "base64").toString("utf8");
  }
  throw new Error(`读取 Windows 凭据管理器失败：${out.slice(0, 180)}`);
}

function writeWindowsCredential(payloadJson, targetName = CRED_TARGET, userName = CRED_USER) {
  if (process.platform !== "win32") {
    throw new Error("当前仅支持在 Windows 上写入 Windows Credential Manager。");
  }
  const rawBytes = Buffer.from(String(payloadJson || ""), "utf8");
  if (rawBytes.length === 0) throw new Error("凭据内容为空。");
  if (rawBytes.length > CRED_MAX_BYTES) {
    throw new Error(`ANTIGRAVITY_WINDOWS_CREDENTIAL_TOO_LARGE: ${rawBytes.length}B > ${CRED_MAX_BYTES}B`);
  }
  const stdinEnvelope = JSON.stringify({
    target: String(targetName || CRED_TARGET),
    user: String(userName || CRED_USER),
    secretB64: rawBytes.toString("base64"),
  });
  const psScript = `
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CdeckWinCredWrite {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL cred, uint flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr credPtr);
  public static string WriteAndVerify(string target, string user, string secretB64) {
    byte[] bytes = Convert.FromBase64String(secretB64);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Flags = 0,
        Type = 1,
        TargetName = target,
        Comment = null,
        LastWritten = new System.Runtime.InteropServices.ComTypes.FILETIME { dwLowDateTime = 0, dwHighDateTime = 0 },
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2,
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = user
      };
      if (!CredWrite(ref cred, 0)) {
        int err = Marshal.GetLastWin32Error();
        if (err == 8) throw new Exception("ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY");
        throw new Exception("CredWrite failed win32=" + err);
      }
    } finally {
      Marshal.FreeHGlobal(blob);
    }
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) {
      throw new Exception("CredRead verify failed win32=" + Marshal.GetLastWin32Error());
    }
    try {
      var read = Marshal.PtrToStructure<CREDENTIAL>(p);
      byte[] back = new byte[read.CredentialBlobSize];
      if (read.CredentialBlobSize > 0 && read.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(read.CredentialBlob, back, 0, (int)read.CredentialBlobSize);
      }
      if (Convert.ToBase64String(back) != secretB64) {
        throw new Exception("CredWrite readback mismatch");
      }
      return "OK:" + back.Length;
    } finally { CredFree(p); }
  }
}
"@
[Console]::Out.Write([CdeckWinCredWrite]::WriteAndVerify($req.target, $req.user, $req.secretB64))
`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { encoding: "utf8", input: stdinEnvelope, windowsHide: true, timeout: 10000 },
  ).trim();
  if (!out.startsWith("OK:")) {
    throw new Error(`写入 Windows 凭据管理器失败：${out.slice(0, 180)}`);
  }
  return { bytes: Number(out.slice(3)) || rawBytes.length, target: targetName };
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * 同步写入文件级回退凭据（Cockpit Tools & Antigravity-Manager 对齐）：
 *  1. ~/.gemini/jetski-standalone-oauth-token（始终写入）
 *  2. ~/.gemini/antigravity/antigravity-oauth-token（目录存在时同步）
 *  3. ~/.gemini/antigravity-cli/antigravity-oauth-token（目录存在时同步）
 */
function syncFallbackCredentialFiles({ homeDir = os.homedir(), payloadJson, syncCliIfExists = true, syncHubIfExists = true } = {}) {
  const written = [];
  if (!homeDir || !payloadJson) return written;
  const geminiDir = path.join(homeDir, ".gemini");
  const fallbackPath = path.join(geminiDir, DESKTOP_FALLBACK_FILE);
  writeFileAtomic(fallbackPath, payloadJson);
  written.push(fallbackPath);

  if (syncHubIfExists) {
    const hubDir = path.join(geminiDir, "antigravity");
    try {
      if (fs.existsSync(hubDir) && fs.statSync(hubDir).isDirectory()) {
        const p = path.join(hubDir, "antigravity-oauth-token");
        writeFileAtomic(p, payloadJson);
        written.push(p);
      }
    } catch { /* non-fatal */ }
  }

  if (syncCliIfExists) {
    const cliDir = path.join(geminiDir, "antigravity-cli");
    try {
      if (fs.existsSync(cliDir) && fs.statSync(cliDir).isDirectory()) {
        const p = path.join(cliDir, "antigravity-oauth-token");
        writeFileAtomic(p, payloadJson);
        written.push(p);
      }
    } catch { /* non-fatal */ }
  }
  return written;
}

/**
 * 同步 %APPDATA%\Antigravity\app_storage.json 中的 onboarding / 条款记录，
 * 消除切号后弹出 Terms of Service / Onboarding 确认卡。
 */
function syncAppStorageOnboarding({ appDataDir = process.env.APPDATA || "", email = "", isGcpTos = false } = {}) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!appDataDir || !cleanEmail) return [];
  const tosStr = normalizeConsumerGcpTos(cleanEmail, isGcpTos) ? "true" : "false";
  const updated = [];
  const candidates = [
    path.join(appDataDir, "Antigravity", "app_storage.json"),
    path.join(appDataDir, "Antigravity IDE", "app_storage.json"),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      raw["agy.onboarding.lastLoginUsername"] = cleanEmail;
      raw["agy.onboarding.lastLoginIsGcpTos"] = tosStr;
      raw["jetski.onboarding.lastLoginUsername"] = cleanEmail;
      raw["jetski.onboarding.lastLoginIsGcpTos"] = tosStr;
      raw["ide-install-wizard-shown"] = "true";
      writeFileAtomic(file, JSON.stringify(raw, null, 2));
      updated.push(file);
    } catch { /* non-fatal */ }
  }
  return updated;
}

function readEmailFromAppStorage(appDataDir = process.env.APPDATA || "") {
  if (!appDataDir) return "";
  for (const folder of ["Antigravity", "Antigravity IDE"]) {
    const file = path.join(appDataDir, folder, "app_storage.json");
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const mail = String(raw?.["agy.onboarding.lastLoginUsername"] || raw?.["jetski.onboarding.lastLoginUsername"] || "").trim().toLowerCase();
      if (mail) return mail;
    } catch { /* ignore */ }
  }
  return "";
}

// ---------------------------------------------------------------- 环境探测与 1.x SQLite 读写

function defaultAntigravityExeCandidates(customExePath = "") {
  const localAppData = process.env.LOCALAPPDATA || "";
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";
  const progFiles86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    String(customExePath || "").trim(),
    localAppData ? path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe") : "",
    localAppData ? path.join(localAppData, "Programs", "Antigravity IDE", "Antigravity IDE.exe") : "",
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

function readExeVersionWin(exePath) {
  if (process.platform !== "win32" || !exePath || !fs.existsSync(exePath)) return "";
  try {
    const stat = fs.statSync(exePath);
    const cacheKey = `${exePath}|${stat.size}|${stat.mtimeMs}`;
    if (exeVersionProbeCache.has(cacheKey)) return exeVersionProbeCache.get(cacheKey);
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$p = [Console]::In.ReadToEnd().Trim(); if ($p) { (Get-Item -LiteralPath $p).VersionInfo.ProductVersion }",
      ],
      { encoding: "utf8", input: String(exePath), windowsHide: true, timeout: 4000 },
    ).trim();
    exeVersionProbeCache.set(cacheKey, out);
    return out;
  } catch {
    return "";
  }
}

function isVersionAtLeast(verStr, majorMin = 2) {
  const m = String(verStr || "").trim().match(/^(\d+)/);
  if (!m) return false;
  return Number(m[1]) >= majorMin;
}

function supportsIsolatedFileStorage(exePath) {
  if (!exePath) return false;
  const server = path.join(path.dirname(exePath), "resources", "bin", "language_server.exe");
  try {
    if (!fs.existsSync(server)) return false;
    const stat = fs.statSync(server);
    const cacheKey = `${server}|${stat.size}|${stat.mtimeMs}`;
    if (fileStorageProbeCache.has(cacheKey)) return fileStorageProbeCache.get(cacheKey);
    const marker = Buffer.from(FILE_STORAGE_ENV, "ascii");
    const fd = fs.openSync(server, "r");
    const chunkSize = 1024 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize + marker.length);
    let found = false;
    let carry = 0;
    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, buf, carry, chunkSize, null)) > 0) {
        const slice = buf.subarray(0, carry + bytesRead);
        if (slice.indexOf(marker) !== -1) {
          found = true;
          break;
        }
        carry = Math.min(marker.length - 1, slice.length);
        if (carry > 0) slice.copy(buf, 0, slice.length - carry);
      }
    } finally {
      fs.closeSync(fd);
    }
    fileStorageProbeCache.set(cacheKey, found);
    return found;
  } catch {
    return false;
  }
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
    const cloudCodeRaw = getVal(CLOUDCODE_USER_STATE_KEY);
    let email = "";
    let name = "";
    if (statusRaw) {
      try {
        const parsed = JSON.parse(statusRaw);
        email = String(parsed?.email || parsed?.user?.email || "").trim().toLowerCase();
        name = String(parsed?.name || parsed?.user?.name || "").trim();
      } catch { /* ignore */ }
    }
    if (!email && cloudCodeRaw) {
      try {
        const parsed = JSON.parse(cloudCodeRaw);
        email = String(parsed?.user?.email || "").trim().toLowerCase();
      } catch { /* ignore */ }
    }
    if (!email) {
      email = String(getVal("agy.onboarding.lastLoginUsername") || "").trim().toLowerCase();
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

function writeOAuthToVscdb(vscdbPath, {
  email,
  name = "",
  accessToken,
  refreshToken,
  expiresAtSec = 0,
  projectId = "",
  idToken = "",
  isGcpTos = false,
}) {
  fs.mkdirSync(path.dirname(vscdbPath), { recursive: true });
  const backupPath = fs.existsSync(vscdbPath) ? backupVscdb(vscdbPath) : "";
  const cleanEmail = String(email || "").trim().toLowerCase();
  const effectiveGcpTos = normalizeConsumerGcpTos(cleanEmail, isGcpTos);
  const effectiveSec = Number(expiresAtSec) > 10_000_000_000
    ? Math.floor(Number(expiresAtSec) / 1000)
    : (Math.floor(Number(expiresAtSec) || 0) || Math.floor(Date.now() / 1000) + 3500);
  const expiryMs = effectiveSec * 1000;

  const db = new DatabaseSync(vscdbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");

    // 读取已有 topic 保留其它无关 sentinel key
    let existingBuf = Buffer.alloc(0);
    try {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(OAUTH_TOPIC_KEY);
      if (row && row.value) {
        const s = Buffer.isBuffer(row.value) ? row.value.toString("utf8") : String(row.value);
        existingBuf = Buffer.from(s.trim(), "base64");
      }
    } catch { /* fresh topic */ }

    const cleanedTopic = removeUnifiedTopicEntries(existingBuf, [OAUTH_SENTINEL_KEY, AUTH_STATE_SENTINEL_KEY]);
    const authStateJson = JSON.stringify({
      state: "signedIn",
      context: {
        project: String(projectId || "").trim() || "aicode-consumers",
        showProjectError: false,
        errorMessage: "",
        ineligibleMessage: "",
      },
      token: {
        accessToken: String(accessToken || ""),
        refreshToken: String(refreshToken || ""),
        expiry: expiryMs,
      },
    });
    const authStateEntry = encodeUnifiedTopicEntry(AUTH_STATE_SENTINEL_KEY, authStateJson, { base64Wrap: false });
    const oauthBytes = encodeOAuthTokenInfo({
      accessToken,
      tokenType: "Bearer",
      refreshToken,
      expiresAtSec: effectiveSec,
      idToken,
      isGcpTos: effectiveGcpTos,
      email: cleanEmail,
    });
    const oauthEntry = encodeUnifiedTopicEntry(OAUTH_SENTINEL_KEY, oauthBytes, { base64Wrap: true });
    const encodedTopic = Buffer.concat([cleanedTopic, authStateEntry, oauthEntry]).toString("base64");

    const userStatusPayload = Buffer.concat([encodeFieldString(3, cleanEmail), encodeFieldString(7, cleanEmail)]);
    const encodedUserStatus = encodeUnifiedTopicEntry(USER_STATUS_SENTINEL_KEY, userStatusPayload, { base64Wrap: true }).toString("base64");

    const authStatusJson = JSON.stringify({
      email: cleanEmail,
      name: String(name || "").trim(),
      authenticated: true,
      updatedAt: new Date().toISOString(),
    });
    const cloudCodeJson = JSON.stringify({
      state: "signedIn",
      context: {
        project: String(projectId || "").trim(),
        showProjectError: false,
        errorMessage: "",
      },
      user: {
        email: cleanEmail,
        name: String(name || "").trim() || cleanEmail,
      },
    });
    const tosStr = effectiveGcpTos ? "true" : "false";

    const upsert = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");
    const del = db.prepare("DELETE FROM ItemTable WHERE key = ?");
    db.exec("BEGIN IMMEDIATE");
    upsert.run(OAUTH_TOPIC_KEY, encodedTopic);
    upsert.run(AUTH_STATUS_KEY, authStatusJson);
    if (cleanEmail) {
      upsert.run(USER_STATUS_TOPIC_KEY, encodedUserStatus);
      upsert.run(CLOUDCODE_USER_STATE_KEY, cloudCodeJson);
      upsert.run("agy.onboarding.lastLoginUsername", cleanEmail);
      upsert.run("jetski.onboarding.lastLoginUsername", cleanEmail);
    }
    upsert.run("agy.onboarding.lastLoginIsGcpTos", tosStr);
    upsert.run("jetski.onboarding.lastLoginIsGcpTos", tosStr);
    upsert.run("antigravityOnboarding", "true");
    del.run("jetskiStateSync.agentManagerInitState");
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
  return { backupPath, vscdbPath };
}

// ---------------------------------------------------------------- 进程探测、热切与启动

function listAntigravityPidsWin() {
  if (process.platform !== "win32") return [];
  const pids = [];
  const targets = new Set(["antigravity.exe", "antigravity ide.exe"]);
  try {
    const out = execFileSync(
      "tasklist.exe",
      ["/FO", "CSV", "/NH"],
      { encoding: "utf8", windowsHide: true, timeout: 4000 },
    );
    for (const line of String(out || "").split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (m && targets.has(m[1].toLowerCase())) {
        const pid = Number(m[2]);
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
  } catch { /* ignore */ }
  return pids;
}

function listLanguageServerPidsWin() {
  if (process.platform !== "win32") return [];
  try {
    const ps = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$procs = Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%.exe'\" -ErrorAction SilentlyContinue",
      "foreach ($p in $procs) {",
      "  if (($p.ExecutablePath -match 'Antigravity') -or ($p.CommandLine -match 'antigravity')) {",
      "    [Console]::Out.WriteLine($p.ProcessId)",
      "  }",
      "}",
    ].join("\n");
    const b64 = Buffer.from(ps, "utf16le").toString("base64");
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", b64],
      { encoding: "utf8", windowsHide: true, timeout: 6000 },
    ).trim();
    if (!out) return [];
    return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function killLanguageServerPidsWin(pids) {
  if (process.platform !== "win32" || !Array.isArray(pids) || pids.length === 0) return [];
  const killed = [];
  for (const pid of pids) {
    try {
      execFileSync("taskkill.exe", ["/PID", String(pid), "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 4000,
      });
      killed.push(pid);
    } catch { /* already exited */ }
  }
  return killed;
}

function killAntigravityWin() {
  if (process.platform !== "win32") return;
  for (const image of ["Antigravity.exe", "Antigravity IDE.exe"]) {
    try {
      execFileSync("taskkill.exe", ["/IM", image, "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
    } catch { /* already stopped */ }
  }
}

function defaultSpawnAntigravity(exePath, args = [], { envOverrides = null, envRemove = [] } = {}) {
  const env = { ...process.env };
  for (const k of envRemove || []) delete env[k];
  if (envOverrides && typeof envOverrides === "object") {
    Object.assign(env, envOverrides);
  }
  const child = spawn(exePath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    env,
  });
  child.unref();
  return { pid: child.pid || 0 };
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* short wait */ }
}

// ---------------------------------------------------------------- 主控制器

function createAntigravitySwitcher({
  dataDirectory,
  getCustomExePath = () => "",
  vscdbPathOverride = "",
  homeDirOverride = "",
  appDataDirOverride = "",
  exeVersionOverride = null,
  fileStorageSupportedOverride = null,
  defaultChromeManager = null,
  readSystemCredential = null,
  writeSystemCredential = null,
  listPids = null,
  listLanguageServerPids = null,
  killLanguageServerPids = null,
  killApp = null,
  launchExe = null,
} = {}) {
  const stateFile = path.join(dataDirectory, STATE_FILE);
  const getHomeDir = () => String(homeDirOverride || os.homedir() || "").trim();
  const getAppDataDir = () => String(appDataDirOverride || process.env.APPDATA || "").trim();

  const findPids = typeof listPids === "function" ? listPids : listAntigravityPidsWin;
  const findLsPids = typeof listLanguageServerPids === "function" ? listLanguageServerPids : listLanguageServerPidsWin;
  const doKillLs = typeof killLanguageServerPids === "function" ? killLanguageServerPids : killLanguageServerPidsWin;
  const doKill = typeof killApp === "function" ? killApp : killAntigravityWin;
  const doLaunch = typeof launchExe === "function" ? launchExe : defaultSpawnAntigravity;
  const doReadSysCred = typeof readSystemCredential === "function" ? readSystemCredential : () => readWindowsCredential(CRED_TARGET);
  const doWriteSysCred = typeof writeSystemCredential === "function" ? writeSystemCredential : (payload) => writeWindowsCredential(payload, CRED_TARGET, CRED_USER);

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
    writeFileAtomic(stateFile, JSON.stringify(obj, null, 2) + "\n");
  }

  function readLiveSystemAuth() {
    try {
      const raw = doReadSysCred();
      if (raw) {
        const parsed = parseSystemCredentialPayload(raw);
        if (parsed) return { ...parsed, source: "system_credential" };
      }
    } catch { /* try fallback file */ }

    const home = getHomeDir();
    if (home) {
      for (const rel of [
        path.join(".gemini", DESKTOP_FALLBACK_FILE),
        path.join(".gemini", "antigravity", "antigravity-oauth-token"),
        path.join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
      ]) {
        const p = path.join(home, rel);
        try {
          if (!fs.existsSync(p)) continue;
          const parsed = parseSystemCredentialPayload(fs.readFileSync(p, "utf8"));
          if (parsed) return { ...parsed, source: "fallback_file" };
        } catch { /* ignore */ }
      }
    }
    return null;
  }

  function detectEnvironment() {
    const exePath = findExistingFile(defaultAntigravityExeCandidates(getCustomExePath()));
    const vscdbPath = findExistingFile(defaultVscdbCandidates(vscdbPathOverride));
    const exeVersion = exeVersionOverride !== null
      ? String(exeVersionOverride || "")
      : (exePath ? readExeVersionWin(exePath) : "");

    const sysAuth = readLiveSystemAuth();
    const vscdbAuth = vscdbPath ? readAuthFromVscdb(vscdbPath) : null;
    const is2x = isVersionAtLeast(exeVersion, 2) || (!vscdbPath && (Boolean(exePath) || Boolean(sysAuth)));

    let mode = "not_installed";
    if (is2x) mode = "system_credential_2x";
    else if (vscdbPath) mode = "vscdb_1x";
    else if (exePath) mode = "system_credential_2x";

    const appStorageEmail = readEmailFromAppStorage(getAppDataDir());
    const saved = readLastState();
    const liveEmail = (mode === "system_credential_2x"
      ? (sysAuth?.email || appStorageEmail || vscdbAuth?.email)
      : (vscdbAuth?.email || sysAuth?.email || appStorageEmail)) || "";
    const activeEmail = liveEmail || saved?.activeEmail || "";
    const activeAccountId = (liveEmail && saved?.activeEmail && liveEmail.toLowerCase() !== saved.activeEmail.toLowerCase())
      ? ""
      : (saved?.activeAccountId || "");

    const runningPids = findPids();
    const running = runningPids.length > 0;
    const lsPids = running ? findLsPids() : [];
    const fileStorageSupported = fileStorageSupportedOverride !== null
      ? Boolean(fileStorageSupportedOverride)
      : supportsIsolatedFileStorage(exePath);

    return {
      mode,
      exePath,
      exeVersion,
      vscdbPath,
      installed: Boolean(exePath || vscdbPath || sysAuth),
      supportsDirectSwitch: Boolean(mode === "system_credential_2x" || vscdbPath),
      supportsSystemCredential: mode === "system_credential_2x",
      supportsHotSwitch: Boolean(running && lsPids.length > 0),
      supportsMultiInstance: Boolean(exePath && (vscdbPath || fileStorageSupported)),
      supportsDefaultChromeSwitch: Boolean(defaultChromeManager?.getStatus()?.available),
      running,
      languageServerCount: lsPids.length,
      activeEmail,
      activeAccountId,
      credentialSource: sysAuth?.source || (vscdbAuth ? "vscdb" : ""),
      lastSwitchedAt: saved?.switchedAt || "",
      lastStrategy: saved?.strategy || "",
    };
  }

  function readCurrentAuth() {
    const env = detectEnvironment();
    const sysAuth = readLiveSystemAuth();
    if (env.mode === "system_credential_2x" && sysAuth?.refreshToken) {
      return {
        ...sysAuth,
        email: sysAuth.email || readEmailFromAppStorage(getAppDataDir()),
      };
    }
    if (env.vscdbPath) {
      const auth = readAuthFromVscdb(env.vscdbPath);
      if (auth?.refreshToken) return auth;
    }
    if (sysAuth?.refreshToken) {
      return {
        ...sysAuth,
        email: sysAuth.email || readEmailFromAppStorage(getAppDataDir()),
      };
    }
    throw new Error("未在 Windows 凭据管理器（gemini:antigravity）或 state.vscdb 中读取到有效的 refresh_token。");
  }

  function applyUnifiedCredentials(env, {
    account,
    accessToken,
    refreshToken,
    expiresAtSec,
    idToken,
    projectId,
    isGcpTos,
    dualWriteVscdb = true,
  }) {
    let backupPath = "";
    let systemCredWritten = false;
    let fallbackFiles = [];
    let appStorageUpdated = [];

    if (env.mode === "system_credential_2x") {
      const payloadJson = buildSystemCredentialPayload({
        email: account.email,
        accessToken,
        refreshToken,
        expiresAtSec,
        idToken,
      });
      doWriteSysCred(payloadJson);
      systemCredWritten = true;
      fallbackFiles = syncFallbackCredentialFiles({
        homeDir: getHomeDir(),
        payloadJson,
      });
      appStorageUpdated = syncAppStorageOnboarding({
        appDataDir: getAppDataDir(),
        email: account.email,
        isGcpTos,
      });
      if (dualWriteVscdb && env.vscdbPath) {
        try {
          const wRes = writeOAuthToVscdb(env.vscdbPath, {
            email: account.email,
            name: account.name || "",
            accessToken,
            refreshToken,
            expiresAtSec,
            projectId,
            idToken,
            isGcpTos,
          });
          backupPath = wRes.backupPath;
        } catch { /* non-fatal secondary sync */ }
      }
    } else if (env.vscdbPath) {
      const wRes = writeOAuthToVscdb(env.vscdbPath, {
        email: account.email,
        name: account.name || "",
        accessToken,
        refreshToken,
        expiresAtSec,
        projectId,
        idToken,
        isGcpTos,
      });
      backupPath = wRes.backupPath;
      appStorageUpdated = syncAppStorageOnboarding({
        appDataDir: getAppDataDir(),
        email: account.email,
        isGcpTos,
      });
      // 同时写回退文件与系统凭据（best-effort 兼容混合安装）
      try {
        const payloadJson = buildSystemCredentialPayload({
          email: account.email,
          accessToken,
          refreshToken,
          expiresAtSec,
          idToken,
        });
        fallbackFiles = syncFallbackCredentialFiles({ homeDir: getHomeDir(), payloadJson });
      } catch { /* non-fatal */ }
    } else {
      throw new Error("未检测到本机 Antigravity 2.0 凭据环境或 1.x state.vscdb，请确认已安装 Antigravity。");
    }

    return { backupPath, systemCredWritten, fallbackFiles, appStorageUpdated };
  }

  /**
   * 执行切号（支持：无感热切 / 仅切换不启动 / 完整重启切号 / 2.0 & 1.x 独立多开）。
   */
  function switchAndLaunch({
    account,
    accessToken = "",
    refreshToken = "",
    expiresAtSec = 0,
    idToken = "",
    projectId = "",
    isGcpTos = false,
    sourceProfileDir = "",
    strategy = "auto",
    forceClose = true,
    launch = true,
  } = {}) {
    if (!account?.id || !account?.email) {
      throw new Error("缺少目标账号信息。");
    }
    const env = detectEnvironment();

    let effectiveStrategy = String(strategy || "auto");
    if (effectiveStrategy === "auto") {
      if (env.supportsDirectSwitch && refreshToken) {
        if (!launch) {
          effectiveStrategy = env.mode === "system_credential_2x" ? "system_credential" : "vscdb_inject";
        } else if (env.running && env.languageServerCount > 0) {
          effectiveStrategy = "hot_switch";
        } else {
          effectiveStrategy = env.mode === "system_credential_2x" ? "system_credential" : "vscdb_inject";
        }
      } else {
        effectiveStrategy = "default_chrome_launch";
      }
    }

    let backupPath = "";
    let launchedPid = 0;
    let instanceDir = "";
    let defaultChromeResult = null;
    let hotSwitched = false;
    let killedLanguageServerPids = [];
    let fallbackFiles = [];
    let appStorageUpdated = [];

    if (effectiveStrategy === "hot_switch") {
      if (!refreshToken) {
        throw new Error(`账号 ${account.email} 尚未保存 RT，无法执行无感热切，请先授权或导入 RT。`);
      }
      const w1 = applyUnifiedCredentials(env, {
        account, accessToken, refreshToken, expiresAtSec, idToken, projectId, isGcpTos,
      });
      backupPath = w1.backupPath;
      fallbackFiles = w1.fallbackFiles;
      appStorageUpdated = w1.appStorageUpdated;

      const lsPids = findLsPids();
      if (env.running && lsPids.length > 0) {
        killedLanguageServerPids = doKillLs(lsPids);
        hotSwitched = killedLanguageServerPids.length > 0;
        // 杀完语言服务子进程后补写一次，防止关闭瞬间旧子进程把旧 token 回写进 Keyring
        try {
          applyUnifiedCredentials(env, {
            account, accessToken, refreshToken, expiresAtSec, idToken, projectId, isGcpTos,
          });
        } catch { /* first write already verified */ }
      } else if (launch && env.exePath) {
        if (env.running && forceClose) {
          doKill();
          const deadline = Date.now() + 4000;
          while (Date.now() < deadline && findPids().length > 0) sleepSync(200);
        }
        launchedPid = doLaunch(env.exePath, [])?.pid || 0;
      }
    } else if (effectiveStrategy === "system_credential" || effectiveStrategy === "vscdb_inject" || effectiveStrategy === "full_restart") {
      if (!refreshToken) {
        throw new Error(`账号 ${account.email} 尚未保存 RT，请先授权或导入 RT。`);
      }
      if (effectiveStrategy === "vscdb_inject" && !env.vscdbPath) {
        throw new Error("本机未找到 Antigravity 1.x state.vscdb，请改用「智能推荐 / 无感热切」。");
      }
      const shouldStopFirst = effectiveStrategy === "full_restart"
        || (effectiveStrategy === "vscdb_inject" && findPids().length > 0)
        || (launch && findPids().length > 0);
      if (shouldStopFirst && findPids().length > 0) {
        if (!forceClose) {
          const err = new Error("Antigravity 正在运行，需先关闭以避免覆盖切号写入（或改用「无感热切」）。");
          err.code = "ANTIGRAVITY_RUNNING";
          throw err;
        }
        doKill();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && findPids().length > 0) sleepSync(200);
      }

      const wRes = applyUnifiedCredentials(env, {
        account, accessToken, refreshToken, expiresAtSec, idToken, projectId, isGcpTos,
      });
      backupPath = wRes.backupPath;
      fallbackFiles = wRes.fallbackFiles;
      appStorageUpdated = wRes.appStorageUpdated;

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
      if (env.mode === "system_credential_2x") {
        const instHome = path.join(instanceDir, "home");
        const instProfile = path.join(instanceDir, "profile");
        const instGemini = path.join(instHome, ".gemini");
        fs.mkdirSync(instGemini, { recursive: true });
        fs.mkdirSync(instProfile, { recursive: true });
        const payloadJson = buildSystemCredentialPayload({
          email: account.email,
          accessToken,
          refreshToken,
          expiresAtSec,
          idToken,
        });
        const tokFile = path.join(instGemini, DESKTOP_FALLBACK_FILE);
        writeFileAtomic(tokFile, payloadJson);
        fallbackFiles = [tokFile];
        // 预先同步该实例 profile 内的 app_storage.json
        const instAppStorage = path.join(instProfile, "app_storage.json");
        if (!fs.existsSync(instAppStorage)) {
          writeFileAtomic(instAppStorage, JSON.stringify({
            "agy.onboarding.lastLoginUsername": String(account.email || "").trim().toLowerCase(),
            "agy.onboarding.lastLoginIsGcpTos": normalizeConsumerGcpTos(account.email, isGcpTos) ? "true" : "false",
            "ide-install-wizard-shown": "true",
          }, null, 2));
        }
        if (launch) {
          launchedPid = doLaunch(env.exePath, [`--user-data-dir=${instProfile}`], {
            envOverrides: {
              USERPROFILE: instHome,
              [FILE_STORAGE_ENV]: "1",
            },
            envRemove: ["ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_APP_DATA_DIR", "JETSKI_OAUTH_TOKEN"],
          })?.pid || 0;
        }
      } else {
        const instVscdb = path.join(instanceDir, "User", "globalStorage", "state.vscdb");
        writeOAuthToVscdb(instVscdb, {
          email: account.email,
          name: account.name || "",
          accessToken,
          refreshToken,
          expiresAtSec,
          projectId,
          idToken,
          isGcpTos,
        });
        if (launch) {
          launchedPid = doLaunch(env.exePath, [`--user-data-dir=${instanceDir}`])?.pid || 0;
        }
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
      hotSwitched,
      killedLanguageServerPids,
      fallbackFiles,
      appStorageUpdated,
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
  buildSystemCredentialPayload,
  parseSystemCredentialPayload,
  readWindowsCredential,
  writeWindowsCredential,
  syncFallbackCredentialFiles,
  syncAppStorageOnboarding,
  readAuthFromVscdb,
  writeOAuthToVscdb,
  OAUTH_TOPIC_KEY,
  USER_STATUS_TOPIC_KEY,
  AUTH_STATUS_KEY,
  OAUTH_SENTINEL_KEY,
  AUTH_STATE_SENTINEL_KEY,
  CRED_TARGET,
  CRED_MAX_BYTES,
  DESKTOP_FALLBACK_FILE,
  FILE_STORAGE_ENV,
};
