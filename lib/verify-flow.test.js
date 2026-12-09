"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");

const fivesimMod = require("../desktop/fivesim.cjs");
const {
  verifyPhoneWith5sim,
  adaptFiveSimClient,
  chooseReleaseAction,
  isVerifySuccessPage,
  VerifyFlowError,
} = require("./verify-flow.js");

/**
 * 轻量级零外部依赖 Mock Page：
 * 在 node:vm 沙箱中真实执行 page.evaluate(fn, arg)，完整模拟：
 * - HTMLInputElement.prototype / HTMLSelectElement.prototype 原生 value setter
 * - Event("input", { bubbles: true }) 逐元素派发记录
 * - 原生 <select> 与自定义 [role="combobox"] -> [role="option"] 下拉
 * - 单个 6 位框与 6 个 maxlength="1" 分格框
 * - 发送/提交点击触发的页面阶段切换
 */
function createMockPage({
  initialStage = "phone",
  phoneSelectorKind = "tel", // "tel" | "name" | "id" | "none"
  countryKind = "native_select", // "native_select" | "custom_dropdown" | "none"
  sendButtonText = "发送",
  otpKind = "single", // "single" | "split"
  submitButtonText = "下一步",
  succeedOnSubmit = true,
  phoneAppearDelayPolls = 0,
  otpAppearDelayPolls = 0,
} = {}) {
  const trace = [];
  let stage = initialStage;
  let dropdownOpen = false;
  let phoneQueryCount = 0;
  let otpQueryCount = 0;
  let currentUrl = "https://accounts.google.com/uplevelingstep/selection?idv_xdevice=1";

  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
  }

  class MockElement {
    constructor(tag, attrs = {}, textContent = "") {
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.textContent = textContent;
      this.hidden = false;
      this.disabled = false;
      this.style = {};
      this.focused = false;
      this.events = [];
      this.nativeSetterCalls = 0;
      this.onClick = null;
      this._value = attrs.value || "";
      this.options = [];
    }
    get id() { return this.attrs.id || ""; }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
    focus() { this.focused = true; }
    dispatchEvent(ev) {
      this.events.push({ type: ev.type, bubbles: ev.bubbles, value: this._value });
      return true;
    }
    click() {
      trace.push(`click:${this.tagName}:${this.textContent || this.attrs["data-value"] || this.attrs.role || ""}`);
      if (typeof this.onClick === "function") this.onClick(this);
    }
  }

  class MockHTMLInputElement extends MockElement {
    constructor(attrs = {}) {
      super("input", attrs);
    }
  }
  Object.defineProperty(MockHTMLInputElement.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() { return this._value; },
    set(v) {
      this.nativeSetterCalls += 1;
      this._value = String(v);
    },
  });

  class MockHTMLSelectElement extends MockElement {
    constructor(attrs = {}, options = []) {
      super("select", attrs);
      this.options = options;
      this._value = options[0]?.value || "";
    }
  }
  Object.defineProperty(MockHTMLSelectElement.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() { return this._value; },
    set(v) {
      this.nativeSetterCalls += 1;
      this._value = String(v);
    },
  });

  // 构建各阶段 DOM 节点
  let phoneInput = null;
  if (phoneSelectorKind === "tel") phoneInput = new MockHTMLInputElement({ type: "tel" });
  else if (phoneSelectorKind === "name") phoneInput = new MockHTMLInputElement({ name: "phoneNumber" });
  else if (phoneSelectorKind === "id") phoneInput = new MockHTMLInputElement({ id: "phoneNumberId" });

  const nativeSelect = new MockHTMLSelectElement(
    { name: "country" },
    [
      { value: "US", textContent: "United States (+1)" },
      { value: "ID", textContent: "Indonesia (+62)" },
      { value: "JP", textContent: "Japan (+81)" },
    ],
  );

  const customTrigger = new MockElement("div", { role: "combobox", "aria-haspopup": "listbox", "aria-label": "Country" }, "+1");
  customTrigger.onClick = () => { dropdownOpen = true; };
  const customOptions = [
    new MockElement("div", { role: "option", "data-value": "US" }, "United States (+1)"),
    new MockElement("div", { role: "option", "data-value": "ID" }, "印度尼西亚 (+62)"),
  ];
  let selectedCustomCountry = "";
  for (const opt of customOptions) {
    opt.onClick = () => {
      selectedCustomCountry = opt.attrs["data-value"];
      customTrigger.textContent = opt.textContent;
      dropdownOpen = false;
    };
  }

  const sendBtn = new MockElement("button", { type: "button" }, sendButtonText);
  sendBtn.onClick = () => {
    stage = "otp";
    currentUrl = "https://accounts.google.com/uplevelingstep/challenge/code";
  };

  const singleOtpInput = new MockHTMLInputElement({ id: "idvAnyPhonePin", name: "code", maxlength: "6" });
  const splitOtpInputs = Array.from({ length: 6 }, (_, i) => new MockHTMLInputElement({
    type: "tel",
    maxlength: "1",
    "data-idx": String(i),
  }));

  const submitBtn = new MockElement("button", { type: "submit" }, submitButtonText);
  submitBtn.onClick = () => {
    if (succeedOnSubmit) {
      stage = "success";
      currentUrl = "https://myaccount.google.com/?pli=1";
    } else {
      stage = "otp_failed";
    }
  };

  const myAccountLink = new MockElement("a", { href: "https://myaccount.google.com/security" }, "Google Account");

  function currentNodes() {
    if (stage === "phone") {
      phoneQueryCount += 1;
      const list = [];
      if (phoneInput && phoneQueryCount > phoneAppearDelayPolls) list.push(phoneInput);
      if (countryKind === "native_select") list.push(nativeSelect);
      if (countryKind === "custom_dropdown") {
        list.push(customTrigger);
        if (dropdownOpen) list.push(...customOptions);
      }
      list.push(sendBtn);
      return list;
    }
    if (stage === "otp" || stage === "otp_failed") {
      otpQueryCount += 1;
      const list = [];
      if (otpQueryCount > otpAppearDelayPolls) {
        if (otpKind === "split") list.push(...splitOtpInputs);
        else list.push(singleOtpInput);
      }
      list.push(submitBtn);
      return list;
    }
    if (stage === "success") {
      return [myAccountLink];
    }
    return [];
  }

  function matchesSimple(el, rawSel) {
    const sel = rawSel.trim();
    if (!sel) return false;
    if (sel.startsWith("#")) return el.id === sel.slice(1);

    let rest = sel;
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:\s*(\*?=)\s*"([^"]*)"(?:\s*([iI]))?)?\s*\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const [, attr, op, val, flag] = m;
      const actual = el.getAttribute(attr);
      if (actual == null) return false;
      if (op === "=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (a !== b) return false;
      } else if (op === "*=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (!a.includes(b)) return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selectorList) {
    return selectorList.split(",").some((part) => matchesSimple(el, part));
  }

  const document = {
    body: {
      get textContent() {
        return stage === "otp" ? "Enter the 6-digit verification code G-" : "";
      },
    },
    querySelectorAll(sel) {
      return currentNodes().filter((el) => matchesSelector(el, sel));
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };

  const sandbox = vm.createContext({
    document,
    location: { get href() { return currentUrl; } },
    Event: MockEvent,
    HTMLInputElement: MockHTMLInputElement,
    HTMLSelectElement: MockHTMLSelectElement,
    Array,
    Object,
    RegExp,
    String,
    Boolean,
  });

  return {
    async evaluate(fn, arg) {
      const runner = vm.runInContext(`(${fn.toString()})`, sandbox);
      return runner(arg);
    },
    url() { return currentUrl; },
    inspect() {
      return {
        stage,
        trace,
        phoneInput,
        nativeSelect,
        selectedCustomCountry,
        singleOtpInput,
        splitOtpInputs,
      };
    },
  };
}

