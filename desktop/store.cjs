"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const VALID_AUTH = new Set(["unknown", "unconnected", "authorized", "needs_review"]);
const VALID_2FA = new Set(["unknown", "enabled", "disabled"]);
const VALID_NET = new Set(["system", "direct", "proxy", "unknown"]);
const VALID_AG = new Set(["unknown", "available", "needs_verification", "ineligible", "restricted"]);
const VALID_AGE = new Set(["unknown", "verified", "needs_verification", "needs_birthday"]);
const VALID_PAYMENT = new Set(["unknown", "has_profile", "no_profile"]);
const VALID_CONSOLE_VERIFIED = new Set(["unknown", "unverified", "verified"]);
const VALID_ENGINES = new Set(["chrome", "shardx"]);
const VALID_FAMILY_ROLES = new Set(["", "manager", "member"]);
const VALID_USAGE_SOURCES = new Set(["manual", "csv", "rt_sync"]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function defaultFields() {
  return {
    name: "",
    tags: [],
    notes: "",
    authorization: "unknown",
    recoveryEmail: "",
    twoFactor: "unknown",
    subscription: "",
    subscriptionExpires: "",
    checkedOn: "",
    region: "",
    termsEffectiveDate: "",
    ageStatus: "unknown",
    paymentProfileStatus: "unknown",
    accountGroup: "",
    networkMode: "system",
    exitRegion: "",
    antigravityState: "unknown",
    antigravityCheckedOn: "",
    consoleVerified: "unknown",
    consoleVerifiedAt: "",
    verifyPassCount: 0,
    launchUrl: "",
    profileColor: "",
    proxyLabel: "",
    proxyId: "",
    createdAt: "",
    browserEngine: "chrome",
    fpTemplate: "",
    fpSeed: 0,
    fpCpu: 0,
    fpMemory: 0,
    fpTimezone: "",
    fpLang: "",
    familyGroupId: "",
    familyGroupName: "",
    familyRole: "",
    familySlot: 0,
  };
}

function normalizeEmail(value) {
  const email = String(value || "").trim();
  const at = email.indexOf("@");
  const valid =
    at > 0 &&
    at < email.length - 1 &&
    email.indexOf("@", at + 1) === -1 &&
    !/[\s\x00-\x1f\x7f]/.test(email);
  if (!valid) throw new Error("请填写有效的账号邮箱。");
  return email.toLowerCase();
}

/**
 * 邮箱规范化匹配键：Gmail / Googlemail 忽略本地部中的点号（.）与 +tag，
 * 避免 Google 家庭组/userinfo 返回的无点邮箱与工作台带点邮箱无法匹配。
 */
function canonicalEmailKey(value) {
  const raw = String(value || "").trim().toLowerCase();
  const at = raw.indexOf("@");
  if (at <= 0 || at >= raw.length - 1) return raw;
  let local = raw.slice(0, at);
  let domain = raw.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") {
    const plus = local.indexOf("+");
    if (plus > 0) local = local.slice(0, plus);
    local = local.replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

function normalizeDate(label, value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const match = DATE_RE.exec(text);
  if (!match) throw new Error(`${label}须为 YYYY-MM-DD 格式的有效日期。`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`${label}须为 YYYY-MM-DD 格式的有效日期。`);
  }
  return text;
}

function normalizeTags(tags) {
  const list = Array.isArray(tags) ? tags : splitTags(String(tags || ""));
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function splitTags(value) {
  return normalizeTags(String(value || "").split(/[,，、;；|]/));
}

function normalizeLaunchUrl(value) {
  const text = String(value || "").trim();
  if (!text || text === "restore") return text;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("invalid protocol");
    }
    return parsed.href;
  } catch {
    throw new Error("默认启动页须为 http:// 或 https:// 开头的有效网址，或留空 / 选择恢复上次标签页。");
  }
}

function normalizeProfileColor(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (!/^#[0-9a-fA-F]{6}$/.test(text)) {
    throw new Error("窗口主题色须为 #RRGGBB 格式。");
  }
  return text.toLowerCase();
}

