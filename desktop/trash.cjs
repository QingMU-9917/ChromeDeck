"use strict";

/**
 * 账号删除回收站备份（<数据目录>/trash-backup.json）：
 * - 删除单号或批量删除前自动快照账号资料、DPAPI 加密凭据与 RT 令牌；
 * - 默认保留最近 7 天（最多 100 条），支持按批次或单条一键撤销恢复，原 UUID 保持不变（可自动重连未删 Profile）。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const TRASH_FILENAME = "trash-backup.json";
const MAX_ENTRIES = 100;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function createTrashStore({ directory, cipher }) {
  const file = path.join(directory, TRASH_FILENAME);

  function encryptPayload(obj) {
    if (!obj) return null;
    const raw = JSON.stringify(obj);
    if (cipher?.available) {
      return { enc: "dpapi", data: cipher.encrypt(raw) };
    }
    return { enc: "plain", data: raw };
  }

  function decryptPayload(box) {
    if (!box || !box.data) return null;
    try {
      const raw = box.enc === "dpapi" && cipher?.available
        ? cipher.decrypt(box.data)
        : box.data;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function readAllRaw() {
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      const cutoff = Date.now() - RETENTION_MS;
      return items
        .filter((it) => it && it.account?.id && it.account?.email && (!it.deletedAt || Date.parse(it.deletedAt) >= cutoff))
        .slice(0, MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  function writeAllRaw(items) {
    fs.mkdirSync(directory, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: items.slice(0, MAX_ENTRIES) }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  function backupMany(records, { reason = "delete" } = {}) {
    if (!Array.isArray(records) || records.length === 0) return { batchId: "", count: 0 };
    const batchId = crypto.randomUUID();
    const deletedAt = new Date().toISOString();
    const existing = readAllRaw();
    const additions = [];
    for (const rec of records) {
      if (!rec?.account?.id || !rec?.account?.email) continue;
      additions.push({
        trashId: crypto.randomUUID(),
        batchId,
        deletedAt,
        reason,
        account: { ...rec.account },
        hadSecrets: Boolean(rec.secrets && (rec.secrets.password || rec.secrets.totpSecret || rec.secrets.proxyUrl)),
        hadRt: Boolean(rec.rt && rec.rt.refreshToken),
        secretsBox: encryptPayload(rec.secrets || null),
        rtBox: encryptPayload(rec.rt || null),
      });
    }
    if (additions.length === 0) return { batchId: "", count: 0 };
    writeAllRaw([...additions, ...existing]);
    return { batchId, count: additions.length };
  }

  function listSummaries() {
    return readAllRaw().map((it) => ({
      trashId: it.trashId,
      batchId: it.batchId,
      deletedAt: it.deletedAt,
      reason: it.reason || "delete",
      accountId: it.account.id,
      email: it.account.email,
      name: it.account.name || "",
      accountGroup: it.account.accountGroup || "",
      region: it.account.region || "",
      tags: Array.isArray(it.account.tags) ? it.account.tags : [],
      hadSecrets: Boolean(it.hadSecrets),
      hadRt: Boolean(it.hadRt),
    }));
  }

  function popEntries({ batchId = "", trashIds = [] } = {}) {
    const all = readAllRaw();
    const idSet = new Set(Array.isArray(trashIds) ? trashIds.map(String) : []);
    const matched = [];
    const remaining = [];
    for (const it of all) {
      const hit = (batchId && it.batchId === batchId) || (idSet.size > 0 && idSet.has(it.trashId));
      if (hit) {
        matched.push({
          trashId: it.trashId,
          batchId: it.batchId,
          deletedAt: it.deletedAt,
          account: it.account,
          secrets: decryptPayload(it.secretsBox),
          rt: decryptPayload(it.rtBox),
        });
      } else {
        remaining.push(it);
      }
    }
    if (matched.length > 0) writeAllRaw(remaining);
    return matched;
  }

  function clear() {
    const prev = readAllRaw().length;
    writeAllRaw([]);
    return { cleared: prev };
  }

  return { file, backupMany, listSummaries, popEntries, clear };
}

module.exports = { createTrashStore, TRASH_FILENAME };
