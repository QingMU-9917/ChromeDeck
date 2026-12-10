"use strict";

/**
 * 验证队列调度器（desktop/queue.cjs）。
 *
 * 职责边界严格限定为三件事：取下一个 pending 账号 → 打开浏览器 → 调用既有
 * `verifyPhoneWith5sim()`（lib/verify-flow.js）→ 关闭浏览器。
 *
 * 约束：
 * - 并发度可配置（默认 1，范围 1–3），每个 worker 独立浏览器、独立 CDP；
 * - 持久化至 `<dataDirectory>/queue.json`（格式与状态枚举保持稳定），重启后保留 pending 并可继续，绝不自动启动；
 * - 多 worker 写入 queue.json 经内存 Promise 锁串行化，防止覆盖丢条目；
 * - 必须由人工显式调用 `start()` 启动，严禁任何定时/自动触发机制；
 * - 入队前严格筛选：仅接受未运行 + rt_check 需要验证 + 落点页探测到手机号/验证码框的账号，
 *   其余记入 skipped 并区分 no_cloudshell / rate_limited / disabled / timeout / qr_or_selfie。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { verifyPhoneWith5sim, PHONE_INPUT_SELECTORS } = require("../lib/verify-flow.js");

const QUEUE_VERSION = 1;
const QUEUE_FILENAME = "queue.json";
const DEFAULT_INTERVAL_MS = 15000;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 3;
const VALID_STATUSES = new Set(["pending", "running", "done", "failed", "skipped"]);

const CONSOLE_VERIFY_ENTRY_URL = "https://console.cloud.google.com/?cloudshell=true&auto_qr_sms=1";
const CLOUD_SHELL_SELECTORS = [
  '[aria-label*="Cloud Shell" i]',
  '[aria-label*="激活 Cloud Shell" i]',
  '[data-tooltip*="Cloud Shell" i]',
  'button[aria-label*="终端" i]',
];
const VERIFY_BUTTON_RE = /^(verify|验证)$/i;
const RATE_LIMITED_RE = /设备验证次数过多|too many attempts|try again later/i;
const DISABLED_URL_RE = /disabled|rejected/i;
const DEFAULT_PROBE_TIMEOUT_MS = 40000;
const DEFAULT_PROBE_INTERVAL_MS = 1000;
const DEFAULT_CONSOLE_TIMEOUT_MS = 45000;

function getUrlHostname(rawUrl) {
  try {
    return new URL(String(rawUrl || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampConcurrency(value, fallback = 1) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, n));
}

/**
 * 内存异步互斥锁：同一时刻仅允许一个任务在途，其余按 FIFO 排队等待（绝不拒绝）。
 */
function createAsyncMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(() => fn(), () => fn());
    chain = next.then(() => undefined, () => undefined);
    return next;
  };
}

/**
 * 为 5sim 客户端的 buy() 包一层互斥锁，串行化买号防限流；waitCode / cancel / finish 保持并发不阻塞。
 */
function wrapFiveSimBuyWithMutex(fiveSimClient, buyMutex) {
  if (!fiveSimClient || typeof fiveSimClient.buy !== "function") return fiveSimClient;
  const runExclusive = typeof buyMutex === "function" ? buyMutex : createAsyncMutex();
  return {
    ...fiveSimClient,
    buy(...args) {
      return runExclusive(() => fiveSimClient.buy(...args));
    },
  };
}

function formatErrorWithStepCode(err) {
  if (!err) return "UNKNOWN_ERROR";
  const step = err.step ? String(err.step) : "";
  const code = err.code ? String(err.code) : "";
  const msg = String(err.message || err).trim();
  const tags = [];
  if (step) tags.push(`step=${step}`);
  if (code) tags.push(`code=${code}`);
  if (tags.length > 0) {
    return msg ? `[${tags.join(" ")}] ${msg}` : `[${tags.join(" ")}]`;
  }
  return msg || "UNKNOWN_ERROR";
}

function isNeedsVerificationCheck(rtRes) {
  if (!rtRes || typeof rtRes !== "object") return false;
  return (
    rtRes.validationRequired === true ||
    rtRes.antigravityState === "needs_verification" ||
    rtRes.checkStatus === "needs_verification"
  );
}

/**
 * 纯函数：根据页面 DOM 探测快照判定落点类型（复用第一步落点分类判据）。
 */
function classifyLandingSnapshot(snap = {}) {
  const finalUrl = String(snap.finalUrl || "");
  const bodyText = String(snap.bodyText || "");
  const hasPhoneInput = Boolean(snap.hasPhoneInput);
  const hasOtpInput = Boolean(snap.hasOtpInput);
  const hasSmsChoice = Boolean(snap.hasSmsChoice);
  const hasTryAnotherWay = Boolean(snap.hasTryAnotherWay);
  const selectionOptions = Array.isArray(snap.selectionOptions) ? snap.selectionOptions : [];
  const optText = selectionOptions.join(" ");
  const hasSelfieHint =
    Boolean(snap.hasSelfieHint) ||
    /\[step=2\]|Take a selfie|record a short video of your face|video of your face|自拍|人脸|录制.*视频/i.test(optText + " " + bodyText) ||
    /\/selfie\b|\/face\b/i.test(finalUrl);
  const hasQrHint =
    Boolean(snap.hasQrHint) ||
    /\[step=5\]|Scan (?:the )?QR|QR\s*code|二维码/i.test(optText + " " + bodyText) ||
    /\/challenge\/iap\/qrcode/i.test(finalUrl);

  let challengeType = "other";
  if (hasPhoneInput) {
    challengeType = "sms";
  } else if (hasOtpInput) {
    challengeType = "otp";
  } else if (hasSmsChoice) {
    challengeType = "sms_choice";
  } else if (RATE_LIMITED_RE.test(bodyText)) {
    challengeType = "rate_limited";
  } else if (/\/appeal|suspended|申诉|已停用/i.test(finalUrl + " " + bodyText)) {
    challengeType = "appeal";
  } else if (DISABLED_URL_RE.test(finalUrl)) {
    challengeType = "disabled";
  } else if (hasQrHint || hasSelfieHint || /\/challenge\/iap\/qrcode/i.test(finalUrl)) {
    challengeType = "qr_or_selfie";
  } else if (/\/uplevelingstep\/selection/i.test(finalUrl)) {
    challengeType = "qr_or_selfie";
  }

  return {
    finalUrl,
    pageTitle: String(snap.pageTitle || ""),
    hasPhoneInput,
    hasOtpInput,
    hasSmsChoice,
    hasTryAnotherWay,
    hasSelfieHint,
    hasQrHint,
    selectionOptions,
    bodyText: bodyText.slice(0, 600),
    challengeType,
  };
}

/**
 * 纯函数：将落点探测结果归类为工作台侧栏分类（sms / face / qr / already_verified / timeout / ...）。
 * 规则：
 * - 命中手机号/验证码框或官方 SMS 选项 → "sms"
 * - 命中扫码/自拍类且包含人脸/自拍选项（含 /uplevelingstep/selection 同屏展示 Scan QR [step=5] + Take a selfie [step=2]）→ "face"
 * - 仅纯扫码（无自拍/人脸选项）→ "qr"
 */
function classifyVerifyMethodFromProbe(probe) {
  if (!probe || typeof probe !== "object") return "other";
  if (
    probe.hasPhoneInput === true ||
    probe.hasOtpInput === true ||
    probe.hasSmsChoice === true ||
    probe.challengeType === "sms" ||
    probe.challengeType === "otp"
  ) {
    return "sms";
  }
  if (probe.challengeType === "already_verified") return "already_verified";
  if (probe.challengeType === "console_verified") return "console_verified";
  if (probe.challengeType === "qr_or_selfie") {
    const opts = Array.isArray(probe.selectionOptions) ? probe.selectionOptions.join(" | ") : "";
    const combined = `${opts} ${String(probe.bodyText || "")}`;
    const hasSelfieSignal =
      Boolean(probe.hasSelfieHint) ||
      /\[step=2\]|take a selfie|record a short video of your face|video of your face|自拍|人脸|录制.*视频/i.test(combined) ||
      /\/selfie\b|\/face\b/i.test(String(probe.finalUrl || ""));
    return hasSelfieSignal ? "face" : "qr";
  }
  return String(probe.challengeType || "other");
}