function normalizeFields(raw) {
  const base = { ...defaultFields(), ...(raw || {}) };
  const authorization = VALID_AUTH.has(base.authorization) ? base.authorization : "unknown";
  const twoFactor = VALID_2FA.has(base.twoFactor) ? base.twoFactor : "unknown";
  const networkMode = VALID_NET.has(base.networkMode) ? base.networkMode : "system";
  const antigravityState = VALID_AG.has(base.antigravityState) ? base.antigravityState : "unknown";
  const ageStatus = VALID_AGE.has(base.ageStatus) ? base.ageStatus : "unknown";
  const paymentProfileStatus = VALID_PAYMENT.has(base.paymentProfileStatus) ? base.paymentProfileStatus : "unknown";
  const browserEngine = VALID_ENGINES.has(base.browserEngine) ? base.browserEngine : "chrome";
  const fpSeedRaw = Math.floor(Number(base.fpSeed) || 0);
  const fpSeed = fpSeedRaw > 0 && fpSeedRaw <= 2147483647 ? fpSeedRaw : 0;
  const fpCpuRaw = Math.floor(Number(base.fpCpu) || 0);
  const fpCpu = [4, 6, 8, 12, 16].includes(fpCpuRaw) ? fpCpuRaw : 0;
  const fpMemRaw = Math.floor(Number(base.fpMemory) || 0);
  const fpMemory = [4, 8].includes(fpMemRaw) ? fpMemRaw : 0;
  const familyRole = VALID_FAMILY_ROLES.has(base.familyRole) ? base.familyRole : "";
  const slotRaw = Math.floor(Number(base.familySlot) || 0);
  const familySlot = slotRaw >= 1 && slotRaw <= 6 ? slotRaw : 0;
  const consoleVerified = VALID_CONSOLE_VERIFIED.has(base.consoleVerified) ? base.consoleVerified : "unknown";
  const passRaw = Math.floor(Number(base.verifyPassCount) || 0);
  const verifyPassCount = Number.isFinite(passRaw) && passRaw > 0 ? Math.min(99, passRaw) : 0;
  return {
    name: String(base.name || "").trim(),
    tags: normalizeTags(base.tags),
    notes: String(base.notes || "").trim(),
    authorization,
    recoveryEmail: String(base.recoveryEmail || "").trim(),
    twoFactor,
    subscription: String(base.subscription || "").trim(),
    subscriptionExpires: normalizeDate("订阅到期日", base.subscriptionExpires),
    checkedOn: normalizeDate("核对日期", base.checkedOn),
    region: String(base.region || "").trim(),
    termsEffectiveDate: normalizeDate("条款生效日", base.termsEffectiveDate),
    ageStatus,
    paymentProfileStatus,
    accountGroup: String(base.accountGroup || "").trim(),
    networkMode,
    exitRegion: String(base.exitRegion || "").trim(),
    antigravityState,
    antigravityCheckedOn: normalizeDate("Antigravity 核对日期", base.antigravityCheckedOn),
    consoleVerified,
    consoleVerifiedAt: String(base.consoleVerifiedAt || "").trim(),
    verifyPassCount,
    launchUrl: normalizeLaunchUrl(base.launchUrl),
    profileColor: normalizeProfileColor(base.profileColor),
    proxyLabel: String(base.proxyLabel || "").trim(),
    proxyId: String(base.proxyId || "").trim(),
    createdAt: String(base.createdAt || "").trim(),
    browserEngine,
    fpTemplate: String(base.fpTemplate || "").trim(),
    fpSeed,
    fpCpu,
    fpMemory,
    fpTimezone: String(base.fpTimezone || "").trim(),
    fpLang: String(base.fpLang || "").trim(),
    familyGroupId: String(base.familyGroupId || "").trim(),
    familyGroupName: String(base.familyGroupName || "").trim(),
    familyRole,
    familySlot,
  };
}

function nowUtcSecs() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function normalizeTimestamp(label, value) {
  const text = String(value || "").trim();
  if (!text || !/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    throw new Error(`${label}请填写带时区的时间，例如 2027-01-15T10:00:00+08:00。`);
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) {
    throw new Error(`${label}请填写带时区的时间，例如 2027-01-15T10:00:00+08:00。`);
  }
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function optionalTimestamp(label, value) {
  const text = String(value || "").trim();
  return text ? normalizeTimestamp(label, text) : null;
}

function parsePercent(label, value) {
  const text = String(value ?? "").trim().replace(/[%％]+$/, "").trim();
  if (!text) return null;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error(`${label}须为 0 到 100 之间的百分比。`);
  }
  return num;
}

