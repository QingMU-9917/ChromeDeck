"use strict";

const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const fingerprintMod = require("./fingerprint.cjs");

const DEFAULT_ACCOUNT_PAGE = "https://myaccount.google.com/";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_DIR_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:--shardx)?$/i;

// Curated distinct profile colors (hex -> signed ARGB int for Chrome Material theme seed).
const PROFILE_PALETTE = [
  "#165e52", // deep teal
  "#2563eb", // royal blue
  "#7c3aed", // violet
  "#c2410c", // burnt orange
  "#0f766e", // cyan teal
  "#be123c", // rose crimson
  "#4d7c0f", // olive green
  "#1d4ed8", // cobalt
  "#9333ea", // purple
  "#b45309", // amber
];

// Strictly disposable Chrome cache folders (NEVER touch Cookies, Login Data, Local Storage, Preferences).
const SAFE_CACHE_PATHS = [
  path.join("Default", "Cache"),
  path.join("Default", "Code Cache"),
  path.join("Default", "GPUCache"),
  path.join("Default", "Service Worker", "CacheStorage"),
  path.join("Default", "Service Worker", "ScriptCache"),
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "BrowserMetrics",
];

const WINDOW_SIZES = [
  [1366, 768],
  [1440, 900],
  [1280, 800],
  [1536, 864],
  [1360, 768],
  [1408, 860],
  [1280, 760],
  [1480, 880],
];

const REGION_LANG_MAP = [
  [/日本|jp|japan/i, "ja"],
  [/美国|us|united states|america/i, "en-US"],
  [/英国|gb|uk|united kingdom/i, "en-GB"],
  [/新加坡|sg|singapore/i, "en-SG"],
  [/台湾|tw|taiwan/i, "zh-TW"],
  [/香港|hk|hong kong/i, "zh-HK"],
  [/韩国|kr|korea/i, "ko"],
  [/德国|de|germany/i, "de"],
  [/法国|fr|france/i, "fr"],
  [/加拿大|ca|canada/i, "en-CA"],
  [/澳大利亚|au|australia/i, "en-AU"],
];

const REGION_TIMEZONE_MAP = [
  [/日本|jp|japan/i, "Asia/Tokyo"],
  [/美国|us|united states|america/i, "America/Los_Angeles"],
  [/英国|gb|uk|united kingdom/i, "Europe/London"],
  [/新加坡|sg|singapore/i, "Asia/Singapore"],
  [/台湾|tw|taiwan/i, "Asia/Taipei"],
  [/香港|hk|hong kong/i, "Asia/Hong_Kong"],
  [/韩国|kr|korea/i, "Asia/Seoul"],
  [/德国|de|germany/i, "Europe/Berlin"],
  [/法国|fr|france/i, "Europe/Paris"],
  [/加拿大|ca|canada/i, "America/Toronto"],
  [/澳大利亚|au|australia/i, "Australia/Sydney"],
  [/孟加拉|bd|bangladesh/i, "Asia/Dhaka"],
  [/印度|in|india/i, "Asia/Kolkata"],
  [/土耳其|tr|turkey/i, "Europe/Istanbul"],
];