/**
 * 基于 Chrome CDP 调试端口构建 Playwright 兼容的页面适配器：
 * - 暴露 verifyPhoneWith5sim 所需的 `evaluate(fn, arg)` 与 `url()`；
 * - 暴露 Console 探测所需的 `evaluateInFrames(fn, arg, opts)`、`hasAccountsTab()`；
 * - 严格按 URL hostname 选页，彻底避免 oauth-callback?iss=https://accounts.google.com 误匹配。
 */
function createCdpPageAdapter({ port, timeoutMs = 15000, preferredTargetId = "" }) {
  async function listPageTargets() {
    const res = await fetch(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`CDP /json HTTP ${res.status}`);
    const list = await res.json();
    return (Array.isArray(list) ? list : []).filter(
      (t) => t.type === "page" && t.webSocketDebuggerUrl,
    );
  }

  function pickPreferredPage(pages, { preferConsole = false } = {}) {
    if (!Array.isArray(pages) || pages.length === 0) return null;
    const isAccountsHost = (t) => getUrlHostname(t.url) === "accounts.google.com";
    const isConsoleHost = (t) => getUrlHostname(t.url) === "console.cloud.google.com";
    const isLocalhost = (t) => {
      const h = getUrlHostname(t.url);
      return h === "localhost" || h === "127.0.0.1";
    };

    if (!preferConsole) {
      const challengeAcc = pages.find(
        (t) => isAccountsHost(t) && /\/(?:v3\/signin|signin|challenge|uplevelingstep|disabled|rejected)/i.test(t.url || ""),
      );
      if (challengeAcc) return challengeAcc;
      const anyAcc = pages.find((t) => isAccountsHost(t) && !/RotateCookiesPage/i.test(t.url || ""));
      if (anyAcc) return anyAcc;
    }

    if (preferredTargetId) {
      const tracked = pages.find((t) => t.id === preferredTargetId);
      if (tracked) return tracked;
    }

    const shellConsole = pages.find((t) => isConsoleHost(t) && /cloudshell=true/i.test(t.url || ""));
    if (shellConsole) return shellConsole;
    const anyConsole = pages.find(isConsoleHost);
    if (anyConsole) return anyConsole;

    const nonLocal = pages.find((t) => !/^about:blank$/i.test(t.url || "") && !isLocalhost(t));
    if (nonLocal) return nonLocal;
    return pages.find((t) => !/^about:blank$/i.test(t.url || "")) || pages[0];
  }

  async function fetchActivePageWs(opts = {}) {
    const pages = await listPageTargets();
    const preferred = pickPreferredPage(pages, opts);
    if (!preferred) throw new Error("未找到可用的 Chrome 调试标签页");
    return preferred;
  }

  function cdpCall(wsUrl, method, params = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`CDP ${method} 超时（>${timeoutMs}ms）`));
      }, timeoutMs);

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve(val);
      };

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ id: 1, method, params }));
      });
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ""));
          if (msg.id === 1) {
            if (msg.error) finish(new Error(msg.error.message || JSON.stringify(msg.error)));
            else finish(null, msg.result);
          }
        } catch (err) {
          finish(err);
        }
      });
      ws.addEventListener("error", () => finish(new Error("无法连接到 Chrome 页面调试通道")));
    });
  }

  function evaluateInAllContexts(wsUrl, expression, { userGesture = false, originFilter = null, contextWaitMs = 280 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      let nextId = 1;
      const pending = new Map();
      const contexts = [];

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`CDP evaluateInFrames 超时（>${timeoutMs}ms）`));
      }, timeoutMs);

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve(val);
      };

      const send = (method, params = {}) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ""));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.res(msg.result);
          } else if (msg.method === "Runtime.executionContextCreated" && msg.params?.context) {
            contexts.push(msg.params.context);
          }
        } catch { /* ignore */ }
      });

      ws.addEventListener("open", async () => {
        try {
          await send("Runtime.enable");
          await defaultSleep(contextWaitMs);
          const matched = contexts.filter((ctx) => {
            // 仅选主世界（排除 chrome-extension 隔离世界）
            if (ctx.auxData && ctx.auxData.isDefault === false) return false;
            if (ctx.name) return false;
            const origin = String(ctx.origin || "");
            if (!origin || origin === "null") return false;
            if (originFilter instanceof RegExp) return originFilter.test(origin);
            return true;
          });
          const out = [];
          for (const ctx of matched) {
            try {
              const res = await send("Runtime.evaluate", {
                contextId: ctx.id,
                expression,
                returnByValue: true,
                awaitPromise: true,
                userGesture: Boolean(userGesture),
              });
              if (!res?.exceptionDetails) {
                out.push({
                  contextId: ctx.id,
                  origin: String(ctx.origin || ""),
                  isTop: Boolean(ctx.auxData?.isDefault && ctx.auxData?.type === "default"),
                  value: res?.result?.value,
                });
              }
            } catch { /* 忽略单个子 iframe 临时求值异常 */ }
          }
          finish(null, out);
        } catch (err) {
          finish(err);
        }
      });

      ws.addEventListener("error", () => finish(new Error("无法连接到 Chrome 页面调试通道")));
    });
  }

  return {
    async url() {
      const target = await fetchActivePageWs();
      return String(target.url || "");
    },
    async hasAccountsTab() {
      const pages = await listPageTargets();
      return pages.some(
        (t) => getUrlHostname(t.url) === "accounts.google.com" && !/RotateCookiesPage/i.test(t.url || ""),
      );
    },
    async evaluate(fn, arg, opts = {}) {
      const target = await fetchActivePageWs({ preferConsole: Boolean(opts?.preferConsole) });
      const fnSrc = typeof fn === "function" ? fn.toString() : String(fn);
      const expression = arg === undefined
        ? `(${fnSrc})()`
        : `(${fnSrc})(${JSON.stringify(arg)})`;
      const result = await cdpCall(target.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: opts?.userGesture !== false,
      });
      if (result?.exceptionDetails) {
        const desc = result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "页面脚本执行异常";
        throw new Error(desc);
      }
      return result?.result?.value;
    },
    async evaluateInFrames(fn, arg, opts = {}) {
      const target = await fetchActivePageWs({ preferConsole: opts?.preferConsole !== false });
      const fnSrc = typeof fn === "function" ? fn.toString() : String(fn);
      const expression = arg === undefined
        ? `(${fnSrc})()`
        : `(${fnSrc})(${JSON.stringify(arg)})`;
      return evaluateInAllContexts(target.webSocketDebuggerUrl, expression, {
        userGesture: Boolean(opts?.userGesture),
        originFilter: opts?.originFilter || /shell\.cloud\.google\.com|console\.cloud\.google\.com/i,
      });
    },
  };
}

/**
 * 在已有 CDP page 适配器上检测落点页是否存在可见手机号输入框。
 */
