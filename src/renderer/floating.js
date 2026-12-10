(() => {
  const byId = (id) => document.getElementById(id);
  const api = window.floatingHelper;
  const PALETTE = [
    "#165e52", "#2563eb", "#7c3aed", "#c2410c", "#0f766e",
    "#be123c", "#4d7c0f", "#1d4ed8", "#9333ea", "#b45309",
  ];

  let state = null;
  let revealPassword = false;
  let toastTimer = null;
  let tickBusy = false;

  const DEFAULT_TOAST = "点「取号」自动复制手机号，收到 6 位短信码自动复制手动粘贴";

  const smsState = {
    order: null,
    pollTimer: null,
    pollDeadline: 0,
    busy: false,
    balance: null,
    balanceFetched: false,
    consecutiveFailsByOp: new Map(),
  };

  function pickColor(s) {
    if (s?.profileColor && /^#[0-9a-fA-F]{6}$/.test(s.profileColor)) return s.profileColor;
    const seed = String(s?.accountId || s?.email || "");
    let hash = 0;
    for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
    return PALETTE[Math.abs(hash) % PALETTE.length];
  }

  function formatCode(code) {
    if (!code) return "--- ---";
    if (code.length === 6) return code.slice(0, 3) + " " + code.slice(3);
    if (code.length === 8) return code.slice(0, 4) + " " + code.slice(4);
    return code;
  }

  function setToast(text, tone = "", sticky = false) {
    const el = byId("f-toast");
    el.textContent = text;
    el.className = "float-toast" + (tone ? " " + tone : "");
    if (toastTimer) clearTimeout(toastTimer);
    if (tone && !sticky) {
      toastTimer = setTimeout(() => {
        el.textContent = DEFAULT_TOAST;
        el.className = "float-toast";
      }, 3200);
    }
  }

  function flashButton(btn, doneText) {
    if (!btn) return;
    const prev = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = prev;
    btn.textContent = doneText;
    btn.classList.add("copied");
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
      btn.textContent = btn.dataset.origLabel || prev;
      btn.classList.remove("copied");
    }, 1200);
  }

  async function copyValue(text, label, btn) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      flashButton(btn, "✓");
      setToast(`✓ 已复制${label}`, "ok");
    } catch {
      setToast(`复制${label}失败，请重试`, "err");
    }
  }

  async function fillField(fieldType, label, btn) {
    if (!btn) return;
    const autoSubmit = byId("chk-auto-submit").checked;
    btn.disabled = true;
    setToast(`正在填入${label}到该账号 Chrome…`);
    try {
      const res = await api.invoke("fill_field", { fieldType, autoSubmit });
      flashButton(btn, "✓");
      const codeNote = res.filledCode ? ` (${res.filledCode})` : "";
      const subNote = res.submitted ? " 并点击了下一步" : "";
      setToast(`✓ 已填入${label}${codeNote}${subNote}`, "ok");
    } catch (err) {
      setToast(String(err.message || err), "err");
    } finally {
      btn.disabled = false;
    }
  }

  function renderTotpOnly(totp) {
    const box = byId("f-totp-box");
    const codeBtn = byId("f-totp-code");
    const remEl = byId("f-totp-rem");
    const barEl = byId("f-totp-bar");
    const fillCodeBtn = byId("btn-fill-totp");
    const copyCodeBtn = byId("btn-copy-totp");
    const copySecBtn = byId("btn-copy-secret");

    const hasSecret = Boolean(state?.totpSecret);
    box.classList.toggle("is-empty", !hasSecret);
    fillCodeBtn.disabled = !hasSecret || !totp?.code;
    copyCodeBtn.disabled = !hasSecret || !totp?.code;
    copySecBtn.disabled = !hasSecret;
    codeBtn.disabled = !hasSecret || !totp?.code;

    if (!hasSecret || !totp?.code) {
      codeBtn.textContent = "未保存 2FA 密钥";
      codeBtn.dataset.rawCode = "";
      remEl.textContent = "—";
      remEl.classList.remove("warn");
      barEl.style.width = "0%";
      barEl.classList.remove("warn");
      return;
    }

    codeBtn.textContent = formatCode(totp.code);
    codeBtn.dataset.rawCode = totp.code;
    remEl.textContent = `${totp.remaining}s`;
    remEl.classList.toggle("warn", totp.remaining <= 5);
    const pct = Math.max(0, Math.min(100, Math.round((totp.remaining / (totp.period || 30)) * 100)));
    barEl.style.width = pct + "%";
    barEl.classList.toggle("warn", totp.remaining <= 5);
  }

  function renderStatusFooter() {
    if (!state) return;
    const badge = byId("f-rt-badge");
    const copyRtBtn = byId("btn-copy-rt");
    const oauthBtn = byId("btn-start-oauth");
    const chromeBtn = byId("btn-open-chrome");
    const afBtn = byId("btn-autofill-toggle");

    chromeBtn.textContent = state.running ? "Chrome 已开" : "开 Chrome";
    copyRtBtn.hidden = !state.rtHasToken;

    afBtn.classList.toggle("is-active", Boolean(state.autofillActive));
    afBtn.textContent = state.autofillActive ? "● 自动填中（停）" : "⚡ 自动填登录";

    if (state.oauthPending) {
      badge.textContent = "◌ 等待授权…";
      badge.className = "rt-badge pending";
      oauthBtn.textContent = "取消授权";
      oauthBtn.className = "action-btn danger";
    } else if (state.checkStatus === "available") {
      badge.textContent = state.pingStatus === "ok" ? "🚀 实测可对话" : "🚀 反重力已通";
      badge.className = "rt-badge ok";
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn";
    } else if (state.checkStatus === "needs_verification") {
      const round = Number(state.verifyRound) || (state.consoleVerified === "verified" ? 2 : 1);
      const roundLabel = round <= 1 ? "待一验" : (round === 2 ? "待二验" : (round === 3 ? "待三验" : `待${round}验`));
      badge.textContent = round >= 2 ? `⚠ ${roundLabel} · Console已过` : `⚠ ${roundLabel}`;
      badge.className = "rt-badge pending";
      badge.title = state.rtLastError || `尚未通过反重力验证（${roundLabel}）`;
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn";
    } else if (state.checkStatus === "restricted") {
      badge.textContent = "🚫 已封号/停用";
      badge.className = "rt-badge err";
      badge.title = state.rtLastError || "账号已封号或服务已停用";
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn";
    } else if (state.checkStatus === "ineligible") {
      badge.textContent = state.ineligibleCode === "UNSUPPORTED_LOCATION" ? "✕ 地区不符" : "✕ 资格不符";
      badge.className = "rt-badge err";
      badge.title = state.rtLastError || "";
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn";
    } else if (state.rtAuthorized) {
      badge.textContent = "● RT 已入库";
      badge.className = "rt-badge ok";
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn";
    } else if (state.rtHasToken && state.rtLastError) {
      badge.textContent = "! RT 需重试";
      badge.className = "rt-badge err";
      badge.title = state.rtLastError;
      oauthBtn.textContent = "重新授权";
      oauthBtn.className = "action-btn primary";
    } else {
      badge.textContent = "○ RT 待授权";
      badge.className = "rt-badge";
      oauthBtn.textContent = "网页授权拿 RT";
      oauthBtn.className = "action-btn primary";
    }
  }

  function renderBlockerBar() {
    const tags = Array.isArray(state?.tags) ? state.tags : [];
    for (const btn of document.querySelectorAll("#f-blocker-bar .blocker-pill")) {
      const tag = btn.dataset.blockerTag;
      const on = tags.includes(tag) || (tag === "缺生日" && state?.ageStatus === "needs_birthday");
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }

  const DARK_THEMES = new Set(["obsidian", "aurora", "nordic"]);
  function applyFloatingTheme(themeId, customAccent) {
    const id = String(themeId || "jade");
    const root = document.documentElement;
    root.setAttribute("data-theme", id);
    const vars = ["--accent", "--accent-strong", "--accent-soft", "--accent-border", "--accent-ink", "--cta-fg"];
    const m = String(customAccent || "").trim().match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (m) {
      const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
      const isDark = DARK_THEMES.has(id);
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const mix = (f) => "#" + [r, g, b].map((c) => {
        const v = f < 0 ? c * (1 + f) : c + (255 - c) * f;
        return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
      }).join("");
      root.style.setProperty("--accent", customAccent);
      root.style.setProperty("--accent-strong", mix(isDark ? -0.15 : -0.22));
      root.style.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, ${isDark ? 0.18 : 0.12})`);
      root.style.setProperty("--accent-border", `rgba(${r}, ${g}, ${b}, ${isDark ? 0.44 : 0.34})`);
      root.style.setProperty("--accent-ink", isDark ? mix(0.45) : mix(-0.24));
      root.style.setProperty("--cta-fg", lum > 0.62 ? "#0d131a" : "#ffffff");
    } else {
      for (const v of vars) root.style.removeProperty(v);
    }
  }

  function renderAll(next) {
    if (!next) return;
    const switchedAccount = !state || state.accountId !== next.accountId;
    state = next;
    applyFloatingTheme(state.theme, state.customAccent);
    if (window.cdeckI18n && state.uiLanguage && window.cdeckI18n.getLanguage() !== state.uiLanguage) {
      window.cdeckI18n.setLanguage(state.uiLanguage);
    }
    if (switchedAccount) revealPassword = false;

    const shell = byId("float-shell");
    shell.classList.toggle("is-compact", Boolean(state.compact));
    byId("float-body").hidden = Boolean(state.compact);
    byId("f-compact").textContent = state.compact ? "▾" : "▴";
    byId("f-compact").title = state.compact ? "展开浮窗" : "折叠收起";

    byId("f-dot").style.backgroundColor = pickColor(state);
    const titleEl = byId("f-title");
    titleEl.textContent = state.name || state.email || "账号小浮窗";
    titleEl.title = state.email || "";

    const idx = state.total > 0 ? (state.index >= 0 ? state.index + 1 : 1) : 0;
    const counterEl = byId("f-counter");
    counterEl.textContent = `${state.runningOnly ? "●" : ""}${idx}/${state.total || 0} ▾`;
    counterEl.classList.toggle("is-running-filter", Boolean(state.runningOnly && state.runningCount > 0));
    const runChk = byId("f-running-only");
    if (runChk) runChk.checked = Boolean(state.runningOnly);
    byId("f-prev").disabled = (state.total || 0) <= 1;
    byId("f-next").disabled = (state.total || 0) <= 1;

    const opPct = Math.round((state.opacity || 0.96) * 100);
    byId("f-op-val").textContent = `${opPct}%`;
    const pinBtn = byId("f-pin");
    pinBtn.classList.toggle("is-on", Boolean(state.alwaysOnTop));
    pinBtn.title = state.alwaysOnTop ? "已置顶（点击取消置顶）" : "未置顶（点击恢复置顶）";

    // 邮箱
    const emailEl = byId("f-email");
    emailEl.textContent = state.email || "—";
    emailEl.title = state.email || "";
    emailEl.classList.toggle("is-empty", !state.email);
    byId("btn-copy-email").disabled = !state.email;
    byId("btn-fill-email").disabled = !state.email;

    // 密码
    const passEl = byId("f-pass");
    const hasPass = Boolean(state.password);
    passEl.textContent = hasPass ? (revealPassword ? state.password : "•".repeat(Math.min(14, Math.max(8, state.password.length)))) : "未保存";
    passEl.classList.toggle("is-empty", !hasPass);
    byId("btn-toggle-pass").textContent = revealPassword ? "隐" : "显";
    byId("btn-toggle-pass").disabled = !hasPass;
    byId("btn-copy-pass").disabled = !hasPass;
    byId("btn-fill-pass").disabled = !hasPass;

    // 辅助邮箱
    const recEl = byId("f-recovery");
    const hasRec = Boolean(state.recoveryEmail);
    recEl.textContent = hasRec ? state.recoveryEmail : "未记录";
    recEl.title = state.recoveryEmail || "";
    recEl.classList.toggle("is-empty", !hasRec);
    byId("btn-copy-recovery").disabled = !hasRec;
    byId("btn-fill-recovery").disabled = !hasRec;

    renderTotpOnly(state.totp);
    renderBlockerBar();
    renderSmsCard();
    renderStatusFooter();
    if (state.fivesim?.hasApiKey && !smsState.balanceFetched) {
      smsState.balanceFetched = true;
      refreshSmsBalanceSilent();
    }
  }

  // ---------------------------------------------------------------- 5sim 浮窗接码

  function stopSmsPoll() {
    if (smsState.pollTimer) {
      clearInterval(smsState.pollTimer);
      smsState.pollTimer = null;
    }
  }

  function renderSmsCard() {
    const cfg = state?.fivesim || {};
    const ord = smsState.order;
    const ended = Boolean(ord && ["CANCELED", "BANNED", "FINISHED", "TIMEOUT"].includes(ord.status));

    const comboBtn = byId("btn-sms-config");
    const country = cfg.country || "indonesia";
    const operator = cfg.operator || "virtual66";
    const product = cfg.product || "google";
    comboBtn.textContent = `${country} · ${operator}`;
    comboBtn.title = `当前预设：${country} / ${operator} / ${product}${smsState.balance != null ? ` · 余额 $${smsState.balance.toFixed(4)}` : ""}（点击打开主窗口修改）`;

    const statusEl = byId("f-sms-status");
    if (!cfg.hasApiKey && !ord) {
      statusEl.textContent = "未配Key";
      statusEl.className = "sms-status warn";
    } else if (!ord) {
      statusEl.textContent = smsState.balance != null ? `$${smsState.balance.toFixed(2)}` : "就绪";
      statusEl.className = smsState.balance != null && smsState.balance > 0 ? "sms-status ok" : "sms-status";
    } else if (ord.code) {
      statusEl.textContent = ord.status === "FINISHED" ? "✓ 完成" : "✓ 已收码";
      statusEl.className = "sms-status ok";
    } else if (ended) {
      statusEl.textContent = ord.status === "BANNED" ? "已拉黑" : (ord.status === "TIMEOUT" ? "已超时" : "已退费");
      statusEl.className = "sms-status warn";
    } else {
      const rem = smsState.pollDeadline > 0
        ? Math.max(0, Math.ceil((smsState.pollDeadline - Date.now()) / 1000))
        : 0;
      statusEl.textContent = rem > 0 ? `等码 ${rem}s` : "等码中…";
      statusEl.className = "sms-status pending";
    }

    const metaEl = byId("f-sms-meta");
    if (ord) {
      metaEl.textContent = `#${ord.id} · $${Number(ord.price || 0).toFixed(3)}`;
      metaEl.title = `订单 #${ord.id} · ${ord.country || country} / ${ord.operator || operator} · $${Number(ord.price || 0).toFixed(4)}`;
    } else if (smsState.balance != null) {
      metaEl.textContent = `余 $${smsState.balance.toFixed(2)}`;
      metaEl.title = `5sim 账户余额 $${smsState.balance.toFixed(4)}`;
    } else {
      metaEl.textContent = product;
      metaEl.title = `服务：${product}`;
    }

    const phoneBtn = byId("f-sms-phone");
    const copyPhoneBtn = byId("btn-sms-copy-phone");
    if (ord?.phone) {
      phoneBtn.textContent = ord.phone;
      phoneBtn.classList.remove("is-empty");
      phoneBtn.disabled = false;
      copyPhoneBtn.disabled = false;
    } else {
      phoneBtn.textContent = cfg.hasApiKey ? "点「取号」自动复制" : "先点左侧配 API Key";
      phoneBtn.classList.add("is-empty");
      phoneBtn.disabled = true;
      copyPhoneBtn.disabled = true;
    }

    const codeBtn = byId("f-sms-code");
    const copyCodeBtn = byId("btn-sms-copy-code");
    if (ord?.code) {
      codeBtn.textContent = formatCode(ord.code);
      codeBtn.classList.add("has-code");
      codeBtn.disabled = false;
      copyCodeBtn.disabled = false;
    } else {
      codeBtn.textContent = "--- ---";
      codeBtn.classList.remove("has-code");
      codeBtn.disabled = true;
      copyCodeBtn.disabled = true;
    }

    byId("btn-sms-buy").disabled = smsState.busy;
    byId("btn-sms-rebuy").disabled = smsState.busy || !ord;
    byId("btn-sms-cancel").disabled = smsState.busy || !ord || ended || Boolean(ord.code);
    byId("btn-sms-finish").disabled = smsState.busy || !ord || ended || !ord.code;
    byId("btn-sms-check").disabled = smsState.busy || !ord || ended;
  }

  async function refreshSmsBalanceSilent() {
    if (!state?.fivesim?.hasApiKey) return;
    try {
      const prof = await api.invoke("fivesim_profile", {});
      smsState.balance = prof.balance;
      renderSmsCard();
    } catch { /* ignore silent failure */ }
  }

  async function pollSmsOnce(manual = false) {
    const ord = smsState.order;
    if (!ord) {
      stopSmsPoll();
      return;
    }
    try {
      const res = await api.invoke("fivesim_check", { orderId: ord.id });
      smsState.order = { ...ord, ...res };
      if (res.code) {
        stopSmsPoll();
        const opKey = `${ord.country || ""}:${ord.operator || ""}`.toLowerCase();
        smsState.consecutiveFailsByOp.delete(opKey);
        renderSmsCard();
        try {
          await navigator.clipboard.writeText(res.code);
          flashButton(byId("btn-sms-copy-code"), "✓");
        } catch { /* ignore */ }
        setToast(`✓ 收到 6 位短信码 ${res.code}（已自动复制），直接粘贴！`, "ok", true);
        return;
      }
      if (["CANCELED", "BANNED", "FINISHED", "TIMEOUT"].includes(res.status)) {
        stopSmsPoll();
        renderSmsCard();
        setToast(`5sim 订单 #${ord.id} 状态已变为 ${res.status}`, res.status === "TIMEOUT" ? "warn" : "");
        return;
      }
      if (smsState.pollDeadline > 0 && Date.now() >= smsState.pollDeadline) {
        stopSmsPoll();
        renderSmsCard();
        setToast(`等待短信超时，可点「换号」或「退」退费`, "warn", true);
        return;
      }
      renderSmsCard();
      if (manual) setToast(`订单 #${ord.id} 尚未收到短信，继续自动轮询中…`);
    } catch (err) {
      if (manual) setToast("查码失败：" + String(err.message || err), "err");
    }
  }

  function startSmsPoll() {
    stopSmsPoll();
    const timeoutSec = Math.max(20, Number(state?.fivesim?.smsTimeoutSec) || 90);
    smsState.pollDeadline = Date.now() + timeoutSec * 1000;
    renderSmsCard();
    let count = 0;
    smsState.pollTimer = setInterval(() => {
      count += 1;
      renderSmsCard();
      if (count % 3 === 0) pollSmsOnce(false);
    }, 1000);
  }

  async function buySmsNumber() {
    if (smsState.busy) return;
    if (!state?.fivesim?.hasApiKey) {
      api.invoke("open_fivesim_config").catch(() => {});
      setToast("请先在主窗口粘贴并保存 5sim API Key", "warn", true);
      return;
    }
    smsState.busy = true;
    renderSmsCard();
    setToast("正在向 5sim 取号…", "", true);
    try {
      const res = await api.invoke("fivesim_buy", {});
      smsState.order = { ...res, code: "", smsText: "" };
      try {
        await navigator.clipboard.writeText(res.phone);
        flashButton(byId("btn-sms-copy-phone"), "✓");
      } catch { /* ignore */ }
      startSmsPoll();
      setToast(`✓ 已取号 ${res.phone}（已自动复制），粘贴发短信后自动收码`, "ok", true);
      refreshSmsBalanceSilent();
    } catch (err) {
      setToast("取号失败：" + String(err.message || err), "err");
    } finally {
      smsState.busy = false;
      renderSmsCard();
    }
  }

  async function rebuySmsNumber() {
    if (smsState.busy) return;
    const old = smsState.order;
    smsState.busy = true;
    renderSmsCard();
    stopSmsPoll();
    try {
      if (old && !["CANCELED", "BANNED", "FINISHED"].includes(old.status)) {
        const opKey = `${old.country || ""}:${old.operator || ""}`.toLowerCase();
        const failCount = (smsState.consecutiveFailsByOp.get(opKey) || 0) + 1;
        smsState.consecutiveFailsByOp.set(opKey, failCount);
        const useBan = failCount >= 3 && failCount % 3 === 0;
        if (useBan) {
          setToast(`同运营商连败第 ${failCount} 次，正在 ban 退旧号并重取…`, "warn", true);
          try {
            await api.invoke("fivesim_ban", { orderId: old.id });
          } catch {
            await api.invoke("fivesim_cancel", { orderId: old.id }).catch(() => {});
          }
        } else {
          setToast(`正在 cancel 退旧号（保护信誉，第 ${failCount} 次）并重取…`, "", true);
          await api.invoke("fivesim_cancel", { orderId: old.id }).catch(() => {});
        }
      }
      smsState.busy = false;
      await buySmsNumber();
    } catch (err) {
      smsState.busy = false;
      renderSmsCard();
      setToast("换号失败：" + String(err.message || err), "err");
    }
  }

  async function cancelSmsOrder() {
    const ord = smsState.order;
    if (!ord || smsState.busy) return;
    smsState.busy = true;
    stopSmsPoll();
    renderSmsCard();
    setToast(`正在取消订单 #${ord.id} 并退费…`);
    try {
      await api.invoke("fivesim_cancel", { orderId: ord.id });
      smsState.order = { ...ord, status: "CANCELED" };
      setToast(`✓ 订单 #${ord.id} 已取消退费`, "ok");
      refreshSmsBalanceSilent();
    } catch (err) {
      setToast("取消失败：" + String(err.message || err), "err");
    } finally {
      smsState.busy = false;
      renderSmsCard();
    }
  }

  async function finishSmsOrder() {
    const ord = smsState.order;
    if (!ord || smsState.busy) return;
    smsState.busy = true;
    stopSmsPoll();
    renderSmsCard();
    try {
      await api.invoke("fivesim_finish", { orderId: ord.id });
      smsState.order = { ...ord, status: "FINISHED" };
      setToast(`✓ 订单 #${ord.id} 已标记完成`, "ok");
    } catch (err) {
      setToast("标记完成失败：" + String(err.message || err), "err");
    } finally {
      smsState.busy = false;
      renderSmsCard();
    }
  }

  async function tick() {
    if (tickBusy || !state) return;
    tickBusy = true;
    try {
      const res = await api.invoke("totp_tick");
      if (res && state && res.accountId === state.accountId) {
        state.totp = res.totp;
        state.running = res.running;
        state.rtAuthorized = res.rtAuthorized;
        state.rtHasToken = res.rtHasToken;
        state.rtLastError = res.rtLastError;
        state.checkStatus = res.checkStatus;
        state.pingStatus = res.pingStatus;
        state.tierLabel = res.tierLabel;
        state.ineligibleCode = res.ineligibleCode;
        state.oauthPending = res.oauthPending;
        state.autofillActive = res.autofillActive;
        if (Array.isArray(res.tags)) state.tags = res.tags;
        if (res.ageStatus) state.ageStatus = res.ageStatus;
        renderTotpOnly(res.totp);
        renderBlockerBar();
        renderStatusFooter();
      }
    } catch { /* ignore */ } finally {
      tickBusy = false;
    }
  }

  // Controls
  byId("f-prev").addEventListener("click", () => api.invoke("step", { delta: -1 }).then(renderAll).catch(() => {}));
  byId("f-next").addEventListener("click", () => api.invoke("step", { delta: 1 }).then(renderAll).catch(() => {}));
  byId("f-op-down").addEventListener("click", () => {
    const next = Math.max(0.55, ((state?.opacity || 0.96) - 0.08));
    api.invoke("set_opacity", { opacity: next }).catch(() => {});
  });
  byId("f-op-up").addEventListener("click", () => {
    const next = Math.min(1.0, ((state?.opacity || 0.96) + 0.08));
    api.invoke("set_opacity", { opacity: next }).catch(() => {});
  });
  byId("f-pin").addEventListener("click", () => api.invoke("toggle_pin").catch(() => {}));
  byId("f-compact").addEventListener("click", () => api.invoke("toggle_compact").catch(() => {}));
  byId("f-close").addEventListener("click", () => api.invoke("close").catch(() => {}));

  // Copy & Single-Field Fill buttons
  byId("btn-copy-email").addEventListener("click", () => copyValue(state?.email, "邮箱", byId("btn-copy-email")));
  byId("btn-fill-email").addEventListener("click", () => fillField("email", "邮箱", byId("btn-fill-email")));

  byId("btn-toggle-pass").addEventListener("click", () => {
    if (!state?.password) return;
    revealPassword = !revealPassword;
    renderAll(state);
  });
  byId("btn-copy-pass").addEventListener("click", () => copyValue(state?.password, "登录密码", byId("btn-copy-pass")));
  byId("btn-fill-pass").addEventListener("click", () => fillField("password", "登录密码", byId("btn-fill-pass")));

  byId("btn-copy-recovery").addEventListener("click", () => copyValue(state?.recoveryEmail, "辅助邮箱", byId("btn-copy-recovery")));
  byId("btn-fill-recovery").addEventListener("click", () => fillField("recovery", "辅助邮箱", byId("btn-fill-recovery")));

  const copyLiveCode = () => {
    const raw = byId("f-totp-code").dataset.rawCode || "";
    if (!raw) return;
    copyValue(raw, " 2FA 动态码 " + raw, byId("btn-copy-totp"));
  };
  byId("btn-copy-totp").addEventListener("click", copyLiveCode);
  byId("f-totp-code").addEventListener("click", copyLiveCode);
  byId("btn-fill-totp").addEventListener("click", () => fillField("totp", " 2FA 动态码", byId("btn-fill-totp")));
  byId("btn-copy-secret").addEventListener("click", () => copyValue(state?.totpSecret, " 2FA 原密钥", byId("btn-copy-secret")));

  // Copy RT directly from floating window
  byId("btn-copy-rt").addEventListener("click", async () => {
    const btn = byId("btn-copy-rt");
    btn.disabled = true;
    try {
      const res = await api.invoke("get_rt");
      await navigator.clipboard.writeText(res.refreshToken);
      flashButton(btn, "✓ 已复制");
      setToast(`✓ 已复制完整 RT（${res.refreshToken.length} 字符）`, "ok");
    } catch (err) {
      setToast(String(err.message || err), "err");
    } finally {
      btn.disabled = false;
    }
  });

  // Quick Blocker Tag Toggle buttons
  for (const btn of document.querySelectorAll("#f-blocker-bar .blocker-pill")) {
    btn.addEventListener("click", async () => {
      const tag = btn.dataset.blockerTag;
      if (!tag || !state) return;
      btn.disabled = true;
      try {
        const res = await api.invoke("toggle_tag", { tag });
        if (res?.state) renderAll(res.state);
        else if (Array.isArray(res?.tags)) {
          state.tags = res.tags;
          renderBlockerBar();
        }
        setToast(res?.active ? `✓ 已标记为「${tag}」（已同步主列表）` : `已取消「${tag}」标记`, "ok");
      } catch (err) {
        setToast("标记失败：" + String(err.message || err), "err");
      } finally {
        btn.disabled = false;
      }
    });
  }

  // Continuous Auto-Fill Toggle
  byId("btn-autofill-toggle").addEventListener("click", async () => {
    const btn = byId("btn-autofill-toggle");
    btn.disabled = true;
    try {
      const res = await api.invoke("autofill_toggle");
      if (state) state.autofillActive = Boolean(res?.active);
      renderStatusFooter();
      if (res?.active) {
        setToast("⚡ 自动填登录已开启：正在监听该号 Chrome 登录页…", "ok", true);
      } else {
        setToast("已停止自动填登录");
      }
    } catch (err) {
      setToast(String(err.message || err), "err");
    } finally {
      btn.disabled = false;
    }
  });

  // 5sim 接码交互
  byId("btn-sms-config").addEventListener("click", () => {
    api.invoke("open_fivesim_config").catch(() => {});
    setToast("已在主窗口打开 5sim 配置（保存后浮窗自动同步）");
  });
  byId("btn-sms-buy").addEventListener("click", buySmsNumber);
  byId("btn-sms-rebuy").addEventListener("click", rebuySmsNumber);
  byId("btn-sms-cancel").addEventListener("click", cancelSmsOrder);
  byId("btn-sms-finish").addEventListener("click", finishSmsOrder);
  byId("btn-sms-check").addEventListener("click", () => pollSmsOnce(true));
  const copySmsPhone = () => {
    if (!smsState.order?.phone) return;
    copyValue(smsState.order.phone, " 5sim 手机号 " + smsState.order.phone, byId("btn-sms-copy-phone"));
  };
  const copySmsCode = () => {
    if (!smsState.order?.code) return;
    copyValue(smsState.order.code, " 6 位短信码 " + smsState.order.code, byId("btn-sms-copy-code"));
  };
  byId("f-sms-phone").addEventListener("click", copySmsPhone);
  byId("btn-sms-copy-phone").addEventListener("click", copySmsPhone);
  byId("f-sms-code").addEventListener("click", copySmsCode);
  byId("btn-sms-copy-code").addEventListener("click", copySmsCode);
  window.addEventListener("beforeunload", stopSmsPoll);

  // Verify Antigravity (Cloud Console + google-qr-sms-helper)
  byId("btn-verify-ag").addEventListener("click", async () => {
    const btn = byId("btn-verify-ag");
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = "开启中…";
    setToast("正在打开 Cloud Console 并启用 google-qr-sms-helper 插件…", "", true);
    try {
      const res = await api.invoke("verify_antigravity", { autoFill: false });
      const extra = res?.restartedWindow ? "（已热重启加载插件）" : "";
      setToast(`✓ 已打开 Cloud Console（降级插件已就绪${extra}）`, "ok");
      await tick();
    } catch (err) {
      setToast("验证启动失败：" + String(err.message || err), "err");
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Chrome & OAuth buttons
  byId("btn-open-chrome").addEventListener("click", async () => {
    const btn = byId("btn-open-chrome");
    btn.disabled = true;
    try {
      const next = await api.invoke("open_chrome");
      if (next) renderAll(next);
      setToast("✓ 已拉起该账号的独立 Chrome", "ok");
    } catch (err) {
      setToast(String(err.message || err), "err");
    } finally {
      btn.disabled = false;
    }
  });

  byId("btn-start-oauth").addEventListener("click", async () => {
    const btn = byId("btn-start-oauth");
    btn.disabled = true;
    try {
      if (state?.oauthPending) {
        await api.invoke("cancel_oauth");
        setToast("已取消本次网页授权");
      } else {
        await api.invoke("start_oauth", { autoFill: true });
        setToast("⚡ 已拉起独立 Chrome 并开启自动填登录，请留意浏览器…", "ok", true);
      }
      await tick();
    } catch (err) {
      setToast(String(err.message || err), "err");
    } finally {
      btn.disabled = false;
    }
  });

  // Push events
  api.onStateUpdate((payload) => renderAll(payload));
  api.onOAuthEvent((payload) => {
    if (payload?.status === "success") {
      setToast(`✓ ${payload.email} 授权成功，RT 已入库！可点「复制 RT」`, "ok");
    } else if (payload?.status === "error") {
      setToast("授权失败：" + (payload.error || "未知错误"), "err");
    } else if (payload?.status === "cancelled") {
      setToast("已取消网页授权");
    }
    tick();
  });
  api.onAutofillEvent((payload) => {
    if (!payload) return;
    if (state && payload.accountId === state.accountId) {
      state.autofillActive = Boolean(payload.active);
      renderStatusFooter();
    }
    const tone = payload.phase === "warn" ? "warn"
      : (payload.phase === "filled" || payload.phase === "consent" || payload.phase === "watching") ? "ok"
      : (payload.phase === "stopped" && /验证|暂停/.test(payload.message || "")) ? "warn"
      : "";
    if (payload.message) {
      setToast(payload.message, tone, Boolean(payload.active));
    }
  });

  // Quick searchable account switcher + Running-Only mode
  let switcherAccounts = [];
  const switcherEl = byId("f-switcher");
  const switchSearch = byId("f-switch-search");
  const switchList = byId("f-switch-list");
  const runningOnlyChk = byId("f-running-only");

  function closeSwitcher() {
    if (!switcherEl) return;
    switcherEl.hidden = true;
    byId("f-counter")?.classList.remove("is-open");
  }

  function renderSwitcherList() {
    if (!switchList) return;
    const q = String(switchSearch?.value || "").trim().toLowerCase();
    const onlyRun = Boolean(runningOnlyChk?.checked);
    const rows = switcherAccounts.filter((a) => {
      if (onlyRun && !a.running) return false;
      if (!q) return true;
      return `${a.email} ${a.name || ""} ${a.accountGroup || ""}`.toLowerCase().includes(q);
    });
    switchList.replaceChildren();
    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "float-switch-empty";
      empty.textContent = onlyRun ? "当前没有正在运行的独立 Chrome 窗口" : "没有匹配的账号";
      switchList.append(empty);
      return;
    }
    for (const acc of rows.slice(0, 60)) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "float-switch-item" + (acc.id === state?.accountId ? " is-current" : "");
      const dot = document.createElement("span");
      dot.className = "float-switch-dot" + (acc.running ? " is-running" : "");
      const emailSpan = document.createElement("span");
      emailSpan.className = "float-switch-email mono";
      emailSpan.textContent = acc.email;
      item.append(dot, emailSpan);
      if (acc.accountGroup || acc.running) {
        const tagSpan = document.createElement("span");
        tagSpan.className = "float-switch-tag";
        tagSpan.textContent = acc.running ? "运行中" : acc.accountGroup;
        item.append(tagSpan);
      }
      item.addEventListener("click", async () => {
        closeSwitcher();
        try {
          const next = await api.invoke("select_account", { accountId: acc.id });
          if (next) renderAll(next);
        } catch { /* ignore */ }
      });
      switchList.append(item);
    }
  }

  async function toggleSwitcher() {
    if (!switcherEl) return;
    if (!switcherEl.hidden) {
      closeSwitcher();
      return;
    }
    if (state?.compact) {
      await api.invoke("toggle_compact").catch(() => {});
    }
    try {
      switcherAccounts = await api.invoke("list_accounts");
    } catch {
      switcherAccounts = [];
    }
    if (switchSearch) switchSearch.value = "";
    renderSwitcherList();
    switcherEl.hidden = false;
    byId("f-counter")?.classList.add("is-open");
    switchSearch?.focus();
  }

  byId("f-counter")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleSwitcher();
  });
  switchSearch?.addEventListener("input", renderSwitcherList);
  runningOnlyChk?.addEventListener("change", async () => {
    try {
      const next = await api.invoke("toggle_running_only", { enabled: runningOnlyChk.checked });
      if (next) renderAll(next);
    } catch { /* ignore */ }
    renderSwitcherList();
  });
  document.addEventListener("click", (e) => {
    if (switcherEl && !switcherEl.hidden && !switcherEl.contains(e.target) && e.target !== byId("f-counter")) {
      closeSwitcher();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      toggleSwitcher();
    } else if (e.key === "Escape" && switcherEl && !switcherEl.hidden) {
      closeSwitcher();
    } else if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      byId("f-prev")?.click();
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      byId("f-next")?.click();
    }
  });

  api.invoke("get_state").then(renderAll).catch(() => {});
  setInterval(tick, 1000);
})();