const FAST_TIMEOUTS = {
  phoneInputMs: 180,
  buyMs: 200,
  countrySelectMs: 180,
  fillPhoneMs: 180,
  sendClickMs: 180,
  waitCodeMs: 180,
  otpInputMs: 180,
  submitClickMs: 180,
  assertSuccessMs: 180,
  pollIntervalMs: 15,
  smsPollIntervalMs: 15,
};

// ---------------------------------------------------------------- 成功路径 1：原生 select + 单 6 位验证码框

test("verify-flow: 六步成功路径（原生 select 选 +62 + React 原生 setter + 单 6 位码框 + myaccount 断言）", async () => {
  const page = createMockPage({
    phoneSelectorKind: "id", // #phoneNumberId
    countryKind: "native_select",
    sendButtonText: "发送",
    otpKind: "single",
    submitButtonText: "下一步",
    succeedOnSubmit: true,
    phoneAppearDelayPolls: 1,
    otpAppearDelayPolls: 1,
  });

  const calls = [];
  const fiveSim = {
    async buy(cfg) {
      calls.push({ op: "buy", country: cfg.country });
      return { id: 1158222469, phone: "628123450001" };
    },
    async waitCode(orderId) {
      calls.push({ op: "waitCode", orderId });
      return "G-482910";
    },
    async cancel(orderId) {
      calls.push({ op: "cancel", orderId });
    },
    async finish(orderId) {
      calls.push({ op: "finish", orderId });
    },
  };

  const res = await verifyPhoneWith5sim(page, fiveSim, {
    country: "indonesia",
    operator: "virtual66",
    dialCode: "+62",
    timeouts: FAST_TIMEOUTS,
  });

  assert.equal(res.ok, true);
  assert.equal(res.orderId, 1158222469);
  assert.equal(res.phone, "+628123450001");
  assert.equal(res.code, "482910");
  assert.equal(res.countrySelection.mode, "native_select");
  assert.equal(res.otpKind, "single");
  assert.equal(res.assertion.matchedBy, "selector");

  const snap = page.inspect();
  assert.equal(snap.nativeSelect.value, "ID");
  assert.ok(snap.nativeSelect.events.some((e) => e.type === "change" && e.bubbles));
  assert.equal(snap.phoneInput.value, "+628123450001");
  assert.ok(snap.phoneInput.nativeSetterCalls >= 1, "应通过原生 setter 写入 React 受控手机号框");
  assert.ok(snap.phoneInput.events.some((e) => e.type === "input" && e.bubbles));
  assert.equal(snap.singleOtpInput.value, "482910");
  assert.ok(snap.singleOtpInput.events.some((e) => e.type === "input" && e.bubbles));

  assert.deepEqual(calls.map((c) => c.op), ["buy", "waitCode", "finish"]);
});