async function evaluateLandingOnPage(page) {
  const selectors = PHONE_INPUT_SELECTORS;
  const raw = await page.evaluate((phoneSels) => {
    const isVisible = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    let hasPhoneInput = false;
    for (const sel of phoneSels) {
      const nodes = document.querySelectorAll(sel);
      for (const n of nodes) {
        if (isVisible(n)) {
          hasPhoneInput = true;
          break;
        }
      }
      if (hasPhoneInput) break;
    }
    const otpNodes = document.querySelectorAll(
      'input[maxlength="1"], input[autocomplete="one-time-code"], #idvAnyPhonePin, input[name="Pin"], input[name="pin"]',
    );
    let hasOtpInput = false;
    for (const n of otpNodes) {
      if (isVisible(n)) { hasOtpInput = true; break; }
    }

    // 识别 /uplevelingstep/selection 选择验证方式页中的各个可见选项，精准区分 SMS 选项与扫码/自拍选项
    const isSelectionPage = /\/uplevelingstep\/selection/i.test(location.pathname || "");
    const selectionOptions = [];
    let hasSmsChoice = false;
    if (isSelectionPage) {
      const primaryOpts = document.querySelectorAll('[role="link"][data-step-type], [role="link"][jsname="ibnC6b"], ul.Dl08I li [role="link"], ul.Dl08I li button, ul.Dl08I li a');
      const optEls = primaryOpts.length > 0 ? primaryOpts : document.querySelectorAll('ul.Dl08I li');
      const seen = new Set();
      for (const el of optEls) {
        if (!isVisible(el)) continue;
        if (el.closest && el.closest("#caw-qr-helper-panel")) continue;
        const stepType = String(el.getAttribute?.("data-step-type") || "");
        const titleEl = el.querySelector?.(".dMNVAe") || el;
        const titleTxt = String(titleEl.innerText || titleEl.textContent || "").replace(/\s+/g, " ").trim();
        const fullTxt = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!titleTxt || seen.has(titleTxt)) continue;
        seen.add(titleTxt);
        selectionOptions.push(stepType ? `${titleTxt} [step=${stepType}]` : titleTxt);

        const isQrOrSelfie =
          stepType === "5" ||
          stepType === "2" ||
          /scan\s+(?:the\s+)?qr|qr\s*code|take a selfie|video of your face|二维码|自拍|人脸/i.test(titleTxt + " " + fullTxt);
        if (!isQrOrSelfie && /(?:\bsms\b|text message|phone number|verification code|短信|手机号|验证码)/i.test(titleTxt + " " + fullTxt)) {
          hasSmsChoice = true;
        }
      }
    }

    // 识别「Try another way / 改用其他方式」按钮（存在时允许切到选择页检查是否提供短信）
    let hasTryAnotherWay = false;
    if (!hasPhoneInput && !hasOtpInput && !isSelectionPage) {
      const btns = document.querySelectorAll('button, a, [role="button"], [role="link"]');
      for (const b of btns) {
        if (!isVisible(b)) continue;
        if (b.closest && b.closest("#caw-qr-helper-panel")) continue;
        const txt = String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim();
        if (/^(?:try another way|尝试其他方式|改用其他方式|使用其他方式)$/i.test(txt)) {
          hasTryAnotherWay = true;
          break;
        }
      }
    }

    const bodyText = (document.body?.innerText || "").slice(0, 4000);
    return {
      ready: document.readyState === "complete",
      finalUrl: location.href,
      pageTitle: document.title || "",
      hasPhoneInput,
      hasOtpInput,
      hasSmsChoice,
      hasTryAnotherWay,
      selectionOptions,
      bodyText,
    };
  }, selectors);
  return {
    ready: Boolean(raw?.ready),
    ...classifyLandingSnapshot(raw),
  };
}

async function clickSmsChoiceOnSelectionPage(page) {
  if (!page || typeof page.evaluate !== "function") return { clicked: false };
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.disabled) return false;
      if (el.closest && el.closest("#caw-qr-helper-panel")) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const primaryOpts = document.querySelectorAll('[role="link"][data-step-type], [role="link"][jsname="ibnC6b"], ul.Dl08I li [role="link"], ul.Dl08I li button, ul.Dl08I li a');
    const optEls = primaryOpts.length > 0 ? primaryOpts : document.querySelectorAll('ul.Dl08I li');
    for (const el of optEls) {
      if (!isVisible(el)) continue;
      const target = el.tagName === "LI"
        ? (el.querySelector('[role="link"], button, a') || el)
        : el;
      const stepType = String(target.getAttribute?.("data-step-type") || el.getAttribute?.("data-step-type") || "");
      if (stepType === "5" || stepType === "2") continue;
      const titleEl = target.querySelector?.(".dMNVAe") || el.querySelector?.(".dMNVAe") || target;
      const titleTxt = String(titleEl.innerText || titleEl.textContent || "").replace(/\s+/g, " ").trim();
      const fullTxt = String(target.innerText || target.textContent || "").replace(/\s+/g, " ").trim();
      if (/scan\s+(?:the\s+)?qr|qr\s*code|take a selfie|video of your face|二维码|自拍|人脸/i.test(titleTxt + " " + fullTxt)) {
        continue;
      }
      if (/(?:\bsms\b|text message|phone number|短信|手机号)/i.test(titleTxt + " " + fullTxt)) {
        if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "center" });
        if (typeof target.focus === "function") target.focus();
        const r = target.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        for (const evType of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          target.dispatchEvent(new MouseEvent(evType, {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: cx,
            clientY: cy,
            buttons: 1,
          }));
        }
        return { clicked: true, label: titleTxt, stepType };
      }
    }
    return { clicked: false };
  }, undefined, { userGesture: true });
}

async function clickTryAnotherWayOnPage(page) {
  if (!page || typeof page.evaluate !== "function") return { clicked: false };
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.disabled) return false;
      if (el.closest && el.closest("#caw-qr-helper-panel")) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const btns = document.querySelectorAll('button, a, [role="button"], [role="link"]');
    for (const b of btns) {
      if (!isVisible(b)) continue;
      const txt = String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(?:try another way|尝试其他方式|改用其他方式|使用其他方式)$/i.test(txt)) {
        b.click();
        return { clicked: true, label: txt };
      }
    }
    return { clicked: false };
  }, undefined, { userGesture: true });
}