function parseCount(label, value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label}须为非负整数。`);
  }
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`${label}超出支持的整数范围。`);
  }
  return num;
}

// ---------------------------------------------------------------- RFC 4180 CSV parser

function parseCsvRecords(input) {
  const text = String(input || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line += 1;
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.trim() === "") {
      inQuotes = true;
      cell = "";
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell.trim());
      rows.push({ line: rowStartLine, cells: row });
      row = [];
      cell = "";
      line += 1;
      rowStartLine = line;
    } else {
      cell += ch;
    }
  }

  if (inQuotes) throw new Error(`CSV 第 ${rowStartLine} 行引号未闭合。`);
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push({ line: rowStartLine, cells: row });
  }
  return rows;
}

function escapeCsvCell(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

const ACCOUNT_HEADER_MAP = {
  email: "email", account: "email", "账号": "email", "邮箱": "email", "账号邮箱": "email",
  name: "name", "名称": "name", "显示名称": "name",
  tags: "tags", "标签": "tags", "分组": "tags",
  notes: "notes", note: "notes", "备注": "notes",
  authorization: "authorization", oauth_status: "authorization", oauth: "authorization",
  rt_status: "authorization", "rt状态": "authorization", "授权状态": "authorization",
  recovery_email: "recoveryEmail", recoveryemail: "recoveryEmail", "辅助邮箱": "recoveryEmail", "恢复邮箱": "recoveryEmail",
  two_factor: "twoFactor", twofactor: "twoFactor", "2fa": "twoFactor", "两步验证": "twoFactor",
  subscription: "subscription", "订阅": "subscription", "会员": "subscription",
  subscription_expires: "subscriptionExpires", subscriptionexpires: "subscriptionExpires", "订阅到期日": "subscriptionExpires", "到期日": "subscriptionExpires",
  checked_on: "checkedOn", checkedon: "checkedOn", "核对日期": "checkedOn",
  region: "region", "地区": "region", "账号地区": "region",
  network_mode: "networkMode", "网络方式": "networkMode", "连接方式": "networkMode",
  exit_region: "exitRegion", "出口地区": "exitRegion",
  antigravity_state: "antigravityState", "antigravity状态": "antigravityState", "反重力状态": "antigravityState",
  antigravity_checked_on: "antigravityCheckedOn", "antigravity核对日期": "antigravityCheckedOn", "反重力核对日期": "antigravityCheckedOn",
  age_status: "ageStatus", agestatus: "ageStatus", "年龄状态": "ageStatus", "年龄验证": "ageStatus",
  payment_profile_status: "paymentProfileStatus", paymentprofilestatus: "paymentProfileStatus", "付款资料": "paymentProfileStatus", "付款资料状态": "paymentProfileStatus",
  account_group: "accountGroup", accountgroup: "accountGroup", "账号分组": "accountGroup", "自定义分组": "accountGroup",
  console_verified: "consoleVerified", consoleverified: "consoleVerified", "一验状态": "consoleVerified", "console一验": "consoleVerified",
  verify_pass_count: "verifyPassCount", verifypasscount: "verifyPassCount", "已过验证轮次": "verifyPassCount",
  launch_url: "launchUrl", "启动页": "launchUrl", "默认启动页": "launchUrl",
  rt: "refreshToken", refresh_token: "refreshToken", refreshtoken: "refreshToken", "刷新令牌": "refreshToken",
};

function parseEnumNetwork(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "system" || s === "跟随系统") return "system";
  if (s === "direct" || s === "直连" || s === "直连本机" || s === "强制直连") return "direct";
  if (s === "proxy" || s === "代理" || s === "独立代理") return "proxy";
  if (s === "unknown" || s === "未知") return "unknown";
  throw new Error("网络方式可填跟随系统、直连、代理或未知。");
}

function parseEnumAg(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对") return "unknown";
  if (s === "available" || s === "可用") return "available";
  if (s === "needs_verification" || s === "待验证") return "needs_verification";
  if (s === "ineligible" || s === "资格不符") return "ineligible";
  if (s === "restricted" || s === "服务受限") return "restricted";
  throw new Error("Antigravity 状态可填未核对、可用、待验证、资格不符或服务受限。");
}

function parseEnumAuth(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对") return "unknown";
  if (s === "unconnected" || s === "未授权") return "unconnected";
  if (s === "authorized" || s === "已授权") return "authorized";
  if (s === "needs_review" || s === "需重新授权") return "needs_review";
  throw new Error("授权状态可填未核对、未授权、已授权或需重新授权。");
}

function parseEnum2fa(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对") return "unknown";
  if (s === "enabled" || s === "已开启") return "enabled";
  if (s === "disabled" || s === "未开启") return "disabled";
  throw new Error("两步验证可填未核对、已开启或未开启。");
}

function parseEnumAge(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对" || s === "未检测" || s === "未知") return "unknown";
  if (s === "verified" || s === "已过龄" || s === "已验证" || s === "已通过") return "verified";
  if (s === "needs_verification" || s === "需年龄验证" || s === "待年龄验证" || s === "需验证") return "needs_verification";
  if (s === "needs_birthday" || s === "缺生日" || s === "未设生日" || s === "缺少生日") return "needs_birthday";
  throw new Error("年龄状态可填 unknown/未检测、verified/已过龄、needs_verification/需年龄验证 或 needs_birthday/缺生日。");
}

function parseEnumPayment(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对" || s === "未检测" || s === "未知") return "unknown";
  if (s === "has_profile" || s === "已有付款资料" || s === "已有" || s === "有" || s === "yes") return "has_profile";
  if (s === "no_profile" || s === "无付款资料" || s === "无" || s === "没有" || s === "no") return "no_profile";
  throw new Error("付款资料状态可填 unknown/未检测、has_profile/已有付款资料 或 no_profile/无付款资料。");
}

function parseEnumConsoleVerified(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "未核对" || s === "未检测" || s === "未知") return "unknown";
  if (s === "verified" || s === "已过一验" || s === "已通过" || s === "已验证" || s === "yes" || s === "true") return "verified";
  if (s === "unverified" || s === "未过一验" || s === "未通过" || s === "no" || s === "false") return "unverified";
  throw new Error("Console 一验状态可填 unknown/未检测、verified/已过一验 或 unverified/未过一验。");
}

/**
 * 纯函数：根据账号状态、Cloud Console 一验标记与历史已过验证轮次，计算当前处于第几轮验证：
 * - 返回 0：当前非 needs_verification；
 * - 返回 1：待一验（未过一验，或尚无通过记录）；
 * - 返回 2：待二验（已过 Console 一验或曾通过 1 轮完整验证后再次触发）；
 * - 返回 3+：待三验 / 待 N 验（verifyPassCount + 1）。
 */
function resolveVerifyRound(account) {
  if (!account || account.antigravityState !== "needs_verification") return 0;
  const passCount = Math.max(0, Math.floor(Number(account.verifyPassCount) || 0));
  if (passCount >= 1) return passCount + 1;
  if (account.consoleVerified === "verified") return 2;
  return 1;
}

/**
 * 纯函数：判定一组历史额度快照是否包含完整额度（Claude/GPT 组或 5h 桶），
 * 用以区分「确实通过验证的完整池账号」与「未过一验前仅临时拿到基础 Gemini 周额度的普通号」。
 */
function hasFullQuotaSnapshots(quotas) {
  const list = Array.isArray(quotas) ? quotas : [];
  return list.some((q) => {
    const grp = String(q?.group || q?.quota_group || "");
    if (/claude|gpt|opus|sonnet/i.test(grp)) return true;
    if (q?.fivePercent != null || q?.five_percent != null) return true;
    return false;
  });
}

function parseAccountsCsv(csvText) {
  const records = parseCsvRecords(csvText);
  if (records.length === 0) throw new Error("CSV 表头无法读取。");
  const headerRow = records[0].cells;
  const fieldIndexes = [];
  const seenFields = new Set();
  for (let i = 0; i < headerRow.length; i++) {
    const key = headerRow[i].trim().toLowerCase().replace(/[\s-]+/g, "_");
    const field = ACCOUNT_HEADER_MAP[key];
    if (!field) continue;
    if (seenFields.has(field)) throw new Error("CSV 里有重复字段。请为每一项保留一列。");
    seenFields.add(field);
    fieldIndexes.push([i, field]);
  }
  if (!seenFields.has("email")) {
    throw new Error("CSV 缺少账号列。可使用 email、账号或邮箱作为表头。");
  }

  const out = [];
  for (let r = 1; r < records.length; r++) {
    const { line, cells } = records[r];
    if (cells.every((c) => !c)) continue;
    try {
      let email = "";
      let refreshToken = "";
      const patch = {};
      for (const [idx, field] of fieldIndexes) {
        const val = cells[idx] ?? "";
        switch (field) {
          case "email": email = normalizeEmail(val); break;
          case "refreshToken": refreshToken = String(val || "").trim(); break;
          case "tags": patch.tags = splitTags(val); break;
          case "authorization": patch.authorization = parseEnumAuth(val); break;
          case "twoFactor": patch.twoFactor = parseEnum2fa(val); break;
          case "networkMode": patch.networkMode = parseEnumNetwork(val); break;
          case "antigravityState": patch.antigravityState = parseEnumAg(val); break;
          case "ageStatus": patch.ageStatus = parseEnumAge(val); break;
          case "paymentProfileStatus": patch.paymentProfileStatus = parseEnumPayment(val); break;
          case "accountGroup": patch.accountGroup = String(val || "").trim(); break;
          case "consoleVerified": patch.consoleVerified = parseEnumConsoleVerified(val); break;
          case "verifyPassCount": {
            const rawNum = String(val ?? "").trim();
            if (!rawNum) {
              patch.verifyPassCount = 0;
            } else {
              const parsed = parseCount("已过验证轮次", rawNum);
              patch.verifyPassCount = Math.min(99, parsed ?? 0);
            }
            break;
          }
          case "subscriptionExpires": patch.subscriptionExpires = normalizeDate("订阅到期日", val); break;
          case "checkedOn": patch.checkedOn = normalizeDate("核对日期", val); break;
          case "antigravityCheckedOn": patch.antigravityCheckedOn = normalizeDate("Antigravity 核对日期", val); break;
          case "launchUrl": patch.launchUrl = normalizeLaunchUrl(val); break;
          default: patch[field] = val; break;
        }
      }
      const rowObj = { email, patch };
      if (refreshToken) rowObj.refreshToken = refreshToken;
      out.push(rowObj);
    } catch (error) {
      throw new Error(`CSV 第 ${line} 行：${error.message || error}`);
    }
  }
  if (out.length === 0) throw new Error("CSV 中没有可以导入的账号。");
  return out;
}

const USAGE_HEADER_MAP = {
  "账号": "email", "邮箱": "email", email: "email",
  "类型": "kind", kind: "kind",
  "记录时间": "observedAt", observed_at: "observedAt",
  "模型组": "group", group: "group",
  "5小时剩余": "fivePercent", "5_小时剩余": "fivePercent", five_percent: "fivePercent",
  "5小时重置": "fiveReset", "5_小时重置": "fiveReset", five_reset: "fiveReset",
  "周剩余": "weekPercent", week_percent: "weekPercent",
  "周重置": "weekReset", week_reset: "weekReset",
  "记录id": "recordId", "记录_id": "recordId", record_id: "recordId",
  "总token": "total", "总_token": "total", total_tokens: "total",
  "输入token": "input", "输入_token": "input", input_tokens: "input",
  "输出token": "output", "输出_token": "output", output_tokens: "output",
  "缓存token": "cached", "缓存_token": "cached", cache_read_tokens: "cached",
  "推理token": "thinking", "推理_token": "thinking", thinking_tokens: "thinking",
};

function parseObservation(draft, manual, forcedSource = "") {
  const observedAt = normalizeTimestamp("记录时间", draft.observedAt);
  const kind = String(draft.kind || "").trim().toLowerCase();
  const source = VALID_USAGE_SOURCES.has(forcedSource)
    ? forcedSource
    : VALID_USAGE_SOURCES.has(draft.source)
      ? draft.source
      : (manual ? "manual" : "csv");

  if (kind === "quota" || kind === "额度") {
    const group = String(draft.group || "").trim();
    if (!group) throw new Error("请填写额度组，例如 Gemini 或 Claude / GPT。");
    const fivePercent = parsePercent("5 小时剩余", draft.fivePercent);
    const weekPercent = parsePercent("周剩余", draft.weekPercent);
    const fiveReset = optionalTimestamp("5 小时重置时间", draft.fiveReset);
    const weekReset = optionalTimestamp("周重置时间", draft.weekReset);
    if (fivePercent == null && weekPercent == null && fiveReset == null && weekReset == null) {
      throw new Error("请至少填写一个额度读数或重置时间。");
    }
    return {
      type: "quota",
      group,
      observedAt,
      fivePercent,
      fiveReset,
      weekPercent,
      weekReset,
      source,
    };
  }

  if (kind === "token" || kind === "用量") {
    let recordId = String(draft.recordId || "").trim();
    if (!recordId) {
      if (!manual) throw new Error("导入 Token 用量时须填写记录 ID，方便重复导入去重。");
      recordId = crypto.randomUUID();
    }
    const total = parseCount("总 Token", draft.total);
    if (total == null) throw new Error("请填写来源给出的总 Token。");
    return {
      type: "token",
      recordId,
      observedAt,
      total,
      input: parseCount("输入 Token", draft.input),
      output: parseCount("输出 Token", draft.output),
      cached: parseCount("缓存 Token", draft.cached),
      thinking: parseCount("推理 Token", draft.thinking),
      source,
    };
  }

  throw new Error("类型可填额度或用量。");
}

// ---------------------------------------------------------------- AccountStore

function createStore(directory) {
  if (!directory || !path.isAbsolute(directory)) {
    throw new Error("工作台数据位置必须是绝对路径。");
  }
  fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(directory, "accounts.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY NOT NULL,
      email TEXT NOT NULL UNIQUE,
      fields TEXT NOT NULL,
      last_opened_at TEXT
    );
    CREATE TABLE IF NOT EXISTS quota_snapshots (
      account_id TEXT NOT NULL REFERENCES accounts(id),
      quota_group TEXT COLLATE NOCASE NOT NULL,
      observed_at TEXT NOT NULL,
      five_percent REAL,
      five_reset TEXT,
      week_percent REAL,
      week_reset TEXT,
      source TEXT NOT NULL,
      PRIMARY KEY (account_id, quota_group, observed_at)
    );
    CREATE TABLE IF NOT EXISTS token_records (
      account_id TEXT NOT NULL REFERENCES accounts(id),
      record_id TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      total INTEGER NOT NULL,
      input INTEGER,
      output INTEGER,
      cached INTEGER,
      thinking INTEGER,
      source TEXT NOT NULL,
      PRIMARY KEY (account_id, record_id)
    );
    CREATE INDEX IF NOT EXISTS token_records_observed_at ON token_records(observed_at);
  `);

  function hydrateAccount(row) {
    if (!row) return null;
    let parsed = {};
    try {
      parsed = JSON.parse(row.fields);
    } catch {
      parsed = {};
    }
    return {
      id: row.id,
      email: row.email,
      ...defaultFields(),
      ...parsed,
      rowOrder: Number(row.rowid) || 0,
      lastOpenedAt: row.last_opened_at || null,
    };
  }

  function withTx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  const stmtList = db.prepare("SELECT rowid, id, email, fields, last_opened_at FROM accounts ORDER BY email");
  const stmtById = db.prepare("SELECT rowid, id, email, fields, last_opened_at FROM accounts WHERE id = ?");
  const stmtByEmail = db.prepare("SELECT rowid, id, email, fields, last_opened_at FROM accounts WHERE email = ?");
  const stmtInsert = db.prepare("INSERT INTO accounts (id, email, fields) VALUES (?, ?, ?)");
  const stmtUpdateFields = db.prepare("UPDATE accounts SET fields = ? WHERE id = ?");
  const stmtUpdateAccount = db.prepare("UPDATE accounts SET email = ?, fields = ? WHERE id = ?");
  const stmtRecordLaunch = db.prepare("UPDATE accounts SET last_opened_at = ? WHERE id = ?");
  const stmtDeleteQuotas = db.prepare("DELETE FROM quota_snapshots WHERE account_id = ?");
  const stmtDeleteTokens = db.prepare("DELETE FROM token_records WHERE account_id = ?");
  const stmtDeleteAccount = db.prepare("DELETE FROM accounts WHERE id = ?");

  const stmtUpsertQuota = db.prepare(`
    INSERT INTO quota_snapshots (account_id, quota_group, observed_at, five_percent, five_reset, week_percent, week_reset, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, quota_group, observed_at) DO UPDATE SET
      five_percent=excluded.five_percent, five_reset=excluded.five_reset,
      week_percent=excluded.week_percent, week_reset=excluded.week_reset, source=excluded.source
    WHERE five_percent IS NOT excluded.five_percent OR five_reset IS NOT excluded.five_reset
       OR week_percent IS NOT excluded.week_percent OR week_reset IS NOT excluded.week_reset
       OR source IS NOT excluded.source
  `);

  const stmtUpsertToken = db.prepare(`
    INSERT INTO token_records (account_id, record_id, observed_at, total, input, output, cached, thinking, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, record_id) DO UPDATE SET
      observed_at=excluded.observed_at, total=excluded.total, input=excluded.input,
      output=excluded.output, cached=excluded.cached, thinking=excluded.thinking, source=excluded.source
    WHERE observed_at IS NOT excluded.observed_at OR total IS NOT excluded.total OR input IS NOT excluded.input
       OR output IS NOT excluded.output OR cached IS NOT excluded.cached OR thinking IS NOT excluded.thinking
  `);

  const stmtLatestQuotas = db.prepare(`
    SELECT account_id, quota_group, observed_at, five_percent, five_reset, week_percent, week_reset, source
    FROM (
      SELECT account_id, quota_group, observed_at, five_percent, five_reset, week_percent, week_reset, source,
             row_number() OVER (PARTITION BY account_id, quota_group ORDER BY observed_at DESC) AS position
      FROM quota_snapshots
    ) WHERE position = 1 ORDER BY account_id, quota_group
  `);

  const stmtTokensInRange = db.prepare(
    "SELECT account_id, total FROM token_records WHERE observed_at >= ? AND observed_at < ?",
  );
  const stmtAccountQuotas = db.prepare(
    "SELECT quota_group, observed_at, five_percent, five_reset, week_percent, week_reset, source FROM quota_snapshots WHERE account_id = ? ORDER BY observed_at DESC LIMIT 30",
  );
  const stmtAccountTokens = db.prepare(
    "SELECT record_id, observed_at, total, input, output, cached, thinking, source FROM token_records WHERE account_id = ? ORDER BY observed_at DESC, record_id LIMIT 30",
  );

  function fieldsJson(accountFields) {
    return JSON.stringify(accountFields);
  }

  function extractFields(account) {
    const out = {};
    for (const key of Object.keys(defaultFields())) {
      out[key] = account[key];
    }
    return out;
  }

  function list() {
    return stmtList.all().map(hydrateAccount);
  }

  function get(id) {
    if (!UUID_RE.test(String(id || ""))) throw new Error("账号标识无效。");
    const acc = hydrateAccount(stmtById.get(id));
    if (!acc) throw new Error("未找到该账号。");
    return acc;
  }

  function getByEmail(email) {
    return hydrateAccount(stmtByEmail.get(String(email || "").trim().toLowerCase()));
  }

  function save(draft, id, options = {}) {
    const email = normalizeEmail(draft?.email);
    const fields = normalizeFields(draft);
    return withTx(() => {
      if (id) {
        const existing = hydrateAccount(stmtById.get(id));
        if (!existing) throw new Error("未找到该账号。");
        const emailChanged = existing.email !== email;
        if (emailChanged) {
          if (!options?.allowEmailChange) {
            throw new Error("编辑记录时请保留原账号邮箱。");
          }
          const dup = stmtByEmail.get(email);
          if (dup && dup.id !== id) {
            throw new Error(`目标邮箱 ${email} 已存在于工作台，无法重复修改。`);
          }
        }
        // 保留既有导入时间，不被编辑覆盖
        fields.createdAt = existing.createdAt || fields.createdAt || nowUtcSecs();
        const nextJson = fieldsJson(fields);
        if (emailChanged) {
          stmtUpdateAccount.run(email, nextJson, id);
        } else if (fieldsJson(extractFields(existing)) !== nextJson) {
          stmtUpdateFields.run(nextJson, id);
        }
        return { ...existing, email, ...fields };
      }
      if (stmtByEmail.get(email)) {
        throw new Error("该账号已存在，可在列表编辑或用 CSV 更新。");
      }
      fields.createdAt = fields.createdAt || new Date().toISOString();
      const newId = crypto.randomUUID();
      stmtInsert.run(newId, email, fieldsJson(fields));
      return hydrateAccount(stmtById.get(newId));
    });
  }

  function renameEmail(id, nextEmailInput) {
    if (!UUID_RE.test(String(id || ""))) throw new Error("账号标识无效。");
    const nextEmail = normalizeEmail(nextEmailInput);
    return withTx(() => {
      const existing = hydrateAccount(stmtById.get(id));
      if (!existing) throw new Error("未找到该账号。");
      if (existing.email === nextEmail) {
        return { account: existing, previousEmail: existing.email, changed: false };
      }
      const dup = stmtByEmail.get(nextEmail);
      if (dup && dup.id !== id) {
        throw new Error(`目标邮箱 ${nextEmail} 已存在于工作台，无法重复修改。`);
      }
      const fields = extractFields(existing);
      stmtUpdateAccount.run(nextEmail, fieldsJson(fields), id);
      return {
        account: hydrateAccount(stmtById.get(id)),
        previousEmail: existing.email,
        changed: true,
      };
    });
  }

  function ensureByEmail(emailInput, preferredId = "") {
    const email = normalizeEmail(emailInput);
    return withTx(() => {
      const existing = hydrateAccount(stmtByEmail.get(email));
      if (existing) return { account: existing, created: false };
      const fields = { ...defaultFields(), createdAt: new Date().toISOString() };
      const newId = UUID_RE.test(String(preferredId || ""))
        ? String(preferredId).toLowerCase()
        : crypto.randomUUID();
      stmtInsert.run(newId, email, fieldsJson(fields));
      return { account: hydrateAccount(stmtById.get(newId)), created: true };
    });
  }

  function deleteAccount(id) {
    if (!UUID_RE.test(String(id || ""))) throw new Error("账号标识无效。");
    return withTx(() => {
      const existing = hydrateAccount(stmtById.get(id));
      if (!existing) throw new Error("未找到该账号。");
      stmtDeleteQuotas.run(id);
      stmtDeleteTokens.run(id);
      stmtDeleteAccount.run(id);
      return existing;
    });
  }

  function importCsv(contents, options = {}) {
    if (Buffer.byteLength(String(contents || ""), "utf8") > 10 * 1024 * 1024) {
      throw new Error("CSV 超过 10 MB。请拆成多个文件导入。");
    }
    const rows = parseAccountsCsv(contents);
    return withTx(() => {
      const result = { created: 0, updated: 0, unchanged: 0 };
      const rtCandidates = [];
      for (const row of rows) {
        const existing = hydrateAccount(stmtByEmail.get(row.email));
        const base = existing ? extractFields(existing) : defaultFields();
        const merged = normalizeFields({ ...base, ...row.patch });
        let targetId = existing?.id || "";
        if (!existing) {
          merged.createdAt = merged.createdAt || new Date().toISOString();
          targetId = crypto.randomUUID();
          stmtInsert.run(targetId, row.email, fieldsJson(merged));
          result.created += 1;
        } else {
          merged.createdAt = base.createdAt || merged.createdAt;
          if (fieldsJson(base) === fieldsJson(merged)) {
            result.unchanged += 1;
          } else {
            stmtUpdateFields.run(fieldsJson(merged), existing.id);
            result.updated += 1;
          }
        }
        if (row.refreshToken) {
          rtCandidates.push({ accountId: targetId, email: row.email, refreshToken: row.refreshToken });
        }
      }
      if (options?.returnRtCandidates) {
        return { ...result, rtCandidates };
      }
      return result;
    });
  }

  function exportAccountsCsv() {
    const netText = { system: "跟随系统", direct: "直连", proxy: "代理", unknown: "未知" };
    const agText = {
      unknown: "未核对", available: "可用", needs_verification: "待验证",
      ineligible: "资格不符", restricted: "服务受限",
    };
    const authText = {
      unknown: "未核对", unconnected: "未授权", authorized: "已授权", needs_review: "需重新授权",
    };
    const twoFaText = { unknown: "未核对", enabled: "已开启", disabled: "未开启" };
    const headers = [
      "账号", "名称", "标签", "备注", "地区", "网络方式", "出口地区", "启动页",
      "反重力状态", "反重力核对日期", "授权状态", "辅助邮箱", "两步验证", "订阅", "订阅到期日", "核对日期", "ageStatus", "paymentProfileStatus", "accountGroup", "consoleVerified", "verifyPassCount",
    ];
    const lines = [headers.join(",")];
    for (const acc of list()) {
      const cols = [
        acc.email,
        acc.name,
        (acc.tags || []).join("、"),
        acc.notes,
        acc.region,
        netText[acc.networkMode] || "跟随系统",
        acc.exitRegion,
        acc.launchUrl || "",
        agText[acc.antigravityState] || "未核对",
        acc.antigravityCheckedOn,
        authText[acc.authorization] || "未核对",
        acc.recoveryEmail,
        twoFaText[acc.twoFactor] || "未核对",
        acc.subscription,
        acc.subscriptionExpires,
        acc.checkedOn,
        acc.ageStatus || "unknown",
        acc.paymentProfileStatus || "unknown",
        acc.accountGroup || "",
        acc.consoleVerified || "unknown",
        String(Number(acc.verifyPassCount) || 0),
      ];
      lines.push(cols.map(escapeCsvCell).join(","));
    }
    return "\uFEFF" + lines.join("\r\n") + "\r\n";
  }

  function recordLaunch(id) {
    stmtRecordLaunch.run(nowUtcSecs(), id);
  }

  function writeObservation(accountId, obs) {
    if (obs.type === "quota") {
      const info = stmtUpsertQuota.run(
        accountId, obs.group, obs.observedAt,
        obs.fivePercent, obs.fiveReset, obs.weekPercent, obs.weekReset, obs.source,
      );
      return info.changes;
    }
    const info = stmtUpsertToken.run(
      accountId, obs.recordId, obs.observedAt,
      obs.total, obs.input, obs.output, obs.cached, obs.thinking, obs.source,
    );
    return info.changes;
  }

  function saveUsage(id, draft) {
    const account = get(id);
    const obs = parseObservation(draft, true);
    writeObservation(account.id, obs);
  }

  function importUsageCsv(contents) {
    if (Buffer.byteLength(String(contents || ""), "utf8") > 10 * 1024 * 1024) {
      throw new Error("CSV 超过 10 MB。请拆成多个文件导入。");
    }
    const records = parseCsvRecords(contents);
    if (records.length === 0) throw new Error("CSV 表头无法读取。");
    const headerRow = records[0].cells;
    const cols = new Map();
    for (let i = 0; i < headerRow.length; i++) {
      const key = headerRow[i].trim().toLowerCase().replace(/[\s-]+/g, "_");
      const mapped = USAGE_HEADER_MAP[key];
      if (!mapped) throw new Error("用量 CSV 含未支持的列。请使用工作台的用量模板。");
      if (cols.has(mapped)) throw new Error("用量 CSV 里有重复字段。");
      cols.set(mapped, i);
    }
    for (const [k, title] of [["email", "账号"], ["kind", "类型"], ["observedAt", "记录时间"]]) {
      if (!cols.has(k)) throw new Error(`用量 CSV 缺少${title}列。`);
    }

    return withTx(() => {
      const result = { written: 0, unchanged: 0 };
      for (let r = 1; r < records.length; r++) {
        const { line, cells } = records[r];
        if (cells.every((c) => !c)) continue;
        const read = (k) => (cols.has(k) ? (cells[cols.get(k)] ?? "") : "");
        try {
          const email = normalizeEmail(read("email"));
          const account = hydrateAccount(stmtByEmail.get(email));
          if (!account) throw new Error("请先在工作台添加这个账号。");
          const obs = parseObservation({
            kind: read("kind"),
            observedAt: read("observedAt"),
            group: read("group"),
            fivePercent: read("fivePercent"),
            fiveReset: read("fiveReset"),
            weekPercent: read("weekPercent"),
            weekReset: read("weekReset"),
            recordId: read("recordId"),
            total: read("total"),
            input: read("input"),
            output: read("output"),
            cached: read("cached"),
            thinking: read("thinking"),
          }, false, "csv");
          const changed = writeObservation(account.id, obs);
          if (changed > 0) result.written += 1;
          else result.unchanged += 1;
        } catch (error) {
          throw new Error(`用量 CSV 第 ${line} 行：${error.message || error}`);
        }
      }
      if (result.written + result.unchanged === 0) {
        throw new Error("用量 CSV 中没有可以导入的记录。");
      }
      return result;
    });
  }

  function mapQuotaRow(row) {
    return {
      group: row.quota_group,
      observedAt: row.observed_at,
      fivePercent: row.five_percent == null ? null : Number(row.five_percent),
      fiveReset: row.five_reset || null,
      weekPercent: row.week_percent == null ? null : Number(row.week_percent),
      weekReset: row.week_reset || null,
      source: row.source,
    };
  }

  function mapTokenRow(row) {
    const str = (v) => (v == null ? null : String(v));
    return {
      recordId: row.record_id,
      observedAt: row.observed_at,
      total: String(row.total),
      input: str(row.input),
      output: str(row.output),
      cached: str(row.cached),
      thinking: str(row.thinking),
      source: row.source,
    };
  }

  function usageDetails(id) {
    const account = get(id);
    return {
      quotas: stmtAccountQuotas.all(account.id).map(mapQuotaRow),
      tokens: stmtAccountTokens.all(account.id).map(mapTokenRow),
    };
  }

  function usageOverview(day) {
    let localDate;
    let start;
    let end;
    if (day && day.date && day.start && day.end) {
      localDate = normalizeDate("日期", day.date);
      start = normalizeTimestamp("当日开始时间", day.start);
      end = normalizeTimestamp("当日结束时间", day.end);
    } else {
      const now = new Date();
      const todayStr = now.toISOString().slice(0, 10);
      const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
      localDate = todayStr;
      start = `${todayStr}T00:00:00Z`;
      end = `${tomorrow.toISOString().slice(0, 10)}T00:00:00Z`;
    }
    if (!localDate || start >= end) throw new Error("当日统计时间范围无效。");

    const accounts = {};
    for (const row of stmtLatestQuotas.all()) {
      if (!accounts[row.account_id]) accounts[row.account_id] = { quotas: [], todayTokens: null };
      accounts[row.account_id].quotas.push(mapQuotaRow(row));
    }
    const totals = new Map();
    for (const row of stmtTokensInRange.all(start, end)) {
      const prev = totals.get(row.account_id) || 0n;
      totals.set(row.account_id, prev + BigInt(row.total));
    }
    for (const [accountId, total] of totals.entries()) {
      if (!accounts[accountId]) accounts[accountId] = { quotas: [], todayTokens: null };
      accounts[accountId].todayTokens = total.toString();
    }
    return { localDate, accounts };
  }

  function profilesRoot() {
    return path.join(directory, "profiles");
  }

  function profileDirectory(id, engine = "chrome") {
    if (!UUID_RE.test(String(id || ""))) throw new Error("账号标识无效。");
    return path.join(profilesRoot(), engine === "shardx" ? `${id}--shardx` : id);
  }

  function close() {
    db.close();
  }

  /**
   * 一次性幂等历史回填：对于历史上已经拿到完整额度（Claude/GPT 组或 5h 桶）但尚未记录
   * consoleVerified / verifyPassCount 的账号，自动回填为已过一验（verifyPassCount >= 1），
   * 使既有 65+ 已验号日后若再触发验证自动显示「待二验」，而未过一验的仅 Gemini 账号不受影响。
   */
  function backfillVerificationFromQuotas() {
    const quotaRows = stmtLatestQuotas.all();
    const byAcc = new Map();
    for (const row of quotaRows) {
      if (!byAcc.has(row.account_id)) byAcc.set(row.account_id, []);
      byAcc.get(row.account_id).push(row);
    }
    let updated = 0;
    withTx(() => {
      for (const row of stmtList.all()) {
        const acc = hydrateAccount(row);
        if (!acc) continue;
        if (acc.verifyPassCount > 0 || acc.consoleVerified !== "unknown") continue;
        const accQuotas = byAcc.get(acc.id);
        if (!hasFullQuotaSnapshots(accQuotas)) continue;
        const fields = extractFields(acc);
        fields.consoleVerified = "verified";
        fields.verifyPassCount = 1;
        stmtUpdateFields.run(fieldsJson(fields), acc.id);
        updated += 1;
      }
    });
    return { updated };
  }

  return {
    directory,
    profilesRoot,
    profileDirectory,
    list,
    get,
    getByEmail,
    save,
    renameEmail,
    ensureByEmail,
    deleteAccount,
    importCsv,
    exportAccountsCsv,
    recordLaunch,
    saveUsage,
    importUsageCsv,
    usageDetails,
    usageOverview,
    backfillVerificationFromQuotas,
    close,
  };
}

module.exports = {
  createStore,
  normalizeEmail,
  canonicalEmailKey,
  normalizeDate,
  normalizeLaunchUrl,
  parseAccountsCsv,
  parseCsvRecords,
  defaultFields,
  resolveVerifyRound,
  hasFullQuotaSnapshots,
};
