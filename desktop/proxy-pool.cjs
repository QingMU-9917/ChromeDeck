"use strict";

/**
 * DPAPI 加密代理池（<数据目录>/credentials/proxy-pool.json）。
 *
 * - 支持批量导入多行代理（http/https/socks5/socks5h 及 IP:端口:用户:密码 简写，支持 #名称 或 名称|代理）；
 * - 代理账密经 Windows DPAPI 加密保存，前端列表仅拿脱敏地址与延迟/地区指标；
 * - 支持单条/全量测速、编辑后同步所有绑定账号、轮询平均分配给选中或未分配账号。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeProxyUrl, maskProxyUrl } = require("./secrets.cjs");

const POOL_VERSION = 1;
const POOL_FILE = path.join("credentials", "proxy-pool.json");

function parseProxyLines(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const lineNo = i + 1;

    let name = "";
    let addr = raw;

    // 支持 `名称|代理` 或 `代理 #名称`
    const pipeIdx = raw.indexOf("|");
    if (pipeIdx > 0 && !raw.slice(0, pipeIdx).includes("://")) {
      name = raw.slice(0, pipeIdx).trim();
      addr = raw.slice(pipeIdx + 1).trim();
    } else {
      const hashIdx = raw.indexOf(" #");
      if (hashIdx > 0) {
        name = raw.slice(hashIdx + 2).trim();
        addr = raw.slice(0, hashIdx).trim();
      }
    }

    let proxyUrl;
    try {
      proxyUrl = normalizeProxyUrl(addr);
    } catch (err) {
      throw new Error(`第 ${lineNo} 行代理格式无效：${err.message || err}`);
    }
    if (!proxyUrl) continue;

    let protocol = "http";
    let hostLabel = "";
    try {
      const u = new URL(proxyUrl);
      protocol = u.protocol.replace(/:$/, "").toLowerCase();
      hostLabel = `${u.hostname}:${u.port}`;
    } catch { /* ignore */ }

    out.push({
      name: name || hostLabel || "未命名代理",
      proxyUrl,
      maskedUrl: maskProxyUrl(proxyUrl),
      protocol,
    });
  }

  if (out.length === 0) {
    throw new Error("没有解析出任何有效代理行。支持 http://user:pass@ip:port、socks5://... 或 ip:port:user:pass。");
  }
  return out;
}

