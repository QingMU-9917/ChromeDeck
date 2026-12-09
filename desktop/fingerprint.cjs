"use strict";

/**
 * ShardX Patched Chromium 158 C++ 底层指纹配置与运行时发现模块。
 *
 * 相比 Ungoogled Chromium，ShardX 基于标准 Chromium 158 (158.0.8127.108) 在 Blink / V8 / Skia /
 * 网络栈 C++ 底层改写 Canvas、WebGL、AudioContext、ClientRects、字体、CPU 核数、内存、时区与语言、
 * TLS ClientHello，零 JS 注入痕迹且保持 Google 登录与扩展兼容。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ENGINE_VERSION_LABEL = "ShardX Chromium 158";

const REGION_DEFAULTS = [
  [/日本|jp|japan/i, { timezone: "Asia/Tokyo", lang: "ja-JP" }],
  [/美国|us|united states|america/i, { timezone: "America/Los_Angeles", lang: "en-US" }],
  [/英国|gb|uk|united kingdom/i, { timezone: "Europe/London", lang: "en-GB" }],
  [/新加坡|sg|singapore/i, { timezone: "Asia/Singapore", lang: "en-SG" }],
  [/台湾|tw|taiwan/i, { timezone: "Asia/Taipei", lang: "zh-TW" }],
  [/香港|hk|hong kong/i, { timezone: "Asia/Hong_Kong", lang: "zh-HK" }],
  [/中国|cn|china/i, { timezone: "Asia/Shanghai", lang: "zh-CN" }],
  [/韩国|kr|korea/i, { timezone: "Asia/Seoul", lang: "ko-KR" }],
  [/德国|de|germany/i, { timezone: "Europe/Berlin", lang: "de-DE" }],
  [/法国|fr|france/i, { timezone: "Europe/Paris", lang: "fr-FR" }],
  [/加拿大|ca|canada/i, { timezone: "America/Toronto", lang: "en-CA" }],
  [/澳大利亚|au|australia/i, { timezone: "Australia/Sydney", lang: "en-AU" }],
  [/孟加拉|bd|bangladesh/i, { timezone: "Asia/Dhaka", lang: "en-US" }],
  [/印度尼西亚|印尼|id|indonesia/i, { timezone: "Asia/Jakarta", lang: "en-US" }],
  [/印度|in|india/i, { timezone: "Asia/Kolkata", lang: "en-IN" }],
  [/菲律宾|ph|philippines/i, { timezone: "Asia/Manila", lang: "en-US" }],
  [/越南|vn|vietnam/i, { timezone: "Asia/Ho_Chi_Minh", lang: "en-US" }],
  [/荷兰|nl|netherlands/i, { timezone: "Europe/Amsterdam", lang: "en-US" }],
  [/土耳其|tr|turkey/i, { timezone: "Europe/Istanbul", lang: "tr-TR" }],
];

const TIMEZONE_LANG_MAP = {
  "America/Los_Angeles": "en-US",
  "America/New_York": "en-US",
  "America/Chicago": "en-US",
  "America/Toronto": "en-CA",
  "Europe/London": "en-GB",
  "Europe/Berlin": "de-DE",
  "Europe/Paris": "fr-FR",
  "Europe/Amsterdam": "en-US",
  "Asia/Tokyo": "ja-JP",
  "Asia/Seoul": "ko-KR",
  "Asia/Singapore": "en-SG",
  "Asia/Hong_Kong": "zh-HK",
  "Asia/Taipei": "zh-TW",
  "Asia/Shanghai": "zh-CN",
  "Asia/Dhaka": "en-US",
  "Asia/Jakarta": "en-US",
  "Asia/Kolkata": "en-IN",
  "Australia/Sydney": "en-AU",
};

const TIMEZONE_OPTIONS = [
  { value: "", label: "自动（按账号 / 出口地区匹配）" },
  { value: "America/Los_Angeles", label: "美国西岸 (America/Los_Angeles)" },
  { value: "America/New_York", label: "美国东岸 (America/New_York)" },
  { value: "Asia/Tokyo", label: "日本东京 (Asia/Tokyo)" },
  { value: "Asia/Singapore", label: "新加坡 (Asia/Singapore)" },
  { value: "Europe/London", label: "英国伦敦 (Europe/London)" },
  { value: "Asia/Hong_Kong", label: "中国香港 (Asia/Hong_Kong)" },
  { value: "Asia/Taipei", label: "中国台湾 (Asia/Taipei)" },
  { value: "Asia/Shanghai", label: "中国上海 (Asia/Shanghai)" },
  { value: "Asia/Dhaka", label: "孟加拉达卡 (Asia/Dhaka)" },
  { value: "Asia/Seoul", label: "韩国首尔 (Asia/Seoul)" },
  { value: "Europe/Berlin", label: "德国柏林 (Europe/Berlin)" },
  { value: "Australia/Sydney", label: "澳大利亚悉尼 (Australia/Sydney)" },
];

const LANG_OPTIONS = [
  { value: "", label: "自动（按时区 / 地区匹配）" },
  { value: "en-US", label: "英语（美国） en-US" },
  { value: "en-GB", label: "英语（英国） en-GB" },
  { value: "ja-JP", label: "日语 ja-JP" },
  { value: "en-SG", label: "英语（新加坡） en-SG" },
  { value: "zh-TW", label: "繁体中文（台湾） zh-TW" },
  { value: "zh-HK", label: "繁体中文（香港） zh-HK" },
  { value: "zh-CN", label: "简体中文 zh-CN" },
  { value: "ko-KR", label: "韩语 ko-KR" },
  { value: "de-DE", label: "德语 de-DE" },
];

const VALID_CPUS = new Set([4, 6, 8, 12, 16]);
const VALID_MEMS = new Set([4, 8]);

const templateCache = new Map();

function fnv1a32(text) {
  const s = String(text || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function deterministicSeed(account) {
  const explicit = Math.floor(Number(account?.fpSeed) || 0);
  if (explicit > 0 && explicit <= 2147483647) return explicit;
  const h = fnv1a32(account?.id || account?.email || "default-shardx-seed");
  return (h % 899999999) + 100000001;
}

function randomSeed() {
  return (crypto.randomInt(100000001, 999999999));
}

function cleanGpuLabel(renderer, fallbackId) {
  const r = String(renderer || "");
  // ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 3GB (0x00001C02) Direct3D11 ...)
  const m = r.match(/^ANGLE\s*\([^,]+,\s*([^(]+?)(?:\s*\(0x[0-9a-fA-F]+\)|\s*Direct3D|\s*Vulkan|\s*OpenGL|\s*,)/i);
  if (m && m[1].trim()) return m[1].trim();
  if (r.trim()) return r.trim().slice(0, 48);
  return fallbackId;
}

function resolveLocaleDefaults(account) {
  const regionText = String(account?.exitRegion || account?.region || "").trim();
  let autoTz = "America/Los_Angeles";
  let autoLang = "en-US";
  if (regionText) {
    for (const [re, spec] of REGION_DEFAULTS) {
      if (re.test(regionText)) {
        autoTz = spec.timezone;
        autoLang = spec.lang;
        break;
      }
    }
  }
  const timezone = String(account?.fpTimezone || "").trim() || autoTz;
  const explicitLang = String(account?.fpLang || "").trim();
  const lang = explicitLang || TIMEZONE_LANG_MAP[timezone] || autoLang || "en-US";
  const baseLang = lang.split("-")[0] || "en";
  const icuLocale = lang.replace("-", "_");
  const languages = baseLang === lang
    ? [lang, "en-US", "en"]
    : (baseLang === "en" ? [lang, "en"] : [lang, baseLang, "en-US", "en"]);
  const uniqueLangs = [...new Set(languages)];
  const acceptLanguage = uniqueLangs
    .map((code, idx) => (idx === 0 ? code : `${code};q=${Math.max(0.5, (1 - idx * 0.1)).toFixed(1)}`))
    .join(",");
  return { timezone, lang, icuLocale, languages: uniqueLangs, acceptLanguage };
}

function listWindowsTemplates(fingerprintsDir) {
  if (!fingerprintsDir || !fs.existsSync(fingerprintsDir)) return [];
  const key = path.normalize(fingerprintsDir).toLowerCase();
  if (templateCache.has(key)) return templateCache.get(key);

  const items = [];
  let entries = [];
  try {
    entries = fs.readdirSync(fingerprintsDir);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^win-.*\.json$/i.test(name)) continue;
    const id = name.replace(/\.json$/i, "");
    const fullPath = path.join(fingerprintsDir, name);
    try {
      const json = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      const vendorRaw = String(json?.webgl?.vendor || "");
      const rendererRaw = String(json?.webgl?.renderer || "");
      const vendor = /nvidia/i.test(vendorRaw + rendererRaw) ? "NVIDIA"
        : /amd|radeon/i.test(vendorRaw + rendererRaw) ? "AMD"
        : /intel/i.test(vendorRaw + rendererRaw) ? "Intel"
        : "Windows";
      const gpuLabel = cleanGpuLabel(rendererRaw, id);
      const cpu = Number(json?.navigator?.hardware_concurrency) || 8;
      const memory = Math.min(8, Number(json?.navigator?.device_memory) || 8);
      const tierRank = /rtx|gtx16|gtx10[678]|rx6|rx7|iris|arc/i.test(id) ? 0
        : /gtx|radeon|uhd/i.test(id + " " + gpuLabel) ? 1
        : 2;
      items.push({ id, file: fullPath, vendor, gpuLabel, cpu, memory, tierRank });
    } catch { /* skip malformed */ }
  }
  items.sort((a, b) => (a.tierRank - b.tierRank) || a.gpuLabel.localeCompare(b.gpuLabel));
  templateCache.set(key, items);
  return items;
}

