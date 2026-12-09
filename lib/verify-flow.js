"use strict";

/**
 * 5sim 手机号验证 E2E 流程模块。
 *
 * 按固定六步串行执行，每步拥有独立等待与超时；任何在购号之后的超时或异常
 * 都会自动调用 fiveSim.cancel(order.id) 退号，避免留下挂单。
 */

const PHONE_INPUT_SELECTORS = [
  'input[type="tel"]',
  'input[name="phoneNumber"]',
  "#phoneNumberId",
];

const SINGLE_OTP_SELECTORS = [
  "#idvAnyPhonePin",
  'input[name="Pin"]',
  'input[name="pin"]',
  'input[name="code"]',
  'input[name="otp"]',
  'input[autocomplete="one-time-code"]',
  'input[maxlength="6"]',
  'input[aria-label*="code" i]',
  'input[aria-label*="验证码"]',
];

const SUCCESS_SELECTORS = [
  'a[href*="SignOutOptions"]',
  'a[href*="myaccount"]',
  'a[href*="myaccount.google.com"]',
  "[data-user-email]",
  '[data-account-verified="true"]',
];

const DEFAULT_TIMEOUTS = {
  phoneInputMs: 15000,
  buyMs: 20000,
  countrySelectMs: 8000,
  fillPhoneMs: 8000,
  sendClickMs: 8000,
  waitCodeMs: 90000,
  otpInputMs: 15000,
  submitClickMs: 8000,
  assertSuccessMs: 15000,
  pollIntervalMs: 200,
  smsPollIntervalMs: 3000,
};

const SEND_BTN_EXACT_RE = /^(?:send|get\s*(?:a\s*)?(?:verification\s*)?code|next|continue|发送|发送验证码|获取验证码|下一步|继续)$/i;
const SEND_BTN_LOOSE_RE = /send|get\s*code|发送|获取验证码|下一步/i;

const SUBMIT_BTN_EXACT_RE = /^(?:verify|next|submit|confirm|continue|done|验证|下一步|提交|确认|继续|完成)$/i;
const SUBMIT_BTN_LOOSE_RE = /verify|submit|confirm|next|验证|提交|确认|下一步/i;

