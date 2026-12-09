"use strict";

/**
 * 账号真实关联地区、服务条款生效日与年龄验证状态后台无头探测。
 *
 * 使用 Chrome `--headless=new` 加载该账号自身的独立 `--user-data-dir`（不弹出可见窗口，
 * 直接使用 Chrome 原生加密 Cookie 并遵守该账号独立代理），依次读取：
 * 1) https://policies.google.com/terms?hl=zh-CN → 真实关联国家/地区 + 条款生效日（仅在已登录时采信）
 * 2) https://myaccount.google.com/age-verification?hl=zh-CN → 年龄验证状态与可选方式
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const secretsMod = require("./secrets.cjs");

const TERMS_URL = "https://policies.google.com/terms?hl=zh-CN";
const AGE_VERIFY_URL = "https://myaccount.google.com/age-verification?hl=zh-CN";
const BIRTHDAY_URL = "https://myaccount.google.com/birthday";
const BIRTHDAY_INTERSTITIAL_URL = "https://myaccount.google.com/interstitials/birthday";
const COUNTRY_CHANGE_URL = "https://policies.google.com/country-association-form?hl=zh-CN";
const FAMILY_DETAILS_URL = "https://myaccount.google.com/family/details?hl=zh-CN";
const PAYMENTS_SETTINGS_URL = "https://payments.google.com/gp/w/u/0/home/settings?hl=zh-CN";
const PAYMENTS_SETTINGS_PUBLIC_URL = "https://payments.google.com/gp/w/u/0/home/settings";
const MYACCOUNT_PAYMENTS_URL = "https://myaccount.google.com/payments-and-subscriptions?hl=zh-CN";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function parseTermsPage(text, hasSignInBtn) {
  const raw = String(text || "");
  const signedIn = !hasSignInBtn;

  let effectiveDate = "";
  const mZh = raw.match(/生效日期[：:]\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (mZh) {
    effectiveDate = `${mZh[1]}-${mZh[2].padStart(2, "0")}-${mZh[3].padStart(2, "0")}`;
  } else {
    const mIso = raw.match(/Effective\s+([A-Za-z]+\s+\d{1,2},\s*\d{4})/i);
    if (mIso) {
      const d = new Date(mIso[1]);
      if (!Number.isNaN(d.getTime())) {
        effectiveDate = d.toISOString().slice(0, 10);
      }
    }
  }

  let country = "";
  const mCountryZh = raw.match(/国家\/地区版本[：:]\s*([^\r\n]+)/);
  if (mCountryZh) {
    country = mCountryZh[1].trim();
  } else {
    const mCountryEn = raw.match(/Country version[：:]\s*([^\r\n]+)/i);
    if (mCountryEn) country = mCountryEn[1].trim();
  }

  return { signedIn, country, effectiveDate };
}

function parseAgeVerificationPage(url, text) {
  const href = String(url || "");
  const raw = String(text || "");

  if (/accounts\.google\.com/i.test(href)) {
    return { signedIn: false, ageStatus: "unknown", methods: [] };
  }

  // Google 缺生日拦截页（myaccount.google.com/interstitials/birthday）
  if (/myaccount\.google\.com\/interstitials\/birthday/i.test(href) || /确认您的出生日期|添加您的出生日期|confirm your birthday|add your birthday|update your birthday/i.test(raw)) {
    return { signedIn: true, ageStatus: "needs_birthday", methods: ["出生日期"] };
  }

  const methods = [];
  if (/身份证件|驾照|护照|government.*ID|Use your ID/i.test(raw)) methods.push("身份证件");
  if (/自拍照|Take a selfie|selfie/i.test(raw)) methods.push("自拍照");
  if (/信用卡|credit card/i.test(raw)) methods.push("信用卡");
  if (/电子邮件|email.*estimate/i.test(raw)) methods.push("邮箱估测");

  const needsRe = /选择如何验证您的年龄|Choose how to verify your age|验证您的年龄|Verify your age|使用您的身份证件|拍一张自拍照|Verify you(?:'|’)re old enough/i;
  if (needsRe.test(raw) || methods.length > 0) {
    return { signedIn: true, ageStatus: "needs_verification", methods };
  }

  const okRe = /您的年龄已(?:通过)?验证|已验证您的年龄|无需验证年龄|You(?:'|’)ve already verified|Your age is verified|No need to verify/i;
  if (okRe.test(raw) || (/myaccount\.google\.com/i.test(href) && !/age-verification/i.test(href))) {
    return { signedIn: true, ageStatus: "verified", methods: [] };
  }

  return { signedIn: true, ageStatus: "unknown", methods: [] };
}

/**
 * 纯函数：解析 payments.google.com/gp/w/u/0/home/settings 落点页面，判定账号是否已有付款资料。
 * - 重定向至 /home/signup 或仅提示「添加付款方式 / Add a payment method」 -> no_profile
 * - 停留 /home/settings 且出现「支付资料状态 / 关闭支付资料 / 付款用户 / Payments profile status」 -> has_profile
 * - 跳转登录页 accounts.google.com -> unknown（未登录）
 */
function parsePaymentProfilePage(url, text) {
  const href = String(url || "");
  const raw = String(text || "");

  if (/accounts\.google\.com/i.test(href)) {
    return { signedIn: false, paymentProfileStatus: "unknown" };
  }

  const hasProfileSignals = /支付资料状态|付款资料状态|关闭支付资料|关闭付款资料|付款用户|管理付款用户|付款资料\s*ID|Payments profile status|Close payments profile|Manage payments users|Payments profile ID|Payments profile/i;
  const noProfileSignals = /Add a payment method|添加付款方式|新增付款方式|Set up Google Pay|Create a payments profile|创建付款资料|お支払い方法を追加/i;

  if (/payments\.google\.com\/.*\/signup\b/i.test(href)) {
    return { signedIn: true, paymentProfileStatus: "no_profile" };
  }
  if (/payments\.google\.com\/.*\/settings\b/i.test(href) && hasProfileSignals.test(raw)) {
    return { signedIn: true, paymentProfileStatus: "has_profile" };
  }
  if (hasProfileSignals.test(raw) && !noProfileSignals.test(raw)) {
    return { signedIn: true, paymentProfileStatus: "has_profile" };
  }
  if (/payments\.google\.com/i.test(href) && noProfileSignals.test(raw) && !hasProfileSignals.test(raw)) {
    return { signedIn: true, paymentProfileStatus: "no_profile" };
  }
  return { signedIn: true, paymentProfileStatus: "unknown" };
}

/**
 * 纯函数：判断当前 payments.google.com 落点是否为敏感付款信息重验拦截页（/gp/w/home/reauthprompt）。
 * Google 对已绑卡/含敏感信息的付款资料会强制跳转至该页，而非直接 302 到 /home/signup。
 */