function summarizeProbeFrame(snap) {
  const finalUrl = String(snap?.finalUrl || "(empty)");
  const snippet = String(snap?.bodyText || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return `finalUrl=${finalUrl}${snippet ? ` | body=${snippet}` : ""}`;
}

/**
 * 步骤一：在 Cloud Console 页面稳定后，按状态机处理完整首次引导链路（默认最长 45 秒）：
 * 1) 自动处理 Cloud Console 首次欢迎与服务条款弹窗（勾选 Terms of Service + 点 Agree and continue / 同意并继续）；
 * 2) 自动处理内嵌 shell.cloud.google.com iframe 里的二次条款弹窗（勾选 + 点 Start Cloud Shell / 启动 Cloud Shell）；
 * 3) 若内嵌 Cloud Shell 尚未展开，穿透 Shadow DOM（<pan-shell>/<pcc-shell>）按优先级点击真正的 Cloud Shell 按钮（排除 1px cfc-panel）；
 * 4) 在 shell.cloud.google.com/embeddedcloudshell iframe 或主文档中查找 Verify/验证 按钮并携带 userGesture:true 点击，等待 accounts.google.com 标签页打开。
 * 超时仍无法唤起 Verify/验证页时返回 challengeType = "no_cloudshell"（绝不误判为 qr_or_selfie）。
 */
async function clickConsoleCloudShellAndVerify(page, opts = {}) {
  const sleepFn = typeof opts.sleep === "function" ? opts.sleep : defaultSleep;
  const nowMs = typeof opts.nowMs === "function" ? opts.nowMs : () => Date.now();
  const spaSettleMs = Number.isFinite(Number(opts.spaSettleMs)) ? Math.max(0, Number(opts.spaSettleMs)) : 3000;
  const stepPollMs = Number.isFinite(Number(opts.stepPollMs)) ? Math.max(50, Number(opts.stepPollMs)) : 1000;
  const consoleTimeoutMs = Number.isFinite(Number(opts.consoleTimeoutMs))
    ? Math.max(0, Number(opts.consoleTimeoutMs))
    : (opts.cloudShellWaitMs !== undefined || opts.verifyDialogWaitMs !== undefined)
      ? Math.max(0, Number(opts.cloudShellWaitMs ?? 15000)) + Math.max(0, Number(opts.verifyDialogWaitMs ?? 15000))
      : DEFAULT_CONSOLE_TIMEOUT_MS;

  if (spaSettleMs > 0) {
    await sleepFn(spaSettleMs);
  }

  const deadline = nowMs() + consoleTimeoutMs;
  let lastStage = "waiting_console";
  let lastShellClickAt = -Infinity;
  let clickedShell = null;
  let clickedVerify = null;
  let verifyClickedAt = -Infinity;
  let terminalReadyTicks = 0;
  let terminalProvisionTicks = 0;

  // 在单个文档上下文中执行一步状态检测与点击（支持 Shadow DOM 穿透）
  const stepInDocument = (shellSels) => {
    const isVisible = (el) => {
      if (!el || el.disabled) return false;
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
      if (el.closest && el.closest("#caw-qr-helper-panel")) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const walkDeep = (root, visit) => {
      if (!root || !root.querySelectorAll) return;
      for (const el of root.querySelectorAll("*")) {
        visit(el);
        if (el.shadowRoot) walkDeep(el.shadowRoot, visit);
      }
    };

    const href = String(location.href || "");
    if (/\/blank\/gapi/i.test(href)) {
      return { action: "ignore_blank_gapi", href };
    }

    const isEmbeddedShell = /shell\.cloud\.google\.com\/embeddedcloudshell/i.test(href);

    // 1. 优先检查是否存在可见的 Verify / 验证 按钮（embeddedcloudshell 或主文档弹窗）
    const verifyRe = /^(verify|验证)$/i;
    const findVerifyBtn = () => {
      const roots = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container'));
      const searchList = [...roots.filter(isVisible), document];
      for (const root of searchList) {
        const btns = root.querySelectorAll('button, a, [role="button"]');
        for (const b of btns) {
          if (!isVisible(b)) continue;
          const txt = String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim();
          if (verifyRe.test(txt)) return { el: b, text: txt, inDialog: root !== document };
        }
      }
      return null;
    };
    const verifyHit = findVerifyBtn();
    if (verifyHit) {
      verifyHit.el.click();
      return { action: "clicked_verify", text: verifyHit.text, inDialog: verifyHit.inDialog, inShellIframe: isEmbeddedShell, href };
    }

    // 2. 内嵌 Cloud Shell iframe 的二次条款确认弹窗（Start Cloud Shell / 启动 Cloud Shell）
    if (isEmbeddedShell) {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      const startBtn = btns.find((b) => /^(start cloud shell|启动 cloud shell)$/i.test(String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim()));
      if (startBtn) {
        const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
        let ticked = false;
        for (const cb of cbs) {
          if (!cb.checked) {
            cb.click();
            ticked = true;
          }
        }
        const disabled = Boolean(startBtn.disabled || startBtn.getAttribute("aria-disabled") === "true");
        if (!disabled) {
          startBtn.click();
          return { action: "clicked_cloudshell_tos", ticked, text: String(startBtn.innerText || "").trim(), href };
        }
        return { action: "ticked_cloudshell_tos", ticked, href };
      }
      // 检测 Cloud Shell 是否已绕过一验直接进入预配/连接/终端状态（一验已通过）
      const shellText = String(document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const hasVerifyCue = /\bverify your (?:account|identity)\b|to use cloud shell.*verify|验证您的(?:账号|身份)|需完成.*验证/i.test(shellText);
      if (!hasVerifyCue) {
        const hasXterm = Boolean(
          document.querySelector(".xterm, .xterm-screen, .xterm-rows, canvas.xterm-text-layer, [aria-label*='Terminal input' i], [aria-label*='Cloud Shell terminal' i]"),
        );
        const hasReadyText = /Welcome to Cloud Shell|Type "help" to get started|欢迎使用 Cloud Shell|输入.*help.*开始/i.test(shellText);
        const hasProvisionText = /Provisioning your Cloud Shell|Connecting to your Cloud Shell|Establishing connection|正在预配您的 Cloud Shell|正在连接到.*Cloud Shell|正在建立连接/i.test(shellText);
        const hasEditorBtn = btns.some((b) =>
          isVisible(b) && /^(?:open editor|open terminal|打开编辑器|打开终端)$/i.test(
            String(b.innerText || b.textContent || b.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim(),
          ),
        );
        if (hasXterm || hasReadyText || hasEditorBtn) {
          return { action: "shell_terminal_ready", snippet: shellText.slice(0, 180), href };
        }
        if (hasProvisionText) {
          return { action: "shell_terminal_provisioning", snippet: shellText.slice(0, 180), href };
        }
      }
      return { action: "shell_iframe_loading", href };
    }

    // 3. Cloud Console 首次欢迎 & 服务条款弹窗（Terms of Service + Agree and continue / 同意并继续）
    const dialogs = Array.from(document.querySelectorAll('mat-dialog-container[role="dialog"], [role="dialog"], .mat-mdc-dialog-container'));
    for (const dlg of dialogs) {
      if (!isVisible(dlg)) continue;
      const dlgText = String(dlg.innerText || "").replace(/\s+/g, " ").trim();
      if (!/Terms of Service|服务条款|Agree and continue|同意并继续/i.test(dlgText)) continue;

      let ticked = false;
      const matCbs = Array.from(dlg.querySelectorAll("mat-checkbox"));
      let matchedTosCb = false;
      for (const mcb of matCbs) {
        const lbl = String(mcb.innerText || "").replace(/\s+/g, " ");
        if (/Terms of Service|服务条款|I agree|我同意/i.test(lbl)) {
          matchedTosCb = true;
          const inp = mcb.querySelector('input[type="checkbox"]');
          if (inp && !inp.checked) {
            inp.click();
            ticked = true;
          }
        }
      }
      if (!matchedTosCb) {
        const firstUnchecked = dlg.querySelector('input[type="checkbox"]:not(:checked)');
        if (firstUnchecked) {
          firstUnchecked.click();
          ticked = true;
        }
      }

      const agreeBtn = Array.from(dlg.querySelectorAll('button, [role="button"]')).find((b) =>
        /^(agree and continue|同意并继续)$/i.test(String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim()),
      );
      if (agreeBtn) {
        const disabled = Boolean(agreeBtn.disabled || agreeBtn.getAttribute("aria-disabled") === "true");
        if (!disabled) {
          agreeBtn.click();
          return { action: "clicked_console_tos", ticked, text: String(agreeBtn.innerText || "").trim(), href };
        }
        return { action: "ticked_console_tos", ticked, href };
      }
    }

    // 4. 检查内嵌 Cloud Shell iframe 是否已经展开（已展开时无需重复点击顶部按钮导致折叠）
    const shellIframe = document.querySelector('iframe[src*="shell.cloud.google.com/embeddedcloudshell"]');
    if (shellIframe) {
      const r = shellIframe.getBoundingClientRect();
      if (r.width > 100 && r.height > 80) {
        return { action: "shell_iframe_mounted", href };
      }
    }

    // 5. 穿透 Shadow DOM 按优先级寻找真正的 Cloud Shell 按钮（过滤 1px cfc-panel）
    let foundBtn = null;
    const isRealShellButton = (el) => {
      if (!el) return false;
      const tag = String(el.tagName || "").toUpperCase();
      const role = String(el.getAttribute?.("role") || "").toLowerCase();
      if (tag !== "BUTTON" && role !== "button") return false;
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 16 && r.height >= 16;
    };

    for (const sel of shellSels) {
      walkDeep(document, (el) => {
        if (foundBtn) return;
        try {
          if (el.matches && el.matches(sel) && isRealShellButton(el)) {
            foundBtn = { el, selector: sel };
          }
        } catch { /* ignore invalid selector */ }
      });
      if (foundBtn) break;
    }

    if (foundBtn) {
      return { action: "shell_button_ready", selector: foundBtn.selector, href };
    }
    return { action: "waiting", href };
  };

  // 辅助函数：专门点击 Shadow DOM 中的 Cloud Shell 按钮
  const clickShellButtonInMain = (shellSels) => {
    const isVisible = (el) => {
      if (!el || el.disabled) return false;
      if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
      if (el.closest && el.closest("#caw-qr-helper-panel")) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 16 && r.height >= 16;
    };
    const walkDeep = (root, visit) => {
      if (!root || !root.querySelectorAll) return;
      for (const el of root.querySelectorAll("*")) {
        visit(el);
        if (el.shadowRoot) walkDeep(el.shadowRoot, visit);
      }
    };
    for (const sel of shellSels) {
      let hit = null;
      walkDeep(document, (el) => {
        if (hit) return;
        const tag = String(el.tagName || "").toUpperCase();
        const role = String(el.getAttribute?.("role") || "").toLowerCase();
        if ((tag === "BUTTON" || role === "button") && el.matches && el.matches(sel) && isVisible(el)) {
          hit = el;
        }
      });
      if (hit) {
        hit.click();
        return { clicked: true, selector: sel };
      }
    }
    return { clicked: false };
  };

  while (true) {
    // 0. 若已打开 accounts.google.com 验证标签页或当前页已落到短信/验证码输入框，直接放行进入 40 秒轮询
    try {
      if (typeof page.hasAccountsTab === "function" && await page.hasAccountsTab()) {
        return { ok: true, clickedShell, clickedVerify, navigatedToAccounts: true };
      }
    } catch { /* ignore */ }
    try {
      const preSnap = await evaluateLandingOnPage(page);
      if (preSnap.hasPhoneInput || preSnap.hasOtpInput || getUrlHostname(preSnap.finalUrl) === "accounts.google.com") {
        return { ok: true, alreadyOnChallenge: true, snap: preSnap, clickedShell, clickedVerify };
      }
    } catch { /* continue */ }

    // 若刚点击了 Verify，给 accounts.google.com 新标签页最多 10 秒弹出时间，不重复狂点
    if (clickedVerify && nowMs() - verifyClickedAt < 10000) {
      if (nowMs() >= deadline) break;
      await sleepFn(Math.min(stepPollMs, Math.max(50, deadline - nowMs())));
      continue;
    }

    // 1. 扫描主文档 + 所有 shell.cloud.google.com 子 iframe 上下文
    let frameResults = [];
    try {
      if (typeof page.evaluateInFrames === "function") {
        frameResults = await page.evaluateInFrames(stepInDocument, CLOUD_SHELL_SELECTORS, {
          userGesture: true,
          preferConsole: true,
        });
      } else {
        const single = await page.evaluate(stepInDocument, CLOUD_SHELL_SELECTORS, { userGesture: true });
        if (single) frameResults = [{ origin: "", value: single }];
      }
    } catch { /* retry next tick */ }

    const actions = frameResults.map((r) => r?.value).filter(Boolean);
    const hitVerify = actions.find((a) => a.action === "clicked_verify");
    if (hitVerify) {
      clickedVerify = hitVerify;
      verifyClickedAt = nowMs();
      terminalReadyTicks = 0;
      terminalProvisionTicks = 0;
      lastStage = "clicked_verify";
      // 若无 hasAccountsTab 能力（如单测 mock page），点击完 Verify 即可直接交棒给 40 秒轮询
      if (typeof page.hasAccountsTab !== "function") {
        return { ok: true, clickedShell, clickedVerify };
      }
    } else if (actions.some((a) => a.action === "shell_terminal_ready") && !clickedVerify) {
      const hitTerm = actions.find((a) => a.action === "shell_terminal_ready");
      terminalReadyTicks += 1;
      lastStage = "console_verified";
      if (terminalReadyTicks >= 2) {
        return {
          ok: false,
          consoleVerified: "verified",
          hasPhoneInput: false,
          hasOtpInput: false,
          challengeType: "console_verified",
          lastStage: "console_verified",
          finalUrl: hitTerm?.href || "",
          bodyText: hitTerm?.snippet || "",
          reason: "Cloud Console 已进入 Cloud Shell 终端且无 Verify 弹窗（一验已通过）",
        };
      }
    } else if (actions.some((a) => a.action === "shell_terminal_provisioning") && !clickedVerify) {
      const hitProv = actions.find((a) => a.action === "shell_terminal_provisioning");
      terminalProvisionTicks += 1;
      lastStage = "console_provisioning";
      if (terminalProvisionTicks >= 5) {
        return {
          ok: false,
          consoleVerified: "verified",
          hasPhoneInput: false,
          hasOtpInput: false,
          challengeType: "console_verified",
          lastStage: "console_verified",
          finalUrl: hitProv?.href || "",
          bodyText: hitProv?.snippet || "",
          reason: "Cloud Shell 持续预配/连接且无 Verify 弹窗（一验已通过）",
        };
      }
    } else if (actions.some((a) => a.action === "clicked_cloudshell_tos" || a.action === "ticked_cloudshell_tos")) {
      terminalReadyTicks = 0;
      terminalProvisionTicks = 0;
      lastStage = "accepted_cloudshell_tos";
    } else if (actions.some((a) => a.action === "clicked_console_tos" || a.action === "ticked_console_tos")) {
      terminalReadyTicks = 0;
      terminalProvisionTicks = 0;
      lastStage = "accepted_console_tos";
    } else if (actions.some((a) => a.action === "shell_iframe_mounted" || a.action === "shell_iframe_loading")) {
      lastStage = "waiting_cloudshell_verify";
    } else {
      const shellReady = actions.find((a) => a.action === "shell_button_ready");
      if (shellReady && nowMs() - lastShellClickAt >= 10000) {
        try {
          const clickRes = await page.evaluate(clickShellButtonInMain, CLOUD_SHELL_SELECTORS, {
            userGesture: true,
            preferConsole: true,
          });
          if (clickRes?.clicked) {
            clickedShell = clickRes;
            lastShellClickAt = nowMs();
            lastStage = "clicked_cloudshell_icon";
          }
        } catch { /* retry */ }
      }
    }

    if (nowMs() >= deadline) break;
    await sleepFn(Math.min(stepPollMs, Math.max(50, deadline - nowMs())));
  }

  // 临门兜底再检一次 accounts.google.com 是否已在最后一刻打开
  try {
    if (typeof page.hasAccountsTab === "function" && await page.hasAccountsTab()) {
      return { ok: true, clickedShell, clickedVerify, navigatedToAccounts: true };
    }
  } catch { /* ignore */ }

  const last = await evaluateLandingOnPage(page).catch(() => ({ finalUrl: "", bodyText: "" }));
  if (last.hasPhoneInput || last.hasOtpInput || getUrlHostname(last.finalUrl) === "accounts.google.com") {
    return { ok: true, clickedShell, clickedVerify, snap: last };
  }
  return {
    ok: false,
    hasPhoneInput: false,
    hasOtpInput: false,
    challengeType: "no_cloudshell",
    lastStage,
    finalUrl: last.finalUrl || "",
    bodyText: last.bodyText || "",
    reason: `等待 Console/Cloud Shell 超时（no_cloudshell，阶段：${lastStage}） | ${summarizeProbeFrame(last)}`,
  };
}

/**
 * 步骤二：每 1 秒轮询探测落点页面，最长 40 秒（可配置 timeoutMs）。
 * - 命中 hasPhoneInput 或 hasOtpInput 立即返回成功；
 * - 命中频控文案 → 提前终止返回 rate_limited；
 * - URL 命中 /disabled|rejected/i → 提前终止返回 disabled；
 * - 40 秒耗尽仍无结果：严格区分「确认停在扫码/自拍类（qr_or_selfie）」与「未等到目标页（timeout）」，
 *   并在 reason 中附带最后一帧的 finalUrl 和 bodyText 前 200 字。
 */
async function pollLandingOnPage(page, opts = {}) {
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) >= 0
    ? Number(opts.timeoutMs)
    : DEFAULT_PROBE_TIMEOUT_MS;
  const pollIntervalMs = Number.isFinite(Number(opts.pollIntervalMs)) && Number(opts.pollIntervalMs) > 0
    ? Number(opts.pollIntervalMs)
    : DEFAULT_PROBE_INTERVAL_MS;
  const sleepFn = typeof opts.sleep === "function" ? opts.sleep : defaultSleep;
  const nowMs = typeof opts.nowMs === "function" ? opts.nowMs : () => Date.now();
  const evalFn = typeof opts.evaluateLanding === "function" ? opts.evaluateLanding : evaluateLandingOnPage;
  const clickSmsChoiceFn = typeof opts.clickSmsChoice === "function" ? opts.clickSmsChoice : clickSmsChoiceOnSelectionPage;
  const clickTryAnotherWayFn = typeof opts.clickTryAnotherWay === "function" ? opts.clickTryAnotherWay : clickTryAnotherWayOnPage;

  const startedAt = nowMs();
  const deadline = startedAt + timeoutMs;
  let lastSnap = {
    finalUrl: "",
    pageTitle: "",
    hasPhoneInput: false,
    hasOtpInput: false,
    hasSmsChoice: false,
    hasTryAnotherWay: false,
    hasSelfieHint: false,
    hasQrHint: false,
    selectionOptions: [],
    bodyText: "",
    challengeType: "other",
  };
  let attempts = 0;
  let lastSmsChoiceClickAt = -Infinity;
  let clickedTryAnotherWay = false;

  while (true) {
    attempts += 1;
    try {
      const snap = await evalFn(page);
      if (snap && typeof snap === "object") {
        lastSnap = { ...lastSnap, ...snap };
      }
    } catch { /* 页面跳转期间临时求值失败，继续下一轮轮询 */ }

    const finalUrl = String(lastSnap.finalUrl || "");
    const bodyText = String(lastSnap.bodyText || "");

    if (lastSnap.hasPhoneInput === true) {
      return {
        ...lastSnap,
        hasPhoneInput: true,
        challengeType: "sms",
        elapsedMs: Math.max(0, nowMs() - startedAt),
        attempts,
        reason: "",
      };
    }
    if (lastSnap.hasOtpInput === true) {
      return {
        ...lastSnap,
        hasOtpInput: true,
        challengeType: "otp",
        elapsedMs: Math.max(0, nowMs() - startedAt),
        attempts,
        reason: "",
      };
    }
    if (RATE_LIMITED_RE.test(bodyText)) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "rate_limited",
        elapsedMs: Math.max(0, nowMs() - startedAt),
        attempts,
        reason: `命中设备验证频控（rate_limited） | ${summarizeProbeFrame(lastSnap)}`,
      };
    }
    if (DISABLED_URL_RE.test(finalUrl)) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "disabled",
        elapsedMs: Math.max(0, nowMs() - startedAt),
        attempts,
        reason: `账号页面已停用/拒绝（disabled） | ${summarizeProbeFrame(lastSnap)}`,
      };
    }

    // 若落在 /uplevelingstep/selection 选择验证方式页且 Google 官方提供了 SMS 选项，点击进入短信输入框
    if (lastSnap.hasSmsChoice === true && nowMs() - lastSmsChoiceClickAt >= 6000) {
      try {
        const res = await clickSmsChoiceFn(page);
        if (res?.clicked) {
          lastSmsChoiceClickAt = nowMs();
        }
      } catch { /* ignore */ }
    } else if (lastSnap.hasTryAnotherWay === true && !clickedTryAnotherWay) {
      // 若当前页提供官方「Try another way / 改用其他方式」，点一次进入选择页确认是否支持短信
      try {
        const res = await clickTryAnotherWayFn(page);
        if (res?.clicked) {
          clickedTryAnotherWay = true;
        }
      } catch { /* ignore */ }
    }

    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollIntervalMs, remaining));
  }

  const elapsedMs = Math.max(0, nowMs() - startedAt);
  const finalUrl = String(lastSnap.finalUrl || "");
  const bodyText = String(lastSnap.bodyText || "");
  const confirmedQr =
    Boolean(lastSnap.hasQrHint) ||
    Boolean(lastSnap.hasSelfieHint) ||
    /Scan (?:the )?QR|Take a selfie|二维码|自拍/i.test(bodyText) ||
    /\/challenge\/iap\/qrcode|\/uplevelingstep\/selection/i.test(finalUrl);

  if (confirmedQr) {
    const optNote = Array.isArray(lastSnap.selectionOptions) && lastSnap.selectionOptions.length > 0
      ? ` | options=[${lastSnap.selectionOptions.join(", ")}]`
      : "";
    return {
      ...lastSnap,
      hasPhoneInput: false,
      hasOtpInput: false,
      challengeType: "qr_or_selfie",
      elapsedMs,
      attempts,
      reason: `轮询 ${Math.round(timeoutMs / 1000)}s 耗尽确认扫码/自拍类（qr_or_selfie）${optNote} | ${summarizeProbeFrame(lastSnap)}`,
    };
  }

  return {
    ...lastSnap,
    hasPhoneInput: false,
    hasOtpInput: false,
    challengeType: "timeout",
    elapsedMs,
    attempts,
    reason: `轮询 ${Math.round(timeoutMs / 1000)}s 耗尽仍未等到短信/扫码验证页（timeout，非确认扫码） | ${summarizeProbeFrame(lastSnap)}`,
  };
}