const SUCCESS_URL_RE = /myaccount\.google\.com|console\.cloud\.google\.com|mail\.google\.com/i;
const CHALLENGE_URL_RE = /\/challenge\/|\/uplevelingstep\//i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class VerifyFlowError extends Error {
  constructor(message, { step, code = "FLOW_ERROR", cause = null } = {}) {
    super(message);
    this.name = "VerifyFlowError";
    this.step = step || "";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function resolveTimeouts(cfg = {}) {
  const t = cfg.timeouts && typeof cfg.timeouts === "object" ? cfg.timeouts : {};
  const pick = (key, alias) => {
    const raw = t[key] ?? (alias ? cfg[alias] : undefined) ?? cfg[key];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUTS[key];
  };
  return {
    phoneInputMs: pick("phoneInputMs", "phoneInputTimeoutMs"),
    buyMs: pick("buyMs", "buyTimeoutMs"),
    countrySelectMs: pick("countrySelectMs", "countrySelectTimeoutMs"),
    fillPhoneMs: pick("fillPhoneMs", "fillPhoneTimeoutMs"),
    sendClickMs: pick("sendClickMs", "sendClickTimeoutMs"),
    waitCodeMs: pick("waitCodeMs", "waitCodeTimeoutMs"),
    otpInputMs: pick("otpInputMs", "otpInputTimeoutMs"),
    submitClickMs: pick("submitClickMs", "submitClickTimeoutMs"),
    assertSuccessMs: pick("assertSuccessMs", "assertSuccessTimeoutMs"),
    pollIntervalMs: pick("pollIntervalMs"),
    smsPollIntervalMs: pick("smsPollIntervalMs"),
  };
}

async function withTimeout(promiseFactory, timeoutMs, step, label) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(promiseFactory),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new VerifyFlowError(`${label}超时（>${timeoutMs}ms）`, { step, code: "TIMEOUT" }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitUntil(checkFn, { timeoutMs, intervalMs, step, label }) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (true) {
    try {
      const value = await checkFn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = lastError ? `：${lastError.message || lastError}` : "";
      throw new VerifyFlowError(`${label}超时（>${timeoutMs}ms）${detail}`, {
        step,
        code: "TIMEOUT",
        cause: lastError,
      });
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

function normalizeE164Phone(rawPhone, defaultDialCode = "+62") {
  const cleaned = String(rawPhone || "").trim().replace(/[^\d+]/g, "");
  if (!cleaned) {
    throw new VerifyFlowError("5sim 返回的手机号为空", { step: "buyNumber", code: "INVALID_PHONE" });
  }
  if (cleaned.startsWith("+")) return cleaned;
  const dialDigits = String(defaultDialCode || "+62").replace(/[^\d]/g, "");
  if (dialDigits && cleaned.startsWith(dialDigits)) return "+" + cleaned;
  return "+" + cleaned;
}

function normalizeSixDigitCode(rawCode) {
  const str = String(rawCode ?? "").trim();
  const gMatch = str.match(/G-(\d{6})/i);
  if (gMatch) return gMatch[1];
  const digits = str.replace(/\D/g, "");
  const exact = digits.match(/(\d{6})/);
  if (!exact) {
    throw new VerifyFlowError(`收到的验证码不是有效的 6 位数字：${str.slice(0, 32)}`, {
      step: "waitCode",
      code: "INVALID_CODE",
    });
  }
  return exact[1];
}

// ---------------------------------------------------------------- 各步骤 DOM 执行原语

async function stepWaitPhoneInput(page, timeouts) {
  return waitUntil(
    () => page.evaluate((selectors) => {
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) return sel;
        }
      }
      return null;
    }, PHONE_INPUT_SELECTORS),
    {
      timeoutMs: timeouts.phoneInputMs,
      intervalMs: timeouts.pollIntervalMs,
      step: "waitPhoneInput",
      label: "等待手机号输入框出现",
    },
  );
}

async function stepSelectCountryCode(page, dialCode, countryHints, timeouts, matchedPhoneSelector = "", logger = null) {
  const targetDial = String(dialCode || "+62").trim();
  const hints = Array.isArray(countryHints) && countryHints.length > 0
    ? countryHints
    : [targetDial, "indonesia", "印度尼西亚", "id"];

  // 1) 先定位手机号输入框，将区号下拉查找严格限定在其 closest('form, c-wiz') 容器内，
  //    避免误点页面底部语言选择器（English (United States)）。
  const initial = await withTimeout(
    () => page.evaluate(({ targetDial: dial, hints: matchHints, phoneSel, phoneFallbacks }) => {
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };
      const matchesCountry = (text, value) => {
        const hay = `${String(text || "")} ${String(value || "")}`.toLowerCase();
        if (hay.includes(dial.toLowerCase())) return true;
        for (const h of matchHints) {
          const norm = String(h || "").toLowerCase();
          if (!norm) continue;
          if (norm.length <= 2) {
            if (String(value || "").trim().toLowerCase() === norm) return true;
          } else if (hay.includes(norm)) {
            return true;
          }
        }
        return false;
      };

      // 先定位可见的手机号输入框，再找其 form / c-wiz 容器
      const phoneSelectors = [phoneSel, ...phoneFallbacks].filter(Boolean);
      let phoneInput = null;
      for (const s of phoneSelectors) {
        for (const el of document.querySelectorAll(s)) {
          if (isVisible(el)) { phoneInput = el; break; }
        }
        if (phoneInput) break;
      }

      let scopeRoot = document;
      if (phoneInput && typeof phoneInput.closest === "function") {
        const container = phoneInput.closest("form, c-wiz");
        if (!container) {
          return {
            mode: "degraded",
            degraded: true,
            reason: "未找到手机号输入框所属 form/c-wiz 容器，degraded 为不选区号直接填完整 E.164",
          };
        }
        scopeRoot = container;
      }

      // 形态 A：容器内原生 <select>
      const selects = Array.from(scopeRoot.querySelectorAll("select"));
      for (const sel of selects) {
        if (!isVisible(sel)) continue;
        const opts = Array.from(sel.options || sel.querySelectorAll("option"));
        const hit = opts.find((opt) => matchesCountry(opt.textContent, opt.value));
        if (hit) {
          const proto = typeof HTMLSelectElement !== "undefined" ? HTMLSelectElement.prototype : null;
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
          if (desc && typeof desc.set === "function") desc.set.call(sel, hit.value);
          else sel.value = hit.value;
          sel.dispatchEvent(new Event("input", { bubbles: true }));
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          return { mode: "native_select", selected: hit.value || hit.textContent };
        }
      }

      // 形态 B：容器内自定义下拉（点击触发展开 listbox）
      const triggerSelectors = [
        '[role="combobox"]',
        '[aria-haspopup="listbox"]',
        '[data-country-code]',
        'button[aria-label*="country" i]',
        'button[aria-label*="国家"]',
        'div[role="button"][aria-label*="country" i]',
        'div[role="button"][aria-label*="国家"]',
      ];
      for (const tSel of triggerSelectors) {
        for (const trigger of scopeRoot.querySelectorAll(tSel)) {
          if (isVisible(trigger)) {
            if (typeof trigger.focus === "function") trigger.focus();
            if (typeof MouseEvent === "function" && typeof trigger.dispatchEvent === "function") {
              const r = typeof trigger.getBoundingClientRect === "function" ? trigger.getBoundingClientRect() : null;
              const cx = r ? r.left + r.width / 2 : 0;
              const cy = r ? r.top + r.height / 2 : 0;
              for (const evType of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                trigger.dispatchEvent(new MouseEvent(evType, {
                  bubbles: true,
                  cancelable: true,
                  clientX: cx,
                  clientY: cy,
                  buttons: 1,
                }));
              }
            } else {
              trigger.click();
            }
            return { mode: "custom_opened", triggerLabel: String(trigger.getAttribute?.("aria-label") || trigger.textContent || "").trim() };
          }
        }
      }

      if (scopeRoot !== document) {
        return {
          mode: "degraded",
          degraded: true,
          reason: "手机号表单容器内未找到区号下拉控件，degraded 为直接填完整 E.164",
        };
      }
      return { mode: "not_present" };
    }, { targetDial, hints, phoneSel: matchedPhoneSelector, phoneFallbacks: PHONE_INPUT_SELECTORS }),
    timeouts.countrySelectMs,
    "selectCountryCode",
    "选择区号控件",
  );

  if (initial.degraded) {
    const logMsg = `[verify-flow] selectCountryCode degraded: ${initial.reason || "skip country dropdown, fill E.164 directly"}`;
    if (typeof logger === "function") logger(logMsg);
    else console.warn(logMsg);
    return initial;
  }

  if (initial.mode !== "custom_opened") {
    return initial;
  }

  // 自定义下拉已展开：独立等待匹配的选项并点击；若下拉未展开则安全降级为直接填完整 E.164（Google 自动识别区号）
  try {
    return await waitUntil(
      () => page.evaluate(({ targetDial: dial, hints: matchHints }) => {
        const isVisible = (el) => {
          if (!el || el.disabled) return false;
          for (let cur = el; cur; cur = cur.parentElement) {
            if (cur.hidden) return false;
            if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
            if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
          }
          if (typeof getComputedStyle === "function") {
            const cs = getComputedStyle(el);
            if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
          }
          if (typeof el.getBoundingClientRect === "function") {
            const r = el.getBoundingClientRect();
            if (r && (r.width === 0 || r.height === 0)) return false;
          }
          return true;
        };
        const optionSelectors = [
          '[role="option"]',
          '[role="menuitem"]',
          '[role="menuitemradio"]',
          'li[data-value]',
          '[data-country-code]',
        ];
        const candidates = [];
        for (const s of optionSelectors) {
          for (const el of document.querySelectorAll(s)) {
            if (isVisible(el)) candidates.push(el);
          }
        }
        for (const el of candidates) {
          const txt = String(el.textContent || "").toLowerCase();
          const dv = String((el.getAttribute && (el.getAttribute("data-value") || el.getAttribute("data-country-code"))) || "").toLowerCase();
          const hit = txt.includes(dial.toLowerCase()) || matchHints.some((h) => {
            const norm = String(h || "").toLowerCase();
            if (!norm) return false;
            return norm.length <= 2 ? dv === norm : (txt.includes(norm) || dv.includes(norm));
          });
          if (hit) {
            if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
            if (typeof MouseEvent === "function" && typeof el.dispatchEvent === "function") {
              const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
              const cx = r ? r.left + r.width / 2 : 0;
              const cy = r ? r.top + r.height / 2 : 0;
              for (const evType of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                el.dispatchEvent(new MouseEvent(evType, {
                  bubbles: true,
                  cancelable: true,
                  clientX: cx,
                  clientY: cy,
                  buttons: 1,
                }));
              }
            } else {
              el.click();
            }
            return { mode: "custom_dropdown", selected: el.textContent || dv };
          }
        }
        return null;
      }, { targetDial, hints }),
      {
        timeoutMs: timeouts.countrySelectMs,
        intervalMs: timeouts.pollIntervalMs,
        step: "selectCountryCode",
        label: `等待自定义区号下拉选项 (${targetDial})`,
      },
    );
  } catch (dropdownErr) {
    const fallback = {
      mode: "degraded",
      degraded: true,
      reason: `自定义区号下拉未命中 (${dropdownErr.message || dropdownErr})，degraded 为直接填完整 E.164 (${targetDial})`,
    };
    const logMsg = `[verify-flow] selectCountryCode degraded: ${fallback.reason}`;
    if (typeof logger === "function") logger(logMsg);
    else console.warn(logMsg);
    return fallback;
  }
}

