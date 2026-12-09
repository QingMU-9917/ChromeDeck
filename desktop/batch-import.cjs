"use strict";

/**
 * 批量卡密 / 文本账号解析器（兼容 cards-*.txt、2fa_floating、冒号分隔与 AGY JSON 格式）：
 * - 支持分隔符：----（2 个及以上短横线）、Tab、|、;、,、中文冒号（：）、英文冒号（:）或多空格
 * - 冒号切分自动保护 otpauth:// 与 http(s):// / socks5:// 协议串，并能从右侧锚定结构化列以还原含冒号的密码
 * - 2 列：email----password / email----refresh_token / email:refresh_token
 * - 3 列：email----password----2fa_secret（自动识别第 3 列是 2FA / 辅助邮箱 / RT）
 * - 4 列：email----password----2fa_secret----recovery_email（自动兼容列顺序互换）
 * - 5 列：email----password----2fa_secret----recovery_email----refresh_token
 */

const { normalizeEmail } = require("./store.cjs");
const { parseTotpInput } = require("./secrets.cjs");

const PROTOCOL_TOKEN_RE = /(?:otpauth:\/\/[^\s|;,?]+\?[^\s|;,:：]+|(?:https?|socks5h?):\/\/[^\s|;,:：]+(?:@[^\s|;,:：]+)?(?::\d+)?(?:\/[^\s|;,:：]*)?)/gi;

function protectProtocols(raw) {
  const saved = [];
  const masked = String(raw || "").replace(PROTOCOL_TOKEN_RE, (m) => {
    const idx = saved.length;
    saved.push(m);
    return `__CAW_PROTO_${idx}__`;
  });
  const restore = (s) => String(s || "").replace(/__CAW_PROTO_(\d+)__/g, (_, i) => saved[Number(i)] || "");
  return { masked, restore };
}

function splitByColonSmart(line) {
  const { masked, restore } = protectProtocols(line.trim());

  // 1) 优先中文全角冒号「：」或连续多冒号「::」
  for (const re of [/\s*：\s*/, /\s*:{2,}\s*/]) {
    if (re.test(masked)) {
      const parts = masked.split(re).map((p) => restore(p.trim())).filter((p) => p !== "");
      if (parts.length >= 2) return parts;
    }
  }

  // 2) 单英文冒号「:」：仅在首段是有效邮箱时启用，并从右侧锚定 RT / 辅邮 / TOTP，中间碎片回拼为完整密码
  const firstColon = masked.indexOf(":");
  if (firstColon > 0) {
    const head = restore(masked.slice(0, firstColon).trim());
    if (looksLikeEmail(head)) {
      const rawParts = masked.split(":").map((p) => restore(p.trim()));
      const emailPart = rawParts[0];
      const tail = rawParts.slice(1);
      if (tail.length === 1) {
        return [emailPart, tail[0]].filter(Boolean);
      }
      // 从右往左剥离可明确识别的结构化字段（RT / 辅助邮箱 / 2FA 密钥），剩余左侧拼回密码
      const structuredRight = [];
      let end = tail.length;
      while (end > 0) {
        const cand = tail[end - 1];
        if (!cand) {
          end -= 1;
          continue;
        }
        const isStructured =
          looksLikeRefreshToken(cand) ||
          looksLikeEmail(cand) ||
          looksLikeTotp(cand);
        // 若只剩最后一个且它不是 RT/Email/otpauth，则保留给密码槽（防止普通字母数字密码被误识别为 2FA）
        if (end === 1 && !looksLikeRefreshToken(cand) && !looksLikeEmail(cand) && !/^otpauth:\/\//i.test(cand)) {
          break;
        }
        if (isStructured) {
          structuredRight.unshift(cand);
          end -= 1;
        } else {
          break;
        }
      }
      const passwordJoin = tail.slice(0, end).join(":").trim();
      const merged = [emailPart];
      if (passwordJoin) merged.push(passwordJoin);
      for (const s of structuredRight) merged.push(s);
      if (merged.length >= 2) return merged;
    }
  }
  return null;
}