/**
 * 极速直连探测（用于「批量探测验证方式」按钮，直接打开 rt_check 的 validationUrl）：
 * - 无需等满 40 秒：一旦页面稳定出现短信输入框、官方 SMS 选项、纯扫码/自拍选项、频控或停用即提前结束；
 * - 默认超时 16 秒（每号实测约 5–9 秒），严格区分「确认扫码/自拍」与「超时未加载」。
 */
async function fastPollDirectVerifyLanding(page, opts = {}) {
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) >= 0
    ? Number(opts.timeoutMs)
    : 16000;
  const pollIntervalMs = Number.isFinite(Number(opts.pollIntervalMs)) && Number(opts.pollIntervalMs) > 0
    ? Number(opts.pollIntervalMs)
    : 700;
  const sleepFn = typeof opts.sleep === "function" ? opts.sleep : defaultSleep;
  const nowMs = typeof opts.nowMs === "function" ? opts.nowMs : () => Date.now();
  const evalFn = typeof opts.evaluateLanding === "function" ? opts.evaluateLanding : evaluateLandingOnPage;
  const clickTryAnotherWayFn = typeof opts.clickTryAnotherWay === "function" ? opts.clickTryAnotherWay : clickTryAnotherWayOnPage;

  const startedAt = nowMs();
  const deadline = startedAt + timeoutMs;
  let lastSnap = {
    finalUrl: "",
    pageTitle: "",
    hasPhoneInput: false,
    hasOtpInput: false,
    hasSmsChoice: false,
    hasTryAnotherWay: false,
    hasSelfieHint: false,
    hasQrHint: false,
    selectionOptions: [],
    bodyText: "",
    challengeType: "other",
  };
  let attempts = 0;
  let settledQrTicks = 0;
  let clickedTryAnotherWay = false;

  while (true) {
    attempts += 1;
    try {
      const snap = await evalFn(page);
      if (snap && typeof snap === "object") {
        lastSnap = { ...lastSnap, ...snap };
      }
    } catch { /* 页面跳转期间上下文重建，继续下一轮 */ }

    const finalUrl = String(lastSnap.finalUrl || "");
    const bodyText = String(lastSnap.bodyText || "");
    const elapsedMs = Math.max(0, nowMs() - startedAt);

    if (lastSnap.hasPhoneInput === true || lastSnap.hasOtpInput === true || lastSnap.hasSmsChoice === true) {
      return {
        ...lastSnap,
        hasPhoneInput: Boolean(lastSnap.hasPhoneInput),
        hasOtpInput: Boolean(lastSnap.hasOtpInput),
        hasSmsChoice: Boolean(lastSnap.hasSmsChoice),
        challengeType: "sms",
        elapsedMs,
        attempts,
        reason: "",
      };
    }

    if (RATE_LIMITED_RE.test(bodyText)) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "rate_limited",
        elapsedMs,
        attempts,
        reason: `命中设备验证频控（rate_limited） | ${summarizeProbeFrame(lastSnap)}`,
      };
    }

    if (DISABLED_URL_RE.test(finalUrl)) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "disabled",
        elapsedMs,
        attempts,
        reason: `账号页面已停用/拒绝（disabled） | ${summarizeProbeFrame(lastSnap)}`,
      };
    }

    if (/\/info\/sessionexpired\b/i.test(finalUrl) || /your session ended|验证会话已超时过期|会话已过期/i.test(bodyText)) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "session_expired",
        elapsedMs,
        attempts,
        reason: `验证链接会话已过期（session_expired） | ${summarizeProbeFrame(lastSnap)}`,
      };
    }

    const finalHost = getUrlHostname(finalUrl);
    if (
      (finalHost === "developers.google.com" && /\/gemini-code-assist\/auth\/auth_success/i.test(finalUrl)) ||
      (finalHost === "myaccount.google.com" && !/\/challenge\/|\/uplevelingstep\//i.test(finalUrl))
    ) {
      return {
        ...lastSnap,
        hasPhoneInput: false,
        hasOtpInput: false,
        challengeType: "already_verified",
        elapsedMs,
        attempts,
        reason: "",
      };
    }

    if (lastSnap.hasTryAnotherWay === true && !clickedTryAnotherWay) {
      try {
        const res = await clickTryAnotherWayFn(page);
        if (res?.clicked) {
          clickedTryAnotherWay = true;
          settledQrTicks = 0;
        }
      } catch { /* ignore */ }
    } else {
      const hasExplicitNoSmsSelection =
        /\/uplevelingstep\/selection/i.test(finalUrl) &&
        Array.isArray(lastSnap.selectionOptions) &&
        lastSnap.selectionOptions.length > 0 &&
        !lastSnap.hasSmsChoice;
      const hasExplicitQrPage =
        /\/challenge\/iap\/qrcode/i.test(finalUrl) &&
        Boolean(lastSnap.ready) &&
        !lastSnap.hasTryAnotherWay &&
        (Boolean(lastSnap.hasQrHint) || /Scan (?:the )?QR|二维码/i.test(bodyText));
      const hasExplicitSelfiePage =
        Boolean(lastSnap.hasSelfieHint) &&
        Boolean(lastSnap.ready) &&
        !lastSnap.hasTryAnotherWay &&
        !lastSnap.hasSmsChoice;

      if (hasExplicitNoSmsSelection || hasExplicitQrPage || hasExplicitSelfiePage) {
        settledQrTicks += 1;
        if (settledQrTicks >= 2) {
          const optNote = Array.isArray(lastSnap.selectionOptions) && lastSnap.selectionOptions.length > 0
            ? ` | options=[${lastSnap.selectionOptions.join(", ")}]`
            : "";
          return {
            ...lastSnap,
            hasPhoneInput: false,
            hasOtpInput: false,
            challengeType: "qr_or_selfie",
            elapsedMs,
            attempts,
            reason: `直连探测确认仅扫码/自拍（无 SMS 选项）${optNote} | ${summarizeProbeFrame(lastSnap)}`,
          };
        }
      } else {
        settledQrTicks = 0;
      }
    }

    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollIntervalMs, remaining));
  }

  const elapsedMs = Math.max(0, nowMs() - startedAt);
  const finalUrl = String(lastSnap.finalUrl || "");
  const bodyText = String(lastSnap.bodyText || "");
  const confirmedQr =
    Boolean(lastSnap.hasQrHint) ||
    Boolean(lastSnap.hasSelfieHint) ||
    /Scan (?:the )?QR|Take a selfie|二维码|自拍/i.test(bodyText) ||
    /\/challenge\/iap\/qrcode/i.test(finalUrl);

  if (confirmedQr) {
    const optNote = Array.isArray(lastSnap.selectionOptions) && lastSnap.selectionOptions.length > 0
      ? ` | options=[${lastSnap.selectionOptions.join(", ")}]`
      : "";
    return {
      ...lastSnap,
      hasPhoneInput: false,
      hasOtpInput: false,
      challengeType: "qr_or_selfie",
      elapsedMs,
      attempts,
      reason: `直连探测确认扫码/自拍类（qr_or_selfie）${optNote} | ${summarizeProbeFrame(lastSnap)}`,
    };
  }

  return {
    ...lastSnap,
    hasPhoneInput: false,
    hasOtpInput: false,
    challengeType: "timeout",
    elapsedMs,
    attempts,
    reason: `直连探测 ${Math.round(timeoutMs / 1000)}s 未加载出验证选项（timeout） | ${summarizeProbeFrame(lastSnap)}`,
  };
}

