"use strict";

/**
 * 单次实机联调脚本：直接连接已拉起的 Chrome / Fingerprint-Chromium CDP 端口，
 * 调用 lib/verify-flow.js 的 verifyPhoneWith5sim(page, fiveSim, cfg)，
 * 并在执行前后（无论成败）把页面完整 DOM 快照落盘至 data/dom-snapshot-*.html。
 *
 * 用法示例：
 *   node scripts/verify-once.cjs                         # 自动发现当前运行中的带 CDP 端口的 chrome.exe
 *   node scripts/verify-once.cjs --port 54321            # 指定已拉起的 CDP 端口
 *   node scripts/verify-once.cjs --port 54321 --target uplevelingstep
 *   FIVESIM_API_KEY=xxx node scripts/verify-once.cjs --port 54321
 *   node scripts/verify-once.cjs --port 54321 --dry-run  # 仅演练 CDP 与 DOM（Mock 5sim，不花钱）
 */

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const tls = require("node:tls");

const { createFiveSimClient, DEFAULTS } = require("../desktop/fivesim.cjs");
const { verifyPhoneWith5sim, adaptFiveSimClient } = require("../lib/verify-flow.js");

const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_DATA_DIR = process.env.CHROME_ACCOUNT_WORKSPACE_DATA_DIR || path.join(ROOT_DIR, "data");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- CLI 参数解析

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.CDP_PORT || 0) || 0,
    target: "",
    apiKey: String(process.env.FIVESIM_API_KEY || "").trim(),
    dataDir: DEFAULT_DATA_DIR,
    country: "",
    operator: "",
    product: "",
    dialCode: "+62",
    maxPrice: null,
    phoneTimeoutMs: null,
    codeTimeoutMs: null,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] || "";
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--port" || arg === "-p") opts.port = Number(next()) || 0;
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice(7)) || 0;
    else if (arg === "--target") opts.target = next();
    else if (arg.startsWith("--target=")) opts.target = arg.slice(9);
    else if (arg === "--api-key") opts.apiKey = next().trim();
    else if (arg.startsWith("--api-key=")) opts.apiKey = arg.slice(10).trim();
    else if (arg === "--data-dir") opts.dataDir = path.resolve(next());
    else if (arg === "--country") opts.country = next().trim();
    else if (arg === "--operator") opts.operator = next().trim();
    else if (arg === "--product") opts.product = next().trim();
    else if (arg === "--dial-code") opts.dialCode = next().trim();
    else if (arg === "--max-price") opts.maxPrice = Number(next());
    else if (arg === "--phone-timeout") opts.phoneTimeoutMs = Number(next());
    else if (arg === "--code-timeout") opts.codeTimeoutMs = Number(next());
  }
  return opts;
}

// ---------------------------------------------------------------- 系统代理感知 fetch（兼容本机 Clash / HTTP 代理）

function detectWindowsHttpProxy() {
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
  if (envProxy) return envProxy.trim();
  if (process.platform !== "win32") return "";
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-Command",
        "$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($p.ProxyEnable -eq 1 -and $p.ProxyServer) { Write-Output $p.ProxyServer }",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 4000 },
    ).trim();
    if (!out) return "";
    // 处理 "http=127.0.0.1:7897;https=127.0.0.1:7897" 或 "127.0.0.1:7897"
    let chosen = out;
    if (out.includes("=")) {
      const m = out.match(/https=([^;]+)/i) || out.match(/http=([^;]+)/i);
      chosen = m ? m[1].trim() : "";
    }
    if (!chosen) return "";
    return /^https?:\/\//i.test(chosen) ? chosen : `http://${chosen}`;
  } catch {
    return "";
  }
}