function splitLine(line) {
  const trimmed = line.trim();
  const delimiters = [/\s*-{4,}\s*/, /\t+/, /\s*\|\s*/, /\s*;\s*/, /\s*,\s*/, /\s*-{2,}\s*/];
  let fallback = null;
  for (const re of delimiters) {
    const parts = trimmed.split(re).map((p) => p.trim());
    if (parts.length >= 2) {
      if (looksLikeEmail(parts[0])) return parts;
      if (!fallback) fallback = parts;
    }
  }
  const colonParts = splitByColonSmart(trimmed);
  if (colonParts && colonParts.length >= 2) return colonParts;
  if (fallback) return fallback;
  return trimmed.split(/\s+/).filter(Boolean);
}

function looksLikeEmail(text) {
  const s = String(text || "").trim();
  return /^[^\s@:：\/\\|;,]+@[^\s@:：\/\\|;,]+\.[A-Za-z0-9-]{2,}$/.test(s);
}

function looksLikeRefreshToken(text) {
  const s = String(text || "").trim();
  return s.startsWith("1//") && s.length >= 24;
}

function looksLikeTotp(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/^otpauth:\/\//i.test(s)) return true;
  const cleaned = s.toUpperCase().replace(/[\s\-_]+/g, "").replace(/=+$/, "");
  return cleaned.length >= 12 && /^[A-Z2-7]+$/.test(cleaned);
}

function parseBatchCards(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "").trim();
  if (!text) {
    throw new Error("没有解析出任何账号行。请确认每行格式如：邮箱----密码----2FA密钥 或 邮箱:密码:2FA:辅邮:RT");
  }

  // 兼容直接粘贴 AGY / antigravity_tokens.json 数组或对象格式
  if (text.startsWith("{") || text.startsWith("[")) {
    let parsedJson = null;
    try { parsedJson = JSON.parse(text); } catch { parsedJson = null; }
    if (parsedJson && typeof parsedJson === "object") {
      const list = Array.isArray(parsedJson)
        ? parsedJson
        : (Array.isArray(parsedJson.accounts) ? parsedJson.accounts : [parsedJson]);
      const jsonRows = [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== "object") continue;
        const rawEmail = String(item.email || item.account || item.user || item.mail || "").trim();
        if (!rawEmail) continue;
        let email;
        try { email = normalizeEmail(rawEmail); } catch {
          throw new Error(`JSON 第 ${i + 1} 条不是有效邮箱：${rawEmail.slice(0, 32)}`);
        }
        const totpRaw = String(item.totpSecret || item.totp_secret || item.totp || item.twoFactorSecret || "").trim();
        let totpSecret = "", totpDigits = 6, totpPeriod = 30, totpAlgorithm = "SHA1";
        if (totpRaw) {
          const t = parseTotpInput(totpRaw);
          totpSecret = t.secret;
          totpDigits = t.digits;
          totpPeriod = t.period;
          totpAlgorithm = t.algorithm;
        }
        jsonRows.push({
          email,
          password: String(item.password || "").trim(),
          totpSecret,
          totpDigits,
          totpPeriod,
          totpAlgorithm,
          recoveryEmail: String(item.recoveryEmail || item.recovery_email || "").trim().toLowerCase(),
          refreshToken: String(item.refresh_token || item.refreshToken || item.rt || "").trim(),
        });
      }
      if (jsonRows.length > 0) return jsonRows;
    }
  }

  const lines = text.split(/\r?\n/);
  const rows = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const lineNo = i + 1;
    const parts = splitLine(raw);
    if (parts.length === 0) continue;

    let email;
    try {
      email = normalizeEmail(parts[0]);
    } catch {
      throw new Error(`第 ${lineNo} 行第 1 列不是有效邮箱：${parts[0].slice(0, 32)}`);
    }

    const p1 = parts[1] ? parts[1].trim() : "";
    const skipPassSlot = Boolean(
      p1 && (looksLikeRefreshToken(p1) || looksLikeEmail(p1) || /^otpauth:\/\//i.test(p1)),
    );
    const password = skipPassSlot ? "" : p1;
    let totpRaw = "";
    let recoveryEmail = "";
    let refreshToken = "";

    const extras = (skipPassSlot ? parts.slice(1) : parts.slice(2)).map((s) => s.trim()).filter(Boolean);
    for (const item of extras) {
      if (!refreshToken && looksLikeRefreshToken(item)) {
        refreshToken = item;
      } else if (!recoveryEmail && looksLikeEmail(item)) {
        recoveryEmail = item.toLowerCase();
      } else if (!totpRaw && looksLikeTotp(item)) {
        totpRaw = item;
      } else if (!totpRaw) {
        totpRaw = item;
      } else if (!recoveryEmail) {
        recoveryEmail = item;
      }
    }

    let totpSecret = "";
    let totpDigits = 6;
    let totpPeriod = 30;
    let totpAlgorithm = "SHA1";
    if (totpRaw) {
      try {
        const parsed = parseTotpInput(totpRaw);
        totpSecret = parsed.secret;
        totpDigits = parsed.digits;
        totpPeriod = parsed.period;
        totpAlgorithm = parsed.algorithm;
      } catch (err) {
        throw new Error(`第 ${lineNo} 行（${email}）的 2FA 密钥无效：${err.message || err}`);
      }
    }

    rows.push({
      email,
      password,
      totpSecret,
      totpDigits,
      totpPeriod,
      totpAlgorithm,
      recoveryEmail,
      refreshToken,
    });
  }

  if (rows.length === 0) {
    throw new Error("没有解析出任何账号行。请确认每行格式如：邮箱----密码----2FA密钥 或 邮箱:密码:2FA:辅邮:RT");
  }
  return rows;
}