async function stepFillPhone(page, matchedSelector, e164Phone, timeouts) {
  return withTimeout(
    () => page.evaluate(({ selector, phone, fallbacks }) => {
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };
      const selectors = [selector, ...fallbacks].filter(Boolean);
      let input = null;
      for (const s of selectors) {
        for (const el of document.querySelectorAll(s)) {
          if (isVisible(el)) { input = el; break; }
        }
        if (input) break;
      }
      if (!input) return false;
      if (typeof input.focus === "function") input.focus();
      const proto = typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null;
      const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      if (desc && typeof desc.set === "function") {
        desc.set.call(input, phone);
      } else {
        input.value = phone;
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return input.value === phone;
    }, { selector: matchedSelector, phone: e164Phone, fallbacks: PHONE_INPUT_SELECTORS }),
    timeouts.fillPhoneMs,
    "fillPhone",
    "填入 E.164 手机号",
  ).then((ok) => {
    if (!ok) {
      throw new VerifyFlowError("填入手机号失败：未能写入目标输入框", { step: "fillPhone", code: "FILL_FAILED" });
    }
    return e164Phone;
  });
}

async function clickVisibleButtonByRegex(page, exactPattern, loosePattern, { timeoutMs, intervalMs, step, label }) {
  return waitUntil(
    () => page.evaluate(({ exactSource, exactFlags, looseSource, looseFlags }) => {
      const exactRe = new RegExp(exactSource, exactFlags);
      const looseRe = new RegExp(looseSource, looseFlags);
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
        .filter(isVisible);
      const getLabel = (el) => String(el.textContent || el.value || (el.getAttribute && el.getAttribute("aria-label")) || "").trim();

      const exactHit = nodes.find((el) => exactRe.test(getLabel(el)));
      if (exactHit) {
        exactHit.click();
        return getLabel(exactHit);
      }
      const looseHit = nodes.find((el) => looseRe.test(getLabel(el)));
      if (looseHit) {
        looseHit.click();
        return getLabel(looseHit);
      }
      return null;
    }, {
      exactSource: exactPattern.source,
      exactFlags: exactPattern.flags,
      looseSource: loosePattern.source,
      looseFlags: loosePattern.flags,
    }),
    { timeoutMs, intervalMs, step, label },
  );
}

