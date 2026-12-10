"use strict";

/**
 * RT（Google OAuth 刷新令牌）凭据库 + Antigravity 额度查询 + CLIProxyAPI (CPA) 导出。
 *
 * 落盘位置：<数据目录>/credentials/rt-vault.json
 * 每条记录整条加密（Windows 上由 Electron safeStorage 走 DPAPI），
 * 密钥绑定当前 Windows 用户；换用户或换机器后无法解密，需要先导出备份再导入。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
const QUOTA_HOSTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];
const QUOTA_PATH = "/v1internal:retrieveUserQuotaSummary";
const LOAD_CODE_ASSIST_PATH = "/v1internal:loadCodeAssist";
const FETCH_MODELS_PATH = "/v1internal:fetchAvailableModels";
const GENERATE_CONTENT_PATH = "/v1internal:generateContent";
const VAULT_VERSION = 1;
const VAULT_FILE = path.join("credentials", "rt-vault.json");
const NETWORK_TIMEOUT_MS = 25000;
const ANTIGRAVITY_VERSION = process.env.ANTIGRAVITY_CLIENT_VERSION || "2.37.0";
const ANTIGRAVITY_CL = process.env.ANTIGRAVITY_CLIENT_CL || "1033035865";
const ANTIGRAVITY_UA = `antigravity/hub/${ANTIGRAVITY_VERSION} (aidev_client; os_type=windows; arch=amd64; cl=${ANTIGRAVITY_CL})`;
const FALLBACK_PING_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-3-flash",
  "gemini-2.5-pro",
];

const DEFAULT_SCOPE = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "openid",
].join(" ");

/**
 * 已知的签发方客户端。refresh_token 与签发它的 client 绑定，
 * 用别的 client 去刷新会得到 unauthorized_client。
 *
 * 开源版不内置硬编码 client_id / client_secret：
 * 运行时优先读取本地 DPAPI 加密界面配置（<数据目录>/credentials/oauth-client.json），
 * 其次读取环境变量 CAW_OAUTH_CLIENT_ID / CAW_OAUTH_CLIENT_SECRET（兼容 OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET）。
 */
const OAUTH_CLIENT_FILE = path.join("credentials", "oauth-client.json");
let runtimeDefaultClient = { clientId: "", clientSecret: "" };

function readEnvDefaultClient() {
  const clientId = String(process.env.CAW_OAUTH_CLIENT_ID || process.env.OAUTH_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.CAW_OAUTH_CLIENT_SECRET || process.env.OAUTH_CLIENT_SECRET || "").trim();
  return { clientId, clientSecret };
}

function setDefaultClientCredentials({ clientId = "", clientSecret = "" } = {}) {
  runtimeDefaultClient = {
    clientId: String(clientId || "").trim(),
    clientSecret: String(clientSecret || "").trim(),
  };
  return getDefaultClientSummary();
}

function resolveDefaultClientCredentials() {
  const uiId = runtimeDefaultClient.clientId;
  const uiSec = runtimeDefaultClient.clientSecret;
  const env = readEnvDefaultClient();
  const clientId = uiId || env.clientId;
  const clientSecret = uiSec || env.clientSecret;
  let source = "none";
  if (uiId && uiSec) source = "ui";
  else if (env.clientId && env.clientSecret) source = "env";
  else if (uiId || uiSec || env.clientId || env.clientSecret) source = "partial";
  return { clientId, clientSecret, source, hasUi: Boolean(uiId || uiSec), hasEnv: Boolean(env.clientId || env.clientSecret) };
}

function getDefaultClientSummary() {
  const cur = resolveDefaultClientCredentials();
  return {
    configured: Boolean(cur.clientId && cur.clientSecret),
    source: cur.source,
    clientId: cur.clientId,
    hasClientSecret: Boolean(cur.clientSecret),
    maskedClientSecret: cur.clientSecret ? maskToken(cur.clientSecret) : "",
    hasUiConfig: cur.hasUi,
    hasEnvConfig: cur.hasEnv,
  };
}

const KNOWN_CLIENTS = [
  {
    label: "antigravity",
    title: "Antigravity 客户端",
    get clientId() {
      return resolveDefaultClientCredentials().clientId;
    },
    get clientSecret() {
      return resolveDefaultClientCredentials().clientSecret;
    },
  },
];

const CLIENT_TITLES = {
  antigravity: "Antigravity 客户端",
  gemini: "Gemini CLI",
  custom: "自定义客户端",
};

function clientByLabel(label) {
  const item = KNOWN_CLIENTS.find((client) => client.label === label);
  if (!item) return null;
  return {
    label: item.label,
    title: item.title,
    clientId: item.clientId,
    clientSecret: item.clientSecret,
  };
}

function clientTitle(record) {
  if (!record) return "";
  if (record.clientLabel && CLIENT_TITLES[record.clientLabel]) {
    return CLIENT_TITLES[record.clientLabel];
  }
  const known = KNOWN_CLIENTS.find((client) => client.clientId && client.clientId === record.clientId);
  if (known) return known.title;
  return record.clientId ? "自定义客户端" : "未记录签发方";
}

/**
 * 本地 DPAPI 加密 OAuth 客户端凭据库（<数据目录>/credentials/oauth-client.json）。
 */
function createOAuthClientStore({ directory, cipher = null }) {
  const file = path.join(directory, OAUTH_CLIENT_FILE);
  const encryptionOn = () => Boolean(cipher && cipher.available && cipher.encrypt && cipher.decrypt);

  function read() {
    if (!fs.existsSync(file)) return { clientId: "", clientSecret: "", updatedAt: "" };
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw || typeof raw !== "object") return { clientId: "", clientSecret: "", updatedAt: "" };
      if (raw.format === "dpapi" && raw.data) {
        if (!encryptionOn()) return { clientId: "", clientSecret: "", updatedAt: "" };
        const parsed = JSON.parse(cipher.decrypt(raw.data));
        return {
          clientId: String(parsed?.clientId || "").trim(),
          clientSecret: String(parsed?.clientSecret || "").trim(),
          updatedAt: String(parsed?.updatedAt || ""),
        };
      }
      return {
        clientId: String(raw.clientId || "").trim(),
        clientSecret: String(raw.clientSecret || "").trim(),
        updatedAt: String(raw.updatedAt || ""),
      };
    } catch {
      return { clientId: "", clientSecret: "", updatedAt: "" };
    }
  }

  function save({ clientId, clientSecret, keepExistingSecret = false } = {}) {
    const prev = read();
    const nextId = String(clientId ?? "").trim();
    const nextSec = keepExistingSecret && !String(clientSecret || "").trim()
      ? prev.clientSecret
      : String(clientSecret ?? "").trim();
    const payload = {
      clientId: nextId,
      clientSecret: nextSec,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const serialized = encryptionOn()
      ? { version: 1, format: "dpapi", data: cipher.encrypt(JSON.stringify(payload)) }
      : { version: 1, format: "plain", ...payload };
    const tmp = file + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(serialized, null, 2), "utf8");
    fs.renameSync(tmp, file);
    return payload;
  }

  function clear() {
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
    return { clientId: "", clientSecret: "", updatedAt: "" };
  }

  return { file, get: read, save, clear };
}

/**
 * 纯函数：解析 Google Cloud 导出的 client_secret_*.json（installed/web）、
 * 扁平 JSON（client_id/client_secret 或 clientId/clientSecret）或 .env 文本。
 */