function previewBatchCards(rawText) {
  const raw = String(rawText || "").replace(/^\uFEFF/, "").trim();
  if (!raw) {
    return { ok: true, empty: true, total: 0, withPassword: 0, withTotp: 0, withRecovery: 0, withRt: 0, error: "" };
  }
  try {
    const rows = parseBatchCards(raw);
    return {
      ok: true,
      empty: false,
      total: rows.length,
      withPassword: rows.filter((r) => Boolean(r.password)).length,
      withTotp: rows.filter((r) => Boolean(r.totpSecret)).length,
      withRecovery: rows.filter((r) => Boolean(r.recoveryEmail)).length,
      withRt: rows.filter((r) => Boolean(r.refreshToken)).length,
      error: "",
    };
  } catch (err) {
    return {
      ok: false,
      empty: false,
      total: 0,
      withPassword: 0,
      withTotp: 0,
      withRecovery: 0,
      withRt: 0,
      error: String(err.message || err),
    };
  }
}

function formatAccountBundleLine(entry, options = {}) {
  const includePassword = options.includePassword !== false;
  const includeTotp = options.includeTotp !== false;
  const includeRecovery = options.includeRecovery !== false;
  const includeRt = Boolean(options.includeRt);

  const email = String(entry?.email || "").trim();
  const password = includePassword ? String(entry?.password || "").trim() : "";
  const totpSecret = includeTotp ? String(entry?.totpSecret || "").trim() : "";
  const recoveryEmail = includeRecovery ? String(entry?.recoveryEmail || "").trim() : "";
  const refreshToken = includeRt ? String(entry?.refreshToken || "").trim() : "";

  const fields = [];
  if (email) fields.push("邮箱");
  if (password) fields.push("密码");
  if (totpSecret) fields.push("2FA");
  if (recoveryEmail) fields.push("辅邮");
  if (refreshToken) fields.push("RT");

  const line = [email, password, totpSecret, recoveryEmail, refreshToken]
    .filter(Boolean)
    .join("----");

  return { line, fields, hasRt: Boolean(refreshToken) };
}

