"use strict";

/**
 * 账号敏感凭据库（密码 / 2FA TOTP 密钥 / 恢复码 / 单号代理地址）。
 *
 * 落盘位置：<数据目录>/credentials/secrets-vault.json
 * 每条记录整条经 Electron safeStorage（Windows DPAPI）加密，与明文 SQLite 物理隔离。
 * 不直接依赖 electron，方便跑纯 Node 单测。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const VAULT_VERSION = 1;
const SECRETS_FILE = path.join("credentials", "secrets-vault.json");
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// ---------------------------------------------------------------- Base32 & TOTP (RFC 6238)

function parseTotpInput(raw) {
  const text = String(raw || "").trim();
  if (!text) {
    return { secret: "", digits: 6, period: 30, algorithm: "SHA1" };
  }
  if (/^otpauth:\/\//i.test(text)) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      throw new Error("2FA otpauth:// 链接格式无效。");
    }
    const secret = normalizeBase32(parsed.searchParams.get("secret") || "");
    if (!secret) throw new Error("otpauth:// 链接里缺少 secret 参数。");
    const digits = Number(parsed.searchParams.get("digits") || 6);
    const period = Number(parsed.searchParams.get("period") || 30);
    const algo = String(parsed.searchParams.get("algorithm") || "SHA1").toUpperCase();
    return {
      secret,
      digits: digits === 8 ? 8 : 6,
      period: period >= 10 && period <= 120 ? Math.floor(period) : 30,
      algorithm: ["SHA1", "SHA256", "SHA512"].includes(algo) ? algo : "SHA1",
    };
  }
  const secret = normalizeBase32(text);
  if (!secret) throw new Error("2FA 密钥不是有效的 Base32 字符串。");
  return { secret, digits: 6, period: 30, algorithm: "SHA1" };
}

function normalizeBase32(value) {
  const cleaned = String(value || "")
    .toUpperCase()
    .replace(/[\s\-_]+/g, "")
    .replace(/=+$/, "");
  if (!cleaned) return "";
  if (!/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error("2FA 密钥只能包含 Base32 字符（A-Z 和 2-7），或粘贴 otpauth:// 链接。");
  }
  if (cleaned.length < 8) {
    throw new Error("2FA 密钥长度过短，请检查是否粘贴完整。");
  }
  return cleaned;
}

function decodeBase32(base32) {
  const clean = normalizeBase32(base32);
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) throw new Error("无效的 Base32 字符。");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(secret, options = {}) {
  const digits = options.digits === 8 ? 8 : 6;
  const period = Number(options.period) >= 10 ? Number(options.period) : 30;
  const algorithm = ["SHA1", "SHA256", "SHA512"].includes(String(options.algorithm || "SHA1").toUpperCase())
    ? String(options.algorithm || "SHA1").toUpperCase()
    : "SHA1";
  const nowMs = options.now ?? Date.now();
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / period);
  const remaining = period - (epochSec % period);

  const key = decodeBase32(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac(algorithm.toLowerCase(), key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const code = String(binary % (10 ** digits)).padStart(digits, "0");
  return { code, remaining, period, digits };
}

// ---------------------------------------------------------------- Proxy URL normalize/mask

function normalizeProxyUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";

  // Support shorthand `host:port:user:pass` or `host:port`
  let normalized = text;
  if (!/^[a-z0-9+.-]+:\/\//i.test(normalized)) {
    const colonParts = normalized.split(":");
    if (colonParts.length === 4 && /^\d+$/.test(colonParts[1])) {
      const [host, port, user, pass] = colonParts;
      normalized = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    } else if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
      normalized = `http://${normalized}`;
    } else {
      throw new Error("代理格式应为 http://[用户:密码@]主机:端口 或 socks5://[用户:密码@]主机:端口。");
    }
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("代理地址格式无效，请检查主机名、端口或特殊字符。");
  }
  const proto = parsed.protocol.toLowerCase();
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(proto)) {
    throw new Error("代理协议仅支持 http、https、socks5 或 socks5h。");
  }
  if (!parsed.hostname || !parsed.port) {
    throw new Error("代理地址须包含完整的主机名和端口号。");
  }
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("代理端口号无效（应为 1～65535）。");
  }
  return parsed.href.replace(/\/$/, "");
}

function maskProxyUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    const proto = parsed.protocol.replace(/:$/, "");
    const auth = parsed.username ? "***@" : "";
    return `${proto}://${auth}${parsed.hostname}:${parsed.port}`;
  } catch {
    return "已配置代理";
  }
}

// ---------------------------------------------------------------- Encrypted Vault

function createSecretsVault(options) {
  const directory = options.directory;
  const cipher = options.cipher || null;
  const file = path.join(directory, SECRETS_FILE);
  const encryptionOn = () => Boolean(cipher && cipher.available && cipher.encrypt && cipher.decrypt);

  function empty() {
    return { version: VAULT_VERSION, encrypted: false, entries: {} };
  }

  function readRaw() {
    if (!fs.existsSync(file)) return empty();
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
      try { fs.renameSync(file, backup); } catch { /* ignore */ }
      throw new Error("安全凭据库无法读取，已备份到 " + path.basename(backup) + "。" + String(error));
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
    return encryptionOn() ? { c: cipher.encrypt(text) } : { p: text };
  }

  function decode(slot) {
    if (!slot || typeof slot !== "object") throw new Error("凭据条目为空");
    if (typeof slot.p === "string") return JSON.parse(slot.p);
    if (typeof slot.c === "string") {
      if (!cipher) throw new Error("当前环境无法解密安全凭据（缺少加密后端）");
      return JSON.parse(cipher.decrypt(slot.c));
    }
    throw new Error("凭据条目格式不正确");
  }

  function get(accountId) {
    const vault = readRaw();
    const slot = vault.entries[accountId];
    if (!slot) return null;
    try {
      return decode(slot);
    } catch (error) {
      throw new Error("该账号的安全凭据无法解密：" + String(error.message || error));
    }
  }

  function put(accountId, input) {
    const totpParsed = parseTotpInput(input.totpSecret || "");
    const proxyUrl = normalizeProxyUrl(input.proxyUrl || "");
    const record = {
      password: String(input.password || ""),
      totpSecret: totpParsed.secret,
      totpDigits: Number(input.totpDigits) === 8 ? 8 : totpParsed.digits,
      totpPeriod: Number(input.totpPeriod) >= 10 ? Number(input.totpPeriod) : totpParsed.period,
      totpAlgorithm: input.totpAlgorithm || totpParsed.algorithm || "SHA1",
      recoveryCodes: String(input.recoveryCodes || "").trim(),
      proxyUrl,
      updatedAt: new Date().toISOString(),
    };
    const isEmpty = !record.password && !record.totpSecret && !record.recoveryCodes && !record.proxyUrl;
    const vault = readRaw();
    if (isEmpty) {
      if (vault.entries[accountId]) {
        delete vault.entries[accountId];
        writeRaw(vault);
      }
      return null;
    }
    vault.entries[accountId] = encode(record);
    if (encryptionOn() && !vault.encrypted) {
      for (const [id, slot] of Object.entries(vault.entries)) {
        if (typeof slot.p === "string") {
          vault.entries[id] = { c: cipher.encrypt(slot.p) };
        }
      }
      vault.encrypted = true;
    }
    writeRaw(vault);
    return record;
  }

  function remove(accountId) {
    const vault = readRaw();
    if (!vault.entries[accountId]) return false;
    delete vault.entries[accountId];
    writeRaw(vault);
    return true;
  }

  function summaryOf(accountId, record, encrypted) {
    return {
      accountId,
      hasPassword: Boolean(record?.password),
      hasTotp: Boolean(record?.totpSecret),
      totpPeriod: record?.totpSecret ? (Number(record?.totpPeriod) || 30) : 30,
      hasRecoveryCodes: Boolean(record?.recoveryCodes),
      hasProxy: Boolean(record?.proxyUrl),
      proxyDisplay: maskProxyUrl(record?.proxyUrl || ""),
      updatedAt: record?.updatedAt || "",
      encrypted,
    };
  }

  function listSummaries() {
    const vault = readRaw();
    const encrypted = encryptionOn() || Boolean(vault.encrypted);
    const items = [];
    const failures = [];
    for (const [accountId, slot] of Object.entries(vault.entries)) {
      try {
        const record = decode(slot);
        items.push(summaryOf(accountId, record, encrypted));
      } catch (error) {
        failures.push({ accountId, error: String(error.message || error) });
      }
    }
    return { items, failures, encrypted };
  }

  return { file, get, put, remove, listSummaries, summaryOf };
}

module.exports = {
  createSecretsVault,
  parseTotpInput,
  normalizeBase32,
  generateTotp,
  normalizeProxyUrl,
  maskProxyUrl,
};