function parseOAuthClientJson(rawInput) {
  const text = String(rawInput || "").trim().replace(/^\uFEFF/, "");
  if (!text) throw new Error("内容为空，请选择或粘贴 Google OAuth 客户端 JSON。");
  let clientId = "";
  let clientSecret = "";
  let sourceType = "json";

  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("JSON 格式无效，请检查是否完整粘贴了 Google 导出的 client_secret.json。");
    }
    const candidates = [];
    if (Array.isArray(parsed)) {
      candidates.push(...parsed);
    } else if (parsed && typeof parsed === "object") {
      if (parsed.installed && typeof parsed.installed === "object") {
        candidates.push(parsed.installed);
        sourceType = "google_installed";
      }
      if (parsed.web && typeof parsed.web === "object") {
        candidates.push(parsed.web);
        sourceType = "google_web";
      }
      candidates.push(parsed);
      if (Array.isArray(parsed.accounts)) candidates.push(...parsed.accounts);
    }
    for (const obj of candidates) {
      if (!obj || typeof obj !== "object") continue;
      const cid = String(obj.client_id || obj.clientId || obj.oauthClientId || "").trim();
      const csec = String(obj.client_secret || obj.clientSecret || obj.oauthClientSecret || "").trim();
      if (cid && !clientId) clientId = cid;
      if (csec && !clientSecret) clientSecret = csec;
      if (clientId && clientSecret) break;
    }
  } else {
    sourceType = "text";
    const idMatch = text.match(/(?:CAW_OAUTH_CLIENT_ID|OAUTH_CLIENT_ID|client_id|clientId)\s*[:=]\s*["']?([^\s"'`]+)["']?/i)
      || text.match(/\b(\d{6,}-[a-z0-9_-]+\.apps\.googleusercontent\.com)\b/i);
    const secMatch = text.match(/(?:CAW_OAUTH_CLIENT_SECRET|OAUTH_CLIENT_SECRET|client_secret|clientSecret)\s*[:=]\s*["']?([^\s"'`]+)["']?/i)
      || text.match(/\b(GOCSPX-[A-Za-z0-9_-]{12,})\b/);
    if (idMatch) clientId = idMatch[1].trim();
    if (secMatch) clientSecret = secMatch[1].trim();
  }

  if (!clientId) {
    throw new Error("未在内容中找到 client_id（应为 *.apps.googleusercontent.com）。");
  }
  return {
    clientId,
    clientSecret,
    sourceType,
    hasClientSecret: Boolean(clientSecret),
  };
}

/**
 * 探测 OAuth 客户端凭据有效性：向 Google Token 端点发一次无害探针请求。
 * - 若 Google 返回 invalid_grant（探针 RT 无效但客户端通过校验）→ 客户端凭据与网络均有效；
 * - 若返回 invalid_client / unauthorized_client → client_id 或 client_secret 不正确。
 */