/**
 * 组合入口探测：在已打开 Cloud Console 的 page 上依次触发 Cloud Shell → Verify，再轮询最长 40 秒。
 */
async function probeConsoleLandingOnPage(page, opts = {}) {
  const trigger = await clickConsoleCloudShellAndVerify(page, opts);
  if (!trigger.ok) {
    return {
      finalUrl: trigger.finalUrl || "",
      pageTitle: "",
      hasPhoneInput: false,
      hasOtpInput: false,
      hasQrHint: false,
      bodyText: trigger.bodyText || "",
      consoleVerified: trigger.consoleVerified || "",
      challengeType: trigger.challengeType || "no_cloudshell",
      reason: trigger.reason || "未找到 Cloud Shell / Verify 控件（no_cloudshell）",
    };
  }
  const res = await pollLandingOnPage(page, opts);
  return {
    ...res,
    consoleVerified: res?.challengeType === "already_verified" ? "verified" : "unverified",
  };
}

function normalizeQueueEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const accountId = String(raw.accountId || "").trim();
  if (!accountId) return null;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "pending";
  return {
    accountId,
    email: String(raw.email || ""),
    status,
    startedAt: String(raw.startedAt || ""),
    finishedAt: String(raw.finishedAt || ""),
    error: String(raw.error || ""),
    reason: String(raw.reason || ""),
    validationUrl: String(raw.validationUrl || ""),
  };
}