function resolveShardXRuntime({ dataDirectory = "", customPath = "" } = {}) {
  const candidates = [];
  const custom = String(customPath || "").trim();
  if (custom) {
    if (/\.exe$/i.test(custom)) {
      candidates.push({ exe: custom, baseDir: path.dirname(path.dirname(custom)) });
      candidates.push({ exe: custom, baseDir: path.dirname(custom) });
    } else {
      candidates.push({ exe: path.join(custom, "ShardX-Windows", "chrome.exe"), baseDir: custom });
      candidates.push({ exe: path.join(custom, "chrome.exe"), baseDir: path.dirname(custom) });
    }
  }

  const dirs = [
    dataDirectory ? path.join(path.dirname(dataDirectory), "runtime", "shardx-chromium") : "",
    dataDirectory ? path.join(dataDirectory, "runtime", "shardx-chromium") : "",
    path.join(__dirname, "..", "runtime", "shardx-chromium"),
    process.execPath ? path.join(path.dirname(process.execPath), "runtime", "shardx-chromium") : "",
  ].filter(Boolean);

  for (const baseDir of dirs) {
    candidates.push({ exe: path.join(baseDir, "ShardX-Windows", "chrome.exe"), baseDir });
    candidates.push({ exe: path.join(baseDir, "chrome.exe"), baseDir });
  }

  const seen = new Set();
  for (const cand of candidates) {
    const exeNorm = path.normalize(cand.exe);
    const key = exeNorm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(exeNorm)) {
      const fpCandidates = [
        path.join(cand.baseDir, "shardx-fingerprints"),
        path.join(path.dirname(exeNorm), "shardx-fingerprints"),
        path.join(path.dirname(path.dirname(exeNorm)), "shardx-fingerprints"),
      ];
      const fingerprintsDir = fpCandidates.find((d) => fs.existsSync(d)) || "";
      const templates = listWindowsTemplates(fingerprintsDir);
      return {
        available: true,
        binaryPath: exeNorm,
        fingerprintsDir,
        templatesCount: templates.length,
        windowsTemplates: templates.map(({ id, vendor, gpuLabel, cpu, memory }) => ({
          id, vendor, gpuLabel, cpu, memory,
        })),
        engineLabel: ENGINE_VERSION_LABEL,
      };
    }
  }

  return {
    available: false,
    binaryPath: "",
    fingerprintsDir: "",
    templatesCount: 0,
    windowsTemplates: [],
    engineLabel: ENGINE_VERSION_LABEL,
  };
}