async function stepWaitAndFillOtp(page, sixDigitCode, enteredPhone, timeouts) {
  const otpTarget = await waitUntil(
    () => page.evaluate(({ singleSelectors, enteredPhone: phone }) => {
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };

      // 形态 1：6 个 maxlength="1" 的分格验证码框
      const splitInputs = Array.from(document.querySelectorAll('input[maxlength="1"]')).filter(isVisible);
      if (splitInputs.length >= 6) {
        return { kind: "split", count: splitInputs.length };
      }

      // 形态 2：单个 6 位验证码框
      for (const sel of singleSelectors) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) {
            return { kind: "single", selector: sel };
          }
        }
      }

      // 兜底：当页面切换到验证码阶段且出现空白 tel 框时识别为单框
      const bodyText = String(document.body?.textContent || "");
      const looksLikeOtpPage = /G-|6-digit|verification code|enter code|验证码|输入代码/i.test(bodyText);
      if (looksLikeOtpPage) {
        for (const tel of document.querySelectorAll('input[type="tel"]')) {
          if (isVisible(tel) && String(tel.value || "").trim() !== phone) {
            return { kind: "single", selector: 'input[type="tel"]' };
          }
        }
      }

      return null;
    }, { singleSelectors: SINGLE_OTP_SELECTORS, enteredPhone }),
    {
      timeoutMs: timeouts.otpInputMs,
      intervalMs: timeouts.pollIntervalMs,
      step: "waitOtpInput",
      label: "等待验证码输入框出现",
    },
  );

  const filled = await withTimeout(
    () => page.evaluate(({ target, code }) => {
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        for (let cur = el; cur; cur = cur.parentElement) {
          if (cur.hidden) return false;
          if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
          if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
        }
        if (typeof getComputedStyle === "function") {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && (r.width === 0 || r.height === 0)) return false;
        }
        return true;
      };
      const proto = typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null;
      const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      const setNative = (el, val) => {
        if (typeof el.focus === "function") el.focus();
        if (desc && typeof desc.set === "function") desc.set.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };

      if (target.kind === "split") {
        const boxes = Array.from(document.querySelectorAll('input[maxlength="1"]')).filter(isVisible);
        if (boxes.length < 6) return { ok: false, kind: "split" };
        for (let i = 0; i < 6; i++) {
          setNative(boxes[i], code[i]);
        }
        return { ok: true, kind: "split", values: boxes.slice(0, 6).map((b) => b.value).join("") };
      }

      let el = null;
      for (const cand of document.querySelectorAll(target.selector)) {
        if (isVisible(cand)) { el = cand; break; }
      }
      if (!el) return { ok: false, kind: "single" };
      setNative(el, code);
      return { ok: true, kind: "single", values: el.value };
    }, { target: otpTarget, code: sixDigitCode }),
    timeouts.otpInputMs,
    "fillOtp",
    "填入 6 位验证码",
  );

  if (!filled?.ok) {
    throw new VerifyFlowError("填入验证码失败：输入框不可用", { step: "fillOtp", code: "FILL_OTP_FAILED" });
  }
  return filled;
}