/**
 * 创建串行验证队列调度器。
 *
 * @param {object} options
 * @param {string} options.dataDirectory 持久化目录（写入 <dataDirectory>/queue.json）
 * @param {number} [options.intervalMs=15000] 账号之间执行间隔（毫秒）
 * @param {Function} options.rtCheck async (accountId) => { validationRequired, antigravityState, checkStatus, validationUrl }
 * @param {Function} options.probeLanding async (accountId, validationUrl) => { hasPhoneInput, challengeType, finalUrl }
 * @param {Function} options.isAccountRunning (accountId) => boolean | Promise<boolean>
 * @param {Function} options.openAccount async (accountId, ctx) => { page } | page
 * @param {Function} options.closeAccount async (accountId) => void
 * @param {Function} [options.verifyPhoneWith5sim] 默认使用 lib/verify-flow.js 的 verifyPhoneWith5sim
 * @param {Function} options.getFiveSimClient async (accountId) => fiveSimClient
 * @param {Function} [options.getVerifyConfig] async (accountId) => cfg
 * @param {Function} [options.getAccountEmail] (accountId) => string
 * @param {Function} [options.sleep] 测试可注入
 * @param {Function} [options.now] 测试可注入
 */
function createVerifyQueue(options = {}) {
  const dataDirectory = String(options.dataDirectory || "").trim();
  if (!dataDirectory) throw new Error("createVerifyQueue 需要提供 dataDirectory。");

  const file = path.join(dataDirectory, QUEUE_FILENAME);
  const runVerifyFn = typeof options.verifyPhoneWith5sim === "function"
    ? options.verifyPhoneWith5sim
    : verifyPhoneWith5sim;
  const sleepFn = typeof options.sleep === "function" ? options.sleep : defaultSleep;
  const nowFn = typeof options.now === "function" ? options.now : () => new Date().toISOString();
  const getAccountEmail = typeof options.getAccountEmail === "function" ? options.getAccountEmail : () => "";
  const getVerifyConfig = typeof options.getVerifyConfig === "function" ? options.getVerifyConfig : () => ({});

  let intervalMs = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) >= 0
    ? Number(options.intervalMs)
    : DEFAULT_INTERVAL_MS;
  let concurrency = clampConcurrency(options.concurrency ?? 1, 1);

  let items = [];
  let running = false;
  let paused = false;
  let enqueuing = false;
  let loopPromise = null;
  let persistChain = Promise.resolve();

  function enqueuePersist(task) {
    const run = persistChain.then(task, task);
    persistChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function resolveAccountEmail(accountId, fallback = "") {
    if (fallback) return String(fallback);
    try {
      return String(getAccountEmail(accountId) || "");
    } catch {
      return "";
    }
  }

  function persist() {
    fs.mkdirSync(dataDirectory, { recursive: true });
    const payload = {
      version: QUEUE_VERSION,
      intervalMs,
      items: items.map((x) => ({
        accountId: x.accountId,
        email: x.email || "",
        status: x.status,
        startedAt: x.startedAt || "",
        finishedAt: x.finishedAt || "",
        error: x.error || "",
        reason: x.reason || "",
        validationUrl: x.validationUrl || "",
      })),
    };
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  }

  /**
   * 原子更新单条队列记录并串行落盘到 queue.json，保证多 worker 并发不丢条目。
   */
  function updateEntry(targetOrId, patch = {}) {
    return enqueuePersist(async () => {
      const entry = typeof targetOrId === "string"
        ? items.find((x) => x.accountId === targetOrId)
        : targetOrId;
      if (!entry) return null;
      Object.assign(entry, patch);
      persist();
      return { ...entry };
    });
  }

  function load() {
    if (!fs.existsSync(file)) {
      items = [];
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && Number.isFinite(Number(parsed.intervalMs)) && Number(parsed.intervalMs) >= 0) {
        if (options.intervalMs === undefined) {
          intervalMs = Number(parsed.intervalMs);
        }
      }
      const rawList = Array.isArray(parsed?.items) ? parsed.items : [];
      let recoveredRunning = false;
      items = rawList.map(normalizeQueueEntry).filter(Boolean).map((entry) => {
        if (!entry.email) entry.email = resolveAccountEmail(entry.accountId);
        // 上次运行若中途退出导致残留 running，重启恢复为 pending 以便人工点击开始后继续
        if (entry.status === "running") {
          recoveredRunning = true;
          return { ...entry, status: "pending", startedAt: "", finishedAt: "" };
        }
        return entry;
      });
      if (recoveredRunning) persist();
    } catch {
      items = [];
    }
  }

  function computeCounts() {
    const counts = { pending: 0, running: 0, done: 0, failed: 0, skipped: 0, total: items.length };
    for (const item of items) {
      if (Object.prototype.hasOwnProperty.call(counts, item.status)) {
        counts[item.status] += 1;
      }
    }
    return counts;
  }

  function snapshot() {
    return {
      running,
      paused,
      enqueuing,
      intervalMs,
      concurrency,
      counts: computeCounts(),
      items: items.map((x) => ({
        accountId: x.accountId,
        email: x.email || resolveAccountEmail(x.accountId),
        status: x.status,
        startedAt: x.startedAt,
        finishedAt: x.finishedAt,
        error: x.error,
        reason: x.reason,
      })),
    };
  }

  function findFirstPending() {
    return items.find((x) => x.status === "pending") || null;
  }

  /**
   * 2.2 入队筛选：对每个账号依次校验：
   *   1) 账号当前无浏览器在跑
   *   2) rt_check 返回 validationRequired === true 或 needs_verification（且有 validationUrl）
   *   3) 页面落点探测 hasPhoneInput === true
   * 不满足则记入 skipped，并在 reason 明确说明未通过的条目。
   */
  async function enqueue(accountIds) {
    const rawIds = Array.isArray(accountIds) ? accountIds : [];
    const uniqueIds = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { enqueued: [], skipped: [], alreadyQueued: [], snapshot: snapshot() };
    }

    enqueuing = true;
    const enqueued = [];
    const skipped = [];
    const alreadyQueued = [];

    try {
      for (const accountId of uniqueIds) {
        const email = resolveAccountEmail(accountId);
        const activeExisting = items.find(
          (x) => x.accountId === accountId && (x.status === "pending" || x.status === "running"),
        );
        if (activeExisting) {
          alreadyQueued.push({ accountId, email, status: activeExisting.status });
          continue;
        }

        const recordSkipped = async (reason, errorCode = "") => {
          const entry = {
            accountId,
            email,
            status: "skipped",
            startedAt: "",
            finishedAt: nowFn(),
            error: errorCode || reason,
            reason,
            validationUrl: "",
          };
          skipped.push({ accountId, email, reason });
          await enqueuePersist(async () => {
            items.push(entry);
            persist();
          });
        };

        // 条件 1：该账号当前没有浏览器在跑
        let isRunningNow = false;
        try {
          isRunningNow = Boolean(await options.isAccountRunning(accountId));
        } catch (err) {
          await recordSkipped(`检查浏览器运行状态失败：${err.message || err}`, "BROWSER_CHECK_ERROR");
          continue;
        }
        if (isRunningNow) {
          await recordSkipped("该账号当前已有浏览器在运行（请先关闭窗口后再入队）", "BROWSER_RUNNING");
          continue;
        }

        // 条件 2：rt_check 返回 validationRequired === true 或 needs_verification
        let rtRes = null;
        try {
          rtRes = await options.rtCheck(accountId);
        } catch (err) {
          await recordSkipped(`rt_check 失败：${err.message || err}`, "RT_CHECK_ERROR");
          continue;
        }
        if (!isNeedsVerificationCheck(rtRes)) {
          const curState = rtRes?.antigravityState || rtRes?.checkStatus || "unknown";
          await recordSkipped(`不符合待验证条件（rt_check 状态：${curState}，validationRequired=${Boolean(rtRes?.validationRequired)}）`, "NOT_NEEDS_VERIFICATION");
          continue;
        }
        const validationUrl = String(rtRes?.validationUrl || "").trim();

        // 条件 3：页面落点探测 hasPhoneInput === true 或 hasOtpInput === true
        let probe = null;
        try {
          probe = await options.probeLanding(accountId, validationUrl);
        } catch (err) {
          await recordSkipped(`验证落点探测失败：${err.message || err}`, "PROBE_ERROR");
          continue;
        }
        const probePassed = Boolean(probe && (probe.hasPhoneInput === true || probe.hasOtpInput === true));
        if (!probePassed) {
          const ct = probe?.challengeType || "unknown";
          const skipReason = probe?.reason
            ? String(probe.reason)
            : `未检测到手机号输入框（hasPhoneInput=false，落点分类：${ct}）`;
          await recordSkipped(skipReason, String(ct).toUpperCase());
          continue;
        }

        const entry = {
          accountId,
          email,
          status: "pending",
          startedAt: "",
          finishedAt: "",
          error: "",
          reason: "",
          validationUrl,
        };
        enqueued.push({ accountId, email });
        await enqueuePersist(async () => {
          items.push(entry);
          persist();
        });
      }
    } finally {
      enqueuing = false;
    }

    return {
      enqueued,
      skipped,
      alreadyQueued,
      snapshot: snapshot(),
    };
  }

  /**
   * 2.3 Worker 池执行循环（concurrency 范围 1–3，参照 auto-oauth.cjs cursor + Promise.all）。
   * - 每个 worker 独立领任务、独立开关浏览器、各自计 15 秒间隔；
   * - 暂停时不再领新任务，正在跑的任务允许跑完收尾。
   */
  async function runPool() {
    running = true;
    try {
      let cursor = 0;
      const claimNextPending = () => {
        if (paused) return null;
        while (cursor < items.length) {
          const candidate = items[cursor++];
          if (candidate && candidate.status === "pending") {
            candidate.status = "running";
            candidate.startedAt = nowFn();
            candidate.finishedAt = "";
            candidate.error = "";
            return candidate;
          }
        }
        const fallback = items.find((x) => x.status === "pending");
        if (fallback) {
          fallback.status = "running";
          fallback.startedAt = nowFn();
          fallback.finishedAt = "";
          fallback.error = "";
          return fallback;
        }
        return null;
      };

      const workerFn = async () => {
        while (!paused) {
          const item = claimNextPending();
          if (!item) break;

          await updateEntry(item, {
            status: "running",
            startedAt: item.startedAt,
            finishedAt: "",
            error: "",
          });

          let opened = false;
          try {
            const openRes = await options.openAccount(item.accountId, {
              validationUrl: item.validationUrl,
            });
            opened = true;
            const page = openRes && typeof openRes.evaluate === "function" ? openRes : openRes?.page;
            const client = await options.getFiveSimClient(item.accountId);
            const cfg = await getVerifyConfig(item.accountId);
            await runVerifyFn(page, client, cfg);
            await updateEntry(item, {
              status: "done",
              finishedAt: nowFn(),
              error: "",
            });
          } catch (err) {
            await updateEntry(item, {
              status: "failed",
              finishedAt: nowFn(),
              error: formatErrorWithStepCode(err),
            });
          } finally {
            if (opened) {
              try {
                await options.closeAccount(item.accountId);
              } catch { /* 关闭失败不覆盖主流程状态 */ }
            }
          }

          if (!paused && findFirstPending() && intervalMs > 0) {
            await sleepFn(intervalMs);
          }
        }
      };

      const pendingCount = items.filter((x) => x.status === "pending").length;
      const workerCount = Math.max(1, Math.min(concurrency, pendingCount || 1));
      await Promise.all(Array.from({ length: workerCount }, () => workerFn()));
    } finally {
      running = false;
      loopPromise = null;
    }
  }

  /**
   * 人工点击「开始」时调用：支持传入 { concurrency: 1..3 }；
   * 若处于暂停态则恢复；若未在执行且存在 pending 则启动 worker 池。
   */
  function start(startOpts = {}) {
    if (startOpts && startOpts.concurrency !== undefined) {
      concurrency = clampConcurrency(startOpts.concurrency, concurrency);
    }
    paused = false;
    if (!loopPromise && findFirstPending()) {
      loopPromise = runPool();
    }
    return snapshot();
  }

  /**
   * 人工点击「暂停」时调用：设置暂停标志，正在跑的任务跑完收尾，不再取新 pending。
   */
  function pause() {
    paused = true;
    return snapshot();
  }

  function status() {
    return snapshot();
  }

  function clearCompleted() {
    items = items.filter((x) => x.status === "pending" || x.status === "running");
    enqueuePersist(async () => {
      persist();
    });
    return snapshot();
  }

  function waitForIdle() {
    return loopPromise ? loopPromise.then(() => persistChain).then(() => snapshot()) : persistChain.then(() => snapshot());
  }

  // 启动时仅加载历史队列（重启续跑），绝不自动执行
  load();

  return {
    file,
    enqueue,
    start,
    pause,
    status,
    clearCompleted,
    updateEntry,
    waitForIdle,
  };
}

module.exports = {
  createVerifyQueue,
  createCdpPageAdapter,
  createAsyncMutex,
  wrapFiveSimBuyWithMutex,
  classifyLandingSnapshot,
  classifyVerifyMethodFromProbe,
  evaluateLandingOnPage,
  clickConsoleCloudShellAndVerify,
  pollLandingOnPage,
  fastPollDirectVerifyLanding,
  probeConsoleLandingOnPage,
  formatErrorWithStepCode,
  isNeedsVerificationCheck,
  clampConcurrency,
  CONSOLE_VERIFY_ENTRY_URL,
  CLOUD_SHELL_SELECTORS,
  VERIFY_BUTTON_RE,
  RATE_LIMITED_RE,
  DISABLED_URL_RE,
  DEFAULT_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_CONSOLE_TIMEOUT_MS,
  MIN_CONCURRENCY,
  MAX_CONCURRENCY,
  QUEUE_FILENAME,
};