function createProxyAwareFetch(proxyUrl) {
  if (!proxyUrl) return (url, opts) => fetch(url, opts);
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname;
  const proxyPort = Number(proxy.port) || 80;
  const proxyAuth = proxy.username
    ? "Basic " + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || "")}`).toString("base64")
    : "";

  return function proxyFetch(targetUrl, opts = {}) {
    const target = new URL(targetUrl);
    if (target.hostname === "127.0.0.1" || target.hostname === "localhost") {
      return fetch(targetUrl, opts);
    }
    return new Promise((resolve, reject) => {
      const timeoutMs = 20000;
      const connectHeaders = { Host: `${target.hostname}:${target.port || 443}` };
      if (proxyAuth) connectHeaders["Proxy-Authorization"] = proxyAuth;

      const connectReq = http.request({
        host: proxyHost,
        port: proxyPort,
        method: "CONNECT",
        path: `${target.hostname}:${target.port || 443}`,
        headers: connectHeaders,
        timeout: timeoutMs,
      });

      connectReq.on("error", reject);
      connectReq.on("timeout", () => {
        connectReq.destroy(new Error("连接本地代理超时"));
      });

      connectReq.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`本地代理 CONNECT 失败：HTTP ${res.statusCode}`));
          return;
        }
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
        });
        const req = https.request({
          hostname: target.hostname,
          port: target.port || 443,
          path: target.pathname + target.search,
          method: opts.method || "GET",
          headers: opts.headers || {},
          createConnection: () => tlsSocket,
          timeout: timeoutMs,
        }, (httpRes) => {
          const chunks = [];
          httpRes.on("data", (c) => chunks.push(c));
          httpRes.on("end", () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: httpRes.statusCode >= 200 && httpRes.statusCode < 300,
              status: httpRes.statusCode,
              text: async () => bodyText,
              json: async () => JSON.parse(bodyText),
            });
          });
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("5sim 请求超时")));
        if (opts.body) req.write(opts.body);
        req.end();
      });

      connectReq.end();
    });
  };
}

// ---------------------------------------------------------------- 读取 5sim 配置（支持解密工作台 DPAPI 保存的 API Key）

function dpapiUnprotectBase64(b64) {
  const script = `