function isPaymentReauthPrompt(url, text) {
  const href = String(url || "");
  const raw = String(text || "");
  if (/payments\.google\.com\/.*\/reauthprompt\b/i.test(href)) return true;
  if (
    /payments\.google\.com/i.test(href)
    && /需完成验证才能查看付款信息|为了查看您的\s*Google\s*Payments\s*信息|重新验证提示|Verify\s+it(?:'|’)s\s+you[\s\S]{0,80}payment|Verify\s+to\s+view\s+your\s+payments|confirm\s+your\s+identity[\s\S]{0,80}payments/i.test(raw)
  ) {
    return true;
  }
  return false;
}

/**
 * 纯函数：解析免重验的 myaccount.google.com/payments-and-subscriptions 页面，
 * 用于在 payments.google.com 触发 /home/reauthprompt 时交叉实锤是否已绑付款方式或已有付款资料。
 */
function parseMyAccountPaymentsPage(url, text, hrefs = []) {
  const href = String(url || "");
  const raw = String(text || "");
  const links = Array.isArray(hrefs) ? hrefs.map((x) => String(x || "")) : [];

  if (/accounts\.google\.com/i.test(href)) {
    return {
      signedIn: false,
      hasSavedPaymentMethods: false,
      hasSetupPrompt: false,
      hasActiveSubscription: false,
      paymentProfileStatus: "unknown",
    };
  }

  const hasManageMethodLink = links.some((u) =>
    /myaccount\.google\.com\/paymentmethods(?:\?|#|$)/i.test(u)
    || /wallet\.google\.com\/\?[^#]*\bp=paymentmethods\b/i.test(u),
  );
  const hasSavedCardText = /管理付款方式|管理付款方法|Manage\s+payment\s+methods|お支払い方法を管理/i.test(raw)
    || /(?:Mastercard|Visa|Amex|American\s+Express|Discover|JCB|PayPal|Bybit|Debit|Credit)[^\r\n]{0,24}[•*]{4}\s*\d{4}/i.test(raw)
    || /[•]{4}\s*\d{4}/.test(raw);
  const hasSavedPaymentMethods = hasManageMethodLink || hasSavedCardText;

  const hasSetupPrompt = links.some((u) => /\/paymentmethods\/addfromalert\b/i.test(u))
    || /继续设置您的账号[\s\S]{0,80}(?:添加银行卡|添加卡)|Finish\s+setting\s+up\s+your\s+account[\s\S]{0,80}(?:add\s+a\s+card|Google\s+Wallet)/i.test(raw);

  const hasActiveSubscription = /(?:管理订阅|Manage\s+subscriptions)/i.test(raw)
    && /(?:续订日期|Renews|Next\s+billing|自动续订|Expires)/i.test(raw);

  return {
    signedIn: true,
    hasSavedPaymentMethods,
    hasSetupPrompt,
    hasActiveSubscription,
    paymentProfileStatus: hasSavedPaymentMethods ? "has_profile" : "unknown",
  };
}

/**
 * 纯函数：结合 payments.google.com 主探测、reauthprompt 稳定态与 myaccount 二次核验，输出最终付款资料结论。
 */
function resolvePaymentProfileDecision({ primary, reauthPrompted = false, myAccount = null } = {}) {
  const base = primary || { signedIn: true, paymentProfileStatus: "unknown" };
  if (base.signedIn === false) {
    return { signedIn: false, paymentProfileStatus: "unknown", reason: "not_signed_in" };
  }
  if (base.paymentProfileStatus === "has_profile") {
    return { signedIn: true, paymentProfileStatus: "has_profile", reason: "settings_page" };
  }
  if (base.paymentProfileStatus === "no_profile") {
    return { signedIn: true, paymentProfileStatus: "no_profile", reason: "signup_redirect" };
  }
  if (reauthPrompted) {
    if (myAccount) {
      if (myAccount.signedIn === false) {
        return { signedIn: false, paymentProfileStatus: "unknown", reason: "not_signed_in" };
      }
      if (myAccount.hasSavedPaymentMethods || myAccount.hasActiveSubscription) {
        return { signedIn: true, paymentProfileStatus: "has_profile", reason: "reauth_myaccount_verified" };
      }
      if (!myAccount.hasSetupPrompt) {
        return { signedIn: true, paymentProfileStatus: "has_profile", reason: "reauth_profile_protected" };
      }
      return { signedIn: true, paymentProfileStatus: "unknown", reason: "reauth_ambiguous" };
    }
    return { signedIn: true, paymentProfileStatus: "unknown", reason: "reauth_unverified" };
  }
  return { signedIn: true, paymentProfileStatus: "unknown", reason: "timeout" };
}

const REAUTH_REJECTED_URL_RE = /accounts\.google\.com\/(?:v3\/)?signin\/rejected/i;
const REAUTH_REJECTED_TEXT_RE = /我们无法验证您的身份|We\s+couldn(?:'|’)t\s+verify\s+it(?:'|’)s\s+you/i;
const REAUTH_MANUAL_URL_RE = /challenge\/(recaptcha|ipp|dp|bc|iap|az|ootp|sk|pwd_reset)|captcha|turnstile|arkoselabs/i;
const REAUTH_MANUAL_TEXT_RE = /captcha|图形验证|人机验证|verify you are human|输入图中|接收验证码的手机|发送短信|passkey|通行密钥/i;
const REAUTH_VERIFY_BTN_RE = /^(验证是您本人|Verify\s+it(?:'|’)s\s+you|Verify)$/i;
const CLOSE_PROFILE_BTN_RE = /^(关闭支付资料|关闭付款资料|Close\s+payments\s+profile)$/i;

/**
 * 纯函数：驱动 Google 付款中心重新验证（reauthprompt -> TOTP/密码 -> settings/signup）的下一步动作。
 */
function detectPaymentsReauthStep(state, credentials = {}, doneSteps = new Set()) {
  const href = String(state?.href || "");
  const text = String(state?.text || "");
  const ready = String(state?.ready || "") === "complete" || state?.ready === true;
  const buttons = Array.isArray(state?.buttons) ? state.buttons : [];
  const inputs = Array.isArray(state?.inputs) ? state.inputs : [];

  if (/payments\.google\.com\/.*\/signup\b/i.test(href)) {
    return { action: "done_no_profile", reason: "已重定向至付款中心注册页（无付款资料）。" };
  }
  if (/payments\.google\.com\/.*\/settings\b/i.test(href) && !/reauthprompt/i.test(href)) {
    if (ready && text.length > 60) {
      return { action: "done_settings", reason: "已进入 Google 付款中心设置页。" };
    }
    return { action: "wait" };
  }
  if (REAUTH_REJECTED_URL_RE.test(href) || (/accounts\.google\.com/i.test(href) && REAUTH_REJECTED_TEXT_RE.test(text))) {
    return { action: "rejected", reason: "Google 拒绝了本次身份验证（无法验证当前环境/设备），已停止重试。" };
  }
  if (REAUTH_MANUAL_URL_RE.test(href) || (/accounts\.google\.com/i.test(href) && REAUTH_MANUAL_TEXT_RE.test(text))) {
    return { action: "manual_required", reason: "需要人机/手机等额外人工验证，已安全暂停。" };
  }

  if (isPaymentReauthPrompt(href, text) && ready && !doneSteps.has("click_verify")) {
    const btn = buttons.find((b) => REAUTH_VERIFY_BTN_RE.test(String(b?.text || "").trim()));
    if (btn) {
      return { action: "click_verify", step: "click_verify", button: btn };
    }
  }

  if (/accounts\.google\.com/i.test(href) && ready) {
    const totpInput = inputs.find((i) =>
      /challenge\/totp/i.test(href)
      || /totp|pin|otp/i.test(`${i?.id || ""} ${i?.name || ""} ${i?.aria || ""}`),
    );
    if ((/challenge\/totp/i.test(href) || totpInput) && totpInput && !doneSteps.has("totp")) {
      if (!String(credentials?.totpSecret || "").trim()) {
        return { action: "missing_cred", step: "totp", reason: "页面需要 2FA 动态验证码，但该账号尚未保存 2FA 密钥。" };
      }
      return { action: "fill_totp", step: "totp", input: totpInput };
    }

    const pwdInput = inputs.find((i) => String(i?.type || "").toLowerCase() === "password");
    if (pwdInput && !doneSteps.has("password")) {
      if (!String(credentials?.password || "")) {
        return { action: "missing_cred", step: "password", reason: "页面需要登录密码，但该账号尚未保存密码。" };
      }
      return { action: "fill_password", step: "password", input: pwdInput };
    }
  }

  return { action: "wait" };
}

/**
 * 纯函数：从付款设置页顶层文本、embedded_settings 同源 iframe 与 myaccount 页面提取结构化付款资料详情。
 */
function parsePaymentProfileDetails({ topText = "", iframeTexts = [], myAccountText = "", myAccountHrefs = [] } = {}) {
  const iframeJoined = (Array.isArray(iframeTexts) ? iframeTexts.map((x) => String(x || "")) : [])
    .join("\n")
    .replace(/\r/g, "");
  const topNorm = String(topText || "").replace(/\r/g, "");
  const norm = iframeJoined ? `${iframeJoined}\n${topNorm}` : topNorm;

  const extractFrom = (re, primary = iframeJoined, fallback = norm) => {
    const m1 = primary ? primary.match(re) : null;
    if (m1) return m1;
    return fallback ? fallback.match(re) : null;
  };

  let profileId = "";
  const mId = extractFrom(/(?:支付资料\s*ID|付款资料\s*ID|Payments\s+profile\s+ID)\s*[：:\n\r\t ]*([\d-]{8,24})/i)
    || extractFrom(/ID[：:]\s*(\d{4}-\d{4}-\d{4})/i)
    || extractFrom(/\b(\d{4}-\d{4}-\d{4})\b/);
  if (mId) profileId = mId[1].trim();

  let country = "";
  const mCountry = extractFrom(/(?:国家\/地区|Country\/Region)\s*[：:\n\r\t ]*([^\n\r]{2,48}?)(?=\s*(?:账号类型|Account\s+type|美国免税|姓名|Name|地址|Address|\n|$))/i);
  if (mCountry) country = mCountry[1].replace(/\s+/g, " ").trim();

  let accountType = "";
  const mType = extractFrom(/(?:账号类型|Account\s+type)\s*[：:\n\r\t ]*(个人|企业|公司|组织|Individual|Business|Organization)/i);
  if (mType) accountType = mType[1].trim();

  let name = "";
  const mName = extractFrom(/(?:姓名|Name)\s*[：:\n\r\t ]*([^\n\r]{1,60}?)(?=\s*(?:地址|Address|电话号码|Phone|\n|$))/i);
  if (mName) name = mName[1].replace(/\s+/g, " ").trim();

  let address = "";
  const mAddr = extractFrom(/(?:地址|Address)\s*[：:\n\r\t ]*([^\n\r]{2,120}?)(?=\s*(?:电话号码|Phone|首选的单据语言|Document\s+language|\n|$))/i);
  if (mAddr) {
    const candidate = mAddr[1].replace(/\s+/g, " ").trim();
    if (!/^(设置|Settings|活动|Activity|支付方式|Payment\s+methods)$/i.test(candidate)) {
      address = candidate;
    }
  }

  const maRaw = String(myAccountText || "").replace(/\s+/g, " ");
  const paymentMethods = [];
  const cardRe = /((?:Bybit\s+)?(?:Mastercard|Visa|American\s+Express|Amex|Discover|JCB|UnionPay|PayPal|Debit|Credit)(?:\s+[A-Za-z0-9]+)?\s*[•*]{4}\s*\d{4})/gi;
  let cm;
  while ((cm = cardRe.exec(maRaw)) !== null) {
    const val = cm[1].replace(/\s+/g, " ").trim();
    if (val && !paymentMethods.includes(val)) paymentMethods.push(val);
  }
  if (paymentMethods.length === 0) {
    const fallbackCardRe = /([•]{4}\s*\d{4})/g;
    while ((cm = fallbackCardRe.exec(maRaw)) !== null) {
      const val = cm[1].replace(/\s+/g, " ").trim();
      if (val && !paymentMethods.includes(val)) paymentMethods.push(val);
    }
  }

  const subscriptions = [];
  const subRe = /((?:YouTube\s+Premium|Google\s+One|Google\s+AI\s+(?:Ultra|Pro)|Google\s+Play\s+Pass)[^。]{0,40}?(?:续订日期[：:]\s*[\d年月日/\-]+|Renews[^,。]{0,24})?)(?=\s+(?:管理订阅|Manage\s+subscriptions|订阅|搜索|交易次数|卡券|更多|$))/gi;
  let sm;
  while ((sm = subRe.exec(maRaw)) !== null) {
    const val = sm[1].replace(/\s+/g, " ").trim();
    if (val && !subscriptions.includes(val)) subscriptions.push(val);
  }

  const maParsed = parseMyAccountPaymentsPage(
    myAccountText ? MYACCOUNT_PAYMENTS_URL : "",
    myAccountText,
    myAccountHrefs,
  );

  return {
    profileId,
    country,
    accountType,
    name,
    address,
    paymentMethods,
    subscriptions,
    hasSavedPaymentMethods: paymentMethods.length > 0 || maParsed.hasSavedPaymentMethods,
    hasActiveSubscription: subscriptions.length > 0 || maParsed.hasActiveSubscription,
  };
}

/**
 * 纯函数：解析 payments.google.com/payments/u/0/wipeout 关闭付款资料弹窗的状态。
 */
function parseWipeoutDialogState(text, controls = []) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  const ctrls = Array.isArray(controls) ? controls : [];

  const hasCloseSubmitBtn = ctrls.some((c) => c?.vis !== false && !c?.disabled && CLOSE_PROFILE_BTN_RE.test(String(c?.text || "").trim()));
  const hasContinueBtn = ctrls.some((c) => c?.vis !== false && !c?.disabled && /^(继续|Continue)$/i.test(String(c?.text || "").trim()));
  const hasListbox = ctrls.some((c) => c?.vis !== false && (String(c?.role || "").toLowerCase() === "listbox" || String(c?.tag || "").toUpperCase() === "SELECT"));

  const blockedRe = /(无法关闭您的?支付资料|无法关闭您的?付款资料|不能关闭此支付资料|必须先取消.*订阅|存在.*未结余额|您有.*未结余额|can(?:not|'t)\s+close\s+(?:this|your)\s+payments\s+profile|resolve\s+the\s+following\s+issues|must\s+cancel.*subscription|outstanding\s+balance)/i;
  if (blockedRe.test(raw) && !hasListbox && !hasCloseSubmitBtn && !hasContinueBtn) {
    return { status: "blocked", reason: raw.slice(0, 260) };
  }
  if (hasListbox || hasCloseSubmitBtn || hasContinueBtn || /要关闭此支付资料|您为何要关闭|Why\s+are\s+you\s+closing/i.test(raw)) {
    return { status: "ready", hasListbox, hasCloseSubmitBtn, hasContinueBtn, reason: "" };
  }
  return { status: "loading", reason: "" };
}

/**
 * 纯函数：基于 Chrome/ShardX 隔离 Profile 的按时间正序访问历史，离线识别三类验证卡点：
 * - 「人脸」：账号仍待验证，且历史出现短信校验完成（/challenge/iap/verify）后紧接二次升阶（/uplevelingstep/selection 或 spinner）
 * - 「无法降级」：账号仍待验证，且历史出现二维码降级回弹闭环（qrcode -> selection?idv_xdevice -> qrcode）或多次落入 qrcode 且从未到达短信校验页
 * - 「缺生日」：历史曾被重定向至 myaccount.google.com/interstitials/birthday
 */
function analyzeVerificationHistory(visits, options = {}) {
  const list = Array.isArray(visits) ? visits : [];
  const agState = String(options.antigravityState || "needs_verification");
  const isAlreadyOk = agState === "available";

  let seenBirthdayInterstitial = false;
  let seenSmsVerify = false;
  let passedSmsToSelection = false;
  let seenQr = false;
  let seenXdeviceAfterQr = false;
  let qrBounceLoop = false;
  let qrEntries = 0;
  let prevWasQr = false;

  for (const item of list) {
    const rawUrl = String(item?.url || "");
    if (!rawUrl) continue;
    let pathname = "";
    let hasXdevice = false;
    let host = "";
    try {
      const u = new URL(rawUrl);
      host = u.hostname.toLowerCase();
      pathname = u.pathname.toLowerCase();
      hasXdevice = u.searchParams.has("idv_xdevice");
    } catch {
      continue;
    }

    if (host === "myaccount.google.com" && pathname.includes("/interstitials/birthday")) {
      seenBirthdayInterstitial = true;
    }

    if (host !== "accounts.google.com") continue;

    if (pathname.includes("/challenge/iap/verify")) {
      seenSmsVerify = true;
      prevWasQr = false;
      continue;
    }

    if (seenSmsVerify && (pathname.includes("/uplevelingstep/selection") || pathname.includes("/uplevelingstep/spinner"))) {
      passedSmsToSelection = true;
    }

    if (pathname.includes("/challenge/iap/qrcode")) {
      if (seenXdeviceAfterQr) {
        qrBounceLoop = true;
      }
      if (!prevWasQr) {
        qrEntries += 1;
      }
      seenQr = true;
      prevWasQr = true;
      continue;
    }

    if (seenQr && pathname.includes("/uplevelingstep/selection") && hasXdevice) {
      seenXdeviceAfterQr = true;
      prevWasQr = false;
      continue;
    }

    if (pathname.includes("/uplevelingstep/selection") || pathname.includes("/signin/continue") || pathname.includes("/servicelogin")) {
      prevWasQr = false;
    }
  }

  const faceRequired = !isAlreadyOk && passedSmsToSelection;
  const noDowngrade = !isAlreadyOk && !faceRequired && (qrBounceLoop || (!seenSmsVerify && qrEntries >= 2));
  const needsBirthday = !isAlreadyOk && seenBirthdayInterstitial;

  const tagsToAdd = [];
  if (noDowngrade) tagsToAdd.push("无法降级");
  if (faceRequired) tagsToAdd.push("人脸");
  if (needsBirthday) tagsToAdd.push("缺生日");

  return {
    tagsToAdd,
    signals: {
      noDowngrade,
      faceRequired,
      needsBirthday,
      qrBounceLoop,
      qrEntries,
      seenSmsVerify,
      passedSmsToSelection,
    },
  };
}

/**
 * 离线读取单个账号 Profile 的 History 数据库（拷贝副本只读，绝不锁浏览器、零网络请求），返回卡点识别结果。
 */
function scanProfileVerifyBlockers(profileDir, options = {}) {
  const histPath = path.join(String(profileDir || ""), "Default", "History");
  if (!profileDir || !fs.existsSync(histPath)) {
    return {
      foundHistory: false,
      tagsToAdd: [],
      signals: {
        noDowngrade: false,
        faceRequired: false,
        needsBirthday: false,
        qrBounceLoop: false,
        qrEntries: 0,
        seenSmsVerify: false,
        passedSmsToSelection: false,
      },
    };
  }
  const tmpPath = path.join(os.tmpdir(), `caw-hist-scan-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.db`);
  let db = null;
  try {
    fs.copyFileSync(histPath, tmpPath);
    db = new DatabaseSync(tmpPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT u.url, u.title
      FROM visits v
      JOIN urls u ON v.url = u.id
      ORDER BY v.visit_time DESC
      LIMIT 160
    `).all().reverse();
    return {
      foundHistory: true,
      ...analyzeVerificationHistory(rows, options),
    };
  } catch {
    return {
      foundHistory: false,
      tagsToAdd: [],
      signals: {
        noDowngrade: false,
        faceRequired: false,
        needsBirthday: false,
        qrBounceLoop: false,
        qrEntries: 0,
        seenSmsVerify: false,
        passedSmsToSelection: false,
      },
    };
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

/**
 * 纯函数：解析 myaccount.google.com/family/details 页面内容，提取家庭组 ID、成员列表、空位数与共享订阅。
 */
function parseFamilyDetailsPage({ href = "", text = "", links = [] } = {}) {
  const url = String(href || "");
  const raw = String(text || "");
  if (/accounts\.google\.com/i.test(url)) {
    return {
      signedIn: false,
      hasFamilyGroup: false,
      familyGroupId: "",
      sharedPlan: "",
      storageSummary: "",
      remainingSlots: null,
      members: [],
    };
  }

  const linkList = Array.isArray(links) ? links : [];
  let familyGroupId = "";
  for (const item of linkList) {
    const h = String(item?.href || "");
    const calMatch = h.match(/cid=(family\d+)(?:@|%40)group\.calendar\.google\.com/i);
    if (calMatch) {
      familyGroupId = calMatch[1];
      break;
    }
  }

  const members = [];
  const seenGaia = new Set();
  for (const item of linkList) {
    const h = String(item?.href || "");
    const m = h.match(/family\/member\/g\/(\d+)/i);
    if (!m) continue;
    const gaiaId = m[1];
    if (seenGaia.has(gaiaId)) continue;
    seenGaia.add(gaiaId);
    const label = String(item?.text || "").replace(/\s+/g, " ").trim();
    const isManager = /家人群组管理员|家庭群組管理員|Family manager|ファミリー管理者/i.test(label);
    const name = label
      .replace(/(?:家人群组管理员|家庭群組管理員|Family manager|ファミリー管理者|成员|成員|Member|メンバー|家长|家長|Parent)$/i, "")
      .trim();
    members.push({
      gaiaId,
      name: name || label || gaiaId,
      role: isManager ? "manager" : "member",
      href: h.startsWith("http") ? h : `https://myaccount.google.com/${h.replace(/^\/+/, "")}`,
      email: "",
    });
  }

  // 若未从日历链接拿到 family<id>，以管理员 Gaia ID 作为稳定家庭组 ID
  if (!familyGroupId && members.length > 0) {
    const mgr = members.find((m) => m.role === "manager") || members[0];
    familyGroupId = `fg-${mgr.gaiaId}`;
  }

  let remainingSlots = null;
  const remZh = raw.match(/还剩\s*(\d+)\s*个名额|還剩\s*(\d+)\s*個名額/);
  const remEn = raw.match(/(\d+)\s+invitations?\s+left|(\d+)\s+spots?\s+left/i);
  const remJa = raw.match(/残り\s*(\d+)\s*件/);
  if (remZh) remainingSlots = Number(remZh[1] || remZh[2]);
  else if (remEn) remainingSlots = Number(remEn[1] || remEn[2]);
  else if (remJa) remainingSlots = Number(remJa[1]);

  let sharedPlan = "";
  const planMatch = raw.match(/(Google AI Ultra|Google AI Pro|Google One[^\r\n]{0,30})/i);
  if (planMatch) sharedPlan = planMatch[1].trim();

  let storageSummary = "";
  const storeZh = raw.match(/已使用\s*[\d.]+\s*[KMGT]?B[，,]\s*共\s*[\d.]+\s*[KMGT]?B/i);
  const storeEn = raw.match(/[\d.]+\s*[KMGT]?B\s+of\s+[\d.]+\s*[KMGT]?B\s+used/i);
  if (storeZh) storageSummary = storeZh[0].trim();
  else if (storeEn) storageSummary = storeEn[0].trim();

  const noFamilyRe = /创建家人群组|建立家庭群組|Create a family group|ファミリー グループを作成|开始使用/i;
  const hasFamilyGroup = members.length > 0 || (Boolean(familyGroupId) && !noFamilyRe.test(raw));

  return {
    signedIn: true,
    hasFamilyGroup,
    familyGroupId,
    sharedPlan,
    storageSummary,
    remainingSlots,
    members,
  };
}

/**
 * 纯函数：解析 myaccount.google.com/family/member/g/<gaiaId> 成员详情页中的邮箱。
 */
function parseFamilyMemberPage(text) {
  const raw = String(text || "");
  const found = (raw.match(EMAIL_RE) || [])
    .map((e) => e.toLowerCase())
    .filter((e) => !e.endsWith("group.calendar.google.com"));
  return { email: found[0] || "" };
}

function resolveProbeBinary({ browser, account, chromePath = "", shardxBinaryPath = "" }) {
  const engine = account?.browserEngine === "shardx" ? "shardx" : "chrome";
  if (engine === "shardx") {
    const exe = String(shardxBinaryPath || "").trim();
    if (!exe || !fs.existsSync(exe)) {
      throw new Error("未检测到 ShardX C++ 指纹内核 158，无法后台探测该账号。");
    }
    return { engine, exe };
  }
  const chrome = browser.findChrome(chromePath);
  if (!chrome) throw new Error("未检测到 Google Chrome，无法后台探测该账号。");
  return { engine: "chrome", exe: chrome };
}

async function cdpSend(wsUrl, method, params = {}, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`后台探测超时（${method}）`));
    }, timeoutMs);

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };

    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ""));
        if (msg.id === 1) {
          if (msg.error) done(new Error(msg.error.message || JSON.stringify(msg.error)));
          else done(null, msg.result);
        }
      } catch (err) {
        done(err);
      }
    });
    ws.addEventListener("error", () => done(new Error("无法连接后台探测通道。")));
  });
}