// ---------------------------------------------------------------- 成功路径 2：自定义下拉 + 6 个 maxlength="1" 分格框

test("verify-flow: 六步成功路径（自定义下拉选 +62 + 6 个 maxlength=1 分格框逐格派发 input 事件）", async () => {
  const page = createMockPage({
    phoneSelectorKind: "name", // input[name="phoneNumber"]
    countryKind: "custom_dropdown",
    sendButtonText: "Get code",
    otpKind: "split",
    submitButtonText: "Verify",
    succeedOnSubmit: true,
  });

  const calls = [];
  const fiveSim = {
    async buy() {
      calls.push("buy");
      return { id: 90001, phone: "+628987654321" };
    },
    async waitCode(orderId) {
      calls.push("waitCode:" + orderId);
      return { code: "739104" };
    },
    async cancel(orderId) {
      calls.push("cancel:" + orderId);
    },
  };

  const res = await verifyPhoneWith5sim(page, fiveSim, {
    dialCode: "+62",
    timeouts: FAST_TIMEOUTS,
  });

  assert.equal(res.ok, true);
  assert.equal(res.countrySelection.mode, "custom_dropdown");
  assert.equal(res.otpKind, "split");
  assert.equal(res.sendButtonText, "Get code");

  const snap = page.inspect();
  assert.equal(snap.selectedCustomCountry, "ID");
  assert.equal(snap.splitOtpInputs.map((b) => b.value).join(""), "739104");
  for (let i = 0; i < 6; i++) {
    const box = snap.splitOtpInputs[i];
    assert.equal(box.nativeSetterCalls, 1, `第 ${i + 1} 格应走原生 setter`);
    assert.ok(
      box.events.some((e) => e.type === "input" && e.bubbles),
      `第 ${i + 1} 格必须派发冒泡的 input 事件`,
    );
  }
  assert.deepEqual(calls, ["buy", "waitCode:90001"]);
});

