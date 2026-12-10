"use strict";

/**
 * 原生 Windows UI Automation 填表引擎（零 Chrome 启动参数、不触发 webdriver、不碰剪贴板、不受中文输入法干扰）。
 *
 * - 纯函数 `detectPageAction` / `pickEditForField` 可脱离 UIA 跑纯 Node 单元测试；
 * - 持久化 PowerShell UIA Worker 按需启动，缓存目标账号 Chrome 窗口句柄，单次探测 ~40ms；
 * - 严格遵守人机验证安全边界：检测到 CAPTCHA / 图形验证 / 手机验证等环节立即暂停，交由用户手动完成。
 */

const { spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");

const CAPTCHA_URL_RE = /challenge\/(recaptcha|ipp|dp|bc|iap|az|ootp|sk|pwd_reset)|(?:^|\/|-|_)(captcha|turnstile|arkoselabs|hcaptcha)(?:$|\/|-|_)/i;
const CAPTCHA_TEXT_RE = /captcha|图形验证|图片验证|输入图中|人机验证|verify you are human|i'm not a robot/i;
const SIGNIN_REJECTED_URL_RE = /accounts\.google\.com\/(?:v3\/)?signin\/rejected\b/i;
const CONSENT_URL_RE = /accounts\.google\.com\/(signin\/oauth\/(?:v\d+\/)?(?:consent|consentsummary|firstparty\/nativeapp|id)|signin\/oauth\/legacy\/consent)/i;
const LOGGED_IN_HOST_PATH_RE = /^(myaccount\.google\.com|mail\.google\.com\/mail|console\.cloud\.google\.com)/i;
const PAYMENTS_REAUTH_URL_RE = /^payments\.google\.com\/.*\/reauthprompt\b/i;
const PAYMENTS_REAUTH_BTN_RE = /^(验证是您本人|Verify\s+it(?:'|’)s\s+you|Verify)$/i;
const PAYMENTS_DONE_URL_RE = /^payments\.google\.com\/gp\/w\/(?:u\/\d+\/)?home\/(settings|paymentmethods|signup|activity|addressbook|subscriptionsandservices)\b/i;
const GOOGLE_AUTH_HOST_RE = /^accounts\.google\.com$/i;

const GOOGLE_TOTP_PATH_RE = /\/challenge\/totp\b/i;
const GENERIC_TOTP_PATH_RE = /(?:^|\/|-|_)(two[-_]?factor|2fa|mfa|totp|otp)(?:$|\/|-|_)/i;
const TOTP_ID_RE = /^(totpPin|idvPin|totp|otp|mfa|2fa)$/i;
const TOTP_NAME_RE = /验证码|动态码|两步|身份验证器|authenticator|verification code|one[- ]time|6[- ]digit|2[- ]step|enter code|確認コード|認証コード/i;

const RECOVERY_PATH_RE = /\/challenge\/kpe\b/i;
const RECOVERY_ID_RE = /knowledge-preregistered-email|recovery/i;
const RECOVERY_NAME_RE = /辅助邮箱|recovery email|确认.*邮箱|备用邮箱|再設定用のメールアドレス/i;

const GOOGLE_EMAIL_PATH_RE = /\/signin\/(?:v2\/|v3\/)?identifier\b|\/ServiceLogin\b|\/AddSession\b/i;
const GENERIC_EMAIL_PATH_RE = /(?:^|\/|-|_)(identifier|login|signin)(?:$|\/|-|_)/i;
const EMAIL_STRONG_ID_RE = /^(identifierId|identifier)$/i;
const EMAIL_ID_RE = /identifierId|email|username|login|account/i;
const EMAIL_NAME_RE = /邮箱|邮件|电话号码|email|phone|username|账号|用户名|メールアドレス/i;

const PASSWORD_ID_RE = /^(password|passwd|pass|pwd)$/i;
const PASSWORD_NAME_RE = /密码|password|passcode|パスワード/i;

const GOOGLE_NEXT_BTN_RE = /^(下一步|Next|次へ)$/i;
const GENERIC_SUBMIT_BTN_RE = /^(下一步|Next|次へ|登录|登入|ログイン|Sign in|Log in|Continue|继续|続行|提交|Submit|验证|Verify)$/i;

/**
 * 解析地址栏 URL 为不含 query/hash 的规范片段，避免 OAuth query 参数里的
 * `%2Fauth` (`2Fa`)、随机 PKCE token 或 `continue=https://myaccount.google.com` 误触发页面规则。
 * 兼容 Chrome UIA 地址栏省略 `https://` 协议头的情况。
 */
function parseUrlParts(rawUrl) {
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

function isAddressBarMeta(edit) {
  const autoId = String(edit?.autoId || "");
  const name = String(edit?.name || "");
  return autoId === "view_1012" || /^(地址和搜索栏|Address and search bar|アドレス検索バー)$/i.test(name);
}

function classifyPageEdits(snapshot) {
  const { host, pathname } = parseUrlParts(snapshot?.url);
  const isGoogleAuth = GOOGLE_AUTH_HOST_RE.test(host);
  const isGoogleEmailPath = isGoogleAuth && GOOGLE_EMAIL_PATH_RE.test(pathname);
  const isTotpPath = isGoogleAuth
    ? GOOGLE_TOTP_PATH_RE.test(pathname)
    : GENERIC_TOTP_PATH_RE.test(pathname);
  const isRecoveryPath = RECOVERY_PATH_RE.test(pathname);
  const isEmailPath = isGoogleEmailPath || (!isGoogleAuth && GENERIC_EMAIL_PATH_RE.test(pathname));

  const edits = (Array.isArray(snapshot?.edits) ? snapshot.edits : []).filter((e) => !isAddressBarMeta(e));

  let pwdEdit = null;
  let totpEdit = null;
  let recoveryEdit = null;
  let emailEdit = null;

  for (const e of edits) {
    const name = String(e.name || "");
    const autoId = String(e.autoId || "");
    if (CAPTCHA_TEXT_RE.test(name) || CAPTCHA_TEXT_RE.test(autoId)) continue;

    // 第 1 层：元素自身强语义优先（绝不被 URL 路径反向覆盖）
    const isPwd = Boolean(e.isPassword) || PASSWORD_ID_RE.test(autoId) || PASSWORD_NAME_RE.test(name);
    if (isPwd) {
      if (!pwdEdit) pwdEdit = e;
      continue;
    }

    if (RECOVERY_ID_RE.test(autoId) || RECOVERY_NAME_RE.test(name)) {
      if (!recoveryEdit) recoveryEdit = e;
      continue;
    }

    if (TOTP_ID_RE.test(autoId) || TOTP_NAME_RE.test(name)) {
      if (!totpEdit) totpEdit = e;
      continue;
    }

    if (EMAIL_STRONG_ID_RE.test(autoId) || EMAIL_ID_RE.test(autoId) || EMAIL_NAME_RE.test(name)) {
      if (!emailEdit) emailEdit = e;
      continue;
    }

    // 第 2 层：元素自身无明确语义时，仅依据剥离 query 后的 URL pathname 兜底
    if (isRecoveryPath) {
      if (!recoveryEdit) recoveryEdit = e;
      continue;
    }
    if (isTotpPath && !isGoogleEmailPath) {
      if (!totpEdit) totpEdit = e;
      continue;
    }
    if (isEmailPath) {
      if (!emailEdit) emailEdit = e;
    }
  }

  return { edits, pwdEdit, totpEdit, recoveryEdit, emailEdit };
}

function findSubmitButton(snapshot) {
  const { host } = parseUrlParts(snapshot?.url);
  const buttons = Array.isArray(snapshot?.buttons) ? snapshot.buttons : [];
  const re = GOOGLE_AUTH_HOST_RE.test(host) ? GOOGLE_NEXT_BTN_RE : GENERIC_SUBMIT_BTN_RE;
  return buttons.find((b) => re.test(String(b?.name || "").trim())) || null;
}

/**
 * 为「一键单字段填入」挑选最合适的页面输入框（先精确匹配语义，再回退到当前聚焦框，再回退到首个可见框）。
 */
function pickEditForField(snapshot, fieldType) {
  const { edits, pwdEdit, totpEdit, recoveryEdit, emailEdit } = classifyPageEdits(snapshot);
  if (edits.length === 0) return null;

  const focused = edits.find((e) => e.focused) || null;
  const firstNonPwd = edits.find((e) => !e.isPassword) || edits[0];

  if (fieldType === "password") {
    return pwdEdit || focused || edits[0];
  }
  if (fieldType === "totp") {
    return totpEdit || (focused && !focused.isPassword ? focused : null) || firstNonPwd;
  }
  if (fieldType === "recovery") {
    return recoveryEdit || (focused && !focused.isPassword ? focused : null) || firstNonPwd;
  }
  if (fieldType === "email") {
    return emailEdit || (focused && !focused.isPassword ? focused : null) || firstNonPwd;
  }
  return focused || edits[0];
}

/**
 * 为「自动填登录」模式决策当前页面应执行的下一步动作。
 * 每个步骤（email / password / totp / recovery）通过 doneSteps 防止出错时死循环重复提交。
 */
function detectPageAction(snapshot, creds, doneSteps = new Set()) {
  if (!snapshot || !snapshot.found) {
    return { action: "no_window", reason: "未找到该账号正在运行的 Chrome 窗口。" };
  }

  const { hostPath, pathname } = parseUrlParts(snapshot.url);
  const title = String(snapshot.title || "");
  const rawEdits = Array.isArray(snapshot.edits) ? snapshot.edits : [];

  // 1. 严格安全边界：遇到人机验证码 / 手机验证 / Google 拒绝验证立即暂停（只匹配剥离 query 的 hostPath/pathname）
  if (SIGNIN_REJECTED_URL_RE.test(hostPath)) {
    return { action: "pause_captcha", reason: "Google 拒绝了本次身份验证（无法验证当前环境/设备），已停止自动操作，请在浏览器中手动处理。" };
  }
  if (
    CAPTCHA_URL_RE.test(pathname) ||
    CAPTCHA_TEXT_RE.test(title) ||
    rawEdits.some((e) => CAPTCHA_TEXT_RE.test(String(e?.name || "")) || CAPTCHA_TEXT_RE.test(String(e?.autoId || "")))
  ) {
    return { action: "pause_captcha", reason: "检测到验证环节，已暂停自动填表，请在 Chrome 中手动完成。" };
  }

  const { edits, pwdEdit, totpEdit, recoveryEdit, emailEdit } = classifyPageEdits(snapshot);
  const submitBtn = findSubmitButton(snapshot);
  const submitIdx = submitBtn ? submitBtn.index : -1;

  // 1.5 Google 付款中心重新验证提示页（/gp/w/home/reauthprompt）：自动点击「验证是您本人」
  if (PAYMENTS_REAUTH_URL_RE.test(hostPath) && !doneSteps.has("payments_reauth")) {
    const buttons = Array.isArray(snapshot.buttons) ? snapshot.buttons : [];
    const verifyBtn = buttons.find((b) => PAYMENTS_REAUTH_BTN_RE.test(String(b?.name || "").trim()));
    if (verifyBtn) {
      return {
        action: "click_button",
        step: "payments_reauth",
        buttonIndex: verifyBtn.index,
        label: String(verifyBtn.name || "验证是您本人").trim(),
      };
    }
  }

  // 2. 已到达 OAuth 授权确认页、Google 主页或付款中心目标页（严格按 hostPath 判定，防止 continue=myaccount 误触发）
  if (CONSENT_URL_RE.test(hostPath) && edits.length === 0) {
    return { action: "wait_consent", reason: "已进入 Google 授权确认页，请在浏览器中点击「继续 / 允许」。" };
  }
  if (PAYMENTS_DONE_URL_RE.test(hostPath) && edits.length === 0) {
    return { action: "done_logged_in", reason: "已进入 Google 付款中心页面，自动验证已完成。" };
  }
  if (LOGGED_IN_HOST_PATH_RE.test(hostPath) && edits.length === 0) {
    return { action: "done_logged_in", reason: "已进入 Google 账号主页，自动填登录已完成。" };
  }

  // 3. 单页同时存在邮箱 + 密码框（常见第三方站点登录页）：先填邮箱不提交，下一拍填密码并提交
  if (emailEdit && pwdEdit) {
    if (!doneSteps.has("email") && creds.email) {
      return {
        action: "fill",
        step: "email",
        editIndex: emailEdit.index,
        value: creds.email,
        submitButtonIndex: -1,
      };
    }
    if (!doneSteps.has("password") && creds.password) {
      return {
        action: "fill",
        step: "password",
        editIndex: pwdEdit.index,
        value: creds.password,
        submitButtonIndex: submitIdx,
      };
    }
    return { action: "idle" };
  }

  // 4. 辅助邮箱校验页（Google /challenge/kpe）
  if (recoveryEdit && !doneSteps.has("recovery")) {
    if (!creds.recoveryEmail) {
      return { action: "missing_cred", step: "recovery", reason: "页面需要辅助邮箱，但该账号尚未保存辅助邮箱。" };
    }
    return {
      action: "fill",
      step: "recovery",
      editIndex: recoveryEdit.index,
      value: creds.recoveryEmail,
      submitButtonIndex: submitIdx,
    };
  }

  // 5. 2FA 实时动态验证码页（Google /challenge/totp 或通用 OTP 框）
  if (totpEdit && !doneSteps.has("totp")) {
    if (!creds.hasTotp) {
      return { action: "missing_cred", step: "totp", reason: "页面需要 2FA 验证码，但该账号尚未保存 2FA 密钥。" };
    }
    return {
      action: "fill_totp",
      step: "totp",
      editIndex: totpEdit.index,
      submitButtonIndex: submitIdx,
    };
  }

  // 6. 密码页（Google /challenge/pwd 或通用密码框）
  if (pwdEdit && !doneSteps.has("password")) {
    if (!creds.password) {
      return { action: "missing_cred", step: "password", reason: "页面需要登录密码，但该账号尚未保存密码。" };
    }
    return {
      action: "fill",
      step: "password",
      editIndex: pwdEdit.index,
      value: creds.password,
      submitButtonIndex: submitIdx,
    };
  }

  // 7. 邮箱页（Google /signin/identifier 等）
  if (emailEdit && !doneSteps.has("email")) {
    if (!creds.email) {
      return { action: "missing_cred", step: "email", reason: "账号邮箱为空。" };
    }
    return {
      action: "fill",
      step: "email",
      editIndex: emailEdit.index,
      value: creds.email,
      submitButtonIndex: submitIdx,
    };
  }

  return { action: "idle" };
}

// ---------------------------------------------------------------- Persistent Windows UIA Worker

function createAutofillService({ getCredentialsForAccount, getProfileDirForAccount, onStatus }) {
  const helperScript = path.join(__dirname, "autofill-helper.ps1");
  let worker = null;
  let workerReady = null;
  let seq = 0;
  const pending = new Map();

  // Continuous auto-fill watcher state
  let watcher = null;

  function emitStatus(payload) {
    try {
      if (typeof onStatus === "function") onStatus(payload);
    } catch { /* ignore */ }
  }

  function ensureWorker() {
    if (worker && !worker.killed && workerReady) return workerReady;
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const ps = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

    workerReady = new Promise((resolve, reject) => {
      const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperScript], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      worker = child;

      let settled = false;
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (msg.ready && !settled) {
          settled = true;
          resolve(child);
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(timer);
          if (msg.ok) res(msg.value);
          else rej(new Error(msg.error || "自动填表执行失败"));
        }
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on("exit", () => {
        if (worker === child) {
          worker = null;
          workerReady = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error("自动填表辅助进程意外退出。"));
        }
        for (const [id, entry] of pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error("自动填表辅助进程已关闭。"));
          pending.delete(id);
        }
      });
    });

    return workerReady;
  }

  async function sendWorker(payload, timeoutMs = 12000) {
    const child = await ensureWorker();
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("自动填表等待响应超时，请重试。"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ ...payload, id }) + "\n", "utf8");
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function fillSingleField(accountId, fieldType, options = {}) {
    const profileDir = getProfileDirForAccount(accountId);
    const creds = getCredentialsForAccount(accountId);
    if (!creds) throw new Error("未找到该账号信息。");

    let value = "";
    if (fieldType === "email") value = creds.email || "";
    else if (fieldType === "password") value = creds.password || "";
    else if (fieldType === "recovery") value = creds.recoveryEmail || "";
    else if (fieldType === "totp") {
      if (!creds.hasTotp) throw new Error("该账号尚未保存 2FA 密钥。");
      let totp = creds.generateFreshTotp();
      if (totp.remaining <= 2) {
        await new Promise((r) => setTimeout(r, (totp.remaining + 1) * 1000));
        totp = creds.generateFreshTotp();
      }
      value = totp.code;
    } else {
      throw new Error("不支持的填入字段类型。");
    }

    if (!value) {
      const labels = { email: "邮箱", password: "密码", recovery: "辅助邮箱", totp: "2FA 密钥" };
      throw new Error(`该账号尚未保存${labels[fieldType] || fieldType}。`);
    }

    const snap = await sendWorker({ cmd: "inspect", profileDir, retryWake: true });
    if (!snap.found) {
      throw new Error("未检测到该账号正在运行的独立 Chrome 窗口，请先点「开 Chrome」或「网页授权」。");
    }
    const targetEdit = pickEditForField(snap, fieldType);
    if (!targetEdit) {
      throw new Error("当前页面未检测到可写入的输入框，请确认页面已加载完成。");
    }

    // 勾选自动回车/提交时，若为邮箱但同页还有密码框则不提交，避免提早报错
    let submitButtonIndex = -1;
    if (options.autoSubmit) {
      const { pwdEdit } = classifyPageEdits(snap);
      const shouldSubmit = !(fieldType === "email" && pwdEdit);
      if (shouldSubmit) {
        const btn = findSubmitButton(snap);
        if (btn) submitButtonIndex = btn.index;
      }
    }

    const res = await sendWorker({
      cmd: "fill",
      profileDir,
      editIndex: targetEdit.index,
      value,
      submitButtonIndex,
    });

    return {
      ...res,
      fieldType,
      filledCode: fieldType === "totp" ? value : "",
    };
  }

  function stopAutoFill(reason = "") {
    if (!watcher) return { active: false };
    const prevAccountId = watcher.accountId;
    watcher.stopped = true;
    if (watcher.timer) clearTimeout(watcher.timer);
    watcher = null;
    emitStatus({
      active: false,
      accountId: prevAccountId,
      phase: "stopped",
      message: reason || "已停止自动填登录。",
    });
    return { active: false };
  }

  function getAutoFillState() {
    if (!watcher || watcher.stopped) {
      return { active: false, accountId: "", filledSteps: [], lastMessage: "" };
    }
    return {
      active: true,
      accountId: watcher.accountId,
      filledSteps: [...watcher.doneSteps],
      lastMessage: watcher.lastMessage || "",
    };
  }

  function startAutoFill(accountId) {
    if (watcher) stopAutoFill();
    const creds = getCredentialsForAccount(accountId);
    if (!creds) throw new Error("未找到该账号信息。");

    const currentWatcher = {
      accountId: String(accountId),
      profileDir: getProfileDirForAccount(accountId),
      doneSteps: new Set(),
      startedAt: Date.now(),
      noWindowCount: 0,
      lastMessage: "正在监测该账号 Chrome 页面，准备自动填入…",
      stopped: false,
      timer: null,
    };
    watcher = currentWatcher;

    emitStatus({
      active: true,
      accountId: currentWatcher.accountId,
      phase: "watching",
      message: currentWatcher.lastMessage,
    });

    const stepLabels = {
      email: "邮箱",
      password: "密码",
      totp: "实时 2FA 验证码",
      recovery: "辅助邮箱",
    };

    const tick = async () => {
      if (currentWatcher.stopped || watcher !== currentWatcher) return;
      if (Date.now() - currentWatcher.startedAt > 120000) {
        stopAutoFill("自动填表已运行 2 分钟，自动停止。");
        return;
      }

      try {
        const freshCreds = getCredentialsForAccount(currentWatcher.accountId);
        if (!freshCreds) {
          stopAutoFill("账号不存在，已停止自动填表。");
          return;
        }
        const snap = await sendWorker({
          cmd: "inspect",
          profileDir: currentWatcher.profileDir,
          retryWake: currentWatcher.doneSteps.size === 0,
        });

        if (currentWatcher.stopped || watcher !== currentWatcher) return;

        if (!snap.found) {
          currentWatcher.noWindowCount += 1;
          // 给刚启动 Chrome 留最多 ~10 秒窗口出现时间
          if (currentWatcher.noWindowCount >= 12) {
            stopAutoFill("未检测到该账号 Chrome 窗口，已停止自动填表。");
            return;
          }
          currentWatcher.timer = setTimeout(tick, 900);
          return;
        }
        currentWatcher.noWindowCount = 0;

        const decision = detectPageAction(snap, freshCreds, currentWatcher.doneSteps);

        if (decision.action === "pause_captcha") {
          stopAutoFill(decision.reason);
          return;
        }
        if (decision.action === "done_logged_in") {
          stopAutoFill(decision.reason);
          return;
        }
        if (decision.action === "wait_consent") {
          if (currentWatcher.lastMessage !== decision.reason) {
            currentWatcher.lastMessage = decision.reason;
            emitStatus({
              active: true,
              accountId: currentWatcher.accountId,
              phase: "consent",
              message: decision.reason,
            });
          }
          currentWatcher.timer = setTimeout(tick, 1100);
          return;
        }
        if (decision.action === "missing_cred") {
          if (currentWatcher.lastMessage !== decision.reason) {
            currentWatcher.lastMessage = decision.reason;
            emitStatus({
              active: true,
              accountId: currentWatcher.accountId,
              phase: "warn",
              message: decision.reason,
            });
          }
          currentWatcher.timer = setTimeout(tick, 1200);
          return;
        }

        if (decision.action === "click_button") {
          currentWatcher.doneSteps.add(decision.step);
          const clickRes = await sendWorker({
            cmd: "click_button",
            profileDir: currentWatcher.profileDir,
            buttonIndex: decision.buttonIndex,
          });
          if (currentWatcher.stopped || watcher !== currentWatcher) return;
          const btnLabel = decision.label || clickRes?.targetName || "确认按钮";
          currentWatcher.lastMessage = `✓ 已自动点击「${btnLabel}」，等待进入身份校验页…`;
          emitStatus({
            active: true,
            accountId: currentWatcher.accountId,
            phase: "filled",
            step: decision.step,
            message: currentWatcher.lastMessage,
          });
          currentWatcher.timer = setTimeout(tick, 1400);
          return;
        }

        if (decision.action === "fill" || decision.action === "fill_totp") {
          let valueToFill = decision.value || "";
          if (decision.action === "fill_totp") {
            let totp = freshCreds.generateFreshTotp();
            if (totp.remaining <= 2) {
              currentWatcher.lastMessage = `当前 2FA 剩余 ${totp.remaining}s，等待新验证码刷新后自动填入…`;
              emitStatus({
                active: true,
                accountId: currentWatcher.accountId,
                phase: "waiting_totp",
                message: currentWatcher.lastMessage,
              });
              await new Promise((r) => setTimeout(r, (totp.remaining + 1) * 1000));
              if (currentWatcher.stopped || watcher !== currentWatcher) return;
              totp = freshCreds.generateFreshTotp();
            }
            valueToFill = totp.code;
          }

          // 先标记该步骤已执行，防止提交后网页错误导致无限循环
          currentWatcher.doneSteps.add(decision.step);
          const fillRes = await sendWorker({
            cmd: "fill",
            profileDir: currentWatcher.profileDir,
            editIndex: decision.editIndex,
            value: valueToFill,
            submitButtonIndex: decision.submitButtonIndex,
          });

          if (currentWatcher.stopped || watcher !== currentWatcher) return;
          const label = stepLabels[decision.step] || decision.step;
          currentWatcher.lastMessage = `✓ 已自动填入${label}${fillRes.submitted ? "并点击下一步" : ""}，等待页面跳转…`;
          emitStatus({
            active: true,
            accountId: currentWatcher.accountId,
            phase: "filled",
            step: decision.step,
            message: currentWatcher.lastMessage,
          });
          // 留给页面跳转与新输入渲染的缓冲时间
          currentWatcher.timer = setTimeout(tick, fillRes.submitted ? 1600 : 450);
          return;
        }
      } catch (err) {
        currentWatcher.lastMessage = "自动填表探测重试中：" + String(err.message || err);
      }

      if (!currentWatcher.stopped && watcher === currentWatcher) {
        currentWatcher.timer = setTimeout(tick, 850);
      }
    };

    currentWatcher.timer = setTimeout(tick, 350);
    return getAutoFillState();
  }

  function close() {
    stopAutoFill();
    if (worker && !worker.killed) {
      try {
        worker.stdin.write(JSON.stringify({ id: "0", cmd: "quit" }) + "\n", "utf8");
      } catch { /* ignore */ }
      setTimeout(() => {
        try { if (worker && !worker.killed) worker.kill(); } catch { /* ignore */ }
      }, 300);
    }
    worker = null;
    workerReady = null;
  }

  return {
    fillSingleField,
    startAutoFill,
    stopAutoFill,
    getAutoFillState,
    close,
  };
}

module.exports = {
  createAutofillService,
  parseUrlParts,
  detectPageAction,
  pickEditForField,
  classifyPageEdits,
  findSubmitButton,
};