async function fetchJson(url, timeoutMs = 2000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

async function cdpClickAt(wsUrl, x, y) {
  await cdpSend(wsUrl, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 4000);
  await sleep(60);
  await cdpSend(wsUrl, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, 4000);
  await cdpSend(wsUrl, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, 4000);
}

async function cdpTypeAndEnter(wsUrl, x, y, value) {
  await cdpClickAt(wsUrl, x, y);
  await sleep(120);
  await cdpSend(wsUrl, "Input.insertText", { text: String(value || "") }, 4000);
  await sleep(140);
  await cdpSend(wsUrl, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, 4000);
  await cdpSend(wsUrl, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, 4000);
}

async function readReauthPageSnapshot(wsUrl) {
  const res = await cdpSend(wsUrl, "Runtime.evaluate", {
    expression: `(() => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
      };
      const buttons = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"]'))
        .filter(vis)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            text: (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 80),
            cx: Math.round(r.left + r.width / 2),
            cy: Math.round(r.top + r.height / 2),
          };
        });
      const inputs = Array.from(document.querySelectorAll("input"))
        .filter(vis)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            type: el.type || "",
            name: el.name || "",
            id: el.id || "",
            aria: el.getAttribute("aria-label") || "",
            cx: Math.round(r.left + r.width / 2),
            cy: Math.round(r.top + r.height / 2),
          };
        });
      return JSON.stringify({
        ready: document.readyState,
        href: location.href,
        title: document.title,
        text: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 1200),
        buttons: buttons.slice(0, 25),
        inputs,
      });
    })()`,
    returnByValue: true,
  }, 5000);
  return JSON.parse(res?.result?.value || "{}");
}

/**
 * 通过 CDP 自动完成 Google 付款中心的「验证是您本人」重新验证流程（点按钮 -> 自动填 2FA TOTP / 密码）。
 * 遇到 signin/rejected、缺凭据或人机验证立即安全退出，绝不循环重试。
 */
async function completePaymentsReauth(pageWs, credentials = {}, options = {}) {
  const maxSteps = Number(options.maxSteps) > 0 ? Number(options.maxSteps) : 28;
  const doneSteps = new Set();

  for (let step = 0; step < maxSteps; step++) {
    await sleep(650);
    let snap = null;
    try {
      snap = await readReauthPageSnapshot(pageWs);
    } catch {
      continue;
    }

    const decision = detectPaymentsReauthStep(snap, credentials, doneSteps);
    if (decision.action === "done_settings") {
      return { ok: true, status: "settings_reached", href: snap.href, text: snap.text };
    }
    if (decision.action === "done_no_profile") {
      return { ok: true, status: "no_profile", href: snap.href, text: snap.text };
    }
    if (decision.action === "rejected" || decision.action === "manual_required" || decision.action === "missing_cred") {
      return { ok: false, status: decision.action, reason: decision.reason, href: snap.href };
    }

    if (decision.action === "click_verify" && decision.button) {
      doneSteps.add(decision.step);
      await cdpClickAt(pageWs, decision.button.cx, decision.button.cy);
      await sleep(800);
      continue;
    }

    if (decision.action === "fill_totp" && decision.input) {
      let totp = secretsMod.generateTotp(credentials.totpSecret);
      if (totp.remaining <= 2) {
        await sleep((totp.remaining + 1) * 1000);
        totp = secretsMod.generateTotp(credentials.totpSecret);
      }
      doneSteps.add(decision.step);
      await cdpTypeAndEnter(pageWs, decision.input.cx, decision.input.cy, totp.code);
      await sleep(1000);
      continue;
    }

    if (decision.action === "fill_password" && decision.input) {
      doneSteps.add(decision.step);
      await cdpTypeAndEnter(pageWs, decision.input.cx, decision.input.cy, credentials.password);
      await sleep(1000);
      continue;
    }
  }

  return { ok: false, status: "timeout", reason: "付款中心重新验证等待超时，请打开窗口手动检查。" };
}

async function launchOffscreenProbeSession({ browser, profileDir, account, bridgeProxyUrl = "", chromePath = "", shardxBinaryPath = "", extraArgs = [], startUrl = TERMS_URL, windowHeight = 900 }) {
  const { engine, exe } = resolveProbeBinary({ browser, account, chromePath, shardxBinaryPath });
  if (!fs.existsSync(profileDir)) {
    throw new Error("该账号尚未登录过独立浏览器，请先打开或授权登录一次后再操作。");
  }
  if (browser.isProfileRunning(profileDir)) {
    throw new Error("该账号的浏览器窗口正在运行，请先点「关闭」后再执行后台操作。");
  }

  const port = await allocateFreePort();
  const fpCandidates = engine === "shardx"
    ? [path.join(profileDir, "fingerprint.json"), path.join(profileDir, "shardx-fingerprint.json")]
    : [];
  const fpFile = fpCandidates.find((p) => fs.existsSync(p)) || "";
  const args = [
    ...(engine === "shardx"
      ? [
          ...(fpFile ? [`--fingerprint-profile=${fpFile}`] : []),
          "--window-position=-2400,-2400",
          `--window-size=1280,${windowHeight}`,
          "--disable-features=CalculateNativeWinOcclusion",
        ]
      : ["--headless=new", "--disable-gpu", `--window-size=1280,${windowHeight}`]),
    `--user-data-dir=${profileDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    ...(engine === "chrome" ? ["--disable-default-apps"] : []),
    `--remote-debugging-port=${port}`,
  ];
  const mode = account?.networkMode || "system";
  if (mode === "direct") {
    args.push("--no-proxy-server");
  } else if (mode === "proxy" && bridgeProxyUrl) {
    args.push(`--proxy-server=${bridgeProxyUrl}`);
    args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
  }
  if (Array.isArray(extraArgs)) {
    for (const flag of extraArgs) {
      if (typeof flag === "string" && flag.trim()) args.push(flag.trim());
    }
  }
  args.push(startUrl);

  const child = spawn(exe, args, {
    stdio: "ignore",
    windowsHide: engine !== "shardx",
  });

  let browserWs = "";
  try {
    const deadline = Date.now() + 16000;
    while (Date.now() < deadline) {
      try {
        const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
        if (ver?.webSocketDebuggerUrl) {
          browserWs = ver.webSocketDebuggerUrl;
          break;
        }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!browserWs) throw new Error("后台浏览器启动超时。");

    let pageWs = "";
    let initialPageUrl = "";
    const hostHint = (() => {
      try { return new URL(startUrl).hostname; } catch { return ""; }
    })();
    for (let i = 0; i < 20; i++) {
      try {
        const list = await fetchJson(`http://127.0.0.1:${port}/json`, 1500);
        const page = (hostHint ? list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && String(t.url || "").includes(hostHint)) : null)
          || list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) {
          pageWs = page.webSocketDebuggerUrl;
          initialPageUrl = String(page.url || "");
          break;
        }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!pageWs) throw new Error("未获取到后台探测标签页。");

    if (hostHint && !initialPageUrl.includes(hostHint)) {
      try { await cdpSend(pageWs, "Page.navigate", { url: startUrl }, 5000); } catch { /* ignore */ }
    }

    return {
      port,
      engine,
      child,
      browserWs,
      pageWs,
      async close() {
        if (browserWs) {
          try { await cdpSend(browserWs, "Browser.close", {}, 2000); } catch { /* ignore */ }
        }
        await sleep(300);
        try { if (!child.killed) child.kill(); } catch { /* ignore */ }
      },
    };
  } catch (err) {
    if (browserWs) {
      try { await cdpSend(browserWs, "Browser.close", {}, 2000); } catch { /* ignore */ }
    }
    await sleep(200);
    try { if (!child.killed) child.kill(); } catch { /* ignore */ }
    throw err;
  }
}