Add-Type -AssemblyName System.Security
$raw = [Convert]::FromBase64String($env:CAW_DPAPI_B64)
$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($dec)
`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { env: { ...process.env, CAW_DPAPI_B64: b64 }, encoding: "utf8", windowsHide: true, timeout: 10000 },
  ).trim();
  return Buffer.from(out, "base64");
}

function decryptSafeStorageValue(b64Ciphertext, dataDir) {
  const buf = Buffer.from(String(b64Ciphertext || ""), "base64");
  if (buf.length < 16) return "";
  const prefix = buf.subarray(0, 3).toString("ascii");
  if (prefix === "v10" || prefix === "v11") {
    const localStatePath = path.join(dataDir, "ui", "Local State");
    if (!fs.existsSync(localStatePath)) {
      throw new Error(`找不到 ${localStatePath}，无法解密 safeStorage 密文；请通过 FIVESIM_API_KEY 或 --api-key 传入`);
    }
    const ls = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
    const encKeyB64 = ls?.os_crypt?.encrypted_key;
    if (!encKeyB64) throw new Error("Local State 中缺少 os_crypt.encrypted_key");
    const encKeyBuf = Buffer.from(encKeyB64, "base64");
    const dpapiBlob = encKeyBuf.subarray(0, 5).toString("ascii") === "DPAPI" ? encKeyBuf.subarray(5) : encKeyBuf;
    const aesKey = dpapiUnprotectBase64(dpapiBlob.toString("base64"));
    const nonce = buf.subarray(3, 15);
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(15, buf.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  }
  return dpapiUnprotectBase64(b64Ciphertext).toString("utf8");
}

function loadFiveSimConfig(opts) {
  let stored = { ...DEFAULTS };
  let apiKey = opts.apiKey || "";
  const file = path.join(opts.dataDir, "credentials", "fivesim.json");
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed?.config) stored = { ...stored, ...parsed.config };
      if (!apiKey && parsed?.secret) {
        if (typeof parsed.secret.p === "string") apiKey = parsed.secret.p;
        else if (typeof parsed.secret.c === "string") apiKey = decryptSafeStorageValue(parsed.secret.c, opts.dataDir);
      }
    } catch (err) {
      console.warn("[verify-once] 读取本地 fivesim.json 失败：", err.message || err);
    }
  }
  return {
    apiKey: String(apiKey || "").trim(),
    country: opts.country || stored.country || DEFAULTS.country,
    operator: opts.operator || stored.operator || DEFAULTS.operator,
    product: opts.product || stored.product || DEFAULTS.product,
    maxPrice: opts.maxPrice != null && !Number.isNaN(opts.maxPrice) ? opts.maxPrice : (stored.maxPrice || 0),
    smsTimeoutSec: stored.smsTimeoutSec || DEFAULTS.smsTimeoutSec,
    dialCode: opts.dialCode || "+62",
  };
}

// ---------------------------------------------------------------- CDP 端口发现与轻量 page 适配器

function discoverRunningCdpPorts() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" -ErrorAction SilentlyContinue | ForEach-Object { if ($_.CommandLine -match '--remote-debugging-port=(\\d+)') { Write-Output ($Matches[1] + '|' + $_.ProcessId) } }",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 6000 },
    );
    const seen = new Set();
    const list = [];
    for (const line of out.split(/\r?\n/)) {
      const [pStr, pidStr] = line.trim().split("|");
      const port = Number(pStr);
      if (port > 0 && !seen.has(port)) {
        seen.add(port);
        list.push({ port, pid: Number(pidStr) || 0 });
      }
    }
    return list;
  } catch {
    return [];
  }
}

async function pickCdpPageTarget(port, targetHint = "") {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`CDP /json 返回 HTTP ${res.status}`);
  const targets = await res.json();
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url || "").startsWith("devtools://") && !String(t.url || "").startsWith("chrome-extension://"),
  );
  if (pages.length === 0) {
    throw new Error(`CDP 端口 ${port} 上未找到可用的网页标签页`);
  }
  if (targetHint) {
    const matched = pages.find((t) => String(t.url || "").toLowerCase().includes(targetHint.toLowerCase()));
    if (matched) return matched;
  }
  const verifyTab = pages.find((t) => /accounts\.google\.com\/(?:uplevelingstep|v3\/signin\/challenge\/iap(?!\/qrcode)|signin\/continue)/i.test(t.url || ""));
  if (verifyTab) return verifyTab;
  const googleTab = pages.find((t) => /accounts\.google\.com/i.test(t.url || ""));
  if (googleTab) return googleTab;
  return pages[0];
}

async function createCdpPage(port, targetHint = "") {
  let currentTarget = await pickCdpPageTarget(port, targetHint);
  let ws = null;
  let seq = 0;
  const pending = new Map();

  async function ensureSocket() {
    if (ws && ws.readyState === WebSocket.OPEN) return ws;
    currentTarget = await pickCdpPageTarget(port, targetHint);
    ws = new WebSocket(currentTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("连接 CDP Page WebSocket 超时")), 8000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", (err) => { clearTimeout(timer); reject(new Error(err?.message || "CDP WebSocket 错误")); }, { once: true });
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ""));
        if (msg.id && pending.has(msg.id)) {
          const item = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else item.resolve(msg.result);
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener("close", () => {
      for (const [id, item] of pending) {
        clearTimeout(item.timer);
        item.reject(new Error("CDP 连接已断开"));
        pending.delete(id);
      }
      ws = null;
    });
    return ws;
  }

  async function send(method, params = {}, timeoutMs = 10000) {
    const sock = await ensureSocket();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 调用超时：${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sock.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evalExpr(expression, timeoutMs = 10000) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        }, timeoutMs);
        if (res?.exceptionDetails) {
          const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本异常";
          throw new Error(desc);
        }
        return res?.result?.value;
      } catch (err) {
        const msg = String(err?.message || err);
        if (attempt === 0 && /Execution context was destroyed|Cannot find context|CDP 连接已断开/i.test(msg)) {
          await sleep(250);
          continue;
        }
        throw err;
      }
    }
    return undefined;
  }

  await ensureSocket();

  return {
    target: () => currentTarget,
    async evaluate(fn, arg) {
      const serializedArg = arg === undefined ? "undefined" : JSON.stringify(arg);
      const expr = `(${fn.toString()})(${serializedArg})`;
      return evalExpr(expr);
    },
    async url() {
      try {
        const href = await evalExpr("location.href", 4000);
        if (href) return String(href);
      } catch { /* fallback */ }
      return currentTarget?.url || "";
    },
    async snapshotHtml() {
      const raw = await evalExpr(
        "JSON.stringify({ url: location.href, title: document.title || '', html: document.documentElement ? document.documentElement.outerHTML : '' })",
        8000,
      );
      return JSON.parse(raw || '{"url":"","title":"","html":""}');
    },
    close() {
      try { ws?.close(); } catch { /* ignore */ }
      ws = null;
    },
  };
}

// ---------------------------------------------------------------- DOM 快照落盘

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function saveDomSnapshot(page, { dataDir, stamp, phase, status, step = "", errorText = "" }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const safePhase = String(phase || "snap").replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `dom-snapshot-${stamp}-${safePhase}.html`;
  const fullPath = path.join(dataDir, filename);

  let snap = { url: "", title: "", html: "" };
  try {
    snap = await page.snapshotHtml();
  } catch (err) {
    snap.html = `<!-- snapshot capture failed: ${String(err?.message || err)} -->`;
  }

  const header = [
    "<!-- verify-once DOM snapshot",
    `  phase: ${phase}`,
    `  status: ${status}`,
    step ? `  step: ${step}` : null,
    errorText ? `  error: ${String(errorText).replace(/-->/g, "-- >")}` : null,
    `  url: ${snap.url || ""}`,
    `  title: ${snap.title || ""}`,
    `  capturedAt: ${new Date().toISOString()}`,
    "-->",
  ].filter(Boolean).join("\n");

  fs.writeFileSync(fullPath, `${header}\n${snap.html || ""}\n`, "utf8");
  return { fullPath, url: snap.url, title: snap.title, bytes: Buffer.byteLength(snap.html || "", "utf8") };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      "用法: node scripts/verify-once.cjs [选项]",
      "  --port <port>          已拉起的 Chrome/Fingerprint-Chromium CDP 端口（省略时自动探测）",
      "  --target <substr>      优先匹配的标签页 URL 子串",
      "  --api-key <key>        5sim API Key（也可设 FIVESIM_API_KEY 或直接读 data/credentials/fivesim.json）",
      "  --country <slug>       5sim 国家代号（默认 indonesia）",
      "  --operator <slug>      5sim 运营商（默认 virtual66）",
      "  --product <slug>       5sim 服务代号（默认 google）",
      "  --dial-code <+62>      区号（默认 +62）",
      "  --phone-timeout <ms>   等手机号输入框超时毫秒",
      "  --code-timeout <ms>    等短信验证码超时毫秒",
      "  --dry-run              Mock 5sim 客户端演练流程，不真实购号",
    ].join("\n"));
    return;
  }

  let port = opts.port;
  if (!port) {
    const discovered = discoverRunningCdpPorts();
    if (discovered.length === 0) {
      throw new Error(
        "未发现正在运行的带 --remote-debugging-port 的 chrome.exe。\n"
        + "请先在工作台点击目标账号的「验证」拉起独立浏览器，或手动传 --port <CDP端口>。",
      );
    }
    port = discovered[0].port;
    console.log(`[verify-once] 自动发现运行中的 CDP 端口：${port} (PID ${discovered[0].pid})`);
  }

  const fsCfg = loadFiveSimConfig(opts);
  const proxyUrl = detectWindowsHttpProxy();
  console.log(`[verify-once] 连接 CDP 127.0.0.1:${port} | 5sim=${fsCfg.country}/${fsCfg.operator}/${fsCfg.product} | proxy=${proxyUrl || "direct"} | dryRun=${opts.dryRun}`);

  const page = await createCdpPage(port, opts.target);
  const stamp = timestampSlug();
  const snapshots = [];

  let fiveSim;
  if (opts.dryRun) {
    fiveSim = {
      async buy() {
        console.log("[verify-once][dry-run] 模拟购买虚拟号 +6280000000001");
        return { id: "dry-run-order", phone: "+6280000000001" };
      },
      async waitCode() {
        console.log("[verify-once][dry-run] 模拟返回验证码 123456");
        return "123456";
      },
      async cancel(id) {
        console.log(`[verify-once][dry-run] 模拟退号 cancel(${id})`);
      },
      async finish(id) {
        console.log(`[verify-once][dry-run] 模拟完单 finish(${id})`);
      },
    };
  } else {
    const rawClient = createFiveSimClient({ fetchImpl: createProxyAwareFetch(proxyUrl) });
    const adapted = adaptFiveSimClient(rawClient, fsCfg.apiKey, fsCfg);
    fiveSim = {
      async buy(cfg) {
        if (!fsCfg.apiKey) {
          throw new Error("未配置 5sim API Key（请在工作台「5sim 接码」保存，或传入 FIVESIM_API_KEY / --api-key）。");
        }
        const ord = await adapted.buy(cfg);
        console.log(`[verify-once] 5sim 已购号：orderId=${ord.id} phone=${ord.phone} price=$${ord.price}`);
        return ord;
      },
      async waitCode(orderId, waitOpts) {
        console.log(`[verify-once] 正在轮询 5sim 订单 #${orderId} 短信验证码…`);
        const code = await adapted.waitCode(orderId, waitOpts);
        console.log(`[verify-once] 5sim 已收到 6 位码：${code}`);
        return code;
      },
      async cancel(orderId) {
        console.log(`[verify-once] 执行失败退号 cancel(${orderId})…`);
        return adapted.cancel(orderId);
      },
      async finish(orderId) {
        console.log(`[verify-once] 标记订单完成 finish(${orderId})…`);
        return adapted.finish(orderId);
      },
    };
  }

  const timeouts = {};
  if (opts.phoneTimeoutMs) timeouts.phoneInputMs = opts.phoneTimeoutMs;
  if (opts.codeTimeoutMs) timeouts.waitCodeMs = opts.codeTimeoutMs;
  else if (fsCfg.smsTimeoutSec) timeouts.waitCodeMs = fsCfg.smsTimeoutSec * 1000;

  let flowResult = null;
  let flowError = null;

  try {
    const beforeSnap = await saveDomSnapshot(page, {
      dataDir: opts.dataDir,
      stamp,
      phase: "before",
      status: "running",
    });
    snapshots.push(beforeSnap);
    console.log(`[verify-once] 起始页面：${beforeSnap.url} (${beforeSnap.bytes} bytes) -> ${beforeSnap.fullPath}`);

    flowResult = await verifyPhoneWith5sim(page, fiveSim, {
      country: fsCfg.country,
      operator: fsCfg.operator,
      product: fsCfg.product,
      maxPrice: fsCfg.maxPrice,
      dialCode: fsCfg.dialCode,
      timeouts,
    });
    console.log("[verify-once] SUCCESS:", JSON.stringify(flowResult));
  } catch (err) {
    flowError = err;
    console.error(`[verify-once] FAILED [step=${err.step || "unknown"} code=${err.code || "ERR"}]:`, err.message || err);
  } finally {
    const finalPhase = flowError ? `fail-${flowError.step || "err"}` : "ok";
    const afterSnap = await saveDomSnapshot(page, {
      dataDir: opts.dataDir,
      stamp,
      phase: finalPhase,
      status: flowError ? "failed" : "success",
      step: flowError?.step || "done",
      errorText: flowError ? String(flowError.message || flowError) : "",
    });
    snapshots.push(afterSnap);
    console.log(`[verify-once] 结束快照：${afterSnap.url} (${afterSnap.bytes} bytes) -> ${afterSnap.fullPath}`);
    page.close();
  }

  if (flowError) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[verify-once] 致命错误：", err.message || err);
  process.exit(1);
});