// ---------------------------------------------------------------- 失败分支 1：找不到手机号输入框（不买号、不调 cancel）

test("verify-flow: 失败分支 1 — 找不到手机号输入框超时，绝不提前买号", async () => {
  const page = createMockPage({ phoneSelectorKind: "none" });
  let buyCalls = 0;
  let cancelCalls = 0;
  const fiveSim = {
    async buy() { buyCalls += 1; return { id: 1, phone: "+62800000001" }; },
    async waitCode() { return "123456"; },
    async cancel() { cancelCalls += 1; },
  };

  await assert.rejects(
    () => verifyPhoneWith5sim(page, fiveSim, { timeouts: FAST_TIMEOUTS }),
    (err) => err instanceof VerifyFlowError && err.step === "waitPhoneInput" && err.code === "TIMEOUT",
  );
  assert.equal(buyCalls, 0, "页面未就绪前绝不能调用 fiveSim.buy()");
  assert.equal(cancelCalls, 0);
});

// ---------------------------------------------------------------- 失败分支 2：短信超时（自动 cancel 退号）

test("verify-flow: 失败分支 2 — 短信轮询超时，自动调用 fiveSim.cancel(order.id) 退号", async () => {
  const page = createMockPage({ phoneSelectorKind: "tel", sendButtonText: "Send" });
  const cancelledIds = [];
  const fiveSim = {
    async buy() { return { id: 778899, phone: "+62811112222" }; },
    async waitCode() {
      // 模拟挂起超过 waitCodeMs 超时
      await new Promise((r) => setTimeout(r, 600));
      return "000000";
    },
    async cancel(id) { cancelledIds.push(id); },
  };

  await assert.rejects(
    () => verifyPhoneWith5sim(page, fiveSim, { timeouts: { ...FAST_TIMEOUTS, waitCodeMs: 80 } }),
    (err) => err instanceof VerifyFlowError && err.step === "waitCode" && err.code === "TIMEOUT",
  );
  assert.deepEqual(cancelledIds, [778899]);
});

// ---------------------------------------------------------------- 失败分支 3：提交后断言失败（自动 cancel 退号，不留挂单）

test("verify-flow: 失败分支 3 — 提交验证码后登录断言失败，自动调用 fiveSim.cancel(order.id) 退号", async () => {
  const page = createMockPage({
    phoneSelectorKind: "tel",
    otpKind: "single",
    succeedOnSubmit: false,
  });
  const cancelledIds = [];
  const fiveSim = {
    async buy() { return { id: 556677, phone: "+62822223333" }; },
    async waitCode() { return "654321"; },
    async cancel(id) { cancelledIds.push(id); },
  };

  await assert.rejects(
    () => verifyPhoneWith5sim(page, fiveSim, { timeouts: FAST_TIMEOUTS }),
    (err) => err instanceof VerifyFlowError && err.step === "assertSuccess" && err.code === "TIMEOUT",
  );
  assert.deepEqual(cancelledIds, [556677]);
});

// ---------------------------------------------------------------- 适配层与防伤号退号策略单测