function createProxyPool({ directory, cipher = null }) {
  const file = path.join(directory, POOL_FILE);
  const encryptionOn = () => Boolean(cipher && cipher.available && cipher.encrypt && cipher.decrypt);

  function empty() {
    return { version: POOL_VERSION, encrypted: false, items: [] };
  }

  function encodeSecret(proxyUrl) {
    return encryptionOn() ? { c: cipher.encrypt(proxyUrl) } : { p: proxyUrl };
  }

  function decodeSecret(slot) {
    if (!slot || typeof slot !== "object") return "";
    if (typeof slot.p === "string") return slot.p;
    if (typeof slot.c === "string") {
      if (!cipher) throw new Error("当前环境无法解密代理凭据。");
      return cipher.decrypt(slot.c);
    }
    return "";
  }

  function readRaw() {
    if (!fs.existsSync(file)) return empty();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || !Array.isArray(parsed.items)) throw new Error("代理池结构无效");
      return {
        version: POOL_VERSION,
        encrypted: Boolean(parsed.encrypted),
        items: parsed.items,
      };
    } catch (err) {
      const backup = file + ".broken-" + Date.now();
      try { fs.renameSync(file, backup); } catch { /* ignore */ }
      throw new Error("代理池文件无法读取，已备份到 " + path.basename(backup) + "：" + String(err.message || err));
    }
  }

  function writeRaw(pool) {
    if (encryptionOn() && !pool.encrypted) {
      for (const item of pool.items) {
        if (item.secret && typeof item.secret.p === "string") {
          item.secret = { c: cipher.encrypt(item.secret.p) };
        }
      }
      pool.encrypted = true;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  function toPublic(item) {
    return {
      id: item.id,
      name: item.name || item.maskedUrl || "未命名代理",
      maskedUrl: item.maskedUrl || "",
      protocol: item.protocol || "http",
      exitIp: item.exitIp || "",
      exitRegion: item.exitRegion || "",
      latencyMs: typeof item.latencyMs === "number" ? item.latencyMs : null,
      lastOk: typeof item.lastOk === "boolean" ? item.lastOk : null,
      lastError: item.lastError || "",
      checkedAt: item.checkedAt || "",
      notes: item.notes || "",
      createdAt: item.createdAt || "",
    };
  }

  function list() {
    const pool = readRaw();
    return {
      encrypted: encryptionOn() || Boolean(pool.encrypted),
      items: pool.items.map(toPublic),
    };
  }

  function getSecret(id) {
    const pool = readRaw();
    const item = pool.items.find((x) => x.id === id);
    if (!item) return null;
    return {
      ...toPublic(item),
      proxyUrl: decodeSecret(item.secret),
    };
  }

  function upsertOne(input) {
    const proxyUrl = normalizeProxyUrl(input?.proxyUrl || "");
    if (!proxyUrl) throw new Error("请填写有效的代理地址。");
    const maskedUrl = maskProxyUrl(proxyUrl);
    let protocol = "http";
    let hostLabel = "";
    try {
      const u = new URL(proxyUrl);
      protocol = u.protocol.replace(/:$/, "").toLowerCase();
      hostLabel = `${u.hostname}:${u.port}`;
    } catch { /* ignore */ }

    const pool = readRaw();
    const now = new Date().toISOString();
    const id = String(input?.id || "").trim();
    if (id) {
      const idx = pool.items.findIndex((x) => x.id === id);
      if (idx === -1) throw new Error("未找到该代理条目。");
      const prev = pool.items[idx];
      pool.items[idx] = {
        ...prev,
        name: String(input?.name || "").trim() || prev.name || hostLabel,
        maskedUrl,
        protocol,
        notes: String(input?.notes ?? prev.notes ?? "").trim(),
        secret: encodeSecret(proxyUrl),
      };
      writeRaw(pool);
      return toPublic(pool.items[idx]);
    }

    // 按完整规范化代理去重
    const dup = pool.items.find((x) => {
      try { return decodeSecret(x.secret) === proxyUrl; } catch { return false; }
    });
    if (dup) {
      if (input?.name && String(input.name).trim()) dup.name = String(input.name).trim();
      writeRaw(pool);
      return toPublic(dup);
    }

    const entry = {
      id: crypto.randomUUID(),
      name: String(input?.name || "").trim() || hostLabel || "未命名代理",
      maskedUrl,
      protocol,
      exitIp: String(input?.exitIp || ""),
      exitRegion: String(input?.exitRegion || ""),
      latencyMs: null,
      lastOk: null,
      lastError: "",
      checkedAt: "",
      notes: String(input?.notes || "").trim(),
      createdAt: now,
      secret: encodeSecret(proxyUrl),
    };
    pool.items.push(entry);
    writeRaw(pool);
    return toPublic(entry);
  }

  function importBatch(rawText) {
    const parsed = parseProxyLines(rawText);
    const pool = readRaw();
    const existingUrls = new Map();
    for (const item of pool.items) {
      try { existingUrls.set(decodeSecret(item.secret), item); } catch { /* ignore */ }
    }

    let created = 0;
    let updated = 0;
    const now = new Date().toISOString();
    for (const row of parsed) {
      const hit = existingUrls.get(row.proxyUrl);
      if (hit) {
        if (row.name && row.name !== hit.name) {
          hit.name = row.name;
          updated += 1;
        }
      } else {
        const entry = {
          id: crypto.randomUUID(),
          name: row.name,
          maskedUrl: row.maskedUrl,
          protocol: row.protocol,
          exitIp: "",
          exitRegion: "",
          latencyMs: null,
          lastOk: null,
          lastError: "",
          checkedAt: "",
          notes: "",
          createdAt: now,
          secret: encodeSecret(row.proxyUrl),
        };
        pool.items.push(entry);
        existingUrls.set(row.proxyUrl, entry);
        created += 1;
      }
    }
    writeRaw(pool);
    return { total: parsed.length, created, updated, items: pool.items.map(toPublic) };
  }

  function updateProbe(id, result) {
    const pool = readRaw();
    const item = pool.items.find((x) => x.id === id);
    if (!item) return null;
    item.checkedAt = new Date().toISOString();
    if (result.ok) {
      item.lastOk = true;
      item.lastError = "";
      item.exitIp = String(result.ip || "");
      item.exitRegion = String(result.loc || "");
      item.latencyMs = Number(result.latencyMs) || 0;
    } else {
      item.lastOk = false;
      item.lastError = String(result.error || "连接失败");
      item.latencyMs = null;
    }
    writeRaw(pool);
    return toPublic(item);
  }

  function remove(id) {
    const pool = readRaw();
    const before = pool.items.length;
    pool.items = pool.items.filter((x) => x.id !== id);
    if (pool.items.length === before) return false;
    writeRaw(pool);
    return true;
  }

  return { file, list, getSecret, upsertOne, importBatch, updateProbe, remove };
}

module.exports = {
  createProxyPool,
  parseProxyLines,
};