function deterministicHash(seedText) {
  const seed = String(seedText || "");
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pickWindowSize(account) {
  const idx = deterministicHash(account?.id || account?.email || "default") % WINDOW_SIZES.length;
  return WINDOW_SIZES[idx];
}

function pickRegionLang(account) {
  const raw = String(account?.exitRegion || account?.region || "").trim();
  if (!raw) return "";
  for (const [re, lang] of REGION_LANG_MAP) {
    if (re.test(raw)) return lang;
  }
  return "";
}

function pickRegionTimezone(account) {
  const raw = String(account?.exitRegion || account?.region || "").trim();
  if (!raw) return "";
  for (const [re, tz] of REGION_TIMEZONE_MAP) {
    if (re.test(raw)) return tz;
  }
  return "";
}

function findChrome(customPath = "") {
  const custom = String(customPath || "").trim();
  if (custom && fs.existsSync(custom)) return custom;
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    const candidate = path.join(root, "Google", "Chrome", "Application", "chrome.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

function hexToSignedArgb(hex) {
  const clean = String(hex || "").replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return 0;
  const unsigned = (0xff000000 | parseInt(clean, 16)) >>> 0;
  return unsigned > 0x7fffffff ? unsigned - 0x100000000 : unsigned;
}

function pickProfileColor(account) {
  if (account?.profileColor && /^#[0-9a-fA-F]{6}$/.test(account.profileColor)) {
    return account.profileColor;
  }
  const seed = String(account?.id || account?.email || "");
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return PROFILE_PALETTE[Math.abs(hash) % PROFILE_PALETTE.length];
}

/**
 * Zero-subprocess check on Windows:
 * While Chrome runs on a user-data-dir, it holds an exclusive handle on `<dir>/lockfile`,
 * causing `openSync(lockfile, "r+")` to throw EBUSY / EACCES / EPERM in <0.1ms.
 */
function isProfileRunning(profileDir) {
  const lockfile = path.join(profileDir, "lockfile");
  if (!fs.existsSync(lockfile)) return false;
  try {
    const fd = fs.openSync(lockfile, "r+");
    fs.closeSync(fd);
    return false;
  } catch (error) {
    return error?.code === "EBUSY" || error?.code === "EACCES" || error?.code === "EPERM";
  }
}

function runningProfiles(profilesRoot) {
  if (!fs.existsSync(profilesRoot)) return [];
  const active = new Set();
  let entries = [];
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const m = PROFILE_DIR_RE.exec(entry.name);
    if (!m) continue;
    const dir = path.join(profilesRoot, entry.name);
    if (isProfileRunning(dir)) active.add(m[1].toLowerCase());
  }
  return [...active].sort();
}

/**
 * Pre-brands a stopped Chrome profile with the account display name and a distinct theme seed color
 * so multiple simultaneously open Chrome windows are immediately recognizable.
 */
function brandProfile(profileDir, account, options = {}) {
  if (isProfileRunning(profileDir)) return;
  const label = String(account?.name || account?.email || "").trim();
  if (!label) return;
  const colorHex = pickProfileColor(account);
  const colorInt = hexToSignedArgb(colorHex);

  const defaultDir = path.join(profileDir, "Default");
  fs.mkdirSync(defaultDir, { recursive: true });

  // 1. Merge into Default/Preferences
  const prefsPath = path.join(defaultDir, "Preferences");
  try {
    let prefs = {};
    if (fs.existsSync(prefsPath)) {
      const raw = fs.readFileSync(prefsPath, "utf8");
      if (raw.trim()) prefs = JSON.parse(raw);
    }
    if (!prefs.profile || typeof prefs.profile !== "object") prefs.profile = {};
    prefs.profile.name = label;
    prefs.profile.using_default_name = false;
    if (!prefs.browser || typeof prefs.browser !== "object") prefs.browser = {};
    if (!prefs.browser.theme || typeof prefs.browser.theme !== "object") prefs.browser.theme = {};
    if (colorInt) {
      prefs.browser.theme.user_color2 = colorInt;
      prefs.browser.theme.color_variant2 = 1;
    }
    if (options.preventWebRtcLeak !== false) {
      if (!prefs.webrtc || typeof prefs.webrtc !== "object") prefs.webrtc = {};
      prefs.webrtc.ip_handling_policy = "disable_non_proxied_udp";
    }
    fs.writeFileSync(prefsPath, JSON.stringify(prefs), "utf8");
  } catch {
    /* Non-fatal: never block browser launch if Chrome prefs format differs */
  }

  // 2. Sync name into Local State if it already exists
  const localStatePath = path.join(profileDir, "Local State");
  try {
    if (fs.existsSync(localStatePath)) {
      const state = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
      if (state?.profile?.info_cache?.Default) {
        state.profile.info_cache.Default.name = label;
        state.profile.info_cache.Default.shortcut_name = label;
        state.profile.info_cache.Default.is_using_default_name = false;
        fs.writeFileSync(localStatePath, JSON.stringify(state), "utf8");
      }
    }
  } catch {
    /* Non-fatal */
  }
}

function launchProfile(profileDir, account, options = {}) {
  const effectiveEngine = options.browserEngine || account?.browserEngine || "chrome";
  if (effectiveEngine === "shardx") {
    const shardxExe = String(options.shardxBinaryPath || "").trim();
    if (!shardxExe || !fs.existsSync(shardxExe)) {
      throw new Error("未检测到 ShardX C++ 指纹内核 158，请确认 runtime/shardx-chromium/ShardX-Windows/chrome.exe 存在或在「全局设置」指定路径。");
    }
    fs.mkdirSync(profileDir, { recursive: true });
    brandProfile(profileDir, account, options);
    const fp = fingerprintMod.writeProfileFingerprint(profileDir, account, {
      fingerprintsDir: options.shardxFingerprintsDir || "",
    });

    const args = [
      `--fingerprint-profile=${fp.filePath}`,
      `--user-data-dir=${profileDir}`,
      "--profile-directory=Default",
      "--no-first-run",
      "--shardx-real-screen",
    ];
    if (options.preventWebRtcLeak !== false) {
      args.push("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      args.push("--shardx-webrtc-policy=block");
    }
    if (options.varyWindowSize) {
      const [w, h] = pickWindowSize(account);
      args.push(`--window-size=${w},${h}`);
    }

    const mode = options.networkMode || account?.networkMode || "system";
    if (mode === "direct") {
      args.push("--no-proxy-server");
    } else if (mode === "proxy") {
      if (!options.bridgeProxyUrl) {
        throw new Error("该账号网络方式已设为「独立代理」，但尚未配置代理地址。请先在编辑页填写或读取本机代理。");
      }
      args.push(`--proxy-server=${options.bridgeProxyUrl}`);
      args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
    }

    if (Array.isArray(options.extraArgs)) {
      for (const flag of options.extraArgs) {
        if (typeof flag === "string" && flag.trim()) args.push(flag.trim());
      }
    }

    const launchUrl = String(options.launchUrl ?? account?.launchUrl ?? "").trim();
    if (launchUrl === "restore") {
      args.push("--restore-last-session");
    } else if (launchUrl) {
      args.push(launchUrl);
    } else {
      args.push(DEFAULT_ACCOUNT_PAGE);
    }

    const child = spawn(shardxExe, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return { pid: child.pid || 0, chrome: shardxExe, browserEngine: "shardx", fingerprint: fp.summary };
  }

  const chrome = findChrome(options.chromePath || "");
  if (!chrome) {
    throw new Error("未找到 Google Chrome（或自定义浏览器路径无效）。请安装 Chrome 或在全局设置中检查路径。");
  }
  fs.mkdirSync(profileDir, { recursive: true });
  brandProfile(profileDir, account, options);

  const args = [
    `--user-data-dir=${profileDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    "--disable-default-apps",
  ];

  if (options.preventWebRtcLeak !== false) {
    args.push("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  }
  if (options.varyWindowSize) {
    const [w, h] = pickWindowSize(account);
    args.push(`--window-size=${w},${h}`);
  }
  if (options.matchRegionLang) {
    const lang = pickRegionLang(account);
    if (lang) args.push(`--lang=${lang}`);
  }
  if (options.enableFingerprintSeed) {
    const seed = (deterministicHash(account?.id || account?.email || "seed") % 899999999) + 100000000;
    args.push(`--fingerprint=${seed}`);
    args.push("--fingerprint-platform=windows");
    args.push("--fingerprint-brand=Chrome");
    if (options.preventWebRtcLeak !== false) {
      args.push("--disable-non-proxied-udp");
    }
    const tz = pickRegionTimezone(account);
    if (tz) args.push(`--timezone=${tz}`);
  }

  const mode = options.networkMode || account?.networkMode || "system";
  if (mode === "direct") {
    args.push("--no-proxy-server");
  } else if (mode === "proxy") {
    if (!options.bridgeProxyUrl) {
      throw new Error("该账号网络方式已设为「独立代理」，但尚未配置代理地址。请先在编辑页填写或读取本机代理。");
    }
    args.push(`--proxy-server=${options.bridgeProxyUrl}`);
    // 确保本机 OAuth 回调（localhost / 127.0.0.1）直连本机，不绕行远端代理
    args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
  }

  if (Array.isArray(options.extraArgs)) {
    for (const flag of options.extraArgs) {
      if (typeof flag === "string" && flag.trim()) args.push(flag.trim());
    }
  }

  const launchUrl = String(options.launchUrl ?? account?.launchUrl ?? "").trim();
  if (launchUrl === "restore") {
    args.push("--restore-last-session");
  } else if (launchUrl) {
    args.push(launchUrl);
  } else {
    args.push(DEFAULT_ACCOUNT_PAGE);
  }

  const child = spawn(chrome, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
  return { pid: child.pid || 0, chrome };
}

/**
 * Closes Chrome windows belonging strictly to the target profile directory.
 * Only invoked on explicit user click ("关闭"), never polled.
 */
function closeProfile(profileDir) {
  if (!isProfileRunning(profileDir)) return Promise.resolve({ closed: 0 });
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const ps = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$target = $env:CAW_TARGET_PROFILE.TrimEnd('\\')
$escaped = [Regex]::Escape($target)
$procs = Get-CimInstance -ClassName Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
  $_.CommandLine -match ('--user-data-dir=("?)' + $escaped + '(\\\\|"|\\s|$)')
}
$pids = @($procs | Select-Object -ExpandProperty ProcessId)
if ($pids.Count -eq 0) { Write-Output 0; exit 0 }
foreach ($id in $pids) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
}
Start-Sleep -Milliseconds 1200
foreach ($id in $pids) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and -not $p.HasExited) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}
Write-Output $pids.Count
`;
  return new Promise((resolve, reject) => {
    execFile(
      ps,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { ...process.env, CAW_TARGET_PROFILE: profileDir },
        windowsHide: true,
        timeout: 15000,
      },
      (error, stdout) => {
        if (error) {
          reject(new Error("关闭 Chrome 进程失败：" + (error.message || error)));
          return;
        }
        resolve({ closed: Number(String(stdout || "0").trim()) || 0 });
      },
    );
  });
}

function dirSize(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  let total = 0;
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  let entries = [];
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += dirSize(path.join(targetPath, entry.name));
  }
  return total;
}

function cleanProfileCache(profileDir) {
  if (isProfileRunning(profileDir)) {
    throw new Error("请先关闭该账号正在运行的 Chrome 窗口，再清理缓存。");
  }
  let freedBytes = 0;
  let removedCount = 0;
  for (const rel of SAFE_CACHE_PATHS) {
    const full = path.join(profileDir, rel);
    if (!fs.existsSync(full)) continue;
    freedBytes += dirSize(full);
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removedCount += 1;
    } catch {
      /* Ignore locked/non-critical subfiles */
    }
  }
  return { freedBytes, removedCount };
}

function removeProfileDir(profileDir) {
  if (isProfileRunning(profileDir)) {
    throw new Error("请先关闭该账号正在运行的 Chrome 窗口，再删除其 Profile 目录。");
  }
  if (!fs.existsSync(profileDir)) return false;
  fs.rmSync(profileDir, { recursive: true, force: true });
  return true;
}

module.exports = {
  DEFAULT_ACCOUNT_PAGE,
  PROFILE_PALETTE,
  findChrome,
  isAvailable: (customPath = "") => Boolean(findChrome(customPath)),
  isProfileRunning,
  runningProfiles,
  brandProfile,
  launchProfile,
  closeProfile,
  cleanProfileCache,
  removeProfileDir,
  pickProfileColor,
  pickWindowSize,
  pickRegionLang,
  pickRegionTimezone,
  deterministicHash,
};