test("verify-flow: adaptFiveSimClient 零改动适配现有 fivesim client 且 chooseReleaseAction 默认 cancel 防伤号", async () => {
  assert.equal(chooseReleaseAction(1), "cancel");
  assert.equal(chooseReleaseAction(2), "cancel");
  assert.equal(chooseReleaseAction(3), "ban");
  assert.equal(chooseReleaseAction(4), "cancel");
  assert.equal(chooseReleaseAction(6), "ban");

  let checkCount = 0;
  const rawClient = fivesimMod.createFiveSimClient({
    fetchImpl: async (url) => {
      if (url.includes("/buy/activation/indonesia/virtual66/google")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 334455, phone: "628120000999", status: "PENDING", sms: [] }),
        };
      }
      if (url.includes("/user/check/334455")) {
        checkCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            id: 334455,
            phone: "+628120000999",
            status: checkCount >= 2 ? "RECEIVED" : "PENDING",
            sms: checkCount >= 2 ? [{ text: "G-135790 is your Google verification code", code: "135790" }] : [],
          }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 334455, status: "CANCELED" }) };
    },
  });

  const adapted = adaptFiveSimClient(rawClient, "mock_key", { country: "indonesia", operator: "virtual66", product: "google" });
  const ord = await adapted.buy();
  assert.equal(ord.id, 334455);
  assert.equal(ord.phone, "+628120000999");
  const code = await adapted.waitCode(ord.id, { timeoutMs: 500, intervalMs: 10 });
  assert.equal(code, "135790");
  assert.equal(checkCount, 2);
});

// ---------------------------------------------------------------- 3.1 P0：successSelector 假阳性回归单测

