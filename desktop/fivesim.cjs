"use strict";

/**
 * 5sim.net v1 API 客户端与 DPAPI 加密配置存储。
 * 默认预设：印度尼西亚 (indonesia) + Virtual66 (virtual66) + Google/YouTube/Gmail (google)。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const API_BASE = "https://5sim.net/v1";
const STORE_VERSION = 1;

const DEFAULTS = {
  country: "indonesia",
  operator: "virtual66",
  product: "google",
  maxNumberRetries: 5,
  smsTimeoutSec: 90,
  maxPrice: 0,
  autoCheckRtAfter: true,
  autoCloseWindowOnBatch: true,
};

const COUNTRY_PRESETS = [
  { value: "indonesia", label: "印度尼西亚 (indonesia)" },
  { value: "philippines", label: "菲律宾 (philippines)" },
  { value: "vietnam", label: "越南 (vietnam)" },
  { value: "usa", label: "美国 (usa)" },
  { value: "england", label: "英国 (england)" },
  { value: "netherlands", label: "荷兰 (netherlands)" },
  { value: "brazil", label: "巴西 (brazil)" },
  { value: "colombia", label: "哥伦比亚 (colombia)" },
  { value: "malaysia", label: "马来西亚 (malaysia)" },
  { value: "thailand", label: "泰国 (thailand)" },
  { value: "any", label: "任意国家 (any)" },
];

const ERROR_TEXT_MAP = [
  [/no free phones/i, "5sim 当前所选国家/运营商暂无空闲号码（no free phones），请稍后重试或切换其他运营商"],
  [/not enough user balance/i, "5sim 账户余额不足（not enough user balance），请先充值"],
  [/not enough rating/i, "5sim 账户信誉分不足（not enough rating）"],
  [/bad country/i, "5sim 国家代号无效（bad country），如印度尼西亚应填 indonesia"],
  [/bad operator/i, "5sim 运营商代号无效（bad operator），如 virtual66 或 any"],
  [/bad product/i, "5sim 服务代号无效（bad product），Google 服务应填 google"],
  [/order not found/i, "5sim 未找到该订单（order not found）"],
  [/order has sms/i, "该订单已收到短信，无法取消"],
  [/order is expired/i, "该 5sim 订单已过期"],
  [/unauthorized/i, "5sim API Key 无效或已失效（401 Unauthorized），请检查 API Key"],
];

function translateError(rawText, status) {
  const txt = String(rawText || "").trim();
  for (const [re, zh] of ERROR_TEXT_MAP) {
    if (re.test(txt)) return zh;
  }
  if (status === 401 || status === 403) {
    return "5sim API Key 鉴权失败（HTTP " + status + "），请确认粘贴的是 5sim 个人中心的 API 协议密钥（API Key）。";
  }
  if (status === 429) {
    return "5sim 请求过于频繁（HTTP 429），请稍后再试。";
  }
  return txt ? `5sim 接口返回异常：${txt.slice(0, 180)}` : `5sim 接口请求失败（HTTP ${status || "未知"}）`;
}

function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 10) return s.slice(0, 2) + "***" + s.slice(-2);
  return s.slice(0, 6) + "…" + s.slice(-4);
}

function normalizeSlug(val, fallback) {
  const s = String(val ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return s || fallback;
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizePrice(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(50, Math.round(n * 10000) / 10000);
}

function normalizePhoneNumber(phone) {
  const cleaned = String(phone || "").trim().replace(/[^\d+]/g, "");
  if (!cleaned) return "";
  return cleaned.startsWith("+") ? cleaned : "+" + cleaned;
}

/**
 * 从 5sim 订单的 sms 数组中提取 6 位 Google 短信验证码（自动剥离 G- 前缀）。
 */