async function readSettingsAndIframes(pageWs) {
  const res = await cdpSend(pageWs, "Runtime.evaluate", {
    expression: `(() => {
      const topText = document.body ? document.body.innerText : "";
      const iframeTexts = [];
      for (const f of Array.from(document.querySelectorAll("iframe"))) {
        if (!/embedded_settings/i.test(f.src || "")) continue;
        try {
          if (f.contentDocument && f.contentDocument.body) {
            iframeTexts.push(f.contentDocument.body.innerText || "");
          }
        } catch {}
      }
      return JSON.stringify({
        ready: document.readyState === "complete",
        href: location.href,
        topText,
        iframeTexts,
      });
    })()`,
    returnByValue: true,
  }, 5000);
  return JSON.parse(res?.result?.value || "{}");
}

async function readMyAccountPaymentsSummary(pageWs) {
  await cdpSend(pageWs, "Page.navigate", { url: MYACCOUNT_PAYMENTS_URL });
  let last = { href: "", txt: "", hrefs: [] };
  for (let j = 0; j < 18; j++) {
    await sleep(350);
    try {
      const res = await cdpSend(pageWs, "Runtime.evaluate", {
        expression: `(() => JSON.stringify({
          ready: document.readyState === "complete",
          href: location.href,
          txt: document.body ? document.body.innerText : "",
          hrefs: Array.from(document.querySelectorAll("a[href]")).map((a) => a.href || "")
        }))()`,
        returnByValue: true,
      }, 4000);
      const mp = JSON.parse(res?.result?.value || "{}");
      if (!mp || !mp.href) continue;
      last = mp;
      if (/accounts\.google\.com/i.test(mp.href)) break;
      if (/myaccount\.google\.com\/payments-and-subscriptions/i.test(mp.href) && (mp.ready || j >= 10)) {
        const parsed = parseMyAccountPaymentsPage(mp.href, mp.txt, mp.hrefs);
        if (parsed.hasSavedPaymentMethods || parsed.hasSetupPrompt || (mp.ready && j >= 5)) break;
      }
    } catch {
      continue;
    }
  }
  return last;
}