function createStaticDomPage({ url, elements }) {
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim();
    if (!sel) return false;
    if (sel.startsWith("#")) return (el.attrs.id || "") === sel.slice(1);
    let rest = sel;
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:\s*(\*?=)\s*"([^"]*)"(?:\s*([iI]))?)?\s*\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const [, attr, op, val, flag] = m;
      const actual = Object.prototype.hasOwnProperty.call(el.attrs, attr) ? el.attrs[attr] : null;
      if (actual == null) return false;
      if (op === "=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (a !== b) return false;
      } else if (op === "*=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (!a.includes(b)) return false;
      }
    }
    return true;
  };
  const nodes = elements.map((e) => ({
    tagName: String(e.tag || "div").toUpperCase(),
    attrs: e.attrs || {},
    textContent: e.textContent || "",
    hidden: false,
    style: {},
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
  }));
  const document = {
    querySelectorAll(selectorList) {
      const parts = selectorList.split(",");
      return nodes.filter((el) => parts.some((p) => matchesSimple(el, p)));
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  const sandbox = vm.createContext({
    document,
    location: { href: url },
    Array,
    Object,
    RegExp,
    String,
    Boolean,
  });
  return {
    async evaluate(fn, arg) {
      return vm.runInContext(`(${fn.toString()})`, sandbox)(arg);
    },
    url() { return url; },
  };
}

test("verify-flow 3.1: 有 Google Account 帮助链接但无登录态时，断言函数必须返回 false", async () => {
  const page = createStaticDomPage({
    url: "https://accounts.google.com/uplevelingstep/selection?flowName=GlifWebSignIn",
    elements: [
      {
        tag: "a",
        attrs: {
          href: "https://support.google.com/accounts/answer/12345",
          "aria-label": "Open Google Account Help Center (external link)",
        },
        textContent: "Learn more about verification",
      },
    ],
  });
  assert.equal(await isVerifySuccessPage(page), false);
});

test("verify-flow 3.1: 页面存在 SignOutOptions 登录态链接时，断言函数返回 true", async () => {
  const page = createStaticDomPage({
    url: "https://accounts.google.com/v3/signin/done",
    elements: [
      {
        tag: "a",
        attrs: {
          href: "https://accounts.google.com/SignOutOptions?hl=en&continue=https://myaccount.google.com/",
          "aria-label": "Google Account: user@example.com",
        },
        textContent: "Google Account",
      },
    ],
  });
  assert.equal(await isVerifySuccessPage(page), true);
});

// ---------------------------------------------------------------- 3.2 P0：countryTrigger 限定在手机号容器内，避免误点语言下拉

function createScopedCountryMockPage({ withFormContainer = true } = {}) {
  let stage = "phone";
  let currentUrl = "https://accounts.google.com/v3/signin/challenge/iap";
  let langDropdownClicked = false;
  let phoneDropdownClicked = false;
  let phoneDropdownOpen = false;
  let selectedCountry = "";

  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
  }
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim();
    if (!sel) return false;
    if (sel.startsWith("#")) return (el.attrs.id || "") === sel.slice(1);
    let rest = sel;
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:\s*(\*?=)\s*"([^"]*)"(?:\s*([iI]))?)?\s*\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const [, attr, op, val, flag] = m;
      const actual = Object.prototype.hasOwnProperty.call(el.attrs, attr) ? el.attrs[attr] : null;
      if (actual == null) return false;
      if (op === "=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (a !== b) return false;
      } else if (op === "*=") {
        const a = flag ? actual.toLowerCase() : actual;
        const b = flag ? val.toLowerCase() : val;
        if (!a.includes(b)) return false;
      }
    }
    return true;
  };
  const matchesList = (el, selectorList) => selectorList.split(",").some((p) => matchesSimple(el, p));

  class NodeEl {
    constructor(tag, attrs = {}, textContent = "") {
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.textContent = textContent;
      this.hidden = false;
      this.disabled = false;
      this.style = {};
      this.parentElement = null;
      this.children = [];
      this.onClick = null;
      this._value = attrs.value || "";
      this.events = [];
    }
    get id() { return this.attrs.id || ""; }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
    append(child) {
      child.parentElement = this;
      this.children.push(child);
      return this;
    }
    closest(selectorList) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (matchesList(cur, selectorList)) return cur;
      }
      return null;
    }
    descendants() {
      const out = [];
      for (const ch of this.children) {
        out.push(ch, ...ch.descendants());
      }
      return out;
    }
    querySelectorAll(sel) {
      return this.descendants().filter((el) => matchesList(el, sel));
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    focus() {}
    dispatchEvent(ev) {
      this.events.push({ type: ev.type, bubbles: ev.bubbles, value: this._value });
      return true;
    }
    click() {
      if (typeof this.onClick === "function") this.onClick(this);
    }
  }
  class InputEl extends NodeEl {
    constructor(attrs = {}) { super("input", attrs); }
  }
  Object.defineProperty(InputEl.prototype, "value", {
    configurable: true,
    enumerable: true,
    get() { return this._value; },
    set(v) { this._value = String(v); },
  });

  // 底部语言下拉（特意排在 DOM 最前面，复现 Google 页面先命中语言下拉的问题）
  const footer = new NodeEl("footer");
  const langCombo = new NodeEl("div", { role: "combobox", "aria-haspopup": "listbox", "aria-label": "Change language" }, "English (United States)");
  langCombo.onClick = () => { langDropdownClicked = true; };
  footer.append(langCombo);

  const phoneInput = new InputEl({ type: "tel", id: "phoneNumberId" });
  const phoneCombo = new NodeEl("div", { role: "combobox", "aria-haspopup": "listbox", "aria-label": "Select country" }, "+1");
  phoneCombo.onClick = () => {
    phoneDropdownClicked = true;
    phoneDropdownOpen = true;
  };
  const phoneOptionId = new NodeEl("div", { role: "option", "data-value": "ID" }, "Indonesia (+62)");
  phoneOptionId.onClick = () => {
    selectedCountry = "ID";
    phoneCombo.textContent = "Indonesia (+62)";
    phoneDropdownOpen = false;
  };
  const sendBtn = new NodeEl("button", { type: "button" }, "Send");
  sendBtn.onClick = () => { stage = "otp"; };
  const otpInput = new InputEl({ id: "idvAnyPhonePin", maxlength: "6" });
  const submitBtn = new NodeEl("button", { type: "submit" }, "Verify");
  submitBtn.onClick = () => {
    stage = "success";
    currentUrl = "https://myaccount.google.com/";
  };
  const signOutLink = new NodeEl("a", { href: "https://accounts.google.com/SignOutOptions" }, "Account");

  const form = new NodeEl("form");
  if (withFormContainer) {
    form.append(phoneCombo).append(phoneInput).append(sendBtn);
  }

  function buildRoot() {
    const root = new NodeEl("div");
    root.append(footer);
    if (stage === "phone") {
      if (withFormContainer) {
        root.append(form);
        if (phoneDropdownOpen) root.append(phoneOptionId);
      } else {
        // 无 form/c-wiz 容器：仅直接挂载 phoneInput 与 sendBtn
        phoneInput.parentElement = root;
        sendBtn.parentElement = root;
        root.children.push(phoneInput, sendBtn);
      }
    } else if (stage === "otp") {
      otpInput.parentElement = root;
      submitBtn.parentElement = root;
      root.children.push(otpInput, submitBtn);
    } else if (stage === "success") {
      signOutLink.parentElement = root;
      root.children.push(signOutLink);
    }
    return root;
  }

  const document = {
    body: { get textContent() { return stage === "otp" ? "Enter verification code G-" : ""; } },
    querySelectorAll(sel) { return buildRoot().querySelectorAll(sel); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  const sandbox = vm.createContext({
    document,
    location: { get href() { return currentUrl; } },
    Event: MockEvent,
    HTMLInputElement: InputEl,
    Array,
    Object,
    RegExp,
    String,
    Boolean,
  });

  return {
    async evaluate(fn, arg) { return vm.runInContext(`(${fn.toString()})`, sandbox)(arg); },
    url() { return currentUrl; },
    inspect() {
      return { langDropdownClicked, phoneDropdownClicked, selectedCountry, phoneValue: phoneInput.value };
    },
  };
}

test("verify-flow 3.2: 页面同时有底部语言下拉和手机号区号下拉时，只选中手机号容器内的区号下拉", async () => {
  const page = createScopedCountryMockPage({ withFormContainer: true });
  const fiveSim = {
    async buy() { return { id: 32001, phone: "+62812340001" }; },
    async waitCode() { return "G-654321"; },
    async cancel() {},
  };
  const res = await verifyPhoneWith5sim(page, fiveSim, { dialCode: "+62", timeouts: FAST_TIMEOUTS });
  assert.equal(res.ok, true);
  assert.equal(res.countrySelection.mode, "custom_dropdown");
  const snap = page.inspect();
  assert.equal(snap.langDropdownClicked, false, "绝不能误点页面底部的语言下拉框");
  assert.equal(snap.phoneDropdownClicked, true, "应点击手机号表单容器内的区号下拉框");
  assert.equal(snap.selectedCountry, "ID");
  assert.equal(snap.phoneValue, "+62812340001");
});

test("verify-flow 3.2: 找不到 form/c-wiz 容器时退化为直接填完整 E.164 并在日志注明 degraded", async () => {
  const page = createScopedCountryMockPage({ withFormContainer: false });
  const logs = [];
  const fiveSim = {
    async buy() { return { id: 32002, phone: "+62812340002" }; },
    async waitCode() { return "G-112233"; },
    async cancel() {},
  };
  const res = await verifyPhoneWith5sim(page, fiveSim, {
    dialCode: "+62",
    timeouts: FAST_TIMEOUTS,
    logger: (msg) => logs.push(msg),
  });
  assert.equal(res.ok, true);
  assert.equal(res.countrySelection.mode, "degraded");
  assert.equal(res.countrySelection.degraded, true);
  assert.ok(logs.some((l) => /degraded/i.test(l)), "退化日志中必须注明 degraded");
  const snap = page.inspect();
  assert.equal(snap.langDropdownClicked, false, "退化时绝不能误点底部语言下拉框");
  assert.equal(snap.phoneValue, "+62812340002");
});
