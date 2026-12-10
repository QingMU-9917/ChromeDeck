"use strict";

/**
 * 跨机整库加密备份与还原模块（.cdeck · AES-256-GCM + scrypt 口令派生）。
 *
 * 解决 Windows DPAPI 密钥绑定单机用户、换电脑后密码/2FA/RT/代理池无法直接拷贝解密的问题：
 * - 导出时解密全部凭据并打包进内存 JSON，再用用户自定义口令经 scrypt + AES-256-GCM 认证加密落盘；
 * - 还原时校验口令与 GCM 认证标签，支持「合并（默认，不删现有号）」与「覆盖」两种模式，
 *   全部凭据自动以目标机器的 Windows DPAPI 重新加密入库。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const zlib = require("node:zlib");

const BACKUP_MAGIC = "CHROMEDECK_BACKUP_V1";
const MIN_PASSPHRASE_LEN = 6;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

function encryptBackupPayload(payloadObj, passphrase) {
  const pwd = String(passphrase || "");
  if (pwd.length < MIN_PASSPHRASE_LEN) {
    throw new Error(`加密口令至少需要 ${MIN_PASSPHRASE_LEN} 个字符。`);
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pwd, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  });
  const plainJson = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const compressed = zlib.gzipSync(plainJson, { level: 6 });

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(BACKUP_MAGIC, "utf8"));
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();

  return JSON.stringify({
    magic: BACKUP_MAGIC,
    version: 1,
    createdAt: new Date().toISOString(),
    kdf: "scrypt",
    kdfParams: SCRYPT_PARAMS,
    cipher: "aes-256-gcm",
    compression: "gzip",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  }, null, 2) + "\n";
}

function decryptBackupEnvelope(rawText, passphrase) {
  const pwd = String(passphrase || "");
  if (!pwd) throw new Error("请输入备份文件的解密口令。");

  let env;
  try {
    env = JSON.parse(String(rawText || "").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("备份文件格式无效（不是合法的 .cdeck 文件）。");
  }
  if (!env || env.magic !== BACKUP_MAGIC || !env.salt || !env.iv || !env.tag || !env.ciphertext) {
    throw new Error("备份文件标识不匹配或结构不完整。");
  }
  const kp = env.kdfParams || SCRYPT_PARAMS;
  const N = Number(kp.N) || SCRYPT_PARAMS.N;
  const r = Number(kp.r) || SCRYPT_PARAMS.r;
  const p = Number(kp.p) || SCRYPT_PARAMS.p;
  const keylen = Number(kp.keylen) || 32;
  if (N > 65536 || r > 16 || p > 8 || keylen !== 32) {
    throw new Error("备份文件密钥派生参数超出安全范围。");
  }

  const salt = Buffer.from(env.salt, "base64");
  const iv = Buffer.from(env.iv, "base64");
  const tag = Buffer.from(env.tag, "base64");
  const ciphertext = Buffer.from(env.ciphertext, "base64");
  const key = crypto.scryptSync(pwd, salt, keylen, { N, r, p });

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(BACKUP_MAGIC, "utf8"));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const rawBuf = env.compression === "gzip" ? zlib.gunzipSync(decrypted) : decrypted;
    const payload = JSON.parse(rawBuf.toString("utf8"));
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.accounts)) {
      throw new Error("内部数据结构异常");
    }
    return payload;
  } catch (err) {
    if (String(err?.message || "").includes("内部数据结构")) throw err;
    throw new Error("解密失败：口令错误或 .cdeck 备份文件已被篡改/损坏。");
  }
}

const PORTABLE_SETTING_KEYS = [
  "defaultLaunchUrl",
  "defaultNetworkMode",
  "autoFloating",
  "autoFill",
  "preventWebRtcLeak",
  "varyWindowSize",
  "matchRegionLang",
  "enableFingerprintSeed",
  "defaultNewAccountEngine",
  "autoQuotaEnabled",
  "autoQuotaIntervalMin",
  "preferSocks5Export",
  "classificationMode",
  "customGroups",
  "theme",
  "customAccent",
  "uiLanguage",
  "minimalMode",
  "checkUpdatesEnabled",
  "minimizeToTray",
];

function collectWorkspaceSnapshot({
  store,
  secretsVault,
  rtVault,
  proxyPool,
  settingsStore,
  oauthClientStore,
  appVersion = "0.11.0",
}) {
  const accountsRaw = store.list();
  const accounts = [];
  const secretsByEmail = {};
  const rtByEmail = {};

  for (const acc of accountsRaw) {
    const usage = store.usageDetails(acc.id);
    accounts.push({
      ...acc,
      quotas: usage?.quotas || [],
      tokens: usage?.tokens || [],
    });
    const emailKey = String(acc.email || "").toLowerCase();
    try {
      const sec = secretsVault?.get(acc.id);
      if (sec && (sec.password || sec.totpSecret || sec.recoveryCodes || sec.proxyUrl)) {
        secretsByEmail[emailKey] = {
          password: sec.password || "",
          totpSecret: sec.totpSecret || "",
          totpDigits: sec.totpDigits || 6,
          totpPeriod: sec.totpPeriod || 30,
          totpAlgorithm: sec.totpAlgorithm || "SHA1",
          recoveryCodes: sec.recoveryCodes || "",
          proxyUrl: sec.proxyUrl || "",
        };
      }
    } catch { /* skip unreadable */ }

    try {
      const rec = rtVault?.get(acc.id);
      if (rec && rec.refreshToken) {
        rtByEmail[emailKey] = {
          email: rec.email || acc.email,
          refreshToken: rec.refreshToken,
          clientId: rec.clientId || "",
          clientSecret: rec.clientSecret || "",
          clientLabel: rec.clientLabel || "antigravity",
          projectId: rec.projectId || "",
          scope: rec.scope || "",
          tierLabel: rec.tierLabel || "",
          tierId: rec.tierId || "",
          checkStatus: rec.checkStatus || "",
          savedAt: rec.savedAt || "",
        };
      }
    } catch { /* skip unreadable */ }
  }

  const proxies = [];
  if (proxyPool) {
    for (const item of proxyPool.list().items || []) {
      try {
        const full = proxyPool.getSecret(item.id);
        if (full?.proxyUrl) {
          proxies.push({
            oldId: item.id,
            name: full.name,
            proxyUrl: full.proxyUrl,
            exitIp: full.exitIp || "",
            exitRegion: full.exitRegion || "",
            notes: full.notes || "",
          });
        }
      } catch { /* skip unreadable */ }
    }
  }

  const curSettings = settingsStore ? settingsStore.get() : {};
  const portableSettings = {};
  for (const k of PORTABLE_SETTING_KEYS) {
    if (curSettings[k] !== undefined) portableSettings[k] = curSettings[k];
  }

  let oauthClient = null;
  if (oauthClientStore) {
    try {
      const oc = oauthClientStore.get();
      if (oc && (oc.clientId || oc.clientSecret)) {
        oauthClient = { clientId: oc.clientId || "", clientSecret: oc.clientSecret || "" };
      }
    } catch { /* ignore */ }
  }

  return {
    exportedAt: new Date().toISOString(),
    appVersion,
    counts: {
      accounts: accounts.length,
      secrets: Object.keys(secretsByEmail).length,
      rt: Object.keys(rtByEmail).length,
      proxies: proxies.length,
    },
    accounts,
    secretsByEmail,
    rtByEmail,
    proxies,
    settings: portableSettings,
    oauthClient,
  };
}