async function probeAccountProfile({ browser, profileDir, account, bridgeProxyUrl = "", chromePath = "", shardxBinaryPath = "", extraArgs = [], credentials = null }) {
  const { engine, exe } = resolveProbeBinary({ browser, account, chromePath, shardxBinaryPath });
  if (!fs.existsSync(profileDir)) {
    throw new Error("该账号尚未登录过独立浏览器，请先打开或授权登录一次后再读取关联地区。");
  }
  if (browser.isProfileRunning(profileDir)) {
    throw new Error("该账号的浏览器窗口正在运行，请先点「关闭」后再后台探测关联地区与年龄状态。");
  }

  const port = await allocateFreePort();
  const fpCandidates = engine === "shardx"
    ? [path.join(profileDir, "fingerprint.json"), path.join(profileDir, "shardx-fingerprint.json")]
    : [];
  const fpFile = fpCandidates.find((p) => fs.existsSync(p)) || "";
  const args = [
    ...(engine === "shardx"
      ? [
          ...(fpFile ? [`--fingerprint-profile=${fpFile}`] : []),
          "--window-position=-2400,-2400",
          "--window-size=1280,860",
          "--disable-features=CalculateNativeWinOcclusion",
        ]
      : ["--headless=new", "--disable-gpu"]),
    `--user-data-dir=${profileDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    ...(engine === "chrome" ? ["--disable-default-apps"] : []),
    `--remote-debugging-port=${port}`,
  ];
  const mode = account?.networkMode || "system";
  if (mode === "direct") {
    args.push("--no-proxy-server");
  } else if (mode === "proxy" && bridgeProxyUrl) {
    args.push(`--proxy-server=${bridgeProxyUrl}`);
    args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
  }
  if (Array.isArray(extraArgs)) {
    for (const flag of extraArgs) {
      if (typeof flag === "string" && flag.trim()) args.push(flag.trim());
    }
  }
  args.push(TERMS_URL);

  const child = spawn(exe, args, {
    stdio: "ignore",
    windowsHide: engine !== "shardx",
  });

  let browserWs = "";
  try {
    let ver = null;
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      try {
        ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
        if (ver?.webSocketDebuggerUrl) {
          browserWs = ver.webSocketDebuggerUrl;
          break;
        }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!browserWs) throw new Error("后台 Chrome 启动超时。");

    let pageWs = "";
    let initialPageUrl = "";
    for (let i = 0; i < 20; i++) {
      try {
        const list = await fetchJson(`http://127.0.0.1:${port}/json`, 1500);
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && /policies\.google\.com/i.test(String(t.url || "")))
          || list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) {
          pageWs = page.webSocketDebuggerUrl;
          initialPageUrl = String(page.url || "");
          break;
        }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!pageWs) throw new Error("未获取到探测标签页。");

    if (!/policies\.google\.com/i.test(initialPageUrl)) {
      try { await cdpSend(pageWs, "Page.navigate", { url: TERMS_URL }, 5000); } catch { /* ignore */ }
    }

    // 1. 等待 policies.google.com/terms 渲染并解析关联地区 + 条款生效日
    let termsData = { signedIn: false, country: "", effectiveDate: "" };
    for (let i = 0; i < 28; i++) {
      await sleep(300);
      let parsed = null;
      try {
        const res = await cdpSend(pageWs, "Runtime.evaluate", {
          expression: `(() => {
            const txt = document.body ? document.body.innerText : "";
            const hasSignInBtn = Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'));
            return JSON.stringify({ ready: document.readyState === "complete", href: location.href, txt, hasSignInBtn });
          })()`,
          returnByValue: true,
        }, 4000);
        parsed = JSON.parse(res?.result?.value || "{}");
      } catch {
        continue;
      }
      const onTerms = Boolean(parsed.href && /policies\.google\.com/i.test(parsed.href));
      if (!onTerms) {
        if (i === 4) {
          try { await cdpSend(pageWs, "Page.navigate", { url: TERMS_URL }, 5000); } catch { /* ignore */ }
        }
        continue;
      }
      if (parsed.txt && (parsed.txt.includes("国家/地区版本") || parsed.txt.includes("Country version"))) {
        termsData = parseTermsPage(parsed.txt, parsed.hasSignInBtn);
        break;
      }
      if (parsed.ready && parsed.txt && parsed.txt.length > 80 && i >= 12) {
        termsData = parseTermsPage(parsed.txt, parsed.hasSignInBtn);
        break;
      }
    }

    // 2. 若已登录，顺手探测年龄验证状态
    let ageData = { signedIn: termsData.signedIn, ageStatus: "unknown", methods: [] };
    if (termsData.signedIn) {
      await cdpSend(pageWs, "Page.navigate", { url: AGE_VERIFY_URL });
      for (let i = 0; i < 16; i++) {
        await sleep(320);
        const res = await cdpSend(pageWs, "Runtime.evaluate", {
          expression: `(() => JSON.stringify({
            ready: document.readyState === "complete",
            href: location.href,
            txt: document.body ? document.body.innerText : ""
          }))()`,
          returnByValue: true,
        });
        const p = JSON.parse(res?.result?.value || "{}");
        if (p.href && p.href !== TERMS_URL && (p.ready || i >= 8)) {
          ageData = parseAgeVerificationPage(p.href, p.txt);
          if (ageData.ageStatus !== "unknown" || i >= 10) break;
        }
      }
    }

    // 3. 若已登录，顺手探测付款资料状态（已有付款资料 / 无付款资料）
    //    若 payments.google.com 触发敏感信息重验拦截（/gp/w/home/reauthprompt），
    //    等待稳定后再跳免重验的 myaccount.google.com/payments-and-subscriptions 交叉实锤。
    let paymentData = { signedIn: termsData.signedIn, paymentProfileStatus: "unknown", reason: "skipped" };
    if (termsData.signedIn) {
      try {
        await cdpSend(pageWs, "Page.navigate", { url: PAYMENTS_SETTINGS_URL });
        let primary = { signedIn: true, paymentProfileStatus: "unknown" };
        let reauthHits = 0;
        let reauthStable = false;

        for (let i = 0; i < 25; i++) {
          await sleep(400);
          let p = null;
          try {
            const res = await cdpSend(pageWs, "Runtime.evaluate", {
              expression: `(() => JSON.stringify({
                ready: document.readyState === "complete",
                href: location.href,
                txt: document.body ? document.body.innerText : ""
              }))()`,
              returnByValue: true,
            }, 4000);
            p = JSON.parse(res?.result?.value || "{}");
          } catch {
            // 页面从 /home/settings 跳转到 /home/signup 或 /home/reauthprompt 期间执行上下文会短暂销毁，继续轮询等待落地
            continue;
          }
          if (!p || !p.href || !/payments\.google\.com|accounts\.google\.com/i.test(p.href)) continue;

          if (isPaymentReauthPrompt(p.href, p.txt)) {
            reauthHits += 1;
            // 连续稳定命中 >= 4 轮（约 1.6s）且文档就绪，排除刚删资料瞬间经 reauthprompt 跳转 /signup 的短暂抖动
            if (p.ready && reauthHits >= 4) {
              reauthStable = true;
              break;
            }
            continue;
          }

          reauthHits = 0;
          if (p.ready || i >= 12) {
            primary = parsePaymentProfilePage(p.href, p.txt);
            if (!primary.signedIn || primary.paymentProfileStatus !== "unknown" || i >= 20) break;
          }
        }

        let myAccount = null;
        if (reauthStable && primary.paymentProfileStatus === "unknown" && primary.signedIn !== false) {
          try {
            await cdpSend(pageWs, "Page.navigate", { url: MYACCOUNT_PAYMENTS_URL });
            for (let j = 0; j < 18; j++) {
              await sleep(350);
              let mp = null;
              try {
                const res = await cdpSend(pageWs, "Runtime.evaluate", {
                  expression: `(() => JSON.stringify({
                    ready: document.readyState === "complete",
                    href: location.href,
                    txt: document.body ? document.body.innerText : "",
                    hrefs: Array.from(document.querySelectorAll("a[href]")).map((a) => a.href || "")
                  }))()`,
                  returnByValue: true,
                }, 4000);
                mp = JSON.parse(res?.result?.value || "{}");
              } catch {
                continue;
              }
              if (!mp || !mp.href) continue;
              if (/accounts\.google\.com/i.test(mp.href)) {
                myAccount = parseMyAccountPaymentsPage(mp.href, mp.txt, mp.hrefs);
                break;
              }
              if (/myaccount\.google\.com\/payments-and-subscriptions/i.test(mp.href) && (mp.ready || j >= 10)) {
                myAccount = parseMyAccountPaymentsPage(mp.href, mp.txt, mp.hrefs);
                if (myAccount.hasSavedPaymentMethods || myAccount.hasSetupPrompt || (mp.ready && j >= 5)) {
                  break;
                }
              }
            }
          } catch { /* non-fatal */ }
        }

        paymentData = resolvePaymentProfileDecision({
          primary,
          reauthPrompted: reauthStable,
          myAccount,
        });

        // 兜底：仅当 myaccount 交叉核验仍无法确认（reauth_ambiguous / reauth_unverified）
        // 且账号库内保存有 2FA 或密码时，才尝试自动过一次「验证是您本人」拿终审结果；遇 rejected 立即停手不重试。
        if (
          (paymentData.reason === "reauth_ambiguous" || paymentData.reason === "reauth_unverified")
          && credentials
          && (String(credentials.totpSecret || "").trim() || String(credentials.password || ""))
        ) {
          try {
            await cdpSend(pageWs, "Page.navigate", { url: PAYMENTS_SETTINGS_URL });
            const reauthRes = await completePaymentsReauth(pageWs, credentials, { maxSteps: 22 });
            if (reauthRes.ok && reauthRes.status === "settings_reached") {
              paymentData = { signedIn: true, paymentProfileStatus: "has_profile", reason: "reauth_verified_settings" };
            } else if (reauthRes.ok && reauthRes.status === "no_profile") {
              paymentData = { signedIn: true, paymentProfileStatus: "no_profile", reason: "reauth_verified_signup" };
            } else if (reauthRes.status === "rejected") {
              paymentData = { signedIn: true, paymentProfileStatus: "unknown", reason: "reauth_rejected" };
            }
          } catch { /* non-fatal */ }
        }
      } catch { /* non-fatal */ }
    }

    return {
      signedIn: termsData.signedIn,
      country: termsData.signedIn ? termsData.country : "",
      ipCountry: termsData.country,
      effectiveDate: termsData.effectiveDate,
      ageStatus: ageData.ageStatus,
      ageMethods: ageData.methods || [],
      paymentProfileStatus: paymentData.paymentProfileStatus,
      paymentProbeReason: paymentData.reason || "",
    };
  } finally {
    if (browserWs) {
      try { await cdpSend(browserWs, "Browser.close", {}, 2000); } catch { /* ignore */ }
    }
    await sleep(300);
    try { if (!child.killed) child.kill(); } catch { /* ignore */ }
  }
}

/**
 * 后台屏外只读探测 Google 家庭组成员列表及每个成员的精确邮箱（兼容 Chrome 158 与 ShardX 158）。
 */
async function probeFamilyGroup({ browser, profileDir, account, bridgeProxyUrl = "", chromePath = "", shardxBinaryPath = "" }) {
  const { engine, exe } = resolveProbeBinary({ browser, account, chromePath, shardxBinaryPath });
  if (!fs.existsSync(profileDir)) {
    throw new Error("该账号尚未登录过独立浏览器，请先打开或授权登录一次后再探测家庭组。");
  }
  if (browser.isProfileRunning(profileDir)) {
    throw new Error("该账号的浏览器窗口正在运行，请先点「关闭」后再后台探测家庭组。");
  }

  const port = await allocateFreePort();
  const fpCandidates = engine === "shardx"
    ? [path.join(profileDir, "fingerprint.json"), path.join(profileDir, "shardx-fingerprint.json")]
    : [];
  const fpFile = fpCandidates.find((p) => fs.existsSync(p)) || "";
  const args = [
    ...(fpFile ? [`--fingerprint-profile=${fpFile}`] : []),
    "--window-position=-2400,-2400",
    "--window-size=1280,860",
    "--disable-features=CalculateNativeWinOcclusion",
    `--user-data-dir=${profileDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    `--remote-debugging-port=${port}`,
  ];
  const mode = account?.networkMode || "system";
  if (mode === "direct") {
    args.push("--no-proxy-server");
  } else if (mode === "proxy" && bridgeProxyUrl) {
    args.push(`--proxy-server=${bridgeProxyUrl}`);
    args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
  }
  args.push(FAMILY_DETAILS_URL);

  const child = spawn(exe, args, {
    stdio: "ignore",
    windowsHide: false,
  });

  let browserWs = "";
  try {
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      try {
        const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
        if (ver?.webSocketDebuggerUrl) { browserWs = ver.webSocketDebuggerUrl; break; }
      } catch { /* retry */ }
      await sleep(220);
    }
    if (!browserWs) throw new Error("后台浏览器启动超时。");

    let pageWs = "";
    for (let i = 0; i < 20; i++) {
      try {
        const list = await fetchJson(`http://127.0.0.1:${port}/json`, 1500);
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) { pageWs = page.webSocketDebuggerUrl; break; }
      } catch { /* retry */ }
      await sleep(220);
    }
    if (!pageWs) throw new Error("未获取到探测标签页。");

    let details = null;
    for (let i = 0; i < 18; i++) {
      await sleep(550);
      const res = await cdpSend(pageWs, "Runtime.evaluate", {
        expression: `(() => ({
          ready: document.readyState,
          href: location.href,
          text: document.body ? document.body.innerText : "",
          links: Array.from(document.querySelectorAll("a[href]")).map((a) => ({
            href: a.getAttribute("href") || "",
            text: (a.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 140),
          })),
        }))()`,
        returnByValue: true,
      });
      const val = res?.result?.value;
      if (!val || !val.href || val.href === "about:blank") continue;
      if (/accounts\.google\.com/i.test(val.href)) {
        details = parseFamilyDetailsPage(val);
        break;
      }
      const parsed = parseFamilyDetailsPage(val);
      if (parsed.members.length > 0 || (val.ready === "complete" && i >= 7)) {
        details = parsed;
        break;
      }
    }
    if (!details) throw new Error("读取 Google 家庭组页面超时，请检查代理或稍后重试。");
    if (!details.signedIn) return details;

    // 顺次读取每个成员详情子页获取精确邮箱（最多 6 位，每次约 0.6–1.2 秒）
    for (const member of details.members.slice(0, 6)) {
      const subUrl = member.href.includes("?") ? `${member.href}&hl=zh-CN` : `${member.href}?hl=zh-CN`;
      try {
        await cdpSend(pageWs, "Page.navigate", { url: subUrl });
        for (let step = 0; step < 12; step++) {
          await sleep(420);
          const r2 = await cdpSend(pageWs, "Runtime.evaluate", {
            expression: `(() => ({
              ready: document.readyState,
              href: location.href,
              text: document.body ? document.body.innerText : "",
            }))()`,
            returnByValue: true,
          });
          const v2 = r2?.result?.value;
          if (!v2 || !String(v2.href || "").includes(member.gaiaId)) continue;
          const mParsed = parseFamilyMemberPage(v2.text);
          if (mParsed.email) {
            member.email = mParsed.email;
            break;
          }
          if (v2.ready === "complete" && step >= 5) break;
        }
      } catch { /* non-fatal per member */ }
    }

    // 管理员排 1 号位，成员顺排 2..6 号位
    details.members.sort((a, b) => {
      if (a.role === "manager" && b.role !== "manager") return -1;
      if (b.role === "manager" && a.role !== "manager") return 1;
      return 0;
    });
    details.members.forEach((m, idx) => { m.suggestedSlot = idx + 1; });
    return details;
  } finally {
    if (browserWs) {
      try { await cdpSend(browserWs, "Browser.close", {}, 2500); } catch { /* ignore */ }
    }
    await sleep(350);
    try { if (!child.killed) child.kill(); } catch { /* ignore */ }
  }
}

/**
 * 生成合法的成年随机出生日期（日固定 1–28，避免大小月/闰年越界）。
 */
