"use strict";

/**
 * 工作台全局统一设置（落盘于 <数据目录>/settings.json，随 E 盘数据目录迁移）。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeLaunchUrl } = require("./store.cjs");

const DEFAULT_SETTINGS = {
  defaultLaunchUrl: "",
  defaultNetworkMode: "system",
  defaultProxyId: "",
  autoFloating: true,
  autoFill: true,
  preventWebRtcLeak: true,
  varyWindowSize: true,
  matchRegionLang: false,
  chromePath: "",
  enableFingerprintSeed: false,
  defaultNewAccountEngine: "chrome",
  shardxPath: "",
  autoQuotaEnabled: true,
  autoQuotaIntervalMin: 8,
  preferSocks5Export: false,
  classificationMode: "sidebar",
  customGroups: [],
  theme: "cobalt",
  customAccent: "",
  uiLanguage: "zh-CN",
  minimalMode: false,
  antigravityExePath: "",
  customQrExtensionDir: "",
  checkUpdatesEnabled: true,
  minimizeToTray: false,
  windowBounds: null,
  floatingPrefs: null,
};

const VALID_NET = new Set(["system", "direct", "proxy"]);
const VALID_ENGINES = new Set(["chrome", "shardx"]);
const VALID_CLASSIFICATION_MODES = new Set(["sidebar", "filter"]);
const VALID_THEMES = new Set(["jade", "cobalt", "amber", "iris", "rose", "obsidian", "aurora", "nordic"]);
const VALID_LANGUAGES = new Set(["zh-CN", "en-US"]);

function normalizeHexColor(raw) {
  const s = String(raw || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : "";
}

function normalizeCustomGroups(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = String(item || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function normalizeWindowBounds(raw) {
  if (!raw || typeof raw !== "object") return null;
  const width = Math.floor(Number(raw.width));
  const height = Math.floor(Number(raw.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 820 || height < 540) return null;
  const x = Number.isFinite(Number(raw.x)) ? Math.floor(Number(raw.x)) : null;
  const y = Number.isFinite(Number(raw.y)) ? Math.floor(Number(raw.y)) : null;
  return {
    x,
    y,
    width: Math.min(3840, width),
    height: Math.min(2400, height),
    maximized: Boolean(raw.maximized),
  };
}

function normalizeFloatingPrefs(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Number.isFinite(Number(raw.x)) ? Math.floor(Number(raw.x)) : null;
  const y = Number.isFinite(Number(raw.y)) ? Math.floor(Number(raw.y)) : null;
  const opacity = Number.isFinite(Number(raw.opacity))
    ? Math.max(0.55, Math.min(1.0, Math.round(Number(raw.opacity) * 100) / 100))
    : 0.96;
  return {
    x,
    y,
    opacity,
    alwaysOnTop: raw.alwaysOnTop !== false,
    runningOnly: Boolean(raw.runningOnly),
    compact: Boolean(raw.compact),
  };
}

function normalizeSettings(raw) {
  const base = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  return {
    defaultLaunchUrl: normalizeLaunchUrl(base.defaultLaunchUrl || ""),
    defaultNetworkMode: VALID_NET.has(base.defaultNetworkMode) ? base.defaultNetworkMode : "system",
    defaultProxyId: String(base.defaultProxyId || "").trim(),
    autoFloating: base.autoFloating !== false,
    autoFill: base.autoFill !== false,
    preventWebRtcLeak: base.preventWebRtcLeak !== false,
    varyWindowSize: base.varyWindowSize !== false,
    matchRegionLang: Boolean(base.matchRegionLang),
    chromePath: String(base.chromePath || "").trim(),
    enableFingerprintSeed: Boolean(base.enableFingerprintSeed),
    defaultNewAccountEngine: VALID_ENGINES.has(base.defaultNewAccountEngine) ? base.defaultNewAccountEngine : "chrome",
    shardxPath: String(base.shardxPath || "").trim(),
    autoQuotaEnabled: base.autoQuotaEnabled !== false,
    autoQuotaIntervalMin: Math.max(2, Math.min(120, Math.floor(Number(base.autoQuotaIntervalMin) || 8))),
    preferSocks5Export: Boolean(base.preferSocks5Export),
    classificationMode: VALID_CLASSIFICATION_MODES.has(base.classificationMode) ? base.classificationMode : "sidebar",
    customGroups: normalizeCustomGroups(base.customGroups),
    theme: VALID_THEMES.has(base.theme) ? base.theme : "cobalt",
    customAccent: normalizeHexColor(base.customAccent),
    uiLanguage: VALID_LANGUAGES.has(base.uiLanguage) ? base.uiLanguage : "zh-CN",
    minimalMode: Boolean(base.minimalMode),
    antigravityExePath: String(base.antigravityExePath || "").trim(),
    customQrExtensionDir: String(base.customQrExtensionDir || "").trim(),
    checkUpdatesEnabled: base.checkUpdatesEnabled !== false,
    minimizeToTray: Boolean(base.minimizeToTray),
    windowBounds: normalizeWindowBounds(base.windowBounds),
    floatingPrefs: normalizeFloatingPrefs(base.floatingPrefs),
  };
}

function createSettingsStore(directory) {
  const file = path.join(directory, "settings.json");

  function get() {
    if (!fs.existsSync(file)) return { ...DEFAULT_SETTINGS };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return normalizeSettings(parsed);
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function save(patch) {
    const merged = normalizeSettings({ ...get(), ...(patch || {}) });
    fs.mkdirSync(directory, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return merged;
  }

  return { file, get, save };
}

module.exports = {
  DEFAULT_SETTINGS,
  normalizeSettings,
  createSettingsStore,
};