async function probeVerifySuccess(page, cfg = {}) {
  const successUrlRe = cfg.successUrlRegex instanceof RegExp ? cfg.successUrlRegex : SUCCESS_URL_RE;
  const extraSelectors = Array.isArray(cfg.successSelectors) ? cfg.successSelectors : [];
  const selectors = [...SUCCESS_SELECTORS, ...extraSelectors];

  const check = await page.evaluate(({ sels, urlSource, urlFlags, chalSource, chalFlags }) => {
    const isVisible = (el) => {
      if (!el) return false;
      for (let cur = el; cur; cur = cur.parentElement) {
        if (cur.hidden) return false;
        if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
        if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
      }
      if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
      }
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        if (r && (r.width === 0 || r.height === 0)) return false;
      }
      return true;
    };
    const isHelpLink = (el) => {
      if (!el || String(el.tagName || "").toUpperCase() !== "A") return false;
      const href = String((el.getAttribute && el.getAttribute("href")) || el.href || "");
      const label = String((el.getAttribute && el.getAttribute("aria-label")) || el.textContent || "");
      return /support\.google\.com/i.test(href) || /help\s*center|帮助中心/i.test(label);
    };
    const urlRe = new RegExp(urlSource, urlFlags);
    const chalRe = new RegExp(chalSource, chalFlags);
    for (const s of sels) {
      for (const el of document.querySelectorAll(s)) {
        if (isVisible(el) && !isHelpLink(el)) {
          return { matchedBy: "selector", detail: s };
        }
      }
    }
    const href = String(typeof location !== "undefined" ? location.href : "");
    if (href && urlRe.test(href) && !chalRe.test(href)) {
      return { matchedBy: "url", detail: href };
    }
    return null;
  }, {
    sels: selectors,
    urlSource: successUrlRe.source,
    urlFlags: successUrlRe.flags,
    chalSource: CHALLENGE_URL_RE.source,
    chalFlags: CHALLENGE_URL_RE.flags,
  });
  if (check) return check;
  if (typeof page.url === "function") {
    const pageUrl = String(await page.url() || "");
    if (pageUrl && successUrlRe.test(pageUrl) && !CHALLENGE_URL_RE.test(pageUrl)) {
      return { matchedBy: "page.url", detail: pageUrl };
    }
  }
  return null;
}