function extractGoogleSmsCode(smsList) {
  if (!Array.isArray(smsList) || smsList.length === 0) return null;
  for (let i = smsList.length - 1; i >= 0; i--) {
    const item = smsList[i];
    if (!item || typeof item !== "object") continue;
    const rawCode = String(item.code || "").trim();
    const rawText = String(item.text || "").trim();

    const fromCodeG = rawCode.match(/G-(\d{6})/i);
    if (fromCodeG) return { code: fromCodeG[1], text: rawText, sender: item.sender || "" };
    const fromCodeDigits = rawCode.match(/^(\d{6})$/);
    if (fromCodeDigits) return { code: fromCodeDigits[1], text: rawText, sender: item.sender || "" };

    const fromTextG = rawText.match(/G-(\d{6})/i);
    if (fromTextG) return { code: fromTextG[1], text: rawText, sender: item.sender || "" };
    const fromTextDigits = rawText.match(/\b(\d{6})\b/);
    if (fromTextDigits) return { code: fromTextDigits[1], text: rawText, sender: item.sender || "" };
  }
  return null;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    country: normalizeSlug(src.country, DEFAULTS.country),
    operator: normalizeSlug(src.operator, DEFAULTS.operator),
    product: normalizeSlug(src.product, DEFAULTS.product),
    maxNumberRetries: clampInt(src.maxNumberRetries, 1, 15, DEFAULTS.maxNumberRetries),
    smsTimeoutSec: clampInt(src.smsTimeoutSec, 20, 300, DEFAULTS.smsTimeoutSec),
    maxPrice: normalizePrice(src.maxPrice),
    autoCheckRtAfter: src.autoCheckRtAfter !== false,
    autoCloseWindowOnBatch: src.autoCloseWindowOnBatch !== false,
  };
}

