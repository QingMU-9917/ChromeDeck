"use strict";

/**
 * 后台批量自动 OAuth 授权引擎（基于账号独立 ShardX / Chrome Profile + 轻量 CDP）。
 *
 * 设计原则：
 * 1. 拉起真实浏览器窗口放到屏外（--window-position=-2400,-2400，不用 --headless），
 *    保留完整 ShardX C++ 硬件指纹且 navigator.webdriver === false，不抢前台键鼠焦点；
 * 2. 自动走完 Google 登录与 OAuth 授权确认：选号 -> 邮箱 -> 密码 -> 实时 2FA -> 辅助邮箱 ->
 *    跳过 Passkey/安全提示 -> 勾选权限并点「继续 / 允许」-> 捕获本机环回回调 -> 换取 RT 入库；
 * 3. 严格人机安全边界：一旦遇到图形验证码、手机短信/扫码验证、设备弹窗等风控环节，
 *    绝不尝试绕过或破解，立即标记为 manual_required 并自动跳过，留入「待人工处理列表」；
 * 4. 结束时通过 CDP Browser.close 优雅退出，确保登录态 Cookie 完整落盘、零孤儿进程。
 */

const net = require("node:net");
const { canonicalEmailKey } = require("./store.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GOOGLE_LOGIN_URL = "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmyaccount.google.com%2F";
const LOGGED_IN_MYACCOUNT_TEXT_RE = /欢迎使用|歡迎使用|管理您的\s*google\s*账号|管理您的\s*google\s*帳戶|welcome,\s|manage your google account|google アカウントを管理|個人情報/i;
const LOGGED_OUT_INTRO_TEXT_RE = /create an account|create a google account|创建\s*google\s*账号|建立\s*google\s*帳戶|go to google account/i;

const CAPTCHA_URL_RE = /challenge\/(recaptcha|bc)|captcha|turnstile|arkoselabs|hcaptcha/i;
const CAPTCHA_TEXT_RE = /verify you are human|i['’]?m not a robot|type the text you hear or see|输入您看到的文字|输入图中|图形验证|图片验证|人机验证|ロボットではない/i;

const PHONE_OR_QR_URL_RE = /challenge\/(iap|ipp|az|ootp|sk|pwd_reset|sq|wa)|speedbump\/idvreenable|uplevelingstep/i;
const PHONE_OR_QR_TEXT_RE = /scan the qr code|扫描二维码|掃描 QR 碼|确认您不是机器人|enter a phone number|输入电话号码|輸入電話號碼|get a verification code.*phone|短信验证码|文字讯息|phone number to verify|verify your phone|验证您的手机|驗證您的手機|電話番号を入力/i;

const DISABLED_URL_RE = /disabled\/explanation|v3\/signin\/rejected|signin\/rejected/i;
const DISABLED_TEXT_RE = /account has been disabled|your account was disabled|账号已停用|账号已被停用|帳戶已停用|アカウントは無効|couldn['’]?t sign you in|无法让您登录/i;

const WRONG_PASSWORD_TEXT_RE = /wrong password|密码错误|密碼錯誤|パスワードが正しくありません|try again or click forgot password/i;
const ACCOUNT_NOT_FOUND_TEXT_RE = /couldn['’]?t find your google account|找不到您的 google 账号|找不到您的 Google 帳戶|找不到此账号|找不到此帳戶|google アカウントが見つかりませんでした/i;
const WRONG_CODE_TEXT_RE = /wrong code|验证码错误|驗證碼錯誤|コードが正しくありません/i;
const EMPTY_FIELD_ERR_RE = /请输入密码|請輸入密碼|enter a password|请输入电子邮件|請輸入電子郵件|enter an email|enter a code|请输入验证码/i;

const CONSENT_EXACT_URL_RE = /accounts\.google\.com\/signin\/oauth\/((v\d+\/)?(consent|consentsummary|firstparty\/nativeapp|id|warning)|legacy\/consent)/i;
const CONSENT_URL_RE = /accounts\.google\.com\/(signin\/oauth\/((v\d+\/)?(consent|consentsummary|firstparty\/nativeapp|id|warning)|legacy\/consent)|o\/oauth2\/(v2\/)?auth\/oauthchooseaccount)/i;
const CHOOSER_URL_RE = /accountchooser|oauthchooseaccount/i;
const SELECTION_URL_RE = /challenge\/selection/i;
const DEVICE_PROMPT_URL_RE = /challenge\/(dp|pk|webauthn)/i;
const TOTP_URL_RE = /challenge\/totp/i;
const RECOVERY_URL_RE = /challenge\/kpe/i;
const PASSWORD_URL_RE = /challenge\/pwd|signin\/(v2\/|v3\/)?sl\/pwd/i;
const EMAIL_URL_RE = /signin\/(v2\/|v3\/)?identifier|ServiceLogin|AddSession/i;
const SPEEDBUMP_URL_RE = /speedbump\/(gaplustos|changepassword|passkey)|passkeyenrollment|gds\.google\.com|signin\/newfeatures|interstitials|verification\/selfie\/precollection/i;

const NEXT_BTN_RE = /^(下一步|Next|次へ|繼續|继续|Continue)$/i;
const CONSENT_APPROVE_BTN_RE = /^(继续|繼續|允许|允許|登录|登入|Continue|Allow|Sign in|続行|許可|ログイン)$/i;
const DISMISS_BTN_RE = /^(以后再说|以後再說|以后再设置|暂不|暫不|暂不设置|跳过|跳過|不用了|稍后再说|稍後再說|Not now|Maybe later|Remind me later|Skip|No,?\s*thanks|Cancel|後で|スキップ|今はしない)$/i;
const INTERSTITIAL_ACCEPT_BTN_RE = /^(我了解|我瞭解|接受|确认|確認|继续|繼續|I understand|Accept|Confirm|Continue|同意する|続行|確認)$/i;
const TRY_ANOTHER_WAY_RE = /试试其他方式|試試其他方式|尝试其他方式|try another way|別の方法を試す/i;

const TOTP_OPTION_RE = /authenticator|身份验证器|身份驗證器|google 身份|动态码|驗證碼應用程式|認証システム/i;
const RECOVERY_OPTION_RE = /recovery email|辅助邮箱|輔助電子郵件|备用邮箱|确认.*邮箱|確認.*電子郵件|再設定用のメールアドレス/i;

function parseAutoOAuthUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return { host: "", pathname: "", hostPath: "" };
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(withProto);
    const host = String(u.hostname || "").toLowerCase();
    const pathname = String(u.pathname || "/");
    return { host, pathname, hostPath: `${host}${pathname}` };
  } catch {
    const noQuery = s.split(/[?#]/)[0];
    const clean = noQuery.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const slash = clean.indexOf("/");
    const host = (slash >= 0 ? clean.slice(0, slash) : clean).toLowerCase();
    const pathname = slash >= 0 ? clean.slice(slash) : "/";
    return { host, pathname, hostPath: `${host}${pathname}` };
  }
}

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

/**
 * 纯函数：根据页面 DOM 快照、凭据和已执行步数，决策后台自动授权 / 后台自动登录的下一步动作。
 * 严格遵守人机安全边界：任何 CAPTCHA / 手机 / QR / 禁用页都直接返回 manual_required。
 * options.mode === "login_only" 时只完成 Google 账号登录并将 Cookie 落盘到独立 Profile，不触发 OAuth 授权确认。
 */
function classifyGooglePage(snapshot, creds, stepCounts = {}, options = {}) {
  const mode = options?.mode === "login_only" ? "login_only" : "oauth";
  const sameUrlMs = Number(options?.sameUrlMs ?? 9999);
  const sinceLastActionMs = Number(options?.sinceLastActionMs ?? 9999);
  const url = String(snapshot?.url || "");
  const { host, pathname, hostPath } = parseAutoOAuthUrl(url);
  const bodyText = String(snapshot?.bodyText || "");
  const errorText = String(snapshot?.errorText || "");
  const inputs = Array.isArray(snapshot?.inputs) ? snapshot.inputs : [];
  const buttons = Array.isArray(snapshot?.buttons) ? snapshot.buttons : [];
  const chooserEmails = Array.isArray(snapshot?.chooserEmails) ? snapshot.chooserEmails : [];
  const optionsList = Array.isArray(snapshot?.options) ? snapshot.options : [];
  const hasRecaptcha = Boolean(snapshot?.hasRecaptcha);
  const hasQrCanvasOrImg = Boolean(snapshot?.hasQrCode);
  const uncheckedConsentBoxes = Number(snapshot?.uncheckedConsentBoxes || 0);
  const hasSignOutLink = Boolean(snapshot?.hasSignOutLink);
  const signedInEmail = String(snapshot?.signedInEmail || "").trim();

  const count = (key) => Number(stepCounts[key] || 0);

  // 0. 完成态检测：oauth 模式看本地回调；login_only 模式看已登录的 myaccount.google.com / gds.google.com（含登录后引导页）
  if (mode === "login_only" && host === "myaccount.google.com") {
    if (/\/interstitials\/birthday\b/i.test(pathname)) {
      return {
        action: "login_done",
        code: "logged_in_birthday",
        birthdayInterstitial: true,
        reason: "已成功登录浏览器（触发补填生日提示页，Cookie 登录态已保存）",
      };
    }
    if (/\/verification\/selfie\/precollection\b/i.test(pathname) || /^\/interstitials(\/|$)/i.test(pathname)) {
      const dismissBtn = buttons.find((b) => DISMISS_BTN_RE.test(String(b.text || "").trim()));
      if (dismissBtn && count("post_login_skip") < 1) {
        return {
          action: "click_button",
          step: "post_login_skip",
          buttonIndex: dismissBtn.index,
          reason: "跳过登录后自拍/引导提示页",
        };
      }
      return {
        action: "login_done",
        code: "logged_in_post_prompt",
        reason: "已成功登录浏览器（登录后引导页无需阻塞，Cookie 登录态已保存）",
      };
    }
    const isIntroPage = /^\/intro(\/|$)/i.test(pathname);
    const isSetOsid = /^\/accounts\/SetOSID\b/i.test(pathname);
    const looksSignedIn =
      hasSignOutLink ||
      Boolean(signedInEmail) ||
      (!isIntroPage && !isSetOsid && LOGGED_IN_MYACCOUNT_TEXT_RE.test(bodyText) && !LOGGED_OUT_INTRO_TEXT_RE.test(bodyText));
    if (!isIntroPage && !isSetOsid && looksSignedIn) {
      if (signedInEmail && creds?.email && canonicalEmailKey(signedInEmail) !== canonicalEmailKey(creds.email)) {
        return {
          action: "manual_required",
          code: "wrong_signed_in_account",
          reason: `该浏览器目录当前登录的是 ${signedInEmail}（与目标账号不一致），已自动跳过`,
        };
      }
      return {
        action: "login_done",
        code: "ok",
        reason: "已登录 Google 账号并保存浏览器登录态",
      };
    }
  }
  if (mode === "login_only" && host === "gds.google.com") {
    const dismissBtn = buttons.find((b) => DISMISS_BTN_RE.test(String(b.text || "").trim()));
    if (dismissBtn && count("post_login_skip") < 1) {
      return {
        action: "click_button",
        step: "post_login_skip",
        buttonIndex: dismissBtn.index,
        reason: "跳过登录后账号安全引导页",
      };
    }
    return {
      action: "login_done",
      code: "logged_in_post_prompt",
      reason: "已成功登录浏览器（跳过安全提示页，Cookie 登录态已保存）",
    };
  }
  if (mode === "oauth" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/(oauth-callback|callback)/i.test(url)) {
    return { action: "wait_callback", reason: "已回跳本地回调地址，等待换取 RT…" };
  }

  // 1. 明确账号异常 / 停用 / 错误凭据（快速终止，URL 仅匹配剥离 query 的 hostPath）
  if (DISABLED_URL_RE.test(hostPath) || DISABLED_TEXT_RE.test(bodyText)) {
    return { action: "manual_required", code: "account_disabled", reason: "Google 提示账号受限/停用或拒绝登录，需人工核查" };
  }
  if (WRONG_PASSWORD_TEXT_RE.test(errorText) || WRONG_PASSWORD_TEXT_RE.test(bodyText)) {
    return { action: "fail", code: "wrong_password", reason: "登录密码错误" };
  }
  if (ACCOUNT_NOT_FOUND_TEXT_RE.test(errorText) || ACCOUNT_NOT_FOUND_TEXT_RE.test(bodyText)) {
    return { action: "fail", code: "account_not_found", reason: "Google 找不到该账号邮箱" };
  }

  // 2. 严格安全边界：图形验证码 / reCAPTCHA / 手机验证 / 扫码验证 -> 立即跳过并记入待人工处理
  //    所有 URL 匹配严格基于剥离 query 后的 hostPath/pathname，防止 continue=uplevelingstep 等参数误伤邮箱页！
  if (hasRecaptcha || CAPTCHA_URL_RE.test(pathname) || CAPTCHA_TEXT_RE.test(bodyText)) {
    return { action: "manual_required", code: "captcha", reason: "触发图形/人机验证码，已自动跳过" };
  }
  if (
    PHONE_OR_QR_URL_RE.test(pathname) ||
    hasQrCanvasOrImg ||
    (!TOTP_URL_RE.test(pathname) && !RECOVERY_URL_RE.test(pathname) && !SELECTION_URL_RE.test(pathname) && PHONE_OR_QR_TEXT_RE.test(bodyText))
  ) {
    return { action: "manual_required", code: "phone_or_qr", reason: "触发手机短信/扫码验证，已自动跳过" };
  }

  // 3. OAuth 授权确认页（仅 oauth 模式触发；严格匹配 hostPath，绝不误匹配邮箱页 continue=signin/oauth/v3/consent！）
  if (mode === "oauth" && (CONSENT_EXACT_URL_RE.test(hostPath) || (CONSENT_URL_RE.test(hostPath) && !CHOOSER_URL_RE.test(pathname)))) {
    const approveBtn = buttons.find((b) => b.isApproveId || CONSENT_APPROVE_BTN_RE.test(String(b.text || "").trim()));
    if (approveBtn) {
      if (count("consent") >= 5) {
        return { action: "manual_required", code: "consent_stuck", reason: "授权确认页多次点击未回跳，需人工确认" };
      }
      return {
        action: "click_consent",
        step: "consent",
        buttonIndex: approveBtn.index,
        checkUncheckedBoxes: uncheckedConsentBoxes > 0,
        reason: "点击 Google 授权确认「继续 / 允许」",
      };
    }
  }

  // 4. 账号选择页（严格限定：非登录/校验输入页且当前无可见输入框，绝不误点密码/2FA页顶部的账号邮箱下拉胶囊！）
  const hasVisibleInput = inputs.some((i) => i.visible);
  const isAuthInputOrChallengePage =
    PASSWORD_URL_RE.test(pathname) ||
    TOTP_URL_RE.test(pathname) ||
    RECOVERY_URL_RE.test(pathname) ||
    SELECTION_URL_RE.test(pathname) ||
    DEVICE_PROMPT_URL_RE.test(pathname) ||
    EMAIL_URL_RE.test(pathname);
  if (!hasVisibleInput && !isAuthInputOrChallengePage && (CHOOSER_URL_RE.test(pathname) || chooserEmails.length > 0)) {
    const targetEmail = canonicalEmailKey(creds?.email || "");
    const matched = chooserEmails.find((c) => canonicalEmailKey(c.email || "") === targetEmail);
    if (matched && count("chooser") < 2) {
      return { action: "click_chooser", step: "chooser", email: matched.email, reason: "在选号页点选目标邮箱" };
    }
    const useAnother = buttons.find((b) => /使用其他账号|使用其他帳戶|use another account|別のアカウント/i.test(String(b.text || "")));
    if (useAnother && count("chooser_other") < 1) {
      return { action: "click_button", step: "chooser_other", buttonIndex: useAnother.index, reason: "点击「使用其他账号」" };
    }
  }

  // 5. 校验方式选择页（/challenge/selection）：优先自动选 TOTP 或辅助邮箱，都没有则跳过
  if (SELECTION_URL_RE.test(pathname)) {
    if ((count("select_totp") >= 1 || count("select_recovery") >= 1) && sinceLastActionMs < 8000) {
      return { action: "wait", reason: "已点选 2FA/辅邮校验方式，等待页面跳转…" };
    }
    if (optionsList.length === 0 && sameUrlMs < 4000) {
      return { action: "wait", reason: "等待验证方式列表加载…" };
    }
    if (creds?.hasTotp) {
      const totpOpt = optionsList.find((o) => TOTP_OPTION_RE.test(String(o.text || "")));
      if (totpOpt && count("select_totp") < 1) {
        return { action: "click_option", step: "select_totp", optionIndex: totpOpt.index, reason: "选择 2FA 身份验证器方式" };
      }
    }
    if (creds?.recoveryEmail) {
      const recOpt = optionsList.find((o) => RECOVERY_OPTION_RE.test(String(o.text || "")));
      if (recOpt && count("select_recovery") < 1) {
        return { action: "click_option", step: "select_recovery", optionIndex: recOpt.index, reason: "选择辅助邮箱校验方式" };
      }
    }
    return { action: "manual_required", code: "unsupported_challenge", reason: "验证方式列表仅含手机/设备验证，已自动跳过" };
  }

  // 6. 手机设备弹窗 / Passkey 登录页（/challenge/dp, /challenge/pk）：如果有 2FA/辅邮，先等按钮水合并点「试试其他方式」，点完后给足跳转窗口
  if (DEVICE_PROMPT_URL_RE.test(pathname)) {
    const canFallback = Boolean(creds?.hasTotp || creds?.recoveryEmail);
    if (count("try_another_way") >= 1 && sinceLastActionMs < 8000) {
      return { action: "wait", reason: "已点击「试试其他方式」，等待切换至 2FA/辅邮选择页…" };
    }
    if (canFallback && count("try_another_way") < 1) {
      const tryOtherBtn = buttons.find((b) => TRY_ANOTHER_WAY_RE.test(String(b.text || "")));
      if (tryOtherBtn) {
        return { action: "click_button", step: "try_another_way", buttonIndex: tryOtherBtn.index, reason: "切换至「试试其他方式」改用 2FA/辅邮" };
      }
      const tryOtherOpt = optionsList.find((o) => TRY_ANOTHER_WAY_RE.test(String(o.text || "")));
      if (tryOtherOpt) {
        return { action: "click_option", step: "try_another_way", optionIndex: tryOtherOpt.index, reason: "切换至「试试其他方式」改用 2FA/辅邮" };
      }
      if (sameUrlMs < 4000) {
        return { action: "wait", reason: "等待「试试其他方式」按钮渲染…" };
      }
    }
    return { action: "manual_required", code: "device_prompt", reason: "触发设备弹窗/通行密钥验证，已自动跳过" };
  }

  // 7. 辅助邮箱校验页（/challenge/kpe）
  const isStrongEmailInput = (i) => i.id === "identifierId" || i.type === "email" || i.name === "identifier";
  const recoveryInput =
    inputs.find((i) => i.visible && !isStrongEmailInput(i) && /knowledge-preregistered-email|recovery/i.test(i.id + " " + i.name + " " + i.ariaLabel)) ||
    (RECOVERY_URL_RE.test(pathname) ? inputs.find((i) => i.visible && i.type !== "password") : null);
  if (recoveryInput) {
    if (!creds?.recoveryEmail) {
      return { action: "manual_required", code: "missing_recovery", reason: "需要辅助邮箱校验，但该账号未保存辅助邮箱" };
    }
    if (count("recovery") >= 1) {
      return { action: "manual_required", code: "recovery_failed", reason: "辅助邮箱校验未通过，需人工核查" };
    }
    const nextBtn = buttons.find((b) => NEXT_BTN_RE.test(String(b.text || "").trim()));
    return {
      action: "fill_input",
      step: "recovery",
      inputIndex: recoveryInput.index,
      value: creds.recoveryEmail,
      buttonIndex: nextBtn ? nextBtn.index : -1,
      reason: "自动填入辅助邮箱",
    };
  }

  // 8. 2FA 动态码校验页（/challenge/totp）：严禁抢占 identifierId / email 输入框
  const totpInput =
    inputs.find((i) => i.visible && !isStrongEmailInput(i) && /\b(totpPin|idvPin|totp|2fa|otp)\b/i.test(i.id + " " + i.name + " " + i.ariaLabel)) ||
    (TOTP_URL_RE.test(pathname) ? inputs.find((i) => i.visible && i.type !== "password" && !isStrongEmailInput(i)) : null);
  if (totpInput) {
    if (!creds?.hasTotp) {
      return { action: "manual_required", code: "missing_totp", reason: "需要 2FA 验证码，但该账号未保存 2FA 密钥" };
    }
    const maxTotpAttempts = WRONG_CODE_TEXT_RE.test(errorText) || WRONG_CODE_TEXT_RE.test(bodyText) ? 2 : 1;
    if (count("totp") >= maxTotpAttempts) {
      if (WRONG_CODE_TEXT_RE.test(errorText) || WRONG_CODE_TEXT_RE.test(bodyText)) {
        return { action: "fail", code: "wrong_totp", reason: "2FA 动态验证码连续未通过，请核对 2FA 密钥" };
      }
      return { action: "wait", reason: "等待 2FA 校验跳转…" };
    }
    const nextBtn = buttons.find((b) => b.id === "totpNext" || NEXT_BTN_RE.test(String(b.text || "").trim()));
    return {
      action: "fill_totp",
      step: "totp",
      inputIndex: totpInput.index,
      buttonIndex: nextBtn ? nextBtn.index : -1,
      reason: "自动填入实时 2FA 动态码",
    };
  }

  // 9. 密码输入页（/challenge/pwd）：严格优先匹配 type="password" 或 name="Passwd"，绝不误填前一个滑动页残留输入框
  const pwdInput =
    inputs.find((i) => i.visible && (i.type === "password" || /^(Passwd|password)$/i.test(i.name || i.id))) ||
    (PASSWORD_URL_RE.test(pathname) ? inputs.find((i) => i.visible) : null);
  if (pwdInput) {
    if (!creds?.password) {
      return { action: "fail", code: "missing_password", reason: "该账号未保存登录密码" };
    }
    if (count("password") >= 1) {
      return { action: "wait", reason: "等待密码校验跳转…" };
    }
    const nextBtn = buttons.find((b) => b.id === "passwordNext" || NEXT_BTN_RE.test(String(b.text || "").trim()));
    return {
      action: "fill_input",
      step: "password",
      inputIndex: pwdInput.index,
      value: creds.password,
      buttonIndex: nextBtn ? nextBtn.index : -1,
      reason: "自动填入登录密码",
    };
  }

  // 10. 邮箱输入页（/signin/identifier）
  const emailInput =
    inputs.find((i) => i.visible && isStrongEmailInput(i)) ||
    (EMAIL_URL_RE.test(pathname) ? inputs.find((i) => i.visible && i.type !== "password") : null);
  if (emailInput) {
    if (!creds?.email) {
      return { action: "fail", code: "missing_email", reason: "账号邮箱为空" };
    }
    if (count("email") >= 1) {
      return { action: "wait", reason: "等待邮箱校验跳转…" };
    }
    const nextBtn = buttons.find((b) => b.id === "identifierNext" || NEXT_BTN_RE.test(String(b.text || "").trim()));
    return {
      action: "fill_input",
      step: "email",
      inputIndex: emailInput.index,
      value: creds.email,
      buttonIndex: nextBtn ? nextBtn.index : -1,
      reason: "自动填入账号邮箱",
    };
  }

  // 11. 登录后的 Passkey 引导 / 恢复信息提示 / Workspace 欢迎提示页
  if (SPEEDBUMP_URL_RE.test(hostPath) || /passkey|通行密钥|简化登录|simplify your sign-in|protect your account|保护您的账号/i.test(bodyText)) {
    const dismissBtn = buttons.find((b) => DISMISS_BTN_RE.test(String(b.text || "").trim()));
    if (dismissBtn && count("speedbump") < 2) {
      return { action: "click_button", step: "speedbump", buttonIndex: dismissBtn.index, reason: "跳过登录后的 Passkey/引导提示" };
    }
    const acceptBtn = buttons.find((b) => INTERSTITIAL_ACCEPT_BTN_RE.test(String(b.text || "").trim()));
    if (acceptBtn && count("speedbump") < 2) {
      return { action: "click_button", step: "speedbump", buttonIndex: acceptBtn.index, reason: "确认 Google 登录过渡提示页" };
    }
  }

  // 12. 兜底：仅 oauth 模式下，若页面本身无输入框，但存在明确的「继续 / 允许」按钮且处于 accounts.google.com 授权链路上
  if (mode === "oauth" && inputs.filter((i) => i.visible).length === 0 && host === "accounts.google.com" && /oauth|consent|firstparty/i.test(pathname)) {
    const approveBtn = buttons.find((b) => b.isApproveId || CONSENT_APPROVE_BTN_RE.test(String(b.text || "").trim()));
    if (approveBtn && count("consent") < 5) {
      return {
        action: "click_consent",
        step: "consent",
        buttonIndex: approveBtn.index,
        checkUncheckedBoxes: uncheckedConsentBoxes > 0,
        reason: "点击授权页「继续 / 允许」",
      };
    }
  }

  return { action: "wait", reason: "等待页面加载完成…" };
}

// ---------------------------------------------------------------- CDP Minimal Client

function createCdpClient(wsUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    let closed = false;

    const openTimer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error("CDP 连接超时"));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      clearTimeout(openTimer);
      resolve({
        send(method, params = {}, callTimeoutMs = 12000) {
          if (closed) return Promise.reject(new Error("CDP 连接已关闭"));
          const id = ++seq;
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP 调用超时: ${method}`));
            }, callTimeoutMs);
            pending.set(id, { res, rej, t });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (err) {
              clearTimeout(t);
              pending.delete(id);
              rej(err);
            }
          });
        },
        close() {
          closed = true;
          try { ws.close(); } catch { /* ignore */ }
        },
        isClosed: () => closed,
      });
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data || "")); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.t);
        if (msg.error) entry.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.res(msg.result);
      }
    });

    ws.addEventListener("error", () => {
      clearTimeout(openTimer);
      if (!closed) {
        closed = true;
        for (const entry of pending.values()) {
          clearTimeout(entry.t);
          entry.rej(new Error("CDP 连接中断"));
        }
        pending.clear();
        reject(new Error("CDP 连接失败"));
      }
    });

    ws.addEventListener("close", () => {
      closed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.t);
        entry.rej(new Error("CDP 连接已关闭"));
      }
      pending.clear();
    });
  });
}

async function fetchJson(url, timeoutMs = 2000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

async function waitForPageTarget(port, timeoutMs = 20000, isCancelled = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled()) throw new Error("已取消任务");
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json`, 1500);
      const page = Array.isArray(list)
        ? list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url || "").startsWith("devtools://"))
        : null;
      if (page) return page;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error("等待后台浏览器就绪超时");
}

async function gracefulCloseBrowser(port, browser, profileDir) {
  if (port) {
    try {
      const ver = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
      if (ver?.webSocketDebuggerUrl) {
        const bClient = await createCdpClient(ver.webSocketDebuggerUrl, 3000);
        try {
          await bClient.send("Browser.close", {}, 3000);
        } finally {
          bClient.close();
        }
      }
    } catch { /* fallback below */ }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && browser.isProfileRunning(profileDir)) {
    await sleep(200);
  }
  if (browser.isProfileRunning(profileDir)) {
    try { await browser.closeProfile(profileDir); } catch { /* ignore */ }
  }
}

const COLLECT_BUTTONS_SNIPPET = `
  const isVis = (el) => {
    if (!el) return false;
    if (el.closest && el.closest("[aria-hidden='true'], [inert]")) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 1 && r.height > 1)) return false;
    // 排除 Google SPA 滑动切换中已被移出视口左右两侧的旧步骤元素
    if (r.right <= 0 || r.left >= window.innerWidth) return false;
    return true;
  };
  const collectButtons = () => {
    const raw = Array.from(document.querySelectorAll("button, [role='button'], input[type='submit'], #identifierNext, #passwordNext, #totpNext, #submit_approve_access"));
    return raw.filter((el) => {
      if (!isVis(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      // Google Wiz 的 #identifierNext / #passwordNext / #totpNext / #submit_approve_access 常是包住真正 <button> 的外层 div，
      // 直接点外层 div 会被忽略，必须穿透保留内层真正可点按钮！
      if (el.tagName !== "BUTTON" && el.tagName !== "INPUT") {
        const inner = el.querySelector("button, [role='button'], input[type='submit']");
        if (inner && isVis(inner) && !inner.disabled && inner.getAttribute("aria-disabled") !== "true") return false;
      }
      return true;
    });
  };
  const findLiveInputForStep = (step, fallbackIdx) => {
    const all = Array.from(document.querySelectorAll("input, textarea"));
    const vis = all.filter((el) => isVis(el) && !el.disabled && !el.readOnly && el.type !== "hidden" && el.type !== "checkbox" && el.type !== "radio");
    if (step === "password") {
      return vis.find((el) => el.type === "password" || /^(Passwd|password)$/i.test(el.name || el.id)) || vis[0] || all[fallbackIdx] || null;
    }
    if (step === "email") {
      return vis.find((el) => el.id === "identifierId" || el.type === "email" || el.name === "identifier") || vis[0] || all[fallbackIdx] || null;
    }
    if (step === "totp") {
      return vis.find((el) => /totpPin|totp|2fa|otp/i.test((el.id || "") + " " + (el.name || "") + " " + (el.getAttribute("aria-label") || ""))) || vis.find((el) => el.type !== "password") || vis[0] || all[fallbackIdx] || null;
    }
    if (step === "recovery") {
      return vis.find((el) => /knowledge-preregistered-email|recovery/i.test((el.id || "") + " " + (el.name || "") + " " + (el.getAttribute("aria-label") || ""))) || vis.find((el) => el.type !== "password") || vis[0] || all[fallbackIdx] || null;
    }
    return all[fallbackIdx] || vis[0] || null;
  };
  const findLiveNextButtonForStep = (step, fallbackIdx) => {
    const btns = collectButtons();
    const wrapMap = { email: "identifierNext", password: "passwordNext", totp: "totpNext" };
    const wantWrap = wrapMap[step];
    if (wantWrap) {
      const hit = btns.find((el) => el.id === wantWrap || (el.closest && el.closest("#" + wantWrap)));
      if (hit) return hit;
    }
    const byText = btns.find((el) => /^(下一步|Next|次へ|繼續|继续|Continue)$/i.test(String(el.innerText || el.value || "").replace(/\\s+/g, " ").trim()));
    if (byText) return byText;
    return fallbackIdx >= 0 ? (btns[fallbackIdx] || null) : null;
  };
`;

const SNAPSHOT_EXPR = `(() => {
  ${COLLECT_BUTTONS_SNIPPET}
  const inputs = Array.from(document.querySelectorAll("input, textarea")).map((el, index) => ({
    index,
    type: String(el.type || "").toLowerCase(),
    id: String(el.id || ""),
    name: String(el.name || ""),
    ariaLabel: String(el.getAttribute("aria-label") || el.placeholder || ""),
    visible: isVis(el) && !el.disabled && !el.readOnly && el.type !== "hidden" && el.type !== "checkbox" && el.type !== "radio",
    valueLen: String(el.value || "").length,
  }));
  const btnNodes = collectButtons();
  const buttons = btnNodes.map((el, index) => {
    const wrap = el.closest ? el.closest("#identifierNext, #passwordNext, #totpNext, #submit_approve_access") : null;
    const effId = String(el.id || (wrap ? wrap.id : "") || "");
    return {
      index,
      id: effId,
      text: String(el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 80),
      isApproveId: effId === "submit_approve_access",
    };
  });
  const chooserNodes = Array.from(document.querySelectorAll("li [data-identifier], li [data-email], [data-identifier], [data-email]"))
    .filter((el) => isVis(el) && !el.getAttribute("aria-haspopup") && !el.closest("[aria-haspopup]"));
  const chooserEmails = chooserNodes.map((el) => ({
    email: String(el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").trim(),
  })).filter((x) => x.email);
  const optNodes = Array.from(document.querySelectorAll("[data-challengetype], [role='link'], li [role='button'], ul li button")).filter(isVis);
  const options = optNodes.map((el, index) => ({
    index,
    text: String(el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 120),
  }));
  const errNodes = Array.from(document.querySelectorAll("[aria-live='assertive'], [aria-live='polite'], [jsname='B34EJ'], .o6cuMc, .Ekjuhf, [role='alert']")).filter(isVis);
  const errorText = errNodes.map((el) => String(el.innerText || "").trim()).filter(Boolean).join(" | ").slice(0, 400);
  const hasRecaptcha = Array.from(document.querySelectorAll("iframe[src*='recaptcha'], iframe[title*='reCAPTCHA' i], img[src*='Captcha' i], #captchaimg"))
    .some((el) => isVis(el) && !String(el.getAttribute("src") || "").includes("size=invisible"));
  const hasQrCode = location.pathname.includes("/challenge/iap/qrcode") || /g\\.co\\/verify\\//.test(document.body?.innerText || "");
  const uncheckedConsentBoxes = Array.from(document.querySelectorAll("input[type='checkbox']")).filter((el) => isVis(el) && !el.checked && !el.disabled).length;
  const signOutNode = document.querySelector("a[href*='SignOutOptions'], a[aria-label*='Google Account:' i], a[aria-label*='Google 账号：'], a[aria-label*='Google 帳戶：'], a[aria-label*='Google アカウント:']");
  const hasSignOutLink = Boolean(signOutNode);
  let signedInEmail = "";
  if (signOutNode) {
    const labelStr = String(signOutNode.getAttribute("aria-label") || signOutNode.getAttribute("title") || "");
    const m = labelStr.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i);
    if (m) signedInEmail = m[0].toLowerCase();
  }
  return {
    url: location.href,
    readyState: document.readyState,
    visibilityState: document.visibilityState,
    title: document.title || "",
    bodyText: String(document.body?.innerText || "").slice(0, 1800),
    errorText,
    inputs,
    buttons,
    chooserEmails,
    options,
    hasRecaptcha,
    hasQrCode,
    uncheckedConsentBoxes,
    hasSignOutLink,
    signedInEmail,
  };
})()`;

async function evalInPage(pageClient, expression) {
  const res = await pageClient.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || "页面脚本执行异常");
  }
  return res?.result?.value;
}

async function dispatchRealClick(pageClient, rect) {
  if (!rect || !(rect.width > 1 && rect.height > 1)) return false;
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  if (x < 0 || y < 0) return false;
  await pageClient.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(35);
  await pageClient.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await sleep(45);
  await pageClient.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  return true;
}

async function dispatchEnterKey(pageClient) {
  await pageClient.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(35);
  await pageClient.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}

async function fillAndSubmitInPage(pageClient, inputIndex, value, buttonIndex, step = "") {
  const stepJson = JSON.stringify(String(step || ""));
  const inputRect = await evalInPage(
    pageClient,
    `(() => {
      ${COLLECT_BUTTONS_SNIPPET}
      const el = findLiveInputForStep(${stepJson}, ${Number(inputIndex)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      el.focus();
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  if (inputRect) {
    await sleep(80);
    await dispatchRealClick(pageClient, inputRect);
    await sleep(80);
  }
  await evalInPage(
    pageClient,
    `(() => {
      ${COLLECT_BUTTONS_SNIPPET}
      const el = findLiveInputForStep(${stepJson}, ${Number(inputIndex)});
      if (!el) return false;
      el.focus();
      if (typeof el.select === "function") { try { el.select(); } catch {} }
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, "");
      else el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(90);
  await pageClient.send("Input.insertText", { text: String(value) });
  await sleep(160);
  // 校验输入框值是否已准确写入，若未写入则用原生 setter 兜底，防止焦点丢失或 SPA 挂载重置导致空提交
  const filledOk = await evalInPage(
    pageClient,
    `(() => {
      ${COLLECT_BUTTONS_SNIPPET}
      const el = findLiveInputForStep(${stepJson}, ${Number(inputIndex)});
      if (!el) return false;
      const expected = ${JSON.stringify(String(value))};
      if (el.value !== expected) {
        el.focus();
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, expected);
        else el.value = expected;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return el.value === expected;
    })()`,
  );
  if (!filledOk) return false;
  await sleep(220);

  if (buttonIndex >= 0 || step) {
    const btnRect = await evalInPage(
      pageClient,
      `(() => {
        ${COLLECT_BUTTONS_SNIPPET}
        const b = findLiveNextButtonForStep(${stepJson}, ${Number(buttonIndex)});
        if (!b) return null;
        b.scrollIntoView({ block: "center", inline: "center" });
        const r = b.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()`,
    );
    await sleep(80);
    const clicked = await dispatchRealClick(pageClient, btnRect);
    if (!clicked) {
      await dispatchEnterKey(pageClient);
    }
  } else {
    await dispatchEnterKey(pageClient);
  }
  return true;
}

async function clickButtonInPage(pageClient, buttonIndex, checkBoxes = false) {
  if (checkBoxes) {
    const boxRects = await evalInPage(
      pageClient,
      `(() => {
        ${COLLECT_BUTTONS_SNIPPET}
        const boxes = Array.from(document.querySelectorAll("input[type='checkbox']")).filter((el) => isVis(el) && !el.checked && !el.disabled);
        return boxes.map((box) => {
          box.scrollIntoView({ block: "center", inline: "center" });
          const r = box.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        });
      })()`,
    );
    if (Array.isArray(boxRects)) {
      for (const rect of boxRects) {
        await dispatchRealClick(pageClient, rect);
        await sleep(140);
      }
    }
  }
  const btnRect = await evalInPage(
    pageClient,
    `(() => {
      ${COLLECT_BUTTONS_SNIPPET}
      const b = collectButtons()[${Number(buttonIndex)}];
      if (!b) return null;
      b.scrollIntoView({ block: "center", inline: "center" });
      const r = b.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  await sleep(80);
  const clicked = await dispatchRealClick(pageClient, btnRect);
  if (!clicked) {
    await evalInPage(
      pageClient,
      `(() => {
        ${COLLECT_BUTTONS_SNIPPET}
        const b = collectButtons()[${Number(buttonIndex)}];
        if (b) b.click();
      })()`,
    );
  }
}

async function clickChooserEmailInPage(pageClient, email) {
  const rect = await evalInPage(
    pageClient,
    `(() => {
      const target = ${JSON.stringify(String(email || "").toLowerCase())};
      const nodes = Array.from(document.querySelectorAll("[data-identifier], [data-email]"));
      const hit = nodes.find((el) => String(el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").trim().toLowerCase() === target);
      if (!hit) return null;
      hit.scrollIntoView({ block: "center", inline: "center" });
      const r = hit.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  await sleep(80);
  const clicked = await dispatchRealClick(pageClient, rect);
  if (!clicked) {
    await evalInPage(
      pageClient,
      `(() => {
        const target = ${JSON.stringify(String(email || "").toLowerCase())};
        const nodes = Array.from(document.querySelectorAll("[data-identifier], [data-email]"));
        const hit = nodes.find((el) => String(el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").trim().toLowerCase() === target);
        if (hit) hit.click();
      })()`,
    );
  }
}

async function clickOptionInPage(pageClient, optionIndex) {
  const rect = await evalInPage(
    pageClient,
    `(() => {
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const optNodes = Array.from(document.querySelectorAll("[data-challengetype], [role='link'], li [role='button'], ul li button")).filter(isVis);
      const hit = optNodes[${Number(optionIndex)}];
      if (!hit) return null;
      hit.scrollIntoView({ block: "center", inline: "center" });
      const r = hit.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  await sleep(80);
  const clicked = await dispatchRealClick(pageClient, rect);
  if (!clicked) {
    await evalInPage(
      pageClient,
      `(() => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (!st || st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 1 && r.height > 1;
        };
        const optNodes = Array.from(document.querySelectorAll("[data-challengetype], [role='link'], li [role='button'], ul li button")).filter(isVis);
        const hit = optNodes[${Number(optionIndex)}];
        if (hit) hit.click();
      })()`,
    );
  }
}

// ---------------------------------------------------------------- Queue Controller

function createAutoOAuthController({
  browser,
  oauthMod,
  getAccountById,
  getProfileDirForAccount,
  getBrowserEnvOptions,
  getCredentialsForAccount,
  prepareProxyBridgeForAccount,
  transportForAccount,
  saveAuthorizedToken,
  onLoginSuccess,
  postAuthorizeCheck,
  onProgress,
}) {
  let activeRun = null;
  let lastSummary = {
    running: false,
    runId: "",
    mode: "oauth",
    total: 0,
    completed: 0,
    successCount: 0,
    manualCount: 0,
    failCount: 0,
    manualQueue: [],
    results: [],
  };

  function emit(event) {
    try {
      if (typeof onProgress === "function") onProgress(event);
    } catch { /* ignore */ }
  }

  function getState() {
    return {
      ...lastSummary,
      running: Boolean(activeRun),
      manualQueue: [...lastSummary.manualQueue],
      results: [...lastSummary.results],
    };
  }

  function cancel() {
    if (!activeRun) return { cancelled: false };
    activeRun.cancelled = true;
    for (const s of activeRun.activeSessions) {
      try { s.cancel(); } catch { /* ignore */ }
    }
    emit({ type: "cancelling", runId: activeRun.runId, message: "正在停止后台批量授权队列并清理浏览器…" });
    return { cancelled: true };
  }

  async function runSingleAccount(accountId, opts, runCtx) {
    const isLoginOnly = opts.mode === "login_only";
    const account = getAccountById(accountId);
    if (!account) {
      return { accountId, email: "", status: "failed", code: "not_found", reason: "账号不存在" };
    }
    const email = account.email || "";
    const creds = getCredentialsForAccount(accountId);
    if (!creds?.password) {
      return {
        accountId,
        email,
        status: "failed",
        code: "missing_password",
        reason: isLoginOnly ? "未保存登录密码，无法自动登录浏览器" : "未保存登录密码，无法自动授权",
      };
    }

    const profileDir = getProfileDirForAccount(account);
    if (browser.isProfileRunning(profileDir)) {
      return {
        accountId,
        email,
        status: "manual_required",
        code: "profile_running",
        reason: "该账号浏览器窗口正在运行，已跳过避免冲突",
      };
    }

    const stepEmit = (stepText) => {
      emit({
        type: "item_step",
        runId: runCtx.runId,
        mode: isLoginOnly ? "login_only" : "oauth",
        accountId,
        email,
        step: stepText,
      });
    };

    let sessionObj = null;
    let cdpPort = 0;
    let pageClient = null;
    let launched = false;

    try {
      stepEmit(isLoginOnly ? "准备代理与独立浏览器…" : "准备代理与回调端口…");
      const bridgeProxyUrl = await prepareProxyBridgeForAccount(account);
      let doFetch = null;
      let callbackToken = null;
      let callbackError = null;
      let tokenPromise = null;
      let launchUrl = GOOGLE_LOGIN_URL;

      if (!isLoginOnly) {
        sessionObj = await oauthMod.startOAuthSession({
          clientLabel: opts.clientLabel || "antigravity",
          loginHint: email,
          preferredPort: 0,
        });
        runCtx.activeSessions.add(sessionObj);

        doFetch = await transportForAccount(accountId);
        tokenPromise = sessionObj.waitForToken(doFetch)
          .then((tok) => { callbackToken = tok; return tok; })
          .catch((err) => { callbackError = err; return null; });
        launchUrl = sessionObj.authUrl;
      }

      cdpPort = await allocateFreePort();
      const extraArgs = [
        `--remote-debugging-port=${cdpPort}`,
        "--no-default-browser-check",
      ];
      if (!opts.visibleWindow) {
        // 关键：禁用 Windows 原生窗口遮挡检测（CalculateNativeWinOcclusion），
        // 避免屏外窗口被 Chromium 判为 visibilityState="hidden" 导致 Google Wiz/BotGuard 延迟水合、点击无响应
        extraArgs.push("--window-position=-2400,-2400");
        extraArgs.push("--disable-features=CalculateNativeWinOcclusion");
      }

      stepEmit(opts.visibleWindow ? "正在拉起前台窗口…" : "正在后台屏外静默启动浏览器…");
      browser.launchProfile(profileDir, account, {
        ...getBrowserEnvOptions(account),
        networkMode: account.networkMode,
        bridgeProxyUrl,
        launchUrl,
        extraArgs,
      });
      launched = true;

      const pageTarget = await waitForPageTarget(cdpPort, 22000, () => runCtx.cancelled);
      pageClient = await createCdpClient(pageTarget.webSocketDebuggerUrl, 12000);
      try { await pageClient.send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000); } catch { /* ignore */ }

      const stepCounts = {};
      const stepRetries = {};
      const perAccountTimeoutMs = Math.max(30000, Math.min(180000, Number(opts.perAccountTimeoutMs) || 85000));
      const deadline = Date.now() + perAccountTimeoutMs;
      let lastReason = "";
      let lastUrl = "";
      let sameUrlSince = Date.now();
      let lastAction = null;
      let loginDoneInfo = null;

      while (Date.now() < deadline) {
        if (runCtx.cancelled) {
          return { accountId, email, status: "cancelled", code: "cancelled", reason: "已手动停止队列" };
        }
        if (!isLoginOnly) {
          if (callbackToken) break;
          if (callbackError) {
            throw callbackError;
          }
        }

        // 若目标页已跳转关闭/重新创建，重新附着最新 page target
        if (!pageClient || pageClient.isClosed()) {
          try {
            const freshTarget = await waitForPageTarget(cdpPort, 4000, () => runCtx.cancelled);
            pageClient = await createCdpClient(freshTarget.webSocketDebuggerUrl, 6000);
            try { await pageClient.send("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000); } catch { /* ignore */ }
          } catch {
            if (callbackToken) break;
            await sleep(400);
            continue;
          }
        }

        let snap = null;
        try {
          snap = await evalInPage(pageClient, SNAPSHOT_EXPR);
        } catch {
          // 导航切换瞬间 Runtime.evaluate 可能短暂失败，等下一拍
          await sleep(500);
          continue;
        }

        if (!snap || !snap.url || snap.url === "about:blank") {
          await sleep(450);
          continue;
        }

        if (snap.url !== lastUrl) {
          let prevPath = "";
          let curPath = "";
          try { prevPath = lastUrl ? new URL(lastUrl).pathname : ""; } catch { /* ignore */ }
          try { curPath = new URL(snap.url).pathname; } catch { /* ignore */ }
          lastUrl = snap.url;
          sameUrlSince = Date.now();
          lastAction = null;
          // Google SPA 步骤切换（如 identifier -> challenge/pwd -> challenge/totp）存在约 400-600ms 滑动动画，
          // 必须等动画落地后再采 DOM 与点击，避免点偏或填进刚卸载的旧步骤框
          if (prevPath && curPath && prevPath !== curPath) {
            await sleep(750);
            continue;
          }
        }

        // 页面尚未完成首次水合时稍等（最多等 4 秒避免某个慢资源永久卡死）
        if (snap.readyState !== "complete" && Date.now() - sameUrlSince < 4000) {
          await sleep(400);
          continue;
        }

        // 若前一次填写提交后在同一个 URL 停滞（或因动画重挂载导致空框报错「请输入密码」），允许安全重试一次
        const hasHardCredentialError =
          WRONG_PASSWORD_TEXT_RE.test(snap.errorText || "") ||
          ACCOUNT_NOT_FOUND_TEXT_RE.test(snap.errorText || "") ||
          WRONG_CODE_TEXT_RE.test(snap.errorText || "");
        const isEmptyFieldPrompt = EMPTY_FIELD_ERR_RE.test(snap.errorText || "") || EMPTY_FIELD_ERR_RE.test(snap.bodyText || "");
        if (
          lastAction &&
          lastAction.url === snap.url &&
          ["email", "password", "recovery"].includes(lastAction.step) &&
          (stepRetries[lastAction.step] || 0) < 1 &&
          !hasHardCredentialError &&
          (Date.now() - lastAction.at >= 5500 || (isEmptyFieldPrompt && Date.now() - lastAction.at >= 1800))
        ) {
          stepRetries[lastAction.step] = (stepRetries[lastAction.step] || 0) + 1;
          stepCounts[lastAction.step] = Math.max(0, (stepCounts[lastAction.step] || 1) - 1);
          lastAction = null;
        }

        const decision = classifyGooglePage(snap, creds, stepCounts, {
          mode: isLoginOnly ? "login_only" : "oauth",
          sameUrlMs: Date.now() - sameUrlSince,
          sinceLastActionMs: lastAction && lastAction.url === snap.url ? (Date.now() - lastAction.at) : 9999,
        });
        if (decision.reason && decision.reason !== lastReason) {
          lastReason = decision.reason;
          stepEmit(decision.reason);
        }

        if (decision.action === "login_done" && isLoginOnly) {
          loginDoneInfo = {
            alreadyLoggedIn: !stepCounts.email && !stepCounts.password && !stepCounts.totp && !stepCounts.recovery,
            birthdayInterstitial: Boolean(decision.birthdayInterstitial),
            code: decision.code || "ok",
          };
          break;
        }

        if (decision.action === "manual_required") {
          return {
            accountId,
            email,
            status: "manual_required",
            code: decision.code || "manual",
            reason: decision.reason || "触发人工验证环节，已自动跳过",
          };
        }
        if (decision.action === "fail") {
          return {
            accountId,
            email,
            status: "failed",
            code: decision.code || "failed",
            reason: decision.reason || "自动登录失败",
          };
        }
        if (decision.action === "fill_input") {
          const ok = await fillAndSubmitInPage(pageClient, decision.inputIndex, decision.value, decision.buttonIndex, decision.step);
          if (ok) {
            stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
            lastAction = { step: decision.step, url: snap.url, at: Date.now() };
            await sleep(1600);
          } else {
            await sleep(500);
          }
          continue;
        }
        if (decision.action === "fill_totp") {
          let totp = creds.generateFreshTotp();
          if (totp.remaining <= 2) {
            stepEmit(`等待 2FA 刷新（${totp.remaining}s）…`);
            await sleep((totp.remaining + 1) * 1000);
            totp = creds.generateFreshTotp();
          }
          const ok = await fillAndSubmitInPage(pageClient, decision.inputIndex, totp.code, decision.buttonIndex, decision.step);
          if (ok) {
            stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
            lastAction = { step: decision.step, url: snap.url, at: Date.now() };
            await sleep(1600);
          } else {
            await sleep(500);
          }
          continue;
        }
        if (decision.action === "click_consent") {
          stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
          lastAction = { step: decision.step, url: snap.url, at: Date.now() };
          await clickButtonInPage(pageClient, decision.buttonIndex, decision.checkUncheckedBoxes);
          await sleep(1600);
          continue;
        }
        if (decision.action === "click_button") {
          stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
          lastAction = { step: decision.step, url: snap.url, at: Date.now() };
          await clickButtonInPage(pageClient, decision.buttonIndex, false);
          await sleep(1200);
          continue;
        }
        if (decision.action === "click_chooser") {
          stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
          lastAction = { step: decision.step, url: snap.url, at: Date.now() };
          await clickChooserEmailInPage(pageClient, decision.email);
          await sleep(1200);
          continue;
        }
        if (decision.action === "click_option") {
          stepCounts[decision.step] = (stepCounts[decision.step] || 0) + 1;
          lastAction = { step: decision.step, url: snap.url, at: Date.now() };
          await clickOptionInPage(pageClient, decision.optionIndex);
          await sleep(1200);
          continue;
        }

        await sleep(750);
      }

      if (isLoginOnly) {
        if (!loginDoneInfo) {
          let pagePath = "";
          try { pagePath = lastUrl ? new URL(lastUrl).pathname : ""; } catch { /* ignore */ }
          const diag = [pagePath, lastReason].filter(Boolean).join(" · ");
          return {
            accountId,
            email,
            status: "manual_required",
            code: "timeout",
            reason: `等待登录完成超时（${Math.round(perAccountTimeoutMs / 1000)}s${diag ? `，停留：${diag}` : ""}），已自动跳过`,
          };
        }

        stepEmit("登录成功，正在保存 Cookie 登录态并关闭后台窗口…");
        await sleep(900);
        if (pageClient) { try { pageClient.close(); } catch { /* ignore */ } pageClient = null; }
        if (launched) {
          await gracefulCloseBrowser(cdpPort, browser, profileDir);
          launched = false;
        }
        if (typeof onLoginSuccess === "function") {
          try { await onLoginSuccess(account, loginDoneInfo); } catch { /* non-fatal */ }
        }
        return {
          accountId,
          email,
          status: "success",
          code: loginDoneInfo.alreadyLoggedIn ? "already_logged_in" : (loginDoneInfo.code || "ok"),
          reason: loginDoneInfo.alreadyLoggedIn
            ? "浏览器已有有效登录态，已校验完成（保留原 RT）"
            : (loginDoneInfo.birthdayInterstitial
              ? "后台登录成功（账号触发补填生日页，Cookie 登录态已落盘，保留原 RT）"
              : "后台自动登录成功，浏览器登录态已保存（保留原 RT）"),
        };
      }

      if (!callbackToken) {
        // 给 token 交换留一点收尾窗口
        await Promise.race([tokenPromise, sleep(2500)]);
      }
      if (callbackError) throw callbackError;
      if (!callbackToken) {
        let pagePath = "";
        try { pagePath = lastUrl ? new URL(lastUrl).pathname : ""; } catch { /* ignore */ }
        const diag = [pagePath, lastReason].filter(Boolean).join(" · ");
        return {
          accountId,
          email,
          status: "manual_required",
          code: "timeout",
          reason: `等待授权完成超时（${Math.round(perAccountTimeoutMs / 1000)}s${diag ? `，停留：${diag}` : ""}），已自动跳过`,
        };
      }

      stepEmit("回调成功，正在加密写入 RT…");
      const savedInfo = await saveAuthorizedToken(account, sessionObj, callbackToken, doFetch);

      // 先优雅关窗，释放内存与 Profile 锁
      if (pageClient) { try { pageClient.close(); } catch { /* ignore */ } pageClient = null; }
      if (launched) {
        await gracefulCloseBrowser(cdpPort, browser, profileDir);
        launched = false;
      }

      let checkNote = "";
      if (opts.autoCheckAfterAuth && typeof postAuthorizeCheck === "function" && !runCtx.cancelled) {
        stepEmit("正在实测反重力资格与额度…");
        try {
          const chk = await postAuthorizeCheck(accountId, { livePing: opts.livePing !== false });
          checkNote = chk?.summary || "";
        } catch (err) {
          checkNote = "（测活跳过：" + String(err?.message || err).slice(0, 60) + "）";
        }
      }

      return {
        accountId,
        email,
        status: "success",
        code: "ok",
        reason: `授权成功，RT 已入库${savedInfo?.mismatch ? "（注意：授权邮箱与记录不一致）" : ""}${checkNote ? " · " + checkNote : ""}`,
      };
    } catch (err) {
      return {
        accountId,
        email,
        status: runCtx.cancelled ? "cancelled" : "failed",
        code: runCtx.cancelled ? "cancelled" : "error",
        reason: String(err?.message || err),
      };
    } finally {
      if (pageClient) {
        try { pageClient.close(); } catch { /* ignore */ }
      }
      if (sessionObj) {
        runCtx.activeSessions.delete(sessionObj);
        try { sessionObj.cancel(); } catch { /* ignore */ }
      }
      if (launched) {
        try { await gracefulCloseBrowser(cdpPort, browser, profileDir); } catch { /* ignore */ }
      }
    }
  }

  async function startBatch(args = {}) {
    const mode = args.mode === "login_only" ? "login_only" : "oauth";
    if (activeRun) {
      throw new Error("已有后台批量队列正在运行，请等待完成或先点击「停止」。");
    }
    const accountIds = Array.isArray(args.accountIds) ? [...new Set(args.accountIds.map(String).filter(Boolean))] : [];
    if (accountIds.length === 0) {
      throw new Error(mode === "login_only" ? "没有需要自动登录的目标账号。" : "没有需要自动授权的目标账号。");
    }

    const concurrency = Math.max(1, Math.min(3, Number(args.concurrency) || 1));
    const delayMs = Math.max(500, Math.min(20000, Number(args.delayMs) || 3500));
    const runId = `${mode === "login_only" ? "al" : "ao"}_${Date.now().toString(36)}`;

    const runCtx = {
      runId,
      mode,
      cancelled: false,
      activeSessions: new Set(),
    };
    activeRun = runCtx;

    lastSummary = {
      running: true,
      runId,
      mode,
      total: accountIds.length,
      completed: 0,
      successCount: 0,
      manualCount: 0,
      failCount: 0,
      manualQueue: [],
      results: [],
    };

    emit({
      type: "start",
      runId,
      mode,
      total: accountIds.length,
      concurrency,
      visibleWindow: Boolean(args.visibleWindow),
    });

    let cursor = 0;
    const workerFn = async (workerIdx) => {
      if (workerIdx > 0) {
        await sleep(workerIdx * 1200);
      }
      while (!runCtx.cancelled) {
        const idx = cursor++;
        if (idx >= accountIds.length) break;
        const accountId = accountIds[idx];
        const acc = getAccountById(accountId);
        emit({
          type: "item_start",
          runId,
          index: idx + 1,
          total: accountIds.length,
          accountId,
          email: acc?.email || "",
        });

        const res = await runSingleAccount(accountId, args, runCtx);
        if (res.status !== "cancelled") {
          lastSummary.completed += 1;
          lastSummary.results.push(res);
          if (res.status === "success") lastSummary.successCount += 1;
          else if (res.status === "manual_required") {
            lastSummary.manualCount += 1;
            lastSummary.manualQueue.push({
              accountId: res.accountId,
              email: res.email,
              code: res.code,
              reason: res.reason,
              at: new Date().toISOString(),
            });
          } else {
            lastSummary.failCount += 1;
          }
          emit({
            type: "item_done",
            runId,
            completed: lastSummary.completed,
            total: lastSummary.total,
            successCount: lastSummary.successCount,
            manualCount: lastSummary.manualCount,
            failCount: lastSummary.failCount,
            manualQueue: [...lastSummary.manualQueue],
            result: res,
          });
        }

        if (!runCtx.cancelled && cursor < accountIds.length) {
          const jitter = Math.floor(Math.random() * 1600);
          await sleep(delayMs + jitter);
        }
      }
    };

    try {
      const workerCount = Math.min(concurrency, accountIds.length);
      await Promise.all(Array.from({ length: workerCount }, (_, i) => workerFn(i)));
    } finally {
      const wasCancelled = runCtx.cancelled;
      lastSummary.running = false;
      activeRun = null;
      emit({
        type: "done",
        runId,
        mode,
        cancelled: wasCancelled,
        total: lastSummary.total,
        completed: lastSummary.completed,
        successCount: lastSummary.successCount,
        manualCount: lastSummary.manualCount,
        failCount: lastSummary.failCount,
        manualQueue: [...lastSummary.manualQueue],
      });
    }

    return getState();
  }

  return {
    startBatch,
    cancel,
    getState,
  };
}

module.exports = {
  GOOGLE_LOGIN_URL,
  classifyGooglePage,
  createAutoOAuthController,
};