function pickTemplateForAccount(account, templates) {
  if (!Array.isArray(templates) || templates.length === 0) return null;
  const explicit = String(account?.fpTemplate || "").trim().toLowerCase();
  if (explicit) {
    const hit = templates.find((t) => t.id.toLowerCase() === explicit);
    if (hit) return hit;
  }
  const preferred = templates.filter((t) => t.tierRank <= 1);
  const pool = preferred.length > 0 ? preferred : templates;
  const seed = deterministicSeed(account);
  return pool[seed % pool.length];
}

function buildFallbackWindowsConfig() {
  return {
    name: "win-default",
    timezone: "America/Los_Angeles",
    icu_locale: "en_US",
    navigator: {
      language: "en-US",
      accept_language: "en-US,en;q=0.9",
      languages: ["en-US", "en"],
      user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
      platform: "Windows",
      platform_value: "Win32",
      platform_version: "19.0.0",
      hardware_concurrency: 8,
      device_memory: 8,
      vendor: "Google Inc.",
      max_touch_points: 0,
    },
    webgl: {
      vendor: "Google Inc. (NVIDIA)",
      renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 3GB (0x00001C02) Direct3D11 vs_5_0 ps_5_0, D3D11)",
    },
    audio: { sample_rate: 44100, channel_count: 2 },
    noise: {},
  };
}