function generateAdultBirthday({ minYear = 1990, maxYear = 2000, rand = Math.random } = {}) {
  const lo = Math.max(1970, Math.min(2004, Math.floor(Number(minYear) || 1990)));
  const hi = Math.max(lo, Math.min(2004, Math.floor(Number(maxYear) || 2000)));
  const r = typeof rand === "function" ? rand : Math.random;
  const pick = (a, b) => a + Math.floor(r() * (b - a + 1));
  const year = pick(lo, hi);
  const month = pick(1, 12);
  const day = pick(1, 28);
  return {
    year,
    month,
    day,
    formatted: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

/**
 * 屏外自动补填 Google 缺失生日（https://myaccount.google.com/interstitials/birthday）：
 * 实测无需重输密码、无需 2FA、无人机验证；选中月份 combobox（data-value=1..12）、填入日/年、点击 Save（与二次 Confirm）并核验保存成功。
 */
async function autoFillAccountBirthday({
  browser,
  profileDir,
  account,
  bridgeProxyUrl = "",
  chromePath = "",
  shardxBinaryPath = "",
  birthday = null,
  minYear = 1990,
  maxYear = 2000,
}) {
  const { engine, exe } = resolveProbeBinary({ browser, account, chromePath, shardxBinaryPath });
  if (!fs.existsSync(profileDir)) {
    throw new Error("该账号尚未登录过独立浏览器，请先打开或授权登录一次。");
  }
  if (browser.isProfileRunning(profileDir)) {
    throw new Error("该账号的浏览器窗口正在运行，请先关闭后再自动补填生日。");
  }

  const targetBday = birthday && birthday.year && birthday.month && birthday.day
    ? {
        year: Number(birthday.year),
        month: Number(birthday.month),
        day: Number(birthday.day),
        formatted: `${birthday.year}-${String(birthday.month).padStart(2, "0")}-${String(birthday.day).padStart(2, "0")}`,
      }
    : generateAdultBirthday({ minYear, maxYear });

  const port = await allocateFreePort();
  const fpCandidates = engine === "shardx"
    ? [path.join(profileDir, "fingerprint.json"), path.join(profileDir, "shardx-fingerprint.json")]
    : [];
  const fpFile = fpCandidates.find((p) => fs.existsSync(p)) || "";
  const args = [
    ...(engine === "shardx"
      ? [
          ...(fpFile ? [`--fingerprint-profile=${fpFile}`] : []),
          "--window-position=-2400,-2400",
          "--window-size=1280,860",
          "--disable-features=CalculateNativeWinOcclusion",
        ]
      : ["--headless=new", "--disable-gpu"]),
    `--user-data-dir=${profileDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    ...(engine === "chrome" ? ["--disable-default-apps"] : []),
    `--remote-debugging-port=${port}`,
  ];
  const mode = account?.networkMode || "system";
  if (mode === "direct") {
    args.push("--no-proxy-server");
  } else if (mode === "proxy" && bridgeProxyUrl) {
    args.push(`--proxy-server=${bridgeProxyUrl}`);
    args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]");
  }
  args.push("about:blank");

  const child = spawn(exe, args, {
    stdio: "ignore",
    windowsHide: engine !== "shardx",
  });

  let browserWs = "";
  try {
    const verDeadline = Date.now() + 15000;
    while (Date.now() < verDeadline) {
      try {
        const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1200);
        if (ver?.webSocketDebuggerUrl) { browserWs = ver.webSocketDebuggerUrl; break; }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!browserWs) throw new Error("后台浏览器启动超时。");

    // 创建全新标签页直达补填生日页，避开旧会话残留标签
    const oldTabs = await fetchJson(`http://127.0.0.1:${port}/json`, 2000).catch(() => []);
    const created = await cdpSend(browserWs, "Target.createTarget", { url: BIRTHDAY_INTERSTITIAL_URL }, 8000);
    const targetId = String(created?.targetId || "");
    if (targetId && Array.isArray(oldTabs)) {
      for (const old of oldTabs) {
        if (old.type === "page" && old.id && old.id !== targetId) {
          try { await cdpSend(browserWs, "Target.closeTarget", { targetId: old.id }, 1500); } catch { /* ignore */ }
        }
      }
    }

    let pageWs = "";
    for (let i = 0; i < 20; i++) {
      const list = await fetchJson(`http://127.0.0.1:${port}/json`, 1500).catch(() => []);
      const hit = (Array.isArray(list) ? list : []).find((t) =>
        t.type === "page" && t.webSocketDebuggerUrl && (!targetId || t.id === targetId),
      );
      if (hit) { pageWs = hit.webSocketDebuggerUrl; break; }
      await sleep(200);
    }
    if (!pageWs) throw new Error("未获取到补填生日页面标签。");

    const evalPage = async (fn, arg, userGesture = false) => {
      const expr = arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
      const res = await cdpSend(pageWs, "Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
        userGesture,
      }, 15000);
      if (res?.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本执行失败");
      }
      return res?.result?.value;
    };

    // 1. 等待页面加载稳定（最长 18 秒）
    let pageState = null;
    const loadDeadline = Date.now() + 18000;
    while (Date.now() < loadDeadline) {
      await sleep(500);
      try {
        pageState = await evalPage(() => {
          const href = location.href;
          const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
          const hasCombo = Boolean(document.querySelector('[role="combobox"], select'));
          const hasDayInput = Boolean(document.querySelector('input[aria-label*="day" i], input[aria-label*="日"], input[placeholder="DD"], #i7'));
          const hasYearInput = Boolean(document.querySelector('input[aria-label*="year" i], input[aria-label*="年"], input[placeholder="YYYY"], #i8'));
          return { ready: document.readyState === "complete", href, body: body.slice(0, 600), hasCombo, hasDayInput, hasYearInput };
        });
      } catch {
        continue;
      }
      if (!pageState || pageState.href === "about:blank") continue;
      if (/^https:\/\/accounts\.google\.com\//i.test(pageState.href)) {
        return { ok: false, status: "not_signed_in", birthday: "", reason: "该账号在独立浏览器中未登录 Google（已跳回登录页）。" };
      }
      if (pageState.hasCombo && pageState.hasDayInput && pageState.hasYearInput) break;
      if (pageState.ready && /myaccount\.google\.com/i.test(pageState.href) && !/interstitials\/birthday/i.test(pageState.href)) {
        return { ok: true, status: "already_set", birthday: "", reason: "该账号已有出生日期，无需补填。" };
      }
    }

    if (!pageState?.hasCombo || !pageState?.hasDayInput || !pageState?.hasYearInput) {
      return {
        ok: false,
        status: "form_not_found",
        birthday: "",
        reason: `未检测到补填生日表单（当前页：${pageState?.href || "unknown"}）`,
      };
    }

    // 2. 选择月份 + 填入日/年 + 点击 Save
    const fillRes = await evalPage(async ({ month, day, year }) => {
      const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
      const clickWiz = (el) => {
        if (!el) return;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
        if (typeof el.focus === "function") el.focus();
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, buttons: 1 }));
        }
      };
      const setNative = (el, val) => {
        if (!el) return false;
        el.focus();
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (desc && typeof desc.set === "function") desc.set.call(el, String(val));
        else el.value = String(val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
        return el.value === String(val);
      };

      // (a) 月份：优先原生 <select>，否则 Wiz [role="combobox"] -> [role="option"][data-value="1..12"]
      let monthSelected = false;
      const nativeSelect = document.querySelector("select");
      if (nativeSelect && nativeSelect.getBoundingClientRect().width > 0) {
        const opt = Array.from(nativeSelect.options).find((o) => String(o.value) === String(month));
        if (opt) {
          nativeSelect.value = opt.value;
          nativeSelect.dispatchEvent(new Event("change", { bubbles: true }));
          monthSelected = true;
        }
      }
      if (!monthSelected) {
        const combo = document.querySelector('[role="combobox"]');
        if (combo) {
          clickWiz(combo);
          await sleepMs(450);
          const opt = document.querySelector(`[role="option"][data-value="${month}"], li[data-value="${month}"]`);
          if (opt) {
            clickWiz(opt);
            monthSelected = true;
            await sleepMs(250);
          }
        }
      }
      if (!monthSelected) return { ok: false, step: "month", reason: "未能选中出生月份下拉选项。" };

      // (b) 日期 + 年份
      const dayInput = document.querySelector('input[aria-label*="day" i], input[aria-label*="日"], input[placeholder="DD"], #i7');
      const yearInput = document.querySelector('input[aria-label*="year" i], input[aria-label*="年"], input[placeholder="YYYY"], #i8');
      if (!setNative(dayInput, day)) return { ok: false, step: "day", reason: "未能填入出生日期。" };
      if (!setNative(yearInput, year)) return { ok: false, step: "year", reason: "未能填入出生年份。" };
      await sleepMs(300);

      // (c) 点击 Save / 保存
      const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !b.disabled;
      });
      const saveBtn = btns.find((b) => /^(save|保存)$/i.test((b.innerText || b.textContent || "").trim()));
      if (!saveBtn) return { ok: false, step: "save", reason: "未找到可见的 Save/保存 按钮。" };
      clickWiz(saveBtn);
      return { ok: true, clickedSave: (saveBtn.innerText || "").trim() };
    }, targetBday, true);

    if (!fillRes?.ok) {
      return { ok: false, status: "fill_failed", birthday: targetBday.formatted, reason: fillRes?.reason || "填写生日表单失败。" };
    }

    // 3. 处理可能出现的二次确认弹窗（Confirm / 确认）并等待保存完成
    let confirmedDialog = false;
    const confirmDeadline = Date.now() + 12000;
    while (Date.now() < confirmDeadline) {
      await sleep(600);
      let snap = null;
      try {
        snap = await evalPage((alreadyConfirmed) => {
          const href = location.href;
          const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
          let clickedConfirm = false;
          if (!alreadyConfirmed) {
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter((d) => d.getBoundingClientRect().width > 0);
            for (const dlg of dialogs) {
              const btn = Array.from(dlg.querySelectorAll('button, [role="button"]')).find((b) => {
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && !b.disabled && /^(confirm|确认|save|保存|yes|是)$/i.test((b.innerText || b.textContent || "").trim());
              });
              if (btn) {
                const r = btn.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
                  btn.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, buttons: 1 }));
                }
                clickedConfirm = true;
                break;
              }
            }
          }
          const hasFormStill = Boolean(
            document.querySelector('input[aria-label*="day" i], input[aria-label*="日"], input[placeholder="DD"], #i7')?.getBoundingClientRect().width > 0,
          );
          return { href, body: body.slice(0, 600), clickedConfirm, hasFormStill };
        }, confirmedDialog, true);
      } catch {
        // 页面正在跳转，下一轮重新探测
        continue;
      }

      if (snap?.clickedConfirm) {
        confirmedDialog = true;
        continue;
      }

      const href = String(snap?.href || "");
      const body = String(snap?.body || "");
      if (/^https:\/\/accounts\.google\.com\//i.test(href)) {
        return { ok: false, status: "reauth_required", birthday: targetBday.formatted, reason: "保存生日时触发二次身份验证，请手工处理。" };
      }
      if (
        (/myaccount\.google\.com/i.test(href) && !/interstitials\/birthday/i.test(href)) ||
        /birthday.*(?:updated|saved)|your birthday has been|已更新|已保存/i.test(body) ||
        (!snap?.hasFormStill && confirmedDialog)
      ) {
        const ageAfter = /age-verification/i.test(href) ? parseAgeVerificationPage(href, body) : null;
        return {
          ok: true,
          status: "saved",
          birthday: targetBday.formatted,
          ageStatusAfter: ageAfter?.ageStatus || "unknown",
          finalUrl: href,
          reason: "",
        };
      }
    }

    return {
      ok: false,
      status: "save_timeout",
      birthday: targetBday.formatted,
      reason: "点击 Save 后未在 12 秒内确认保存成功。",
    };
  } finally {
    if (browserWs) {
      try { await cdpSend(browserWs, "Browser.close", {}, 2000); } catch { /* ignore */ }
    }
    await sleep(300);
    try { if (!child.killed) child.kill(); } catch { /* ignore */ }
  }
}