async function testOAuthClientCredentials({ clientId, clientSecret } = {}, fetchImpl) {
  const cid = String(clientId || "").trim();
  const csec = String(clientSecret || "").trim();
  if (!cid) {
    return { ok: false, code: "missing_client_id", message: "请先填写或导入 OAuth Client ID。" };
  }
  if (!csec) {
    return { ok: false, code: "missing_client_secret", message: "请先填写或导入 OAuth Client Secret。" };
  }
  if (!/\.apps\.googleusercontent\.com$/i.test(cid)) {
    return { ok: false, code: "invalid_format", message: "Client ID 格式看起来不是 Google OAuth 客户端（通常以 .apps.googleusercontent.com 结尾）。" };
  }
  const doFetch = fetchImpl || fetch;
  const body = new URLSearchParams({
    client_id: cid,
    client_secret: csec,
    grant_type: "refresh_token",
    refresh_token: "1//chromedeck-client-probe-invalid",
  });
  const started = Date.now();
  try {
    const res = await doFetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const latencyMs = Date.now() - started;
    const text = typeof res.text === "function" ? await res.text() : "";
    let data = {};
    try { data = JSON.parse(text); } catch { /* ignore */ }
    const err = String(data.error || "").toLowerCase();
    const desc = String(data.error_description || "").trim();
    if (err === "invalid_grant") {
      return {
        ok: true,
        code: "valid",
        latencyMs,
        message: `✓ 连通正常（${latencyMs}ms），Google OAuth 已认可该 Client ID 与 Secret。`,
      };
    }
    if (err === "invalid_client" || err === "unauthorized_client") {
      return {
        ok: false,
        code: err,
        latencyMs,
        message: `✕ Google 拒绝了该 OAuth 客户端（${err}${desc ? "：" + desc : ""}），请检查 Client ID 与 Secret 是否成对。`,
      };
    }
    return {
      ok: false,
      code: err || `http_${res.status}`,
      latencyMs,
      message: `⚠ OAuth 端点返回 ${err || "HTTP " + res.status}${desc ? "：" + desc : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      code: "network_error",
      latencyMs: Date.now() - started,
      message: "✕ 无法连接 oauth2.googleapis.com：" + String(error?.message || error),
    };
  }
}

// ---------------------------------------------------------------- 存储

function emptyVault() {
  return { version: VAULT_VERSION, encrypted: false, entries: {} };
}

function createVault(options) {
  const directory = options.directory;
  const cipher = options.cipher || null;
  const file = path.join(directory, VAULT_FILE);
  const encryptionOn = () => Boolean(cipher && cipher.available && cipher.encrypt && cipher.decrypt);

  function readRaw() {
    if (!fs.existsSync(file)) return emptyVault();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || typeof parsed.entries !== "object") {
        throw new Error("结构不正确");
      }
      return {
        version: VAULT_VERSION,
        encrypted: Boolean(parsed.encrypted),
        entries: parsed.entries || {},
      };
    } catch (error) {
      const backup = file + ".broken-" + Date.now();
      try {
        fs.renameSync(file, backup);
      } catch {
        /* ignore */
      }
      throw new Error(
        "RT 凭据库无法读取，已备份到 " + path.basename(backup) + "。" + String(error),
      );
    }
  }

  function writeRaw(vault) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(vault, null, 2) + "\n", "utf8");
    fs.renameSync(temporary, file);
  }

  function encode(record) {
    const text = JSON.stringify(record);
    if (encryptionOn()) return { c: cipher.encrypt(text) };
    return { p: text };
  }

  function decode(slot) {
    if (!slot || typeof slot !== "object") throw new Error("凭据条目为空");
    if (typeof slot.p === "string") return JSON.parse(slot.p);
    if (typeof slot.c === "string") {
      if (!cipher) throw new Error("当前环境无法解密凭据（缺少加密后端）");
      return JSON.parse(cipher.decrypt(slot.c));
    }
    throw new Error("凭据条目格式不正确");
  }

  function upgradePlaintextEntries(vault) {
    if (encryptionOn() && !vault.encrypted) {
      for (const [id, slot] of Object.entries(vault.entries)) {
        if (typeof slot.p === "string") {
          vault.entries[id] = { c: cipher.encrypt(slot.p) };
        }
      }
      vault.encrypted = true;
    }
  }

  function readAll() {
    const vault = readRaw();
    const records = {};
    const problems = {};
    for (const [accountId, slot] of Object.entries(vault.entries)) {
      try {
        records[accountId] = decode(slot);
      } catch (error) {
        problems[accountId] = String(error.message || error);
      }
    }
    return { vault, records, problems };
  }

  function get(accountId) {
    const vault = readRaw();
    const slot = vault.entries[accountId];
    if (!slot) return null;
    try {
      return decode(slot);
    } catch (error) {
      throw new Error("该账号的 RT 凭据无法解密：" + String(error.message || error));
    }
  }

  function put(accountId, record) {
    const vault = readRaw();
    vault.entries[accountId] = encode(record);
    upgradePlaintextEntries(vault);
    writeRaw(vault);
    return record;
  }

  /** 单次原子落盘批量写入，避免循环中重复读盘和重命名。 */
  function putMany(pairs) {
    if (!pairs || pairs.length === 0) return;
    const vault = readRaw();
    for (const { accountId, record } of pairs) {
      vault.entries[accountId] = encode(record);
    }
    upgradePlaintextEntries(vault);
    writeRaw(vault);
  }

  function remove(accountId) {
    const vault = readRaw();
    if (!vault.entries[accountId]) return false;
    delete vault.entries[accountId];
    writeRaw(vault);
    return true;
  }

  function summary(accountId, record, encryptedHint) {
    const encrypted = typeof encryptedHint === "boolean"
      ? encryptedHint
      : (encryptionOn() || Boolean(readRaw().encrypted));
    return {
      accountId,
      email: record.email || "",
      hasToken: Boolean(record.refreshToken),
      clientLabel: record.clientLabel || "",
      clientTitle: clientTitle(record),
      maskedToken: maskToken(record.refreshToken || ""),
      scope: record.scope || "",
      savedAt: record.savedAt || "",
      lastRefreshAt: record.lastRefreshAt || "",
      expiresAt: record.expiresAt || "",
      quotaCheckedAt: record.quotaCheckedAt || "",
      projectId: record.projectId || "",
      checkStatus: record.checkStatus || "",
      tierLabel: record.tierLabel || "",
      tierId: record.tierId || "",
      validationRequired: Boolean(record.validationRequired),
      validationUrl: record.validationUrl || "",
      ineligibleCode: record.ineligibleCode || "",
      ineligibleMessage: record.ineligibleMessage || "",
      checkedAt: record.checkedAt || "",
      pingStatus: record.pingStatus || "",
      pingModel: record.pingModel || "",
      pingLatencyMs: Number(record.pingLatencyMs) || 0,
      pingReason: record.pingReason || "",
      pingCheckedAt: record.pingCheckedAt || "",
      hasFullQuota: Boolean(record.hasFullQuota),
      quotaKind: record.quotaKind || "",
      lastError: record.lastError || "",
      lastErrorAt: record.lastErrorAt || "",
      accessTokenValid: Boolean(
        record.accessToken && record.expiresAt && Date.parse(record.expiresAt) > Date.now() + 60000,
      ),
      encrypted,
    };
  }

  function list() {
    const { vault, records, problems } = readAll();
    const encrypted = encryptionOn() || Boolean(vault.encrypted);
    const items = Object.entries(records).map(([accountId, record]) => summary(accountId, record, encrypted));
    const failures = Object.entries(problems).map(([accountId, error]) => ({
      accountId,
      error,
    }));
    return { items, failures, encrypted };
  }

  /** 导出明文，供迁移或离线备份；仅由用户主动触发。 */
  function exportAll() {
    const { records } = readAll();
    return {
      exportedAt: new Date().toISOString(),
      vaultVersion: VAULT_VERSION,
      accounts: Object.entries(records).map(([accountId, record]) => ({
        account_id: accountId,
        email: record.email || "",
        refresh_token: record.refreshToken || "",
        client_id: record.clientId || "",
        client_secret: record.clientSecret || "",
        client_label: record.clientLabel || "",
        project_id: record.projectId || "",
        scope: record.scope || "",
        saved_at: record.savedAt || "",
      })),
    };
  }

  return { file, get, put, putMany, remove, list, exportAll, summary, readAll };
}

function maskToken(value) {
  const text = String(value || "");
  if (!text) return "";
  if (text.length <= 14) return text.slice(0, 3) + "…";
  return text.slice(0, 7) + "…" + text.slice(-4);
}

// ---------------------------------------------------------------- CPA (CLIProxyAPI) 导出格式

function sanitizeCpaFilename(email) {
  const safe = String(email || "account")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `antigravity-${safe || "account"}.json`;
}

/**
 * 构造 CLIProxyAPI v8 的 Antigravity 认证 JSON（放入 auths/ 目录或管理后台直接上传即可识别）。
 */
function buildCpaAuthEntry(record, options = {}) {
  const email = String(options.email || record.email || "").trim().toLowerCase();
  const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : NaN;
  const nowMs = Date.now();
  const timestamp = record.lastRefreshAt && !Number.isNaN(Date.parse(record.lastRefreshAt))
    ? Date.parse(record.lastRefreshAt)
    : nowMs;
  const expiresIn = !Number.isNaN(expiresMs) && expiresMs > nowMs
    ? Math.max(60, Math.floor((expiresMs - nowMs) / 1000))
    : 3599;

  const payload = {
    type: "antigravity",
    email,
    access_token: record.accessToken || "",
    refresh_token: record.refreshToken || "",
    expires_in: expiresIn,
    timestamp,
    expired: !Number.isNaN(expiresMs)
      ? new Date(expiresMs).toISOString()
      : new Date(nowMs - 60000).toISOString(),
  };
  if (record.projectId) payload.project_id = record.projectId;
  if (options.proxyUrl) payload.proxy_url = options.proxyUrl;
  return {
    filename: sanitizeCpaFilename(email),
    payload,
  };
}

// ---------------------------------------------------------------- 导入解析

function parseCandidates(text) {
  const input = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!input) throw new Error("没有可解析的内容。");

  if (input.startsWith("{") || input.startsWith("[")) {
    let json;
    try {
      json = JSON.parse(input);
    } catch (error) {
      throw new Error("JSON 无法解析：" + String(error));
    }
    const list = collectJsonCandidates(json);
    if (list.length === 0) {
      throw new Error("JSON 里没有找到 refresh_token 字段。可导出 antigravity_tokens.json 后重试。");
    }
    return list;
  }

  const rows = [];
  const lines = input.split(/\r?\n/);
  const emailLike = (s) => /^[^\s@:：\/\\|;,]+@[^\s@:：\/\\|;,]+\.[A-Za-z0-9-]{2,}$/.test(String(s || "").trim());
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // 1) 裸 RT（如 1//0f...，可能含 -- 等 base64url 字符）直接保留整行，不被 -- 误切
    if (line.startsWith("1//") && looksLikeRefreshToken(line) && !/----/.test(line)) {
      rows.push({ email: "", refreshToken: line, source: "text" });
      continue;
    }
    let parts = [];
    // 2) 优先按不会出现在 Google RT 字符集内的分隔符与 ---- 切分
    for (const re of [/\s*-{4,}\s*/, /\t+/, /\s*\|\s*/, /\s*[,;，；]\s*/, /\s*：\s*/, /\s*:{2,}\s*/]) {
      const split = line.split(re).map((part) => part.trim()).filter(Boolean);
      if (split.length >= 2) {
        parts = split;
        break;
      }
    }
    if (parts.length === 0) {
      // 3) 单英文冒号支持：如 email@gmail.com:1//0f... 或 email:pass:2fa:rec:1//0f...
      const firstColon = line.indexOf(":");
      if (firstColon > 0 && emailLike(line.slice(0, firstColon))) {
        parts = line.split(":").map((part) => part.trim()).filter(Boolean);
      }
    }
    if (parts.length === 0) {
      // 4) 兜底双短横线 --（仅当首段像邮箱时启用，避免误切裸 RT）
      const dashSplit = line.split(/\s*-{2,}\s*/).map((part) => part.trim()).filter(Boolean);
      if (dashSplit.length >= 2 && emailLike(dashSplit[0])) {
        parts = dashSplit;
      } else {
        parts = [line];
      }
    }
    const cells = parts.filter(Boolean);
    if (cells.length === 0) continue;
    if (cells.length === 1) {
      if (!looksLikeRefreshToken(cells[0])) {
        throw new Error("第 " + (rows.length + 1) + " 行看不出来是刷新令牌：" + cells[0].slice(0, 24));
      }
      rows.push({ email: "", refreshToken: cells[0], source: "text" });
      continue;
    }
    const email = cells.find((cell) => emailLike(cell) && !cell.startsWith("1//"))
      || cells.find((cell) => cell.includes("@") && !cell.startsWith("1//"))
      || "";
    const token = cells.find((cell) => cell.startsWith("1//") && looksLikeRefreshToken(cell))
      || cells.find((cell) => looksLikeRefreshToken(cell) && cell !== email)
      || "";
    if (!token) throw new Error("第 " + (rows.length + 1) + " 行缺少刷新令牌。");
    rows.push({ email: email.toLowerCase(), refreshToken: token, source: "text" });
  }
  if (rows.length === 0) throw new Error("没有解析出任何刷新令牌。");
  return rows;
}

function looksLikeRefreshToken(value) {
  return typeof value === "string" && value.length >= 20 && /^[A-Za-z0-9._\-/+=]+$/.test(value);
}

function collectJsonCandidates(json) {
  const out = [];
  const visit = (node, hintClient) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, hintClient);
      return;
    }
    if (!node || typeof node !== "object") return;

    if (Array.isArray(node.accounts)) {
      for (const item of node.accounts) visit(item, hintClient);
    }
    if (!node.accounts) {
      for (const key of ["installed", "web", "desktop"]) {
        if (node[key] && typeof node[key] === "object") visit(node[key], hintClient);
      }
    }

    const token = pick(node, ["refresh_token", "refreshToken", "rt"]);
    if (typeof token === "string" && token.trim()) {
      const clientId = pick(node, ["client_id", "clientId"]) || hintClient?.clientId || "";
      const clientSecret = pick(node, ["client_secret", "clientSecret"]) || hintClient?.clientSecret || "";
      out.push({
        email: String(pick(node, ["email", "account", "user", "mail"]) || "").toLowerCase(),
        refreshToken: token.trim(),
        clientId: String(clientId || ""),
        clientSecret: String(clientSecret || ""),
        projectId: String(pick(node, ["project_id", "projectId"]) || ""),
        scope: String(pick(node, ["scope", "scopes"]) || ""),
        obtainedAt: String(pick(node, ["extracted_at", "obtained_at", "created_at", "savedAt", "saved_at"]) || ""),
        source: "json",
      });
    }
  };
  visit(json, null);
  return dedupe(out);
}

function pick(object, keys) {
  for (const key of keys) {
    if (object[key] != null && object[key] !== "") return object[key];
  }
  return "";
}

function dedupe(rows) {
  const seen = new Map();
  for (const row of rows) {
    const key = row.email ? row.email + "|" + row.refreshToken.slice(-12) : row.refreshToken;
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()];
}

function candidateFromManual({ email, refreshToken, clientId, clientSecret, scope }) {
  const token = String(refreshToken || "").trim();
  if (!token) throw new Error("请填写刷新令牌。");
  if (!looksLikeRefreshToken(token)) throw new Error("刷新令牌格式看起来不对（长度或字符集异常）。");
  return {
    email: String(email || "").trim().toLowerCase(),
    refreshToken: token,
    clientId: String(clientId || "").trim(),
    clientSecret: String(clientSecret || "").trim(),
    scope: String(scope || "").trim(),
    source: "manual",
  };
}

// ---------------------------------------------------------------- OAuth

class RtError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RtError";
    this.code = code || "";
  }
}

function describeTokenError(code, description) {
  const detail = description ? "（" + description + "）" : "";
  switch (code) {
    case "invalid_grant":
      return new RtError(
        "刷新令牌已失效或被撤销，需要重新走一次授权。Google 返回 invalid_grant" + detail,
        code,
      );
    case "unauthorized_client":
      return new RtError(
        "该刷新令牌绑定的 OAuth 客户端与当前 client_id 不一致。填上签发它的客户端凭据再试。" +
          "Google 返回 unauthorized_client" + detail,
        code,
      );
    case "invalid_client":
      return new RtError("client_id 或 client_secret 不正确。Google 返回 invalid_client" + detail, code);
    case "deleted_client":
      return new RtError("签发该令牌的 OAuth 客户端已被删除。", code);
    case "invalid_request":
      return new RtError("刷新请求缺少参数或参数重复。" + detail, code);
    default:
      return new RtError("刷新令牌失败：" + (code || "未知错误") + detail, code);
  }
}

function resolveClient(record) {
  const label = record.clientLabel || "";
  const known = clientByLabel(label);
  const clientId = record.clientId || known?.clientId || "";
  const clientSecret = record.clientSecret || known?.clientSecret || "";
  return { clientId, clientSecret };
}

async function refreshAccessToken(record, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const { clientId, clientSecret } = resolveClient(record);
  if (!record.refreshToken) throw new RtError("没有可用的刷新令牌。", "missing_token");
  if (!clientId) {
    throw new RtError(
      "尚未配置 OAuth client_id。请在「全局设置 → OAuth 客户端凭据」填写（本地 DPAPI 加密保存），或设置环境变量 CAW_OAUTH_CLIENT_ID / CAW_OAUTH_CLIENT_SECRET。",
      "missing_client",
    );
  }
  if (!clientSecret) {
    throw new RtError(
      "尚未配置 OAuth client_secret。请在「全局设置 → OAuth 客户端凭据」填写，或设置环境变量 CAW_OAUTH_CLIENT_SECRET。",
      "missing_secret",
    );
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: record.refreshToken,
    grant_type: "refresh_token",
  });

  const response = await doFetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  if (!response.ok || data.error) {
    throw describeTokenError(data.error || "http_" + response.status, data.error_description || text.slice(0, 240));
  }
  if (!data.access_token) {
    throw new RtError("Google 没有返回 access_token：" + text.slice(0, 240), "empty_response");
  }
  const lifetime = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3599;
  return {
    accessToken: data.access_token,
    expiresAt: new Date(Date.now() + lifetime * 1000).toISOString(),
    scope: data.scope || record.scope || "",
    tokenType: data.token_type || "Bearer",
    idToken: String(data.id_token || ""),
  };
}

async function fetchIdentity(accessToken, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(USERINFO_URL, {
    headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (!response.ok) throw new RtError("读取账号信息失败（HTTP " + response.status + "）。", "userinfo_failed");
  const data = await response.json();
  const email = String(data.email || "").toLowerCase();
  return { email, verified: data.verified_email !== false, name: data.name || "" };
}

/**
 * 核验一条 refresh_token 的真实归属 Google 邮箱（纯 HTTP：换取 access_token + 请求 userinfo）。
 */
async function verifyRefreshTokenIdentity(record, fetchImpl) {
  const token = await refreshAccessToken(record, fetchImpl);
  const identity = await fetchIdentity(token.accessToken, fetchImpl);
  if (!identity?.email) {
    throw new RtError("已换取 access_token，但未能读取 Google 归属邮箱。", "userinfo_empty");
  }
  return {
    email: identity.email,
    verified: identity.verified,
    name: identity.name || "",
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    scope: token.scope || record.scope || DEFAULT_SCOPE,
  };
}

// ---------------------------------------------------------------- 额度

function quotaGroupsFrom(json) {
  const payload = json && typeof json === "object" ? json : {};
  const groups = payload?.response?.groups || payload.groups || [];
  const out = [];
  for (const group of groups) {
    const name = String(group.displayName || group.display_name || "").trim();
    if (!name) continue;
    const entry = {
      group: name,
      description: String(group.description || ""),
      fivePercent: null,
      weekPercent: null,
      fiveReset: null,
      weekReset: null,
      buckets: [],
    };
    for (const bucket of group.buckets || []) {
      const window = String(bucket.window || "").toLowerCase();
      const fraction = bucket.remainingFraction ?? bucket.remaining_fraction;
      const reset = bucket.resetTime ?? bucket.reset_time ?? "";
      const percent = typeof fraction === "number" ? Math.round(fraction * 1000) / 10 : null;
      entry.buckets.push({
        id: String(bucket.bucketId || bucket.bucket_id || ""),
        window,
        percent,
        reset: String(reset || ""),
        disabled: Boolean(bucket.disabled),
      });
      if (window === "5h") {
        entry.fivePercent = percent;
        entry.fiveReset = String(reset || "");
      } else if (window === "weekly" || window === "week") {
        entry.weekPercent = percent;
        entry.weekReset = String(reset || "");
      }
    }
    out.push(entry);
  }
  return out;
}

/**
 * 区分「完整额度（含 Claude/GPT 组或 5h 额度桶）」与「仅基础 Gemini 周额度（未过一验/免费临时放行常见形态）」。
 */
function classifyQuotaCompleteness(groups) {
  const list = Array.isArray(groups) ? groups : [];
  if (list.length === 0) {
    return { hasFullQuota: false, quotaKind: "none", hasClaudeGroup: false, hasFiveHourBucket: false };
  }
  const hasClaudeGroup = list.some((g) => /claude|gpt|opus|sonnet/i.test(String(g?.group || "")));
  const hasFiveHourBucket = list.some(
    (g) => g?.fivePercent != null || (Array.isArray(g?.buckets) && g.buckets.some((b) => String(b?.window || "").toLowerCase() === "5h")),
  );
  const hasFullQuota = hasClaudeGroup || hasFiveHourBucket;
  return {
    hasFullQuota,
    quotaKind: hasFullQuota ? "full" : "basic_gemini",
    hasClaudeGroup,
    hasFiveHourBucket,
  };
}

async function requestQuota(host, accessToken, project, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(host + QUOTA_PATH, {
    method: "POST",
    headers: {
      authorization: "Bearer " + accessToken,
      "content-type": "application/json",
      "user-agent": ANTIGRAVITY_UA,
      accept: "*/*",
    },
    body: JSON.stringify(project ? { project } : {}),
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  return { status: response.status, ok: response.ok, json, text };
}

async function loadCodeAssist(host, accessToken, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(host + LOAD_CODE_ASSIST_PATH, {
    method: "POST",
    headers: {
      authorization: "Bearer " + accessToken,
      "content-type": "application/json",
      "user-agent": ANTIGRAVITY_UA,
    },
    body: JSON.stringify({
      metadata: {
        ideType: "ANTIGRAVITY",
        platform: "PLATFORM_UNSPECIFIED",
        pluginType: "GEMINI",
        pluginVersion: ANTIGRAVITY_VERSION,
      },
    }),
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  const text = typeof response.text === "function" ? await response.text() : "";
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { /* raw text */ }
  } else if (typeof response.json === "function") {
    try { json = await response.json(); } catch { /* ignore */ }
  }
  return { status: response.status, ok: response.ok, json, text };
}

const BANNED_RPC_REASONS = new Set([
  "TOS_VIOLATION",
  "ACCOUNT_SUSPENDED",
  "SERVICE_SUSPENDED",
  "USER_SUSPENDED",
  "USER_DISABLED",
  "ACCOUNT_DISABLED",
  "CONSUMER_SUSPENDED",
  "SECURITY_POLICY_VIOLATED",
  "PROJECT_DISABLED",
  "AI_POLICY_REQUIRED",
]);

function parseRpcError(json, rawText = "") {
  const errObj = json?.error || json?.response?.error || {};
  const message = String(errObj.message || "").trim();
  const details = Array.isArray(errObj.details)
    ? errObj.details
    : (Array.isArray(json?.details) ? json.details : []);
  let reason = "";
  let validationUrl = "";
  let validationMessage = "";
  let enforcementId = "";
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const r = String(d.reason || "").trim().toUpperCase();
    if (r && (!reason || BANNED_RPC_REASONS.has(r))) reason = r;
    const meta = d.metadata || {};
    if (!validationUrl && meta.validation_url) validationUrl = String(meta.validation_url);
    if (!validationMessage && meta.validation_error_message) validationMessage = String(meta.validation_error_message);
    if (!enforcementId && meta.service_suspended_enforcement_id) {
      enforcementId = String(meta.service_suspended_enforcement_id).trim();
    }
  }
  if (enforcementId && !reason) reason = "SERVICE_SUSPENDED";
  const combined = (reason + " " + message + " " + rawText).toUpperCase();
  const validationRequired = reason === "VALIDATION_REQUIRED"
    || combined.includes("VALIDATION_REQUIRED")
    || combined.includes("VERIFY YOUR ACCOUNT");
  const tosViolation = reason === "TOS_VIOLATION"
    || combined.includes("TOS_VIOLATION")
    || combined.includes("VIOLATION OF TERMS OF SERVICE");
  const accountBanned = tosViolation
    || BANNED_RPC_REASONS.has(reason)
    || Boolean(enforcementId)
    || combined.includes("SERVICE HAS BEEN DISABLED IN THIS ACCOUNT")
    || combined.includes("ACCOUNT HAS BEEN SUSPENDED")
    || combined.includes("ACCOUNT IS DISABLED")
    || combined.includes("ACCOUNT_SUSPENDED")
    || combined.includes("SERVICE_SUSPENDED")
    || combined.includes("USER_DISABLED");
  const locationBlocked = reason === "LOCATION_NOT_ELIGIBLE"
    || reason === "UNSUPPORTED_LOCATION"
    || combined.includes("LOCATION_NOT_ELIGIBLE")
    || combined.includes("UNSUPPORTED_LOCATION");
  const code = Number(errObj.code) || 0;
  const status = String(errObj.status || "").toUpperCase();
  const rateLimited = code === 429 || status === "RESOURCE_EXHAUSTED" || reason === "RESOURCE_EXHAUSTED";
  return {
    code,
    status,
    reason: reason || (enforcementId ? "SERVICE_SUSPENDED" : ""),
    message,
    validationRequired,
    validationUrl,
    validationMessage,
    tosViolation,
    accountBanned,
    locationBlocked,
    rateLimited,
    enforcementId,
  };
}

function summarizeBanReason(errInfo) {
  const r = String(errInfo?.reason || "").toUpperCase();
  switch (r) {
    case "TOS_VIOLATION":
      return "违反服务条款（TOS_VIOLATION）";
    case "SERVICE_SUSPENDED":
      return "服务已停用/封禁（SERVICE_SUSPENDED）";
    case "ACCOUNT_SUSPENDED":
    case "USER_SUSPENDED":
      return "账号已封禁（" + r + "）";
    case "ACCOUNT_DISABLED":
    case "USER_DISABLED":
    case "CONSUMER_SUSPENDED":
      return "账号已停用（" + r + "）";
    case "SECURITY_POLICY_VIOLATED":
      return "触发安全策略封禁（SECURITY_POLICY_VIOLATED）";
    case "PROJECT_DISABLED":
      return "关联项目已停用（PROJECT_DISABLED）";
    case "AI_POLICY_REQUIRED":
      return "需确认 AI 策略或已受限（AI_POLICY_REQUIRED）";
    default:
      return r ? `服务已停用（${r}）` : "账号服务已停用/封禁";
  }
}

function pickCheapestPingModels(modelsJson) {
  const raw = modelsJson?.models && typeof modelsJson.models === "object"
    ? Object.keys(modelsJson.models)
    : (Array.isArray(modelsJson?.models) ? modelsJson.models.map((m) => String(m?.id || m?.name || "")) : []);
  const clean = raw
    .map((m) => String(m || "").replace(/^models\//i, "").trim())
    .filter((m) => m && !/^(tab_|chat_tab_|mquery)|image|tts|audio|embed|imagen|veo|video|autocomplete/i.test(m));

  const ranked = [];
  const pushMatch = (re) => {
    for (const id of clean) {
      if (re.test(id) && !ranked.includes(id)) ranked.push(id);
    }
  };
  pushMatch(/flash[-_]?lite/i);
  pushMatch(/gemini-2\.5-flash$/i);
  pushMatch(/gemini-3.*flash/i);
  pushMatch(/flash/i);
  pushMatch(/gemini/i);
  for (const fb of FALLBACK_PING_MODELS) {
    if (!ranked.includes(fb)) ranked.push(fb);
  }
  return ranked.slice(0, 3);
}

async function fetchAvailableModels(host, accessToken, projectId, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(host + FETCH_MODELS_PATH, {
    method: "POST",
    headers: {
      authorization: "Bearer " + accessToken,
      "content-type": "application/json",
      "user-agent": ANTIGRAVITY_UA,
    },
    body: JSON.stringify(projectId ? { project: projectId } : {}),
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  const text = typeof response.text === "function" ? await response.text() : "";
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { /* raw text */ }
  } else if (typeof response.json === "function") {
    try { json = await response.json(); } catch { /* ignore */ }
  }
  return { status: response.status, ok: response.ok, json, text };
}

/**
 * 发送 1 条极简消息（maxOutputTokens=1，输入 "1"）进行真实对话活检，
 * 专门抓出 loadCodeAssist / 额度接口返回 200 但实际调用模型时 403 的暗封/停用账号。
 */
async function probeInferencePing(host, accessToken, { projectId = "", models = FALLBACK_PING_MODELS, fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  const candidates = Array.isArray(models) && models.length > 0 ? models.slice(0, 2) : FALLBACK_PING_MODELS.slice(0, 2);
  let lastResult = null;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const body = {
      model,
      userAgent: "antigravity",
      requestType: "agent",
      requestId: "agent-" + crypto.randomUUID(),
      request: {
        contents: [{ role: "user", parts: [{ text: "1" }] }],
        generationConfig: { maxOutputTokens: 1, temperature: 0 },
      },
    };
    if (projectId) body.project = projectId;

    const t0 = Date.now();
    const response = await doFetch(host + GENERATE_CONTENT_PATH, {
      method: "POST",
      headers: {
        authorization: "Bearer " + accessToken,
        "content-type": "application/json",
        "user-agent": ANTIGRAVITY_UA,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - t0;
    const text = typeof response.text === "function" ? await response.text() : "";
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { /* raw text */ }
    } else if (typeof response.json === "function") {
      try { json = await response.json(); } catch { /* ignore */ }
    }

    if (response.ok && !json?.error) {
      return {
        status: "ok",
        ok: true,
        httpStatus: response.status,
        model,
        latencyMs,
        reason: "",
        message: "",
        validationUrl: "",
      };
    }

    const err = parseRpcError(json, text);
    if (response.status === 429 || err.rateLimited) {
      return {
        status: "rate_limited",
        ok: true,
        httpStatus: response.status,
        model,
        latencyMs,
        reason: err.reason || "RESOURCE_EXHAUSTED",
        message: err.message || "模型额度暂达上限或限流（HTTP 429），账号未封禁",
        validationUrl: "",
      };
    }
    if (err.accountBanned) {
      return {
        status: "banned",
        ok: false,
        httpStatus: response.status,
        model,
        latencyMs,
        reason: err.reason || "TOS_VIOLATION",
        message: err.message || text.slice(0, 200),
        validationUrl: "",
      };
    }
    if (err.validationRequired) {
      return {
        status: "validation_required",
        ok: false,
        httpStatus: response.status,
        model,
        latencyMs,
        reason: err.reason || "VALIDATION_REQUIRED",
        message: err.validationMessage || err.message || "发消息实测触发账号验证",
        validationUrl: err.validationUrl || "",
      };
    }
    if (err.locationBlocked) {
      return {
        status: "location_blocked",
        ok: false,
        httpStatus: response.status,
        model,
        latencyMs,
        reason: err.reason || "LOCATION_NOT_ELIGIBLE",
        message: err.message || "发消息实测地区不支持",
        validationUrl: "",
      };
    }
    if (response.status === 403) {
      return {
        status: "banned",
        ok: false,
        httpStatus: 403,
        model,
        latencyMs,
        reason: err.reason || "PERMISSION_DENIED",
        message: err.message || text.slice(0, 200) || "实测对话返回 HTTP 403 拒绝访问",
        validationUrl: "",
      };
    }

    // 404 / 400 模型名不可用时自动换下一个备选 Flash 模型再试一次
    const isModelMiss = response.status === 404
      || (response.status === 400 && /model|not found|unsupported|invalid/i.test(err.message + " " + text));
    lastResult = {
      status: "error",
      ok: false,
      httpStatus: response.status,
      model,
      latencyMs,
      reason: err.reason || `HTTP_${response.status}`,
      message: err.message || text.slice(0, 200) || `HTTP ${response.status}`,
      validationUrl: "",
    };
    if (!isModelMiss) break;
  }

  return lastResult || {
    status: "error",
    ok: false,
    httpStatus: 0,
    model: candidates[0] || "",
    latencyMs: 0,
    reason: "PING_FAILED",
    message: "实测对话请求未返回有效结果",
    validationUrl: "",
  };
}

function resolveTierLabel(loadJson) {
  const paidId = String(loadJson?.paidTier?.id || "").toLowerCase();
  const paidName = String(loadJson?.paidTier?.name || "").trim();
  const curId = String(loadJson?.currentTier?.id || "").toLowerCase();
  const isWorkspace = Boolean(loadJson?.isWorkspaceUser);

  if (paidId.includes("ultra") || /ultra/i.test(paidName)) {
    return { tierId: paidId || "g1-ultra-tier", tierLabel: "AI Ultra", subscriptionName: "Google AI Ultra" };
  }
  if (paidId.includes("pro") || /\bpro\b/i.test(paidName)) {
    return { tierId: paidId || "g1-pro-tier", tierLabel: "AI Pro", subscriptionName: "Google AI Pro" };
  }
  if (isWorkspace) {
    return { tierId: paidId || curId || "workspace", tierLabel: "Workspace", subscriptionName: "Google Workspace" };
  }
  if (paidId || curId || loadJson?.allowedTiers) {
    return { tierId: paidId || curId || "free-tier", tierLabel: "普通账号", subscriptionName: "" };
  }
  return { tierId: "", tierLabel: "普通账号", subscriptionName: "" };
}

function summarizeIneligibleCode(code) {
  switch (String(code || "").toUpperCase()) {
    case "UNSUPPORTED_LOCATION":
      return "地区不支持（UNSUPPORTED_LOCATION）";
    case "VERIFY_ACCOUNT":
    case "VALIDATION_REQUIRED":
      return "需完成账号验证";
    case "TOS_VIOLATION":
      return "违反服务条款（TOS_VIOLATION）";
    case "UNDER_AGE":
      return "年龄不符（UNDER_AGE）";
    case "INELIGIBLE_ACCOUNT":
      return "账号资格不符";
    default:
      return code ? `资格受限（${code}）` : "";
  }
}

/**
 * 综合检测一个账号的 Antigravity 验证状态、会员等级、限制原因、实时额度与真实发消息活检：
 * 1) 调 loadCodeAssist 获取 currentTier / paidTier / cloudaicompanionProject / ineligibleTiers；
 * 2) 调 retrieveUserQuotaSummary 检测是否卡 VALIDATION_REQUIRED（并提取 validation_url），若已过验证则同时带回 5h/周额度；
 * 3) 若前两步显示可用且未关闭 livePing，自动查可用模型并发送 1 条极简消息（maxOutputTokens=1）实测是否暗封/停用。
 */
async function checkAntigravityAccount(record, accessToken, fetchImpl, options = {}) {
  const livePing = options?.livePing !== false;
  const diagnostics = [];
  let loadJson = null;
  let loadErr = null;
  let usedHost = QUOTA_HOSTS[0];

  for (const host of QUOTA_HOSTS) {
    const res = await loadCodeAssist(host, accessToken, fetchImpl);
    usedHost = host;
    if (res.ok && res.json) {
      loadJson = res.json;
      break;
    }
    loadErr = parseRpcError(res.json, res.text);
    diagnostics.push(host.replace("https://", "") + " loadCodeAssist HTTP " + res.status);
    if (res.status === 401 || res.status === 403) break;
  }

  const projectId = (
    (typeof loadJson?.cloudaicompanionProject === "string" && loadJson.cloudaicompanionProject.trim()) ||
    (typeof loadJson?.response?.cloudaicompanionProject === "string" && loadJson.response.cloudaicompanionProject.trim()) ||
    (typeof loadJson?.project === "string" && loadJson.project.trim()) ||
    record?.projectId ||
    ""
  );
  const currentTierId = String(loadJson?.currentTier?.id || "").trim();
  const tierInfo = resolveTierLabel(loadJson);
  const ineligibleList = Array.isArray(loadJson?.ineligibleTiers) ? loadJson.ineligibleTiers : [];
  const primaryIneligible = ineligibleList.find((item) => {
    const rc = String(item?.reasonCode || "").trim().toUpperCase();
    return rc === "TOS_VIOLATION" || rc === "VALIDATION_REQUIRED" || rc === "VERIFY_ACCOUNT";
  }) || ineligibleList[0] || null;
  const ineligibleCode = String(primaryIneligible?.reasonCode || "").trim();
  const ineligibleMessage = String(primaryIneligible?.reasonMessage || "").trim();
  let validationUrl = String(
    primaryIneligible?.validationUrl
      || ineligibleList.find((item) => item?.validationUrl)?.validationUrl
      || loadErr?.validationUrl
      || "",
  ).trim();
  let validationRequired = Boolean(loadErr?.validationRequired)
    || ineligibleList.some((item) => {
      const rc = String(item?.reasonCode || "").trim().toUpperCase();
      return rc === "VERIFY_ACCOUNT" || rc === "VALIDATION_REQUIRED";
    });

  // 2. 调额度接口，进一步核验是否已真正通过验证并顺手拉回 5h / 周额度
  let groups = [];
  let quotaErr = null;
  let quotaHost = usedHost;
  const quotaOrder = [usedHost, ...QUOTA_HOSTS.filter((h) => h !== usedHost)];
  for (const host of quotaOrder) {
    const attempt = await requestQuota(host, accessToken, projectId, fetchImpl);
    quotaHost = host;
    if (attempt.ok && attempt.json) {
      groups = quotaGroupsFrom(attempt.json);
      if (groups.length > 0) {
        quotaErr = null;
        break;
      }
      diagnostics.push(host.replace("https://", "") + " quota HTTP 200（无额度组）");
    } else {
      quotaErr = parseRpcError(attempt.json, attempt.text);
      if (quotaErr.validationRequired) validationRequired = true;
      if (!validationUrl && quotaErr.validationUrl) validationUrl = quotaErr.validationUrl;
      diagnostics.push(host.replace("https://", "") + " quota HTTP " + attempt.status + (quotaErr.reason ? " " + quotaErr.reason : ""));
      if (attempt.status === 403 || attempt.status === 401) break;
    }
  }

  // 3. 综合判定 Antigravity 状态
  let checkStatus = "available";
  let antigravityState = "available";
  let summaryError = "";

  const hasBannedErr = Boolean(
    loadErr?.accountBanned || quotaErr?.accountBanned || ineligibleCode === "TOS_VIOLATION"
  );
  const allBucketsDisabled = groups.length > 0 && groups.every(
    (g) => Array.isArray(g.buckets) && g.buckets.length > 0 && g.buckets.every((b) => b.disabled)
  );
  const quotaInfo = classifyQuotaCompleteness(groups);
  const BLOCKING_INELIGIBLE_CODES = new Set([
    "VALIDATION_REQUIRED",
    "VERIFY_ACCOUNT",
    "TOS_VIOLATION",
    "UNSUPPORTED_LOCATION",
    "UNDER_AGE",
    "INELIGIBLE_ACCOUNT",
    "ACCOUNT_SUSPENDED",
    "USER_DISABLED",
  ]);
  const isHardIneligible = Boolean(ineligibleCode) && (
    BLOCKING_INELIGIBLE_CODES.has(ineligibleCode.toUpperCase()) || !quotaInfo.hasFullQuota
  );

  if (hasBannedErr) {
    checkStatus = "restricted";
    antigravityState = "restricted";
    const errSrc = loadErr?.accountBanned ? loadErr : quotaErr;
    summaryError = summarizeBanReason(errSrc || { reason: ineligibleCode });
  } else if (validationRequired) {
    checkStatus = "needs_verification";
    antigravityState = "needs_verification";
    const extra = ineligibleCode && ineligibleCode !== "VALIDATION_REQUIRED" && ineligibleCode !== "VERIFY_ACCOUNT"
      ? `；同时检测到 ${summarizeIneligibleCode(ineligibleCode)}`
      : "";
    summaryError = "尚未通过反重力验证（VALIDATION_REQUIRED）" + extra;
  } else if (isHardIneligible) {
    checkStatus = "ineligible";
    antigravityState = "ineligible";
    summaryError = summarizeIneligibleCode(ineligibleCode);
  } else if (groups.length > 0) {
    checkStatus = "available";
    antigravityState = "available";
  } else if (currentTierId && projectId && !quotaErr) {
    checkStatus = "available";
    antigravityState = "available";
  } else if (quotaErr?.code === 403 || loadErr?.code === 403) {
    checkStatus = "restricted";
    antigravityState = "restricted";
    summaryError = quotaErr?.message || loadErr?.message || "接口返回 403 拒绝访问";
  } else {
    checkStatus = "needs_verification";
    antigravityState = "needs_verification";
    summaryError = quotaErr?.message || loadErr?.message || diagnostics.join("；") || "未获取到反重力资格信息";
  }

  // 4. 真实发 1 条极简消息活检（仅对前两步看似可用的账号执行，专门抓出暗封/停用号）
  let pingStatus = "";
  let pingModel = "";
  let pingLatencyMs = 0;
  let pingReason = "";
  let pingCheckedAt = "";

  if (livePing && checkStatus === "available") {
    let pingModels = FALLBACK_PING_MODELS;
    let modelGateBlocked = false;
    try {
      const modRes = await fetchAvailableModels(quotaHost, accessToken, projectId, fetchImpl);
      if (modRes.ok && modRes.json) {
        pingModels = pickCheapestPingModels(modRes.json);
      } else if (modRes.status === 403 || modRes.status === 401) {
        const modErr = parseRpcError(modRes.json, modRes.text);
        pingCheckedAt = new Date().toISOString();
        diagnostics.push(quotaHost.replace("https://", "") + " fetchModels HTTP " + modRes.status + (modErr.reason ? " " + modErr.reason : ""));
        if (modErr.validationRequired) {
          modelGateBlocked = true;
          checkStatus = "needs_verification";
          antigravityState = "needs_verification";
          validationRequired = true;
          if (!validationUrl && modErr.validationUrl) validationUrl = modErr.validationUrl;
          pingStatus = "validation_required";
          pingReason = modErr.reason || "VALIDATION_REQUIRED";
          summaryError = "实测模型权限触发验证（VALIDATION_REQUIRED）";
        } else if (modErr.locationBlocked) {
          modelGateBlocked = true;
          checkStatus = "ineligible";
          antigravityState = "ineligible";
          pingStatus = "location_blocked";
          pingReason = modErr.reason || "LOCATION_NOT_ELIGIBLE";
          summaryError = "实测地区不支持（" + pingReason + "）";
        } else if (modRes.status === 403 || modErr.accountBanned) {
          modelGateBlocked = true;
          checkStatus = "restricted";
          antigravityState = "restricted";
          pingStatus = "banned";
          pingReason = modErr.reason || "PERMISSION_DENIED";
          summaryError = "实测已封号/停用：" + summarizeBanReason(modErr) + (modErr.message ? " — " + modErr.message.slice(0, 140) : "");
        }
      }
    } catch { /* fallback to default flash models */ }

    if (!modelGateBlocked) {
      try {
        const ping = await probeInferencePing(quotaHost, accessToken, {
          projectId,
          models: pingModels,
          fetchImpl,
        });
        pingCheckedAt = new Date().toISOString();
        pingStatus = ping.status;
        pingModel = ping.model || "";
        pingLatencyMs = ping.latencyMs || 0;
        pingReason = ping.reason || "";
        diagnostics.push(
          `ping(${pingModel || "flash"}) HTTP ${ping.httpStatus} ${ping.status}${ping.latencyMs ? ` ${ping.latencyMs}ms` : ""}`
        );

        if (ping.status === "banned") {
          checkStatus = "restricted";
          antigravityState = "restricted";
          summaryError = "发消息实测已封号/停用：" + summarizeBanReason({ reason: ping.reason }) + (ping.message ? " — " + ping.message.slice(0, 140) : "");
        } else if (ping.status === "validation_required") {
          checkStatus = "needs_verification";
          antigravityState = "needs_verification";
          validationRequired = true;
          if (!validationUrl && ping.validationUrl) validationUrl = ping.validationUrl;
          summaryError = "发消息实测触发账号验证（VALIDATION_REQUIRED）";
        } else if (ping.status === "location_blocked") {
          checkStatus = "ineligible";
          antigravityState = "ineligible";
          summaryError = "发消息实测地区不支持（" + (ping.reason || "LOCATION_NOT_ELIGIBLE") + "）";
        } else if (ping.status === "error" && allBucketsDisabled) {
          checkStatus = "restricted";
          antigravityState = "restricted";
          summaryError = "全部额度桶已停用且发消息失败：" + (ping.message || ping.reason);
        }
      } catch (pingErr) {
        diagnostics.push("ping 异常: " + String(pingErr?.message || pingErr).slice(0, 100));
      }
    }
  } else if (allBucketsDisabled && checkStatus === "available") {
    checkStatus = "restricted";
    antigravityState = "restricted";
    summaryError = "账号全部额度桶处于 disabled 停用状态";
  }

  return {
    host: quotaHost,
    checkedAt: new Date().toISOString(),
    checkStatus,
    antigravityState,
    tierId: tierInfo.tierId,
    tierLabel: tierInfo.tierLabel,
    subscriptionName: tierInfo.subscriptionName,
    currentTierId,
    projectId,
    isWorkspaceUser: Boolean(loadJson?.isWorkspaceUser),
    validationRequired,
    validationUrl,
    ineligibleCode,
    ineligibleMessage,
    quotaOk: groups.length > 0,
    hasFullQuota: quotaInfo.hasFullQuota,
    quotaKind: quotaInfo.quotaKind,
    groups,
    pingStatus,
    pingModel,
    pingLatencyMs,
    pingReason,
    pingCheckedAt,
    allBucketsDisabled,
    summaryError,
    diagnostics,
  };
}

async function loadProject(host, accessToken, fetchImpl) {
  const res = await loadCodeAssist(host, accessToken, fetchImpl);
  if (!res.ok || !res.json) return "";
  const candidate =
    res.json?.cloudaicompanionProject ||
    res.json?.response?.cloudaicompanionProject ||
    res.json?.project ||
    "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

async function fetchQuota(record, accessToken, fetchImpl) {
  const diagnostics = [];
  let project = record.projectId || "";
  for (const host of QUOTA_HOSTS) {
    let attempt = await requestQuota(host, accessToken, project, fetchImpl);
    let groups = attempt.json ? quotaGroupsFrom(attempt.json) : [];
    if (attempt.ok && groups.length === 0 && !project) {
      const discovered = await loadProject(host, accessToken, fetchImpl);
      if (discovered) {
        project = discovered;
        attempt = await requestQuota(host, accessToken, project, fetchImpl);
        groups = attempt.json ? quotaGroupsFrom(attempt.json) : [];
      }
    }
    if (attempt.ok && groups.length > 0) {
      return { host, groups, raw: attempt.text.slice(0, 4000), project };
    }
    if (attempt.status === 403 && attempt.json) {
      const parsed = parseRpcError(attempt.json, attempt.text);
      if (parsed.validationRequired) {
        throw new RtError(
          "该账号尚未通过反重力验证（VALIDATION_REQUIRED：Verify your account to continue）。请先点「验证」完成校验后再拉额度。",
          "validation_required",
        );
      }
      if (parsed.tosViolation) {
        throw new RtError("该账号服务受限（TOS_VIOLATION），无法拉取额度。", "tos_violation");
      }
    }
    diagnostics.push(
      host.replace("https://", "") + " → HTTP " + attempt.status + " " + attempt.text.slice(0, 180).replace(/\s+/g, " "),
    );
  }
  throw new RtError(
    "两个入口都没有返回额度组。\n" + diagnostics.join("\n"),
    "quota_unavailable",
  );
}

module.exports = {
  createVault,
  createOAuthClientStore,
  parseOAuthClientJson,
  testOAuthClientCredentials,
  setDefaultClientCredentials,
  getDefaultClientSummary,
  parseCandidates,
  candidateFromManual,
  refreshAccessToken,
  fetchIdentity,
  verifyRefreshTokenIdentity,
  fetchQuota,
  checkAntigravityAccount,
  loadCodeAssist,
  fetchAvailableModels,
  probeInferencePing,
  pickCheapestPingModels,
  parseRpcError,
  summarizeBanReason,
  resolveTierLabel,
  summarizeIneligibleCode,
  quotaGroupsFrom,
  classifyQuotaCompleteness,
  buildCpaAuthEntry,
  sanitizeCpaFilename,
  clientTitle,
  clientByLabel,
  maskToken,
  KNOWN_CLIENTS,
  CLIENT_TITLES,
  DEFAULT_SCOPE,
  ANTIGRAVITY_UA,
  RtError,
  TOKEN_ENDPOINT,
  QUOTA_HOSTS,
};
