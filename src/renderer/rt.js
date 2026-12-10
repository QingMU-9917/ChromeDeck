(() => {
  const clock = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
  const manualLabels = {
    unknown: ["未核对", ""],
    unconnected: ["未授权", "neutral"],
    authorized: ["已授权", "positive"],
    needs_review: ["需重新授权", "warning"],
  };

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  function base64ToBlob(base64, mimeType) {
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }

  function init({ byId, node, pill, button, invoke, loadWorkspace, message, getFilteredIds, getSelectedIds, getAutoFloating, getAutoFill, onOpenAutoLogin, getAccountLoginReadiness }) {
    const dialog = byId("rt-dialog");
    const feedback = byId("rt-feedback");
    const statusBox = byId("rt-status");
    const actionsBox = byId("rt-actions");
    const manualScope = byId("rt-manual");
    const importScope = byId("rt-import");
    const autoCreateWrap = byId("rt-autocreate-wrap");
    const oauthBox = byId("rt-oauth-box");
    const oauthHint = byId("rt-oauth-hint");
    const oauthManualInput = byId("rt-oauth-manual-url");
    const postLoginBar = byId("rt-post-login-bar");
    const postLoginText = byId("rt-post-login-text");
    const postLoginRunBtn = byId("rt-post-login-run");
    const postLoginAllBtn = byId("rt-post-login-all");

    const batchDialog = byId("batch-dialog");
    const batchFeedback = byId("batch-feedback");
    const batchLog = byId("batch-log");
    const batchProgressBox = byId("batch-progress-box");

    const statuses = new Map();
    let encryption = false;
    let current = null;
    let busy = false;
    let batchRunning = false;
    let oauthPending = false;
    let oauthAccountId = "";
    let oauthAuthUrl = "";
    let lastSavedRtAccountIds = [];

    function renderPostLoginBar(savedIds = []) {
      const ids = [...new Set((savedIds || []).map(String).filter(Boolean))];
      lastSavedRtAccountIds = ids;
      if (!postLoginBar || !postLoginText || !postLoginRunBtn) return;
      if (ids.length === 0 || typeof onOpenAutoLogin !== "function") {
        postLoginBar.hidden = true;
        return;
      }
      const info = typeof getAccountLoginReadiness === "function"
        ? getAccountLoginReadiness(ids)
        : { withPassword: ids.length, withoutPassword: 0, noBrowser: ids.length };
      if (info.withPassword > 0) {
        const extra = info.withoutPassword > 0 ? `（另有 ${info.withoutPassword} 个未保存密码，需先补密码）` : "";
        postLoginText.textContent = `✓ 本次已绑定 ${ids.length} 个账号的 RT，其中 ${info.withPassword} 个已保存密码，可直接后台屏外自动登录浏览器（不改动 RT）${extra}。`;
        postLoginRunBtn.hidden = false;
        postLoginRunBtn.textContent = `⚡ 后台自动登录刚导入账号 (${info.withPassword})`;
      } else {
        postLoginText.textContent = `✓ 本次已绑定 ${ids.length} 个账号的 RT；这些账号尚未保存登录密码，补齐密码后即可使用后台自动登录浏览器。`;
        postLoginRunBtn.hidden = true;
      }
      postLoginBar.hidden = false;
    }

    function say(text, isError = false) {
      feedback.textContent = text;
      feedback.classList.toggle("rt-error", Boolean(isError));
    }

    function note(text, detail) {
      const item = node("div", "", "rt-kv");
      item.append(node("span", text, "rt-key"), node("span", detail || "—", "rt-value"));
      return item;
    }

    function timeText(value) {
      if (!value) return "";
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? value : clock.format(date);
    }

    function resolveVerifyRound(account) {
      if (!account || account.antigravityState !== "needs_verification") return 0;
      if (Number(account.verifyRound) >= 1) return Math.floor(Number(account.verifyRound));
      const passCount = Math.max(0, Math.floor(Number(account.verifyPassCount) || 0));
      if (passCount >= 1) return passCount + 1;
      if (account.consoleVerified === "verified") return 2;
      return 1;
    }

    function formatVerifyRoundLabel(round) {
      if (round <= 1) return "待一验";
      if (round === 2) return "待二验";
      if (round === 3) return "待三验";
      return `待${round}验`;
    }

    function pillFor(account, opts = {}) {
      const summary = statuses.get(account.id);
      if (!summary) {
        const [label] = manualLabels[account.authorization] || manualLabels.unknown;
        const text = account.authorization === "unknown" ? "RT 未存" : "RT " + label;
        const element = button(text, "chip chip-muted", () => open(account));
        element.title = "还没有保存刷新令牌。点开导入或授权";
        element.setAttribute("aria-label", "RT 凭据 " + account.email);
        return element;
      }

      const basicGeminiOnly = Boolean(opts?.isBasicGeminiOnly) || (
        summary.quotaKind === "basic_gemini" &&
        account.consoleVerified !== "verified" &&
        (Number(account.verifyPassCount) || 0) === 0
      );
      let label = "RT 已存";
      let cls = "chip chip-ok";
      let extraTitle = "";
      if (summary.checkStatus === "available") {
        if (basicGeminiOnly) {
          label = "● 仅基础 Gemini";
          cls = "chip chip-basic-gemini";
          extraTitle = "仅返回基础 Gemini 周额度（无 Claude/GPT 与 5h 桶），尚未确认通过 Cloud Console 一验";
        } else {
          label = summary.pingStatus === "ok" ? "● 实测可用" : "✓ 正常";
          cls = "chip chip-ok";
        }
      } else if (summary.checkStatus === "needs_verification") {
        const round = resolveVerifyRound(account) || 1;
        label = formatVerifyRoundLabel(round);
        cls = round >= 2 ? "chip chip-round2" : "chip chip-warn";
        if (round >= 2) {
          const passCnt = Math.max(1, Number(account.verifyPassCount) || 1);
          extraTitle = `已过 Cloud Console 一验 / 历史通过 ${passCnt} 轮，当前触发第 ${round} 轮验证`;
        } else if (account.consoleVerified === "unverified") {
          extraTitle = "Cloud Console 实测拦一验（未通过一验）";
        } else {
          extraTitle = "尚无通过记录（待一验）";
        }
      } else if (summary.checkStatus === "ineligible") {
        label = summary.ineligibleCode === "UNSUPPORTED_LOCATION" ? "✕ 地区不符" : "✕ 资格不符";
        cls = "chip chip-err";
      } else if (summary.checkStatus === "restricted") {
        const isBanned = summary.pingStatus === "banned"
          || /TOS_VIOLATION|SUSPENDED|DISABLED|封号|停用/i.test((summary.pingReason || "") + " " + (summary.lastError || ""));
        label = isBanned ? "✕ 已封号" : "✕ 已受限";
        cls = "chip chip-err";
      } else if (summary.checkStatus === "token_invalid") {
        label = "✕ RT 失效";
        cls = "chip chip-err";
      } else if (summary.lastError) {
        label = "RT 需重试";
        cls = "chip chip-warn";
      } else if (summary.accessTokenValid) {
        label = "✓ 正常";
        cls = "chip chip-ok";
      }

      const title = [
        summary.tierLabel ? "等级：" + summary.tierLabel : "",
        extraTitle,
        summary.clientTitle || "签发方未记录",
        "令牌 " + (summary.maskedToken || "—"),
        summary.checkedAt ? "检测于 " + timeText(summary.checkedAt) : "",
        summary.quotaCheckedAt ? "额度同步于 " + timeText(summary.quotaCheckedAt) : "",
        summary.lastError ? "原因：" + summary.lastError : "",
        "点开管理 RT / 导出 CPA",
      ].filter(Boolean).join(" · ");
      const element = button(label, cls, () => open(account));
      element.title = title;
      element.setAttribute("aria-label", "RT 凭据 " + account.email);
      return element;
    }

    function renderStatus() {
      statusBox.replaceChildren();
      actionsBox.replaceChildren();
      oauthBox.hidden = !oauthPending;
      if (!current) {
        statusBox.append(
          node("p", `已保存 ${statuses.size} 个账号的 RT 凭据。可直接网页登录授权自动建号，或批量导入/导出给 VPS 上的 CLIProxyAPI (CPA) 使用。`, "cell-secondary full-span"),
        );
        statusBox.append(
          node("p", "凭据库" + (encryption ? "已用 Windows DPAPI 加密。" : "当前未加密，建议在 Windows 账号下使用。"), "cell-secondary full-span"),
        );
        const oauthNewBtn = button(oauthPending ? "等待网页授权中…" : "网页授权登录新号", "button primary", () => startWebOAuth());
        oauthNewBtn.disabled = busy || oauthPending;
        const importAgBtn = button("从本机 Antigravity 导入当前账号 RT", "button", async () => {
          say("正在读取本机 Antigravity state.vscdb…");
          try {
            const res = await invoke("antigravity_import_current", {});
            await loadWorkspace();
            say(`✓ 已从本机 Antigravity 导入 ${res.email}${res.created ? "（已自动建号）" : ""} 的 RT。`);
            message(`✓ 已从本机 Antigravity 导入 ${res.email} 的 RT。`);
          } catch (err) {
            say(String(err.message || err), true);
          }
        });
        const exportCpaBtn = button("导出 CPA 认证包 (.zip)", "button", () => exportCpa(null, true));
        const exportAllBtn = button("导出全部 RT 备份 (.json)", "button", () => exportAll());
        for (const el of [exportCpaBtn, exportAllBtn]) {
          el.disabled = busy || statuses.size === 0;
        }
        actionsBox.append(oauthNewBtn, importAgBtn, exportCpaBtn, exportAllBtn);
        return;
      }

      const summary = statuses.get(current.id);
      byId("rt-account").textContent = current.email;

      if (!summary) {
        statusBox.append(node("p", "这个账号还没有 RT。点下方「网页授权登录」直接拉起该号独立 Chrome 完成登录授权，或下方手动导入。", "cell-secondary full-span"));
        const webAuth = button(oauthPending ? "等待网页授权中…" : "网页授权登录（拉起该号 Chrome）", "button primary", () => startWebOAuth());
        webAuth.disabled = busy || oauthPending;
        actionsBox.append(webAuth);
        return;
      }

      statusBox.append(note("签发方", summary.clientTitle || "未记录"));
      const tokenKv = node("div", "", "rt-kv");
      const tokenValRow = node("div", "", "rt-token-inline");
      tokenValRow.append(
        node("span", summary.maskedToken || "—", "rt-value mono-small"),
        button("复制完整 RT", "copy-chip rt-copy-inline", () => copyRefreshToken()),
      );
      tokenKv.append(node("span", "刷新令牌", "rt-key"), tokenValRow);
      statusBox.append(tokenKv);
      statusBox.append(note("保存时间", summary.savedAt ? timeText(summary.savedAt) : "—"));
      statusBox.append(note("access_token", summary.accessTokenValid
        ? "有效至 " + timeText(summary.expiresAt)
        : "无缓存，操作时自动刷新"));
      statusBox.append(note("最近额度同步", summary.quotaCheckedAt ? timeText(summary.quotaCheckedAt) : "—"));
      statusBox.append(note("凭据存储", summary.encrypted ? "DPAPI 加密" : "明文（无可用加密后端）"));
      if (summary.tierLabel) {
        statusBox.append(note("会员等级", summary.tierLabel));
      }
      if (summary.checkStatus) {
        const statusMap = {
          available: summary.pingStatus === "ok" ? "🚀 已通过验证且发消息实测可用" : "🚀 已通过反重力验证（可用）",
          needs_verification: "⚠ 尚未通过反重力验证（VALIDATION_REQUIRED）",
          ineligible: summary.ineligibleCode === "UNSUPPORTED_LOCATION" ? "✕ 地区不支持（UNSUPPORTED_LOCATION）" : "✕ 资格不符",
          restricted: "🚫 账号已封号 / 服务停用",
          token_invalid: "✕ RT 令牌已失效",
        };
        statusBox.append(note("反重力检测结论", statusMap[summary.checkStatus] || summary.checkStatus));
      }
      if (summary.pingStatus) {
        const pingDesc = summary.pingStatus === "ok"
          ? `✓ 回复正常（${summary.pingModel || "flash"}${summary.pingLatencyMs ? ` · ${summary.pingLatencyMs}ms` : ""}）`
          : (summary.pingStatus === "rate_limited"
            ? `⚠ 429 额度上限/限流（账号未封禁 · ${summary.pingModel || "flash"}）`
            : (summary.pingStatus === "banned"
              ? `🚫 已封号/停用（${summary.pingReason || "403"}）`
              : `${summary.pingStatus}${summary.pingReason ? " (" + summary.pingReason + ")" : ""}`));
        statusBox.append(note("实测对话活检", pingDesc));
      }
      if (summary.projectId) {
        statusBox.append(note("Antigravity Project", summary.projectId));
      }
      if (summary.lastError) {
        const error = note("最近诊断", summary.lastError);
        error.classList.add("rt-kv-error");
        statusBox.append(error);
      }

      const checkBtn = button("⚡ 测 RT / 查验证", "button primary", () => runCheck());
      const quota = button("拉取额度", "button", () => runQuota());
      const autoLoginBtn = typeof onOpenAutoLogin === "function"
        ? button("⚡ 后台登录浏览器", "button", () => {
            const target = current;
            if (!target) return;
            dialog.close();
            onOpenAutoLogin([target.id], target.email);
          })
        : null;
      const copyRtBtn = button("复制 RT", "button", () => copyRefreshToken(copyRtBtn));
      const webReauth = button(oauthPending ? "等待授权中…" : "重新网页授权", "button", () => startWebOAuth());
      const refresh = button("刷新凭据", "button", () => runRefresh());
      const exportOneCpa = button("导出 CPA (.json)", "button", () => exportCpa([current.id], false));
      const exportBackup = button("备份全部 RT", "text-button", () => exportAll());
      const remove = button("删除", "text-button danger", () => removeToken());
      const actionItems = [checkBtn, quota];
      if (autoLoginBtn) actionItems.push(autoLoginBtn);
      actionItems.push(copyRtBtn);
      if (summary.validationUrl) {
        actionItems.push(button("打开官方验证链接", "button", () => openValidationUrl()));
      }
      actionItems.push(webReauth, refresh, exportOneCpa, exportBackup, remove);
      for (const element of actionItems) {
        element.disabled = busy || oauthPending;
        actionsBox.append(element);
      }
    }

    function fillManualDefaults(clientLabel) {
      byId("rt-client-label").value = clientLabel;
      toggleCustom();
    }

    function toggleCustom() {
      const custom = byId("rt-client-label").value === "custom";
      for (const field of document.querySelectorAll(".rt-custom")) field.hidden = !custom;
    }

    async function copyRefreshToken(btn) {
      if (!current) return;
      try {
        const res = await invoke("rt_get_secret", { accountId: current.id });
        await navigator.clipboard.writeText(res.refreshToken);
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已复制";
          setTimeout(() => { btn.textContent = orig; }, 1400);
        }
        say(`已复制 ${current.email} 的完整 refresh_token（共 ${res.refreshToken.length} 字符），可直接粘贴使用。`);
        message(`已复制 ${current.email} 的完整 RT。`);
      } catch (error) {
        say("复制 RT 失败：" + String(error.message || error), true);
      }
    }

    async function startWebOAuth() {
      if (busy || oauthPending) return;
      const clientLabel = byId("rt-client-label").value || "antigravity";
      const openFloating = getAutoFloating ? getAutoFloating() : true;
      const autoFill = current ? (getAutoFill ? getAutoFill() : true) : false;
      oauthManualInput.value = "";
      say("正在拉起浏览器进入 Google 网页授权…");
      try {
        const res = await invoke("rt_oauth_start", {
          accountId: current ? current.id : "",
          clientLabel,
          clientId: clientLabel === "custom" ? byId("rt-client-id").value : "",
          clientSecret: clientLabel === "custom" ? byId("rt-client-secret").value : "",
          openFloating,
          autoFill,
        });
        oauthPending = true;
        oauthAccountId = current ? current.id : "";
        oauthAuthUrl = res.authUrl || "";
        oauthHint.textContent = current
          ? `已拉起 ${current.email} 的独立 Chrome（${autoFill ? "已开启自动填登录，" : ""}回调端口 ${res.port}）。请在浏览器中确认完成并点击「允许」，RT 自动入库。`
          : `已拉起全新干净的独立 Chrome（不污染日常浏览器，回调端口 ${res.port}）。完成登录后将自动建号、保存 RT 并直接沿用该隔离 Profile！`;
        say("请在刚打开的浏览器页面完成 Google 授权…");
        renderStatus();
      } catch (error) {
        oauthPending = false;
        oauthAccountId = "";
        oauthAuthUrl = "";
        say(String(error.message || error), true);
        renderStatus();
      }
    }

    async function quickAuth(account, openFloating = true, autoFill = true) {
      if (!account) return;
      message(`正在拉起 ${account.email} 的独立 Chrome 进入 Google 授权页…`);
      try {
        const res = await invoke("rt_oauth_start", {
          accountId: account.id,
          clientLabel: "antigravity",
          openFloating: openFloating !== false,
          autoFill: autoFill !== false,
        });
        oauthPending = true;
        oauthAccountId = account.id;
        oauthAuthUrl = res.authUrl || "";
        oauthHint.textContent = `已拉起 ${account.email} 的独立 Chrome（${autoFill !== false ? "已开启自动填登录，" : ""}回调端口 ${res.port}）。请在浏览器中完成登录并点击「允许」，完成后自动入库。`;
        const notes = [];
        if (openFloating !== false) notes.push("已弹小浮窗");
        if (autoFill !== false) notes.push("已开启自动填登录");
        message(`已拉起 ${account.email} 的独立 Chrome 授权页${notes.length ? "（" + notes.join(" · ") + "）" : ""}，完成同意后 RT 自动入库。`);
        await loadWorkspace();
      } catch (error) {
        oauthPending = false;
        oauthAccountId = "";
        oauthAuthUrl = "";
        message(String(error.message || error), true);
      }
    }

    if (window.accountWorkspace.onOAuthEvent) {
      window.accountWorkspace.onOAuthEvent(async (payload) => {
        oauthPending = false;
        oauthAccountId = "";
        oauthAuthUrl = "";
        oauthManualInput.value = "";
        if (payload?.status === "success") {
          const extra = payload.mismatch
            ? `\n注意：实际授权邮箱为 ${payload.identityEmail}，与该行记录的 ${payload.email} 不一致。`
            : "";
          const createdNote = payload.createdAccount ? "（已自动新建账号）" : "";
          say(`授权成功！已为 ${payload.email} 保存 RT${createdNote}，现在可直接点「拉取额度」。${extra}`, Boolean(payload.mismatch));
          message(`网页授权成功：${payload.email} 的 RT 已加密保存${createdNote}。`);
        } else if (payload?.status === "cancelled") {
          say("已取消网页授权。");
          message("已取消本次网页授权。");
        } else if (payload?.status === "error") {
          say("网页授权失败：" + (payload.error || "未知错误"), true);
          message("网页授权失败：" + (payload.error || "未知错误"), true);
        }
        try { await loadWorkspace(); } catch { /* ignore */ }
        if (dialog.open) renderStatus();
      });
    }

    function open(account) {
      current = account || null;
      busy = false;
      say("");
      byId("rt-paste").value = "";
      byId("rt-token").value = "";
      byId("rt-client-id").value = "";
      byId("rt-client-secret").value = "";
      renderPostLoginBar([]);
      fillManualDefaults("antigravity");
      manualScope.hidden = !current;
      autoCreateWrap.hidden = Boolean(current);
      importScope.hidden = false;
      byId("rt-title").textContent = current ? "RT 凭据" : "RT 网页授权 / 批量导入 / CPA 导出";
      byId("rt-account").textContent = current ? current.email : `当前共 ${statuses.size} 条已保存 RT`;
      renderStatus();
      if (!dialog.open) dialog.showModal();
    }

    async function guard(action) {
      if (busy) return;
      busy = true;
      renderStatus();
      try {
        await action();
      } catch (error) {
        say(String(error.message || error), true);
      } finally {
        busy = false;
        try {
          await loadWorkspace();
        } catch { /* ignore */ }
        renderStatus();
      }
    }

    function runCheck() {
      return guard(async () => {
        const account = current;
        say("正在测 RT、查反重力额度并发送 1 条极简消息实测是否封号…");
        const res = await invoke("rt_check", { accountId: account.id, livePing: true });
        if (res.checkStatus === "available") {
          const lines = (res.groups || []).map((g) => {
            const five = g.fivePercent == null ? "—" : g.fivePercent + "%";
            const week = g.weekPercent == null ? "—" : g.weekPercent + "%";
            return `${g.group}：5h ${five} · 周 ${week}`;
          });
          const pingNote = res.pingStatus === "ok"
            ? ` · 实测对话通过（${res.pingModel || "flash"} ${res.pingLatencyMs || 0}ms）`
            : (res.pingStatus === "rate_limited" ? " · 实测 429 限流（未封号）" : "");
          say(`✓ ${account.email} 可用（${res.tierLabel || "普通账号"}${pingNote}）！${lines.length ? "\n" + lines.join("\n") : ""}`);
          message(`✓ ${account.email}：实测可用（${res.tierLabel || "普通账号"}${pingNote}）${res.written?.length ? "，已同步 " + res.written.length + " 组额度" : ""}。`);
        } else {
          say(`${account.email}（${res.tierLabel || "普通账号"}）：${res.summaryError || "未通过反重力验证"}`, true);
          message(`${account.email}：${res.summaryError || "未通过反重力验证"}`, true);
        }
      });
    }

    function openValidationUrl() {
      return guard(async () => {
        const account = current;
        await invoke("open_validation_url", { accountId: account.id, openFloating: getAutoFloating ? getAutoFloating() : true });
        say("已用该账号独立 Chrome 打开 Google 返回的官方验证链接。");
      });
    }

    function runQuota() {
      return guard(async () => {
        const account = current;
        say("正在刷新凭据并读取额度…");
        const result = await invoke("rt_quota", { accountId: account.id });
        const lines = result.groups.map((group) => {
          const five = group.fivePercent == null ? "—" : group.fivePercent + "%";
          const week = group.weekPercent == null ? "—" : group.weekPercent + "%";
          return group.group + "：5 小时 " + five + " · 周 " + week;
        });
        say("已写入 " + result.written.length + " 组额度（" + result.host.replace("https://", "") + "）。\n" +
          lines.join("\n") +
          (result.failures.length ? "\n未写入：" + result.failures.map((item) => item.group).join("、") : ""));
        message("已拉取 " + account.email + " 的 Antigravity 额度。");
      });
    }

    function runRefresh() {
      return guard(async () => {
        const account = current;
        say("正在刷新…");
        const result = await invoke("rt_refresh", { accountId: account.id });
        const identity = result.identityEmail
          ? (result.identityEmail === account.email
            ? "账号一致：" + result.identityEmail
            : "注意：令牌属于 " + result.identityEmail + "，与当前账号不一致")
          : (result.identityError ? "读取账号信息失败：" + result.identityError : "未取到账号信息");
        say("凭据可用，access_token 有效至 " + timeText(result.summary.expiresAt) + "。\n" + identity,
          Boolean(result.identityEmail && result.identityEmail !== account.email));
      });
    }

    function exportAll() {
      return guard(async () => {
        const result = await invoke("rt_export");
        if (result.count === 0) throw new Error("凭据库里还没有可导出的记录。");
        triggerDownload(new Blob([result.text], { type: "application/json" }), result.filename);
        say("已导出 " + result.count + " 条明文凭据备份。请自己保管好这个文件。");
      });
    }

    function exportCpa(accountIds, forceZip) {
      return guard(async () => {
        const result = await invoke("rt_export_cpa", { accountIds, forceZip });
        if (result.isZip) {
          triggerDownload(base64ToBlob(result.base64, "application/zip"), result.filename);
          say(`已打包导出 ${result.count} 个 CPA 认证文件（${result.filename}）。解压后放入 VPS 的 /opt/cliproxyapi/auths/ 或在 CPA 网页后台上传即可直接生效！`);
        } else {
          triggerDownload(new Blob([result.text], { type: "application/json" }), result.filename);
          say(`已导出 CPA 认证文件 ${result.filename}。直接在 CPA 网页后台上传或放到 /opt/cliproxyapi/auths/ 即可使用！`);
        }
      });
    }

    function renderMismatchPanel(items) {
      const panel = byId("rt-mismatch-panel");
      if (!panel) return;
      panel.replaceChildren();
      if (!Array.isArray(items) || items.length === 0) {
        panel.hidden = true;
        return;
      }
      panel.hidden = false;
      const head = node("div", `⚠ 拦截到 ${items.length} 条串号 RT（未写入目标账号，可一键纠偏）：`, "rt-mismatch-head");
      panel.append(head);
      for (const item of items) {
        const row = node("div", "", "rt-mismatch-row");
        const desc = node(
          "div",
          `目标：${item.declaredEmail || item.targetEmail || "未指定"} → 实测归属：${item.realEmail}（${item.maskedToken || ""}）`,
          "rt-mismatch-desc",
        );
        const acts = node("div", "", "rt-mismatch-acts");
        const rebindBtn = button(
          item.matchedRealAccountId ? `归位到 ${item.realEmail}` : `新建 ${item.realEmail} 并绑定`,
          "mini-btn",
          async () => {
            rebindBtn.disabled = true;
            try {
              const r = await invoke("rt_import", {
                text: `${item.realEmail},${item.refreshToken}`,
                accountId: "",
                autoCreate: true,
                verifyIdentity: false,
              });
              await loadWorkspace();
              row.remove();
              if (panel.querySelectorAll(".rt-mismatch-row").length === 0) panel.hidden = true;
              say(`✓ 已将该 RT 正确归位到 ${item.realEmail}。`);
              message(`✓ 已将串号 RT 归位到 ${item.realEmail}${r.createdAccounts?.length ? "（已自动建号）" : ""}。`);
            } catch (err) {
              say(String(err.message || err), true);
              rebindBtn.disabled = false;
            }
          },
        );
        acts.append(rebindBtn);
        if (item.targetAccountId) {
          const renameBtn = button(`更正原号邮箱为 ${item.realEmail} 并绑定`, "mini-btn", async () => {
            renameBtn.disabled = true;
            try {
              await invoke("rename_account_email", { accountId: item.targetAccountId, newEmail: item.realEmail });
              await invoke("rt_save", {
                accountId: item.targetAccountId,
                email: item.realEmail,
                refreshToken: item.refreshToken,
                clientLabel: item.clientLabel || "antigravity",
                clientId: item.clientId || "",
                clientSecret: item.clientSecret || "",
                verifyIdentity: true,
              });
              await loadWorkspace();
              row.remove();
              if (panel.querySelectorAll(".rt-mismatch-row").length === 0) panel.hidden = true;
              say(`✓ 已将原账号邮箱更正为 ${item.realEmail} 并成功绑定 RT。`);
              message(`✓ 已更正账号邮箱为 ${item.realEmail} 并绑定 RT。`);
            } catch (err) {
              say(String(err.message || err), true);
              renameBtn.disabled = false;
            }
          });
          acts.append(renameBtn);
        }
        row.append(desc, acts);
        panel.append(row);
      }
    }

    function removeToken() {
      return guard(async () => {
        const account = current;
        const ok = typeof window.appConfirm === "function"
          ? await window.appConfirm(`删除 ${account.email} 的 RT？凭据文件里的这一条会一并移除。`, { title: "删除 RT 凭据", confirmText: "删除", danger: true })
          : window.confirm("删除 " + account.email + " 的 RT？凭据文件里的这一条会一并移除。");
        if (!ok) return;
        await invoke("rt_delete", { accountId: account.id });
        say("已删除该账号的 RT。");
      });
    }

    function importText(text, sourceLabel) {
      return guard(async () => {
        if (!text.trim()) throw new Error("请先粘贴内容或选择文件。");
        const verifyIdentity = byId("rt-verify-identity") ? byId("rt-verify-identity").checked : true;
        renderMismatchPanel([]);
        say(verifyIdentity ? `正在解析并联网核验 ${sourceLabel} 的 RT 归属邮箱…` : `正在解析 ${sourceLabel}…`);
        const result = await invoke("rt_import", {
          text,
          accountId: current ? current.id : "",
          autoCreate: !current && byId("rt-auto-create").checked,
          verifyIdentity,
        });
        const parts = [`解析 ${result.parsed} 条，保存 ${result.saved.length} 条。`];
        if (result.createdAccounts?.length > 0) {
          parts.push("自动新建账号：" + result.createdAccounts.join("、"));
        }
        if (result.saved.length > 0) {
          parts.push("已绑定：" + result.saved.map((item) => item.email).join("、"));
        }
        if (result.mismatched?.length > 0) {
          renderMismatchPanel(result.mismatched);
          parts.push(`⚠ 串号拦截 ${result.mismatched.length} 条（请点击上方卡片一键归位或更正邮箱）`);
        }
        if (result.invalid?.length > 0) {
          parts.push("✕ 失效/核验失败：" + result.invalid
            .map((item) => `${item.email || item.maskedToken}（${item.error}）`)
            .join("、"));
        }
        if (result.unmatched.length > 0) {
          parts.push("未绑定：" + result.unmatched
            .map((item) => (item.email || "无邮箱") + "（" + item.reason + "）")
            .join("、"));
        }
        await loadWorkspace();
        renderPostLoginBar((result.saved || []).map((item) => item.accountId));
        say(parts.join("\n"), Boolean(result.mismatched?.length || result.invalid?.length));
      });
    }

    function manualVerify() {
      return guard(async () => {
        const token = byId("rt-token").value.trim();
        if (!token) throw new Error("请先粘贴 refresh_token 再核验归属。");
        const clientLabel = byId("rt-client-label").value;
        say("正在联网核验该 RT 实际归属的 Google 邮箱…");
        const res = await invoke("rt_verify_token", {
          accountId: current ? current.id : "",
          email: current ? current.email : "",
          refreshToken: token,
          clientLabel,
          clientId: clientLabel === "custom" ? byId("rt-client-id").value : "",
          clientSecret: clientLabel === "custom" ? byId("rt-client-secret").value : "",
        });
        if (res.matched) {
          say(`✓ 核验通过！该 RT 归属账号：${res.realEmail}（与当前账号一致）。`);
        } else {
          say(`⚠ 串号告警！该 RT 实际属于 ${res.realEmail}，与当前账号 ${res.targetEmail} 不一致。`, true);
        }
      });
    }

    function manualSave() {
      return guard(async () => {
        if (!current) throw new Error("先在表格里点某个账号的 RT 再手填。");
        const clientLabel = byId("rt-client-label").value;
        const verifyIdentity = byId("rt-verify-identity") ? byId("rt-verify-identity").checked : true;
        renderMismatchPanel([]);
        if (verifyIdentity) say("正在联网核验 RT 归属邮箱后保存…");
        const res = await invoke("rt_save", {
          accountId: current.id,
          email: current.email,
          refreshToken: byId("rt-token").value,
          clientLabel,
          clientId: clientLabel === "custom" ? byId("rt-client-id").value : "",
          clientSecret: clientLabel === "custom" ? byId("rt-client-secret").value : "",
          verifyIdentity,
        });
        if (res?.mismatch) {
          renderMismatchPanel([res]);
          say(`⚠ 已拦截保存：该 RT 实际属于 ${res.realEmail}，与当前账号 ${res.targetEmail} 不一致！请使用上方按钮一键纠偏。`, true);
          return;
        }
        byId("rt-token").value = "";
        await loadWorkspace();
        renderPostLoginBar([current.id]);
        say(res?.verifiedEmail
          ? `✓ 已核验归属 ${res.verifiedEmail} 并保存，可直接「测 RT」或点上方「后台自动登录」。`
          : "已保存。可以点「刷新凭据」验证，或点上方「后台自动登录」。");
      });
    }

    // ---------------------------------------------------------------- 批量拉额度 / 刷新

    function targetIdsForBatch() {
      const scope = byId("batch-scope").value;
      if (scope === "all") return [...statuses.keys()];
      if (scope === "selected") {
        const selected = getSelectedIds ? getSelectedIds() : [];
        return selected.filter((id) => statuses.has(id));
      }
      const filtered = getFilteredIds ? getFilteredIds() : [];
      return filtered.filter((id) => statuses.has(id));
    }

    function updateBatchCount() {
      const count = targetIdsForBatch().length;
      byId("batch-target-count").textContent = `${count} 个账号`;
      byId("batch-start").disabled = batchRunning || count === 0;
    }

    function openBatch(opts = {}) {
      batchFeedback.textContent = "";
      batchFeedback.classList.remove("rt-error");
      batchLog.hidden = true;
      batchLog.replaceChildren();
      batchProgressBox.hidden = true;
      byId("batch-cancel-run").hidden = true;
      const selected = getSelectedIds ? getSelectedIds() : [];
      if (opts.scope) {
        byId("batch-scope").value = opts.scope;
      } else if (selected.length > 0) {
        byId("batch-scope").value = "selected";
      } else {
        byId("batch-scope").value = "filtered";
      }
      if (opts.mode) byId("batch-mode").value = opts.mode;
      updateBatchCount();
      if (!batchDialog.open) batchDialog.showModal();
    }

    async function startBatch() {
      const ids = targetIdsForBatch();
      if (ids.length === 0 || batchRunning) return;
      batchRunning = true;
      window.bgTaskManager?.start("batch_rt", {
        title: "批量测 RT / 额度",
        dialog: batchDialog,
        bgBtnId: "batch-bg-btn",
        onStop: () => {
          byId("batch-cancel-run").disabled = true;
          batchFeedback.textContent = "正在停止（等待当前账号完成后退出）…";
          invoke("rt_batch_cancel").catch(() => {});
        },
      });
      window.bgTaskManager?.update("batch_rt", { current: 0, total: ids.length, text: `准备开始 (0/${ids.length})…` });
      byId("batch-start").disabled = true;
      byId("batch-cancel-run").hidden = false;
      byId("batch-cancel-run").disabled = false;
      byId("batch-done").disabled = true;
      batchProgressBox.hidden = false;
      batchLog.hidden = true;
      batchLog.replaceChildren();
      batchFeedback.textContent = "正在串行执行，请勿关闭窗口…";
      batchFeedback.classList.remove("rt-error");
      byId("batch-progress-label").textContent = "准备开始…";
      byId("batch-progress-num").textContent = `0 / ${ids.length}`;
      byId("batch-progress-fill").style.width = "0%";

      try {
        const result = await invoke("rt_batch_run", {
          mode: byId("batch-mode").value,
          accountIds: ids,
          delayMs: Number(byId("batch-delay").value) || 1500,
          livePing: byId("batch-live-ping") ? byId("batch-live-ping").checked : true,
        });
        byId("batch-progress-fill").style.width = "100%";
        byId("batch-progress-label").textContent = result.cancelled ? "已手动停止" : "批量执行完成";
        byId("batch-progress-num").textContent = `${result.succeeded.length + result.failed.length} / ${result.total}`;
        const c = result.counts || {};
        const checkSummary = result.mode === "check"
          ? `检测完成：🚀 实测可用 ${c.available || 0} · ⚠ 待验证 ${c.needs_verification || 0} · ✕ 地区/资格不符 ${c.ineligible || 0} · 🚫 封号/受限/失败 ${(c.restricted || 0) + result.failed.length}${result.cancelled ? "（已中断）" : ""}。`
          : `成功 ${result.succeeded.length} 个，失败 ${result.failed.length} 个${result.cancelled ? "（已中断）" : ""}。`;
        batchFeedback.textContent = checkSummary;
        batchFeedback.classList.toggle("rt-error", result.failed.length > 0 && result.succeeded.length === 0);

        const logItems = [];
        if (result.mode === "check") {
          for (const item of result.succeeded) {
            if (item.checkStatus && item.checkStatus !== "available") {
              logItems.push(`${item.email}：${item.summaryError || item.checkStatus}`);
            }
          }
        }
        for (const item of result.failed) {
          logItems.push(`${item.email}：${item.error}`);
        }
        if (logItems.length > 0) {
          batchLog.hidden = false;
          for (const txt of logItems) {
            batchLog.append(node("div", txt, "batch-log-item error"));
          }
        }
        await loadWorkspace();
        window.bgTaskManager?.finish("batch_rt", { summary: checkSummary, isError: result.failed.length > 0 && result.succeeded.length === 0 });
        message(checkSummary);
      } catch (error) {
        batchFeedback.textContent = String(error.message || error);
        batchFeedback.classList.add("rt-error");
        window.bgTaskManager?.finish("batch_rt", { summary: String(error.message || error), isError: true });
      } finally {
        batchRunning = false;
        const bgBtn = byId("batch-bg-btn");
        if (bgBtn) bgBtn.hidden = true;
        byId("batch-cancel-run").hidden = true;
        byId("batch-done").disabled = false;
        updateBatchCount();
      }
    }

    if (window.accountWorkspace.onBatchProgress) {
      window.accountWorkspace.onBatchProgress((payload) => {
        if (!payload || payload.phase !== "running") return;
        const pct = payload.total > 0 ? Math.round((payload.current / payload.total) * 100) : 0;
        byId("batch-progress-label").textContent = `正在处理：${payload.email}`;
        byId("batch-progress-num").textContent = `${payload.current} / ${payload.total}`;
        byId("batch-progress-fill").style.width = pct + "%";
        batchFeedback.textContent = `已成功 ${payload.succeeded} · 失败 ${payload.failed}`;
        window.bgTaskManager?.update("batch_rt", {
          current: payload.current,
          total: payload.total,
          text: `${payload.current}/${payload.total} · ${payload.email}`,
        });
      });
    }

    byId("rt-client-label").addEventListener("change", toggleCustom);
    byId("rt-close").addEventListener("click", () => dialog.close());
    byId("rt-done").addEventListener("click", () => dialog.close());
    byId("rt-oauth-copy-url").addEventListener("click", async () => {
      if (!oauthAuthUrl) return;
      try {
        await navigator.clipboard.writeText(oauthAuthUrl);
        say("已复制 Google 授权链接，可粘贴到任意浏览器窗口打开。");
      } catch {
        say("复制失败，请重试。", true);
      }
    });
    byId("rt-oauth-cancel").addEventListener("click", async () => {
      await invoke("rt_oauth_cancel").catch(() => {});
      oauthPending = false;
      oauthAccountId = "";
      oauthAuthUrl = "";
      renderStatus();
      say("已取消本次网页授权。");
    });
    byId("rt-oauth-manual-submit").addEventListener("click", async () => {
      const val = oauthManualInput.value.trim();
      if (!val) {
        say("请先粘贴 http://localhost:... 回调链接。", true);
        return;
      }
      try {
        await invoke("rt_oauth_manual_callback", { callbackUrl: val });
        say("已提交回调链接，正在换取刷新令牌…");
      } catch (error) {
        say(String(error.message || error), true);
      }
    });
    dialog.addEventListener("close", () => {
      current = null;
      say("");
      busy = false;
      renderPostLoginBar([]);
    });
    postLoginRunBtn?.addEventListener("click", () => {
      const ids = [...lastSavedRtAccountIds];
      dialog.close();
      if (typeof onOpenAutoLogin === "function") {
        onOpenAutoLogin(ids, ids.length === 1 ? "刚绑定 RT 的账号" : `刚导入 RT 的 ${ids.length} 个账号`);
      }
    });
    postLoginAllBtn?.addEventListener("click", () => {
      dialog.close();
      if (typeof onOpenAutoLogin === "function") {
        onOpenAutoLogin(null, "");
      }
    });
    byId("rt-import-run").addEventListener("click", () => importText(byId("rt-paste").value, "粘贴内容"));
    byId("rt-file-button").addEventListener("click", () => byId("rt-file").click());
    byId("rt-file").addEventListener("change", async (event) => {
      const file = event.target.files[0];
      event.target.value = "";
      if (!file) return;
      try {
        const text = await file.text();
        byId("rt-paste").value = text;
        await importText(text, file.name);
      } catch (error) {
        say(String(error.message || error), true);
      }
    });
    byId("rt-manual-verify")?.addEventListener("click", manualVerify);
    byId("rt-manual-save").addEventListener("click", manualSave);

    byId("batch-scope").addEventListener("change", updateBatchCount);
    byId("batch-start").addEventListener("click", startBatch);
    byId("batch-cancel-run").addEventListener("click", async () => {
      byId("batch-cancel-run").disabled = true;
      batchFeedback.textContent = "正在停止（等待当前账号完成后退出）…";
      await invoke("rt_batch_cancel").catch(() => {});
    });
    byId("batch-close").addEventListener("click", () => { if (!batchRunning) batchDialog.close(); });
    byId("batch-done").addEventListener("click", () => { if (!batchRunning) batchDialog.close(); });

    return {
      async refresh() {
        const data = await invoke("rt_status");
        statuses.clear();
        for (const item of data.items) {
          statuses.set(item.accountId, item);
        }
        encryption = data.encrypted;
        return data;
      },
      pillFor,
      open,
      openBatch,
      quickAuth,
      count() {
        return statuses.size;
      },
      isAuthorized(accountId) {
        const summary = statuses.get(accountId);
        if (!summary || !summary.hasToken) return false;
        if (summary.checkStatus === "token_invalid") return false;
        if ((summary.lastError || "").includes("invalid_grant")) return false;
        return true;
      },
      getSummary(accountId) {
        return statuses.get(accountId) || null;
      },
      isOAuthPending(accountId) {
        return Boolean(oauthPending && oauthAccountId === accountId);
      },
      hasToken(accountId) {
        return Boolean(statuses.get(accountId)?.hasToken);
      },
    };
  }

  window.rtPanel = { init };
})();