/**
 * 一键后台读取 Google 付款资料完整详情（付款资料 ID / 国家地区 / 姓名地址 / 已绑卡 / 活跃订阅）。
 * 遇 /gp/w/home/reauthprompt 时自动调用 2FA TOTP / 密码重验进入设置页；若重验被拒则自动回落至 myaccount 钱包页补读卡与订阅摘要。
 */
async function probePaymentProfileDetails({ browser, profileDir, account, bridgeProxyUrl = "", chromePath = "", shardxBinaryPath = "", extraArgs = [], credentials = {} }) {
  const sess = await launchOffscreenProbeSession({
    browser,
    profileDir,
    account,
    bridgeProxyUrl,
    chromePath,
    shardxBinaryPath,
    extraArgs,
    startUrl: PAYMENTS_SETTINGS_URL,
  });

  try {
    let reauthStatus = "not_needed";
    let reauthReason = "";
    let landed = "unknown";
    let settingsSnap = { topText: "", iframeTexts: [] };

    for (let i = 0; i < 24; i++) {
      await sleep(450);
      let snap = null;
      try {
        snap = await readSettingsAndIframes(sess.pageWs);
      } catch {
        continue;
      }
      if (!snap.href || !/payments\.google\.com|accounts\.google\.com/i.test(snap.href)) continue;

      if (/accounts\.google\.com/i.test(snap.href) && !/reauth/i.test(snap.href)) {
        return {
          signedIn: false,
          paymentProfileStatus: "unknown",
          reauthStatus: "not_signed_in",
          reauthReason: "该账号浏览器 Profile 尚未登录 Google。",
          profileId: "",
          country: "",
          accountType: "",
          name: "",
          address: "",
          paymentMethods: [],
          subscriptions: [],
        };
      }

      if (/payments\.google\.com\/.*\/signup\b/i.test(snap.href)) {
        return {
          signedIn: true,
          paymentProfileStatus: "no_profile",
          reauthStatus: "not_needed",
          reauthReason: "",
          profileId: "",
          country: "",
          accountType: "",
          name: "",
          address: "",
          paymentMethods: [],
          subscriptions: [],
        };
      }

      if (isPaymentReauthPrompt(snap.href, snap.topText)) {
        const reauthRes = await completePaymentsReauth(sess.pageWs, credentials, { maxSteps: 28 });
        if (reauthRes.ok && reauthRes.status === "no_profile") {
          return {
            signedIn: true,
            paymentProfileStatus: "no_profile",
            reauthStatus: "passed",
            reauthReason: "",
            profileId: "",
            country: "",
            accountType: "",
            name: "",
            address: "",
            paymentMethods: [],
            subscriptions: [],
          };
        }
        if (reauthRes.ok && reauthRes.status === "settings_reached") {
          reauthStatus = "passed";
          landed = "settings";
          break;
        }
        reauthStatus = reauthRes.status || "failed";
        reauthReason = reauthRes.reason || "重验未通过";
        landed = "reauth_failed";
        break;
      }

      if (/payments\.google\.com\/.*\/settings\b/i.test(snap.href) && snap.ready && snap.topText.length > 80) {
        landed = "settings";
        settingsSnap = snap;
        break;
      }
    }

    // 若已进入设置页，等待同源 embedded_settings iframe 渲染完拿到 ID / 国家 / 姓名地址
    if (landed === "settings") {
      for (let w = 0; w < 14; w++) {
        await sleep(450);
        try {
          settingsSnap = await readSettingsAndIframes(sess.pageWs);
          const hasProfileIframe = (settingsSnap.iframeTexts || []).some((t) => /支付资料\s*ID|Payments\s+profile\s+ID|\d{4}-\d{4}-\d{4}/i.test(t));
          if (settingsSnap.ready && hasProfileIframe) break;
        } catch { /* retry */ }
      }
    }

    // 顺手读取免重验的 myaccount 钱包与订阅页，补齐银行卡尾号和活跃订阅摘要
    let maSnap = { href: "", txt: "", hrefs: [] };
    try {
      maSnap = await readMyAccountPaymentsSummary(sess.pageWs);
    } catch { /* non-fatal */ }

    const parsedDetails = parsePaymentProfileDetails({
      topText: settingsSnap.topText,
      iframeTexts: settingsSnap.iframeTexts,
      myAccountText: maSnap.txt,
      myAccountHrefs: maSnap.hrefs,
    });

    const maParsed = parseMyAccountPaymentsPage(maSnap.href, maSnap.txt, maSnap.hrefs);
    let paymentProfileStatus = "unknown";
    if (landed === "settings" || parsedDetails.profileId || parsedDetails.hasSavedPaymentMethods) {
      paymentProfileStatus = "has_profile";
    } else if (landed === "reauth_failed" && maParsed.signedIn && !maParsed.hasSetupPrompt) {
      paymentProfileStatus = "has_profile";
    }

    return {
      signedIn: maParsed.signedIn !== false,
      paymentProfileStatus,
      reauthStatus,
      reauthReason,
      profileId: parsedDetails.profileId,
      country: parsedDetails.country,
      accountType: parsedDetails.accountType,
      name: parsedDetails.name,
      address: parsedDetails.address,
      paymentMethods: parsedDetails.paymentMethods,
      subscriptions: parsedDetails.subscriptions,
    };
  } finally {
    await sess.close();
  }
}

/**
 * 自动关闭单个账号的 Google Payments 付款资料：
 * 1) 打开付款设置页，如遇 /reauthprompt 自动用 2FA/密码重验进入设置页；
 * 2) 若已在 /signup 则直接返回 already_no_profile；
 * 3) 点击底部「关闭支付资料」，若弹出独立密码/TOTP 重验新窗口则自动填入并提交；
 * 4) 等待 payments.google.com/payments/u/0/wipeout 同源弹窗加载，检测是否存在活跃订阅/余额阻塞；
 * 5) 自动选择关闭原因并点击最终「关闭支付资料」按钮，最后二次访问 settings 确认跳转 /signup 生效。
 */