async function isVerifySuccessPage(page, cfg = {}) {
  return Boolean(await probeVerifySuccess(page, cfg));
}

async function stepAssertSuccess(page, cfg, timeouts) {
  return waitUntil(
    () => probeVerifySuccess(page, cfg),
    {
      timeoutMs: timeouts.assertSuccessMs,
      intervalMs: timeouts.pollIntervalMs,
      step: "assertSuccess",
      label: "断言验证/登录成功",
    },
  );
}

// ---------------------------------------------------------------- 主流程入口

/**
 * 执行完整的 5sim 手机号验证六步 E2E 流程。
 *
 * @param {object} page Playwright/Puppeteer 兼容的页面对象（提供 evaluate(fn, arg)，可选 url()）
 * @param {object} fiveSim 接码客户端（需提供 buy(cfg), waitCode(orderId, opts), cancel(orderId)，可选 finish(orderId)）
 * @param {object} [cfg] 流程配置（dialCode, country, operator, product, timeouts 等）
 */
async function verifyPhoneWith5sim(page, fiveSim, cfg = {}) {
  if (!page || typeof page.evaluate !== "function") {
    throw new VerifyFlowError("缺少有效的 page 对象（需提供 page.evaluate）", { step: "init", code: "INVALID_ARG" });
  }
  if (!fiveSim || typeof fiveSim.buy !== "function" || typeof fiveSim.waitCode !== "function" || typeof fiveSim.cancel !== "function") {
    throw new VerifyFlowError("fiveSim 客户端需提供 buy / waitCode / cancel 方法", { step: "init", code: "INVALID_ARG" });
  }

  const timeouts = resolveTimeouts(cfg);
  const dialCode = cfg.dialCode || "+62";
  const countryHints = cfg.countryHints || [dialCode, cfg.country || "indonesia", "印度尼西亚", "id"];

  // 第 1 步：等手机号输入框出现（确认页面就绪前绝不买号）
  const phoneSelector = await stepWaitPhoneInput(page, timeouts);

  // 第 2 步：页面就绪后向 5sim 购号
  const order = await withTimeout(
    () => fiveSim.buy(cfg),
    timeouts.buyMs,
    "buyNumber",
    "向 5sim 申请号码",
  );
  if (!order || order.id == null || !order.phone) {
    throw new VerifyFlowError("fiveSim.buy() 未返回有效的订单号和手机号", { step: "buyNumber", code: "INVALID_ORDER" });
  }

  let orderClosed = false;
  const safeCancel = async () => {
    if (orderClosed) return;
    orderClosed = true;
    try {
      await fiveSim.cancel(order.id);
    } catch {
      /* 退号失败不覆盖主流程原始错误 */
    }
  };

  try {
    const e164Phone = normalizeE164Phone(order.phone, dialCode);

    // 第 3 步：选区号 +62（严格限定在手机号 form / c-wiz 容器内，找不到容器则 degraded 直接填 E.164）
    const countryResult = await stepSelectCountryCode(page, dialCode, countryHints, timeouts, phoneSelector, cfg.logger || null);

    // 第 4 步：填完整 E.164 手机号（原生 setter + input/change 事件）
    await stepFillPhone(page, phoneSelector, e164Phone, timeouts);

    // 第 5 步：点发送按钮（匹配 Send / 发送 / Get code / 下一步）
    const sendButtonText = await clickVisibleButtonByRegex(page, SEND_BTN_EXACT_RE, SEND_BTN_LOOSE_RE, {
      timeoutMs: timeouts.sendClickMs,
      intervalMs: timeouts.pollIntervalMs,
      step: "clickSend",
      label: "点击发送验证码按钮",
    });

    // 第 6 步（上）：轮询 fiveSim.waitCode() 拿到 6 位码，等验证码框出现并填入（单框 / 6 分格框）
    const rawCode = await withTimeout(
      () => fiveSim.waitCode(order.id, { timeoutMs: timeouts.waitCodeMs, intervalMs: timeouts.smsPollIntervalMs }),
      timeouts.waitCodeMs,
      "waitCode",
      "轮询等待 5sim 短信验证码",
    );
    const codeValue = typeof rawCode === "object" && rawCode !== null ? rawCode.code : rawCode;
    const sixDigitCode = normalizeSixDigitCode(codeValue);

    const otpFilled = await stepWaitAndFillOtp(page, sixDigitCode, e164Phone, timeouts);

    // 第 6 步（下）：提交验证码并断言验证/登录成功
    let submitButtonText = "";
    try {
      submitButtonText = await clickVisibleButtonByRegex(page, SUBMIT_BTN_EXACT_RE, SUBMIT_BTN_LOOSE_RE, {
        timeoutMs: timeouts.submitClickMs,
        intervalMs: timeouts.pollIntervalMs,
        step: "clickSubmit",
        label: "点击提交验证码按钮",
      });
    } catch (submitErr) {
      // 部分 6 分格页面填满第 6 格会自动提交；若页面已经成功跳转则允许放行，否则继续抛出
      const alreadyOk = await stepAssertSuccess(page, cfg, {
        ...timeouts,
        assertSuccessMs: Math.min(1200, timeouts.assertSuccessMs),
      }).catch(() => null);
      if (!alreadyOk) throw submitErr;
    }

    const assertion = await stepAssertSuccess(page, cfg, timeouts);

    orderClosed = true;
    if (typeof fiveSim.finish === "function") {
      try { await fiveSim.finish(order.id); } catch { /* non-fatal */ }
    }

    return {
      ok: true,
      orderId: order.id,
      phone: e164Phone,
      code: sixDigitCode,
      countrySelection: countryResult,
      sendButtonText,
      otpKind: otpFilled.kind,
      submitButtonText,
      assertion,
    };
  } catch (err) {
    await safeCancel();
    throw err;
  }
}