function buildShardXProfileConfig(account, { fingerprintsDir = "" } = {}) {
  const templates = listWindowsTemplates(fingerprintsDir);
  const chosen = pickTemplateForAccount(account, templates);
  let cfg;
  if (chosen && chosen.file && fs.existsSync(chosen.file)) {
    cfg = JSON.parse(fs.readFileSync(chosen.file, "utf8"));
  } else {
    cfg = buildFallbackWindowsConfig();
  }

  const seed = deterministicSeed(account);
  const loc = resolveLocaleDefaults(account);

  cfg.timezone = loc.timezone;
  cfg.icu_locale = loc.icuLocale;
  if (!cfg.navigator || typeof cfg.navigator !== "object") cfg.navigator = {};
  cfg.navigator.language = loc.lang;
  cfg.navigator.languages = loc.languages;
  cfg.navigator.accept_language = loc.acceptLanguage;

  const explicitCpu = Math.floor(Number(account?.fpCpu) || 0);
  if (VALID_CPUS.has(explicitCpu)) {
    cfg.navigator.hardware_concurrency = explicitCpu;
  } else if (!cfg.navigator.hardware_concurrency) {
    const cpuPool = [4, 6, 8, 12, 16];
    cfg.navigator.hardware_concurrency = cpuPool[seed % cpuPool.length];
  }

  const explicitMem = Math.floor(Number(account?.fpMemory) || 0);
  if (VALID_MEMS.has(explicitMem)) {
    cfg.navigator.device_memory = explicitMem;
  } else {
    cfg.navigator.device_memory = Math.min(8, Number(cfg.navigator.device_memory) || 8);
  }

  // Deterministic engine-level C++ noise seeds across every hardware fingerprint vector
  cfg.noise = {
    canvas: { enabled: true, seed },
    webgl: { enabled: true, seed: ((seed + 1) >>> 0) || 1, intensity: 0.0005 },
    audio: { enabled: true, seed: ((seed + 2) >>> 0) || 2 },
    client_rects: { enabled: true, seed: ((seed + 3) >>> 0) || 3, max_offset: 1 },
    sensors: { enabled: false, seed: ((seed + 4) >>> 0) || 4 },
    fonts: { enabled: true, seed: ((seed + 5) >>> 0) || 5 },
  };

  const gpuLabel = chosen ? chosen.gpuLabel : cleanGpuLabel(cfg?.webgl?.renderer, "Windows GPU");
  const vendor = chosen ? chosen.vendor : "Windows";

  return {
    config: cfg,
    summary: {
      templateId: chosen ? chosen.id : "win-default",
      gpuLabel,
      vendor,
      cpu: Number(cfg.navigator.hardware_concurrency) || 8,
      memory: Number(cfg.navigator.device_memory) || 8,
      timezone: loc.timezone,
      lang: loc.lang,
      seed,
    },
  };
}

function writeProfileFingerprint(profileDir, account, options = {}) {
  fs.mkdirSync(profileDir, { recursive: true });
  const built = buildShardXProfileConfig(account, options);
  const filePath = path.join(profileDir, "fingerprint.json");
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(built.config, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
  return { filePath, ...built };
}

module.exports = {
  ENGINE_VERSION_LABEL,
  TIMEZONE_OPTIONS,
  LANG_OPTIONS,
  deterministicSeed,
  randomSeed,
  resolveLocaleDefaults,
  listWindowsTemplates,
  resolveShardXRuntime,
  pickTemplateForAccount,
  buildShardXProfileConfig,
  writeProfileFingerprint,
};