function restoreWorkspaceSnapshot(payload, {
  store,
  secretsVault,
  rtVault,
  proxyPool,
  settingsStore,
  oauthClientStore,
  mode = "merge",
}) {
  const isReplace = mode === "replace";
  const stats = {
    accountsCreated: 0,
    accountsUpdated: 0,
    secretsRestored: 0,
    rtRestored: 0,
    proxiesRestored: 0,
    quotasRestored: 0,
    settingsRestored: false,
  };

  // 1. 恢复代理池并建立 oldProxyId -> newProxyId 映射
  const proxyIdMap = new Map();
  if (proxyPool && Array.isArray(payload.proxies)) {
    if (isReplace) {
      for (const existing of proxyPool.list().items || []) {
        try { proxyPool.remove(existing.id); } catch { /* ignore */ }
      }
    }
    const existingByMasked = new Map();
    for (const item of proxyPool.list().items || []) {
      existingByMasked.set(`${item.name}|${item.maskedUrl}`, item.id);
    }
    for (const p of payload.proxies) {
      if (!p?.proxyUrl) continue;
      try {
        const upserted = proxyPool.upsertOne({
          name: p.name || "",
          proxyUrl: p.proxyUrl,
          notes: p.notes || "",
        });
        if (p.oldId && upserted?.id) proxyIdMap.set(p.oldId, upserted.id);
        stats.proxiesRestored += 1;
      } catch { /* ignore invalid proxy */ }
    }
  }

  // 2. 若覆盖模式，先清理当前库里不在备份中的旧账号
  if (isReplace) {
    const incomingEmails = new Set(payload.accounts.map((a) => String(a?.email || "").trim().toLowerCase()));
    for (const cur of store.list()) {
      if (!incomingEmails.has(cur.email.toLowerCase())) {
        try { secretsVault?.remove(cur.id); } catch { /* ignore */ }
        try { rtVault?.remove(cur.id); } catch { /* ignore */ }
        try { store.deleteAccount(cur.id); } catch { /* ignore */ }
      }
    }
  }

  // 3. 逐条恢复账号 + 额度 + 密码/2FA + RT
  for (const acc of payload.accounts || []) {
    const email = String(acc?.email || "").trim().toLowerCase();
    if (!email) continue;
    const draft = { ...acc };
    delete draft.id;
    delete draft.rowOrder;
    delete draft.lastOpenedAt;
    delete draft.quotas;
    delete draft.tokens;
    delete draft.verifyRound;
    delete draft.hasBrowserProfile;
    if (draft.proxyId && proxyIdMap.has(draft.proxyId)) {
      draft.proxyId = proxyIdMap.get(draft.proxyId);
    }

    const existing = store.getByEmail(email);
    let savedAcc;
    if (existing) {
      savedAcc = store.save(draft, existing.id);
      stats.accountsUpdated += 1;
    } else {
      savedAcc = store.save(draft, null);
      stats.accountsCreated += 1;
    }

    for (const q of acc.quotas || []) {
      try {
        store.saveUsage(savedAcc.id, {
          kind: "quota",
          source: q.source || "rt_sync",
          observedAt: q.observedAt,
          group: q.group,
          fivePercent: q.fivePercent == null ? "" : String(q.fivePercent),
          fiveReset: q.fiveReset || "",
          weekPercent: q.weekPercent == null ? "" : String(q.weekPercent),
          weekReset: q.weekReset || "",
        });
        stats.quotasRestored += 1;
      } catch { /* ignore */ }
    }

    const sec = payload.secretsByEmail?.[email];
    if (sec && secretsVault) {
      try {
        secretsVault.put(savedAcc.id, sec);
        stats.secretsRestored += 1;
      } catch { /* ignore */ }
    }

    const rtRec = payload.rtByEmail?.[email];
    if (rtRec && rtRec.refreshToken && rtVault) {
      try {
        rtVault.put(savedAcc.id, {
          ...rtRec,
          email: savedAcc.email,
          savedAt: rtRec.savedAt || new Date().toISOString(),
        });
        stats.rtRestored += 1;
      } catch { /* ignore */ }
    }
  }

  // 4. 恢复可移植设置与 OAuth 客户端凭据
  if (settingsStore && payload.settings && typeof payload.settings === "object") {
    const patch = {};
    for (const k of PORTABLE_SETTING_KEYS) {
      if (payload.settings[k] !== undefined) patch[k] = payload.settings[k];
    }
    if (Object.keys(patch).length > 0) {
      settingsStore.save(patch);
      stats.settingsRestored = true;
    }
  }
  if (oauthClientStore && payload.oauthClient && (payload.oauthClient.clientId || payload.oauthClient.clientSecret)) {
    try {
      oauthClientStore.save({
        clientId: payload.oauthClient.clientId || "",
        clientSecret: payload.oauthClient.clientSecret || "",
        keepExistingSecret: false,
      });
    } catch { /* ignore */ }
  }

  return stats;
}

function writeEncryptedBackupFile(filePath, payloadObj, passphrase) {
  const content = encryptBackupPayload(payloadObj, passphrase);
  fs.writeFileSync(filePath, content, "utf8");
  return { filePath, bytes: Buffer.byteLength(content, "utf8") };
}

function readEncryptedBackupFile(filePath, passphrase) {
  const raw = fs.readFileSync(filePath, "utf8");
  return decryptBackupEnvelope(raw, passphrase);
}

module.exports = {
  BACKUP_MAGIC,
  MIN_PASSPHRASE_LEN,
  encryptBackupPayload,
  decryptBackupEnvelope,
  collectWorkspaceSnapshot,
  restoreWorkspaceSnapshot,
  writeEncryptedBackupFile,
  readEncryptedBackupFile,
};