async function closePaymentProfile({ browser, profileDir, account, bridgeProxyUrl = "", chromePath = "", shardxBinaryPath = "", extraArgs = [], credentials = {} }) {
  const sess = await launchOffscreenProbeSession({
    browser,
    profileDir,
    account,
    bridgeProxyUrl,
    chromePath,
    shardxBinaryPath,
    extraArgs,
    startUrl: PAYMENTS_SETTINGS_URL,
  });

  try {
    let settingsReady = false;
    let profileMeta = { profileId: "", country: "" };

    for (let i = 0; i < 24; i++) {
      await sleep(450);
      let snap = null;
      try {
        snap = await readSettingsAndIframes(sess.pageWs);
      } catch {
        continue;
      }
      if (!snap.href || !/payments\.google\.com|accounts\.google\.com/i.test(snap.href)) continue;

      if (/accounts\.google\.com/i.test(snap.href) && !/reauth/i.test(snap.href)) {
        return { ok: false, status: "not_signed_in", message: "该账号独立浏览器尚未登录 Google，无法关闭付款资料。" };
      }
      if (/payments\.google\.com\/.*\/signup\b/i.test(snap.href)) {
        return { ok: true, status: "already_no_profile", profileId: "", country: "", message: "该账号当前已无付款资料。" };
      }
      if (isPaymentReauthPrompt(snap.href, snap.topText)) {
        const reauthRes = await completePaymentsReauth(sess.pageWs, credentials, { maxSteps: 28 });
        if (reauthRes.ok && reauthRes.status === "no_profile") {
          return { ok: true, status: "already_no_profile", profileId: "", country: "", message: "该账号当前已无付款资料。" };
        }
        if (!reauthRes.ok) {
          return { ok: false, status: reauthRes.status || "reauth_failed", message: reauthRes.reason || "付款中心重新验证失败，无法继续关闭。" };
        }
        settingsReady = true;
        break;
      }
      if (/payments\.google\.com\/.*\/settings\b/i.test(snap.href) && snap.ready && snap.topText.length > 80) {
        settingsReady = true;
        break;
      }
    }

    if (!settingsReady) {
      return { ok: false, status: "settings_timeout", message: "等待 Google 付款设置页加载超时。" };
    }

    // 等待同源 embedded_settings iframe 稳定，拿到付款资料 ID 与国家并稳定底部按钮坐标
    for (let w = 0; w < 14; w++) {
      await sleep(450);
      try {
        const snap = await readSettingsAndIframes(sess.pageWs);
        const det = parsePaymentProfileDetails({ topText: snap.topText, iframeTexts: snap.iframeTexts });
        if (det.profileId) profileMeta = { profileId: det.profileId, country: det.country };
        if (snap.ready && det.profileId) break;
      } catch { /* retry */ }
    }

    // 滚动到「关闭支付资料」链接并用真实鼠标点击
    await cdpSend(sess.pageWs, "Runtime.evaluate", {
      expression: `(() => {
        const el = Array.from(document.querySelectorAll('a, button, [role="button"]'))
          .find((x) => /^(关闭支付资料|关闭付款资料|Close\\s+payments\\s+profile)$/i.test((x.innerText || "").trim()));
        if (el) el.scrollIntoView({ block: "center" });
      })()`,
      returnByValue: true,
    }, 4000);
    await sleep(500);

    const closeBtnRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
      expression: `(() => {
        const el = Array.from(document.querySelectorAll('a, button, [role="button"]'))
          .find((x) => /^(关闭支付资料|关闭付款资料|Close\\s+payments\\s+profile)$/i.test((x.innerText || "").trim()));
        if (!el) return JSON.stringify({ found: false });
        const r = el.getBoundingClientRect();
        return JSON.stringify({ found: true, cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) });
      })()`,
      returnByValue: true,
    }, 4000);
    const closeBtn = JSON.parse(closeBtnRes?.result?.value || "{}");
    if (!closeBtn.found) {
      return { ok: false, status: "no_close_button", ...profileMeta, message: "未在设置页找到「关闭支付资料」按钮（可能不是主要管理员或页面结构变更）。" };
    }
    await cdpClickAt(sess.pageWs, closeBtn.cx, closeBtn.cy);

    // 轮询处理：1) 若弹出独立身份确认子窗口（密码/TOTP），自动完成验证；2) 等待 wipeout 关闭弹窗就绪
    const popupDoneSteps = new Set();
    let wipeoutReady = false;
    for (let step = 0; step < 36; step++) {
      await sleep(650);

      // 优先检查是否有 accounts.google.com 弹窗需要输入密码或 TOTP
      let targets = [];
      try {
        targets = await fetchJson(`http://127.0.0.1:${sess.port}/json`, 2000);
      } catch { /* ignore */ }
      const authPopup = targets.find((t) =>
        t.type === "page"
        && t.webSocketDebuggerUrl
        && t.webSocketDebuggerUrl !== sess.pageWs
        && /accounts\.google\.com/i.test(String(t.url || "")),
      );
      if (authPopup) {
        try {
          const psnap = await readReauthPageSnapshot(authPopup.webSocketDebuggerUrl);
          const dec = detectPaymentsReauthStep(psnap, credentials, popupDoneSteps);
          if (dec.action === "rejected" || dec.action === "manual_required" || dec.action === "missing_cred") {
            return { ok: false, status: dec.action, ...profileMeta, message: dec.reason };
          }
          if (dec.action === "fill_password" && dec.input) {
            popupDoneSteps.add(dec.step);
            await cdpTypeAndEnter(authPopup.webSocketDebuggerUrl, dec.input.cx, dec.input.cy, credentials.password);
            await sleep(1200);
            continue;
          }
          if (dec.action === "fill_totp" && dec.input) {
            let totp = secretsMod.generateTotp(credentials.totpSecret);
            if (totp.remaining <= 2) {
              await sleep((totp.remaining + 1) * 1000);
              totp = secretsMod.generateTotp(credentials.totpSecret);
            }
            popupDoneSteps.add(dec.step);
            await cdpTypeAndEnter(authPopup.webSocketDebuggerUrl, dec.input.cx, dec.input.cy, totp.code);
            await sleep(1200);
            continue;
          }
        } catch {
          // 弹窗在提交成功后会自动销毁，忽略瞬时 ws 错误
        }
        continue;
      }

      // 检查主页面是否已直接跳回 /signup
      let wState = null;
      try {
        const wRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
          expression: `(() => {
            if (/\\/signup\\b/i.test(location.href)) return JSON.stringify({ alreadySignup: true });
            const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
            if (!f || !f.contentDocument || !f.contentDocument.body) return JSON.stringify({ found: false });
            const doc = f.contentDocument;
            const txt = (doc.body.innerText || "").replace(/\\s+/g, " ").trim();
            const vis = (el) => {
              const r = el.getBoundingClientRect();
              const st = doc.defaultView ? doc.defaultView.getComputedStyle(el) : { visibility: "visible", display: "block" };
              return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
            };
            const controls = Array.from(doc.querySelectorAll('button, a, [role="button"], select, [role="listbox"], [role="combobox"], [role="radio"], [role="option"], input, textarea'))
              .map((el) => ({
                tag: el.tagName,
                role: el.getAttribute("role") || "",
                type: el.type || "",
                vis: vis(el),
                disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
                text: (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 100),
              }));
            return JSON.stringify({ found: true, txt: txt.slice(0, 2400), controls });
          })()`,
          returnByValue: true,
        }, 4000);
        wState = JSON.parse(wRes?.result?.value || "{}");
      } catch {
        continue;
      }

      if (wState?.alreadySignup) {
        return { ok: true, status: "closed", ...profileMeta, message: "已成功关闭 Google 付款资料。" };
      }
      if (!wState?.found) continue;

      const parsed = parseWipeoutDialogState(wState.txt, wState.controls);
      if (parsed.status === "blocked") {
        return {
          ok: false,
          status: "blocked",
          ...profileMeta,
          message: `Google 阻止关闭付款资料（请先取消活跃订阅或结清余额）：${parsed.reason}`,
        };
      }
      if (parsed.status === "ready") {
        wipeoutReady = true;
        break;
      }
    }

    if (!wipeoutReady) {
      return { ok: false, status: "wipeout_timeout", ...profileMeta, message: "点击「关闭支付资料」后未弹出关闭确认表单（可能需要手动完成身份验证）。" };
    }

    // 在 wipeout 同源 iframe 内：1) 展开原因下拉并选中合理项；2) 点击最终「关闭支付资料 / 继续」按钮
    const listboxPosRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
      expression: `(() => {
        const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
        if (!f || !f.contentDocument) return JSON.stringify({ found: false });
        const fr = f.getBoundingClientRect();
        const doc = f.contentDocument;
        const lb = Array.from(doc.querySelectorAll('[role="listbox"], select')).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!lb) return JSON.stringify({ found: false });
        lb.scrollIntoView({ block: "center" });
        const r = lb.getBoundingClientRect();
        return JSON.stringify({
          found: true,
          tag: lb.tagName,
          cx: Math.round(fr.left + r.left + r.width / 2),
          cy: Math.round(fr.top + r.top + r.height / 2),
        });
      })()`,
      returnByValue: true,
    }, 4000);
    const lbPos = JSON.parse(listboxPosRes?.result?.value || "{}");

    if (lbPos.found) {
      if (lbPos.tag === "SELECT") {
        await cdpSend(sess.pageWs, "Runtime.evaluate", {
          expression: `(() => {
            const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
            const sel = f?.contentDocument?.querySelector("select");
            if (!sel || sel.options.length < 2) return;
            let idx = Array.from(sel.options).findIndex((o) => /不想提供原因|不再需要|don't want to give|don't need/i.test(o.text || ""));
            if (idx < 1) idx = sel.options.length - 1;
            sel.selectedIndex = idx;
            sel.dispatchEvent(new Event("change", { bubbles: true }));
          })()`,
          returnByValue: true,
        }, 4000);
      } else {
        await cdpClickAt(sess.pageWs, lbPos.cx, lbPos.cy);
        await sleep(500);
        const optPosRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
          expression: `(() => {
            const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
            if (!f || !f.contentDocument) return JSON.stringify({ found: false });
            const fr = f.getBoundingClientRect();
            const doc = f.contentDocument;
            const opts = Array.from(doc.querySelectorAll('[role="option"], [role="menuitemradio"]'))
              .map((el) => {
                const r = el.getBoundingClientRect();
                return {
                  el,
                  text: (el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim(),
                  w: r.width,
                  h: r.height,
                  cx: Math.round(fr.left + r.left + r.width / 2),
                  cy: Math.round(fr.top + r.top + r.height / 2),
                };
              })
              .filter((o) => o.w > 0 && o.h > 0 && o.text.length > 0);
            if (opts.length === 0) return JSON.stringify({ found: false });
            const chosen = opts.find((o) => /不想提供原因|我不再需要|不再需要|don(?:'|’)t want to give|don(?:'|’)t need/i.test(o.text))
              || opts.find((o) => !/请选择|select a reason/i.test(o.text))
              || opts[opts.length - 1];
            return JSON.stringify({ found: true, text: chosen.text, cx: chosen.cx, cy: chosen.cy });
          })()`,
          returnByValue: true,
        }, 4000);
        const optPos = JSON.parse(optPosRes?.result?.value || "{}");
        if (optPos.found) {
          await cdpClickAt(sess.pageWs, optPos.cx, optPos.cy);
          await sleep(450);
        }
      }

      // 若所选原因展开了必填原因文本框，自动填入简洁原因
      const reasonInputRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
        expression: `(() => {
          const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
          if (!f || !f.contentDocument) return JSON.stringify({ found: false });
          const fr = f.getBoundingClientRect();
          const inp = Array.from(f.contentDocument.querySelectorAll('input[type="text"], textarea')).find((el) => {
            const r = el.getBoundingClientRect();
            const st = f.contentDocument.defaultView ? f.contentDocument.defaultView.getComputedStyle(el) : { display: "block", visibility: "visible" };
            return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
          });
          if (!inp) return JSON.stringify({ found: false });
          const r = inp.getBoundingClientRect();
          return JSON.stringify({ found: true, cx: Math.round(fr.left + r.left + r.width / 2), cy: Math.round(fr.top + r.top + r.height / 2) });
        })()`,
        returnByValue: true,
      }, 4000);
      const reasonInput = JSON.parse(reasonInputRes?.result?.value || "{}");
      if (reasonInput.found) {
        await cdpClickAt(sess.pageWs, reasonInput.cx, reasonInput.cy);
        await sleep(120);
        await cdpSend(sess.pageWs, "Input.insertText", { text: "No longer needed" }, 4000);
        await sleep(200);
      }
    }

    // 最多点击 2 步确认按钮（「继续 / Continue」->「关闭支付资料 / Close payments profile」）
    for (let clickStep = 0; clickStep < 2; clickStep++) {
      const submitPosRes = await cdpSend(sess.pageWs, "Runtime.evaluate", {
        expression: `(() => {
          const f = Array.from(document.querySelectorAll("iframe")).find((el) => /wipeout/i.test(el.src || ""));
          if (!f || !f.contentDocument) return JSON.stringify({ found: false });
          const fr = f.getBoundingClientRect();
          const doc = f.contentDocument;
          const btns = Array.from(doc.querySelectorAll('button, [role="button"]'))
            .map((el) => {
              const r = el.getBoundingClientRect();
              const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
              return {
                text: (el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim(),
                disabled,
                w: r.width,
                h: r.height,
                cx: Math.round(fr.left + r.left + r.width / 2),
                cy: Math.round(fr.top + r.top + r.height / 2),
              };
            })
            .filter((b) => b.w > 0 && b.h > 0 && !b.disabled);
          const target = btns.find((b) => /^(关闭支付资料|关闭付款资料|Close\\s+payments\\s+profile)$/i.test(b.text))
            || btns.find((b) => /^(继续|Continue)$/i.test(b.text));
          if (!target) return JSON.stringify({ found: false, avail: btns.map((b) => b.text) });
          return JSON.stringify({ found: true, text: target.text, cx: target.cx, cy: target.cy });
        })()`,
        returnByValue: true,
      }, 4000);
      const submitPos = JSON.parse(submitPosRes?.result?.value || "{}");
      if (!submitPos.found) break;
      await cdpClickAt(sess.pageWs, submitPos.cx, submitPos.cy);
      await sleep(1800);

      // 检查是否已经关闭跳转
      try {
        const checkHref = await cdpSend(sess.pageWs, "Runtime.evaluate", {
          expression: "location.href",
          returnByValue: true,
        }, 3000);
        if (/payments\.google\.com\/.*\/signup\b/i.test(String(checkHref?.result?.value || ""))) {
          return { ok: true, status: "closed", ...profileMeta, message: "已成功关闭 Google 付款资料并验证生效。" };
        }
      } catch { /* navigating */ }
    }

    // 最终二次复核：重新导航到 PAYMENTS_SETTINGS_URL 确认是否真正重定向到 /home/signup
    await sleep(1500);
    await cdpSend(sess.pageWs, "Page.navigate", { url: PAYMENTS_SETTINGS_URL });
    for (let v = 0; v < 14; v++) {
      await sleep(500);
      try {
        const res = await cdpSend(sess.pageWs, "Runtime.evaluate", {
          expression: `JSON.stringify({ ready: document.readyState === "complete", href: location.href, txt: (document.body?.innerText || "").slice(0, 600) })`,
          returnByValue: true,
        }, 4000);
        const vp = JSON.parse(res?.result?.value || "{}");
        if (vp.href && /payments\.google\.com\/.*\/signup\b/i.test(vp.href)) {
          return { ok: true, status: "closed", ...profileMeta, message: "已成功关闭 Google 付款资料并确认转为无付款资料。" };
        }
        if (vp.ready && vp.href && /payments\.google\.com\/.*\/settings\b/i.test(vp.href) && v >= 8) {
          return { ok: false, status: "not_closed", ...profileMeta, message: "已提交关闭操作，但复核仍停留在付款设置页（可能存在未取消订阅或余额限制）。" };
        }
      } catch {
        continue;
      }
    }

    return { ok: false, status: "verify_timeout", ...profileMeta, message: "已尝试提交关闭，但复核结果超时，请打开付款资料页确认。" };
  } finally {
    await sess.close();
  }
}

module.exports = {
  TERMS_URL,
  AGE_VERIFY_URL,
  BIRTHDAY_URL,
  BIRTHDAY_INTERSTITIAL_URL,
  COUNTRY_CHANGE_URL,
  FAMILY_DETAILS_URL,
  PAYMENTS_SETTINGS_URL,
  PAYMENTS_SETTINGS_PUBLIC_URL,
  MYACCOUNT_PAYMENTS_URL,
  parseTermsPage,
  parseAgeVerificationPage,
  parsePaymentProfilePage,
  isPaymentReauthPrompt,
  parseMyAccountPaymentsPage,
  resolvePaymentProfileDecision,
  detectPaymentsReauthStep,
  parsePaymentProfileDetails,
  parseWipeoutDialogState,
  parseFamilyDetailsPage,
  parseFamilyMemberPage,
  analyzeVerificationHistory,
  scanProfileVerifyBlockers,
  generateAdultBirthday,
  probeAccountProfile,
  probePaymentProfileDetails,
  closePaymentProfile,
  probeFamilyGroup,
  autoFillAccountBirthday,
};