function createFiveSimStore({ directory, cipher }) {
  const file = path.join(directory, "credentials", "fivesim.json");

  function encryptionOn() {
    return Boolean(cipher && cipher.available);
  }

  function encodeSecret(text) {
    if (!text) return null;
    return encryptionOn() ? { c: cipher.encrypt(text) } : { p: text };
  }

  function decodeSecret(slot) {
    if (!slot || typeof slot !== "object") return "";
    if (typeof slot.p === "string") return slot.p;
    if (typeof slot.c === "string") {
      if (!cipher) throw new Error("当前环境无法解密 5sim API Key。");
      return cipher.decrypt(slot.c);
    }
    return "";
  }

  function readRaw() {
    if (!fs.existsSync(file)) {
      return { version: STORE_VERSION, encrypted: false, config: { ...DEFAULTS }, secret: null };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return {
        version: STORE_VERSION,
        encrypted: Boolean(parsed?.encrypted),
        config: normalizeConfig(parsed?.config),
        secret: parsed?.secret || null,
      };
    } catch {
      return { version: STORE_VERSION, encrypted: false, config: { ...DEFAULTS }, secret: null };
    }
  }

  function writeRaw(doc) {
    if (encryptionOn() && doc.secret && typeof doc.secret.p === "string") {
      doc.secret = { c: cipher.encrypt(doc.secret.p) };
      doc.encrypted = true;
    } else if (encryptionOn()) {
      doc.encrypted = true;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  function getSecret() {
    const doc = readRaw();
    const apiKey = decodeSecret(doc.secret);
    return {
      ...doc.config,
      apiKey,
      hasApiKey: Boolean(apiKey),
      maskedApiKey: maskApiKey(apiKey),
      encrypted: encryptionOn() || Boolean(doc.encrypted),
    };
  }

  function getPublic() {
    const full = getSecret();
    return {
      country: full.country,
      operator: full.operator,
      product: full.product,
      maxNumberRetries: full.maxNumberRetries,
      smsTimeoutSec: full.smsTimeoutSec,
      maxPrice: full.maxPrice,
      autoCheckRtAfter: full.autoCheckRtAfter,
      autoCloseWindowOnBatch: full.autoCloseWindowOnBatch,
      hasApiKey: full.hasApiKey,
      maskedApiKey: full.maskedApiKey,
      encrypted: full.encrypted,
      countryPresets: COUNTRY_PRESETS,
    };
  }

  function save(input = {}) {
    const prev = readRaw();
    const nextConfig = normalizeConfig({ ...prev.config, ...input });
    let nextSecret = prev.secret;
    if (input.clearApiKey) {
      nextSecret = null;
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      nextSecret = encodeSecret(input.apiKey.trim());
    }
    writeRaw({
      version: STORE_VERSION,
      encrypted: encryptionOn(),
      config: nextConfig,
      secret: nextSecret,
    });
    return getPublic();
  }

  return { file, getPublic, getSecret, save };
}

function createFiveSimClient({ fetchImpl } = {}) {
  const doFetch = fetchImpl || ((url, opts) => fetch(url, opts));

  async function requestJson(endpoint, { apiKey = "", timeoutMs = 20000 } = {}) {
    const headers = {
      Accept: "application/json",
      "User-Agent": "ChromeAccountWorkspace/0.6.0",
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await doFetch(`${API_BASE}${endpoint}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const trimmed = String(text || "").trim();

    if (!res.ok) {
      throw new Error(translateError(trimmed, res.status));
    }

    // 5sim 经常以 HTTP 200 返回纯文本错误（如 "no free phones" / "not enough user balance"）
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      throw new Error(translateError(trimmed, res.status));
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(translateError(trimmed, res.status));
    }
  }

  async function getProfile(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("请先填写 5sim API Key。");
    const data = await requestJson("/user/profile", { apiKey: key });
    return {
      id: data.id || "",
      email: data.email || "",
      balance: Number(data.balance) || 0,
      frozenBalance: Number(data.frozen_balance) || 0,
      rating: Number(data.rating) || 0,
    };
  }

  async function getPrices({ country = DEFAULTS.country, product = DEFAULTS.product } = {}) {
    const c = normalizeSlug(country, DEFAULTS.country);
    const p = normalizeSlug(product, DEFAULTS.product);
    const data = await requestJson(`/guest/prices?country=${encodeURIComponent(c)}&product=${encodeURIComponent(p)}`);
    const opMap = data?.[c]?.[p] || {};
    const operators = Object.entries(opMap).map(([name, info]) => ({
      operator: name,
      cost: Number(info?.cost) || 0,
      count: Number(info?.count) || 0,
      rate: Number(info?.rate) || 0,
      rate1: Number(info?.rate1) || 0,
      rate3: Number(info?.rate3) || 0,
      rate24: Number(info?.rate24) || 0,
    }));
    operators.sort((a, b) => {
      if ((a.count > 0) !== (b.count > 0)) return b.count > 0 ? 1 : -1;
      return a.cost - b.cost;
    });
    return { country: c, product: p, operators };
  }

  async function buyActivation(apiKey, { country, operator, product, maxPrice = 0 } = {}) {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("请先在「5sim 自动接码」配置 API Key。");
    const c = normalizeSlug(country, DEFAULTS.country);
    const op = normalizeSlug(operator, DEFAULTS.operator);
    const prod = normalizeSlug(product, DEFAULTS.product);
    const cap = normalizePrice(maxPrice);
    const query = cap > 0 ? `?maxPrice=${encodeURIComponent(String(cap))}` : "";
    const data = await requestJson(`/user/buy/activation/${encodeURIComponent(c)}/${encodeURIComponent(op)}/${encodeURIComponent(prod)}${query}`, {
      apiKey: key,
    });
    if (!data?.id || !data?.phone) {
      throw new Error("5sim 下单返回缺少订单号或手机号：" + JSON.stringify(data).slice(0, 140));
    }
    return {
      id: data.id,
      phone: normalizePhoneNumber(data.phone),
      rawPhone: String(data.phone),
      operator: data.operator || op,
      product: data.product || prod,
      country: data.country || c,
      price: Number(data.price) || 0,
      status: String(data.status || "PENDING").toUpperCase(),
      expires: data.expires || data.expires_at || "",
      sms: Array.isArray(data.sms) ? data.sms : [],
    };
  }

  async function checkOrder(apiKey, orderId) {
    const key = String(apiKey || "").trim();
    const data = await requestJson(`/user/check/${encodeURIComponent(String(orderId))}`, { apiKey: key });
    const sms = Array.isArray(data.sms) ? data.sms : [];
    const extracted = extractGoogleSmsCode(sms);
    return {
      id: data.id || orderId,
      phone: normalizePhoneNumber(data.phone || ""),
      status: String(data.status || "").toUpperCase(),
      price: Number(data.price) || 0,
      sms,
      code: extracted?.code || "",
      smsText: extracted?.text || "",
      sender: extracted?.sender || "",
    };
  }

  async function cancelOrder(apiKey, orderId) {
    const key = String(apiKey || "").trim();
    return requestJson(`/user/cancel/${encodeURIComponent(String(orderId))}`, { apiKey: key });
  }

  async function banOrder(apiKey, orderId) {
    const key = String(apiKey || "").trim();
    return requestJson(`/user/ban/${encodeURIComponent(String(orderId))}`, { apiKey: key });
  }

  async function finishOrder(apiKey, orderId) {
    const key = String(apiKey || "").trim();
    return requestJson(`/user/finish/${encodeURIComponent(String(orderId))}`, { apiKey: key });
  }

  return {
    getProfile,
    getPrices,
    buyActivation,
    checkOrder,
    cancelOrder,
    banOrder,
    finishOrder,
  };
}

module.exports = {
  API_BASE,
  DEFAULTS,
  COUNTRY_PRESETS,
  maskApiKey,
  normalizePhoneNumber,
  extractGoogleSmsCode,
  translateError,
  createFiveSimStore,
  createFiveSimClient,
};