/**
 * 零改动适配层：把现有 desktop/fivesim.cjs 的 createFiveSimClient 实例
 * 包装成 verifyPhoneWith5sim 所需的 { buy, waitCode, cancel, finish } 接口，
 * 不改动现有 5sim client 的任何方法签名。
 */
function adaptFiveSimClient(client, apiKey, defaults = {}) {
  return {
    buy(cfg = {}) {
      return client.buyActivation(apiKey, {
        country: cfg.country ?? defaults.country ?? "indonesia",
        operator: cfg.operator ?? defaults.operator ?? "virtual66",
        product: cfg.product ?? defaults.product ?? "google",
        maxPrice: cfg.maxPrice ?? defaults.maxPrice ?? 0,
      });
    },
    async waitCode(orderId, { timeoutMs = DEFAULT_TIMEOUTS.waitCodeMs, intervalMs = DEFAULT_TIMEOUTS.smsPollIntervalMs } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const res = await client.checkOrder(apiKey, orderId);
        if (res.code) return res.code;
        if (["CANCELED", "BANNED", "TIMEOUT", "FINISHED"].includes(res.status)) {
          throw new VerifyFlowError(`5sim 订单已结束（${res.status}），未收到短信`, {
            step: "waitCode",
            code: "ORDER_ENDED",
          });
        }
        const rem = deadline - Date.now();
        if (rem <= 0) {
          throw new VerifyFlowError(`轮询等待 5sim 短信超时（>${timeoutMs}ms）`, {
            step: "waitCode",
            code: "TIMEOUT",
          });
        }
        await sleep(Math.min(intervalMs, rem));
      }
    },
    cancel(orderId) {
      return client.cancelOrder(apiKey, orderId);
    },
    finish(orderId) {
      return client.finishOrder(apiKey, orderId);
    },
  };
}

/**
 * 5sim 退号策略：默认使用 cancel 退费，避免高频 ban 伤号/降信誉分；
 * 仅在同运营商连续失败达到第 3 次（及其整数倍）时上报一次 ban。
 */
function chooseReleaseAction(consecutiveOperatorFailures) {
  const n = Math.max(0, Math.floor(Number(consecutiveOperatorFailures) || 0));
  return n >= 3 && n % 3 === 0 ? "ban" : "cancel";
}

module.exports = {
  verifyPhoneWith5sim,
  adaptFiveSimClient,
  chooseReleaseAction,
  isVerifySuccessPage,
  probeVerifySuccess,
  VerifyFlowError,
  PHONE_INPUT_SELECTORS,
  SINGLE_OTP_SELECTORS,
  SUCCESS_SELECTORS,
  DEFAULT_TIMEOUTS,
  normalizeE164Phone,
  normalizeSixDigitCode,
};