function csvCell(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const NET_LABELS = { system: "跟随本机代理", direct: "强制直连", proxy: "独立代理", unknown: "跟随本机代理" };
const AG_LABELS = {
  unknown: "未核对",
  available: "可用",
  needs_verification: "待验证",
  ineligible: "资格不符",
  restricted: "服务受限",
};
const AGE_LABELS = { unknown: "未检测", verified: "已过龄", needs_verification: "需年龄验证" };
const FAMILY_ROLE_LABELS = { manager: "管理员", member: "成员" };

/**
 * 规范化导出的代理连接串；若开启 convertProxySellerToSocks5 且为 Proxy-Seller HTTP :50100，
 * 自动转换为同账密 SOCKS5 :50101（适配 AGY 上号面板等偏好 socks5:// 的场景）。
 */
function formatProxyForExport(rawProxyUrl, options = {}) {
  const raw = String(rawProxyUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (options.convertProxySellerToSocks5 && (u.protocol === "http:" || u.protocol === "https:") && u.port === "50100") {
      const auth = u.username
        ? `${u.username}${u.password ? `:${u.password}` : ""}@`
        : "";
      return `socks5://${auth}${u.hostname}:50101`;
    }
    // 去掉 URL 默认尾部斜杠，输出干净的 protocol://user:pass@host:port
    return u.href.replace(/\/+$/, "");
  } catch {
    return raw;
  }
}

/**
 * 构建 AGY 批量上号 JSON：
 * [{"email":"user@example.com","refresh_token":"...","proxy_url":"socks5://user:pass@host:port"}]
 * 遵循最多 500 条 / 2 MiB 限制。
 */
function buildAgyBatchJson(entries, options = {}) {
  const convertProxySellerToSocks5 = Boolean(options.convertProxySellerToSocks5);
  const requireProxy = options.requireProxy !== false;
  const onlyAvailable = Boolean(options.onlyAvailable);
  const items = [];
  let skippedNoRt = 0;
  let skippedNoProxy = 0;
  let skippedBanned = 0;

  for (const entry of (Array.isArray(entries) ? entries : [])) {
    const acc = entry?.account || {};
    if (onlyAvailable && (acc.antigravityState === "restricted" || acc.antigravityState === "ineligible")) {
      skippedBanned += 1;
      continue;
    }
    const email = String(entry?.email || acc.email || "").trim();
    const rtVal = String(entry?.refreshToken || "").trim();
    if (!email || !rtVal) {
      skippedNoRt += 1;
      continue;
    }
    const proxyUrl = formatProxyForExport(entry?.proxyUrl || "", { convertProxySellerToSocks5 });
    if (requireProxy && !proxyUrl) {
      skippedNoProxy += 1;
      continue;
    }
    const row = { email, refresh_token: rtVal };
    if (proxyUrl) row.proxy_url = proxyUrl;
    items.push(row);
  }

  if (items.length === 0) {
    const parts = [];
    if (skippedNoRt > 0) parts.push(`${skippedNoRt} 个无 RT`);
    if (skippedNoProxy > 0) parts.push(`${skippedNoProxy} 个未配独立代理`);
    if (skippedBanned > 0) parts.push(`${skippedBanned} 个已封号/不符`);
    throw new Error("没有符合 AGY 批量上号条件的账号" + (parts.length ? `（已跳过：${parts.join("，")}）` : "") + "。");
  }
  if (items.length > 500) {
    throw new Error(`AGY 批量上号单次最多 500 个账号，当前选中了 ${items.length} 个，请分批勾选导出。`);
  }

  const text = JSON.stringify(items, null, 2) + "\n";
  const compactText = JSON.stringify(items);
  const bytes = Buffer.byteLength(compactText, "utf8");
  if (bytes > 2 * 1024 * 1024) {
    throw new Error(`导出 JSON 超过 2 MiB 限制（当前 ${(bytes / 1024 / 1024).toFixed(2)} MiB），请分批导出。`);
  }

  return {
    format: "agy_json",
    mime: "application/json;charset=utf-8",
    text,
    compactText,
    bytes,
    count: items.length,
    skippedNoRt,
    skippedNoProxy,
    skippedBanned,
  };
}

function buildProxyLinesExport(entries, options = {}) {
  const convertProxySellerToSocks5 = Boolean(options.convertProxySellerToSocks5);
  const uniqueOnly = options.uniqueOnly !== false;
  const seen = new Set();
  const lines = [];
  let missingCount = 0;

  for (const entry of (Array.isArray(entries) ? entries : [])) {
    const formatted = formatProxyForExport(entry?.proxyUrl || "", { convertProxySellerToSocks5 });
    if (!formatted) {
      missingCount += 1;
      continue;
    }
    if (uniqueOnly) {
      if (seen.has(formatted)) continue;
      seen.add(formatted);
    }
    lines.push(formatted);
  }
  if (lines.length === 0) {
    throw new Error("当前范围内没有任何账号绑定了独立代理。");
  }
  return {
    format: "proxy_lines",
    mime: "text/plain;charset=utf-8",
    text: lines.join("\r\n") + "\r\n",
    count: lines.length,
    missingCount,
  };
}

function buildAccountsExport(entries, options = {}) {
  const format = options.format === "csv" ? "csv" : "txt";
  const includePassword = options.includePassword !== false;
  const includeTotp = options.includeTotp !== false;
  const includeRecovery = options.includeRecovery !== false;
  const includeRt = Boolean(options.includeRt);

  let rtCount = 0;
  let missingRtCount = 0;

  if (format === "txt") {
    const lines = [];
    for (const item of entries) {
      const formatted = formatAccountBundleLine(item, {
        includePassword,
        includeTotp,
        includeRecovery,
        includeRt,
      });
      if (formatted.line) lines.push(formatted.line);
      if (includeRt) {
        if (formatted.hasRt) rtCount += 1;
        else missingRtCount += 1;
      }
    }
    return {
      format: "txt",
      mime: "text/plain;charset=utf-8",
      text: lines.join("\r\n") + (lines.length ? "\r\n" : ""),
      count: lines.length,
      rtCount,
      missingRtCount,
    };
  }

  const headers = ["账号", "名称"];
  if (includePassword) headers.push("登录密码");
  if (includeTotp) headers.push("2FA密钥");
  if (includeRecovery) headers.push("辅助邮箱");
  if (includeRt) headers.push("刷新令牌RT");
  headers.push(
    "账号地区", "条款生效日", "年龄验证", "反重力状态",
    "代理模式", "代理出口", "出口地区", "订阅", "订阅到期日", "家庭组", "家庭角色", "组位", "标签", "备注", "导入时间",
  );

  const csvRows = [headers.map(csvCell).join(",")];
  for (const item of entries) {
    const acc = item.account || {};
    const rtVal = includeRt ? String(item.refreshToken || "").trim() : "";
    if (includeRt) {
      if (rtVal) rtCount += 1;
      else missingRtCount += 1;
    }
    const cols = [item.email || acc.email || "", acc.name || ""];
    if (includePassword) cols.push(item.password || "");
    if (includeTotp) cols.push(item.totpSecret || "");
    if (includeRecovery) cols.push(item.recoveryEmail || acc.recoveryEmail || "");
    if (includeRt) cols.push(rtVal);
    cols.push(
      acc.region || "",
      acc.termsEffectiveDate || "",
      AGE_LABELS[acc.ageStatus] || "",
      AG_LABELS[acc.antigravityState] || "",
      NET_LABELS[acc.networkMode] || "",
      acc.proxyLabel || "",
      acc.exitRegion || "",
      acc.subscription || "",
      acc.subscriptionExpires || "",
      acc.familyGroupName || acc.familyGroupId || "",
      FAMILY_ROLE_LABELS[acc.familyRole] || "",
      acc.familySlot ? String(acc.familySlot) : "",
      Array.isArray(acc.tags) ? acc.tags.join("、") : "",
      acc.notes || "",
      acc.createdAt || "",
    );
    csvRows.push(cols.map(csvCell).join(","));
  }

  return {
    format: "csv",
    mime: "text/csv;charset=utf-8",
    text: "\ufeff" + csvRows.join("\r\n") + "\r\n",
    count: entries.length,
    rtCount,
    missingRtCount,
  };
}

module.exports = {
  parseBatchCards,
  previewBatchCards,
  formatAccountBundleLine,
  formatProxyForExport,
  buildAgyBatchJson,
  buildProxyLinesExport,
  buildAccountsExport,
  looksLikeEmail,
  looksLikeTotp,
  looksLikeRefreshToken,
};
