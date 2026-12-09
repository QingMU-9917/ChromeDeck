"use strict";

/**
 * 标准 Google OAuth 2.0 本机环回（RFC 8252 + PKCE S256）授权模块。
 *
 * 拉起目标账号自己的独立 Chrome Profile 打开 Google 官方授权页，
 * 用户同意后自动捕获 localhost 回调并用对应账号的网络出口换取 refresh_token。
 */

const crypto = require("node:crypto");
const http = require("node:http");
const rt = require("./rt.cjs");

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const PREFERRED_CALLBACK_PORT = 51121;
const CALLBACK_PATH = "/oauth-callback";
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

const OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
].join(" ");

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkcePair() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function buildAuthUrl({ clientId, redirectUri, state, codeChallenge, loginHint, scope }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    scope: scope || OAUTH_SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    hl: "zh-CN",
  });
  if (loginHint) params.set("login_hint", loginHint);
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

async function exchangeAuthCode({ code, codeVerifier, redirectUri, clientId, clientSecret }, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code_verifier: codeVerifier,
  });

  const response = await doFetch(rt.TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(25000),
  });
  const text = await response.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch { /* ignore */ }

  if (!response.ok || data.error) {
    const desc = data.error_description || text.slice(0, 220);
    throw new rt.RtError(
      `授权码换取令牌失败（${data.error || "HTTP " + response.status}）：${desc}`,
      data.error || "exchange_failed",
    );
  }
  if (!data.refresh_token) {
    throw new rt.RtError(
      "Google 未返回 refresh_token。请确保在授权页点击「允许」，或在 Google 第三方应用页先撤销旧授权后重试。",
      "missing_refresh_token",
    );
  }
  const lifetime = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3599;
  return {
    refreshToken: data.refresh_token,
    accessToken: data.access_token || "",
    expiresAt: new Date(Date.now() + lifetime * 1000).toISOString(),
    scope: data.scope || OAUTH_SCOPES,
    tokenType: data.token_type || "Bearer",
  };
}

function htmlResultPage(ok, title, subtitle) {
  const accent = ok ? "#165e52" : "#99362e";
  const badge = ok ? "✓" : "!";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title} - Chrome 账号工作台</title>
<style>
  body { margin: 0; font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; background: #f5f7f5; color: #232c2b;
         min-height: 100vh; display: grid; place-items: center; }
  .card { background: #fff; border: 1px solid #dce4df; border-radius: 14px; padding: 30px 34px; max-width: 440px;
          text-align: center; box-shadow: 0 14px 40px rgba(22, 94, 82, .08); }
  .mark { width: 48px; height: 48px; border-radius: 50%; background: ${accent}; color: #fff; font-size: 26px;
          font-weight: 700; display: inline-grid; place-items: center; margin-bottom: 14px; }
  h1 { margin: 0 0 8px; font-size: 19px; color: ${accent}; }
  p { margin: 0; color: #5c6a65; font-size: 13px; line-height: 1.6; word-break: break-word; }
</style>
</head>
<body>
  <div class="card">
    <div class="mark">${badge}</div>
    <h1>${title}</h1>
    <p>${subtitle}</p>
  </div>
</body>
</html>`;
}

function listenWithFallback(server, preferredPort) {
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      if (preferredPort !== 0 && (err.code === "EADDRINUSE" || err.code === "EACCES")) {
        server.removeListener("error", onErr);
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(server.address().port));
      } else {
        reject(err);
      }
    };
    server.once("error", onErr);
    server.listen(preferredPort, "127.0.0.1", () => {
      server.removeListener("error", onErr);
      resolve(server.address().port);
    });
  });
}

function parseCallbackUrl(rawUrl, expectedState) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("回调链接格式无效，请粘贴浏览器地址栏里的完整 http://localhost:... 链接。");
  }
  const err = parsed.searchParams.get("error");
  if (err) {
    throw new Error(`Google 返回授权错误：${err}（${parsed.searchParams.get("error_description") || "用户取消或拒绝授权"}）`);
  }
  const state = parsed.searchParams.get("state") || "";
  if (expectedState && state !== expectedState) {
    throw new Error("授权 state 校验不匹配，请重新发起授权。");
  }
  const code = parsed.searchParams.get("code") || "";
  if (!code) {
    throw new Error("回调链接里缺少 code 参数。");
  }
  return { code, state };
}

/**
 * 创建一个一次性的本机 OAuth 2.0 回调会话。
 * 支持自动捕获浏览器重定向，也支持用户手动粘贴回调 URL 兜底完成。
 */
async function startOAuthSession({ clientLabel, clientId, clientSecret, loginHint, scope, preferredPort }) {
  const known = rt.clientByLabel(clientLabel || "antigravity");
  const resolvedId = String(clientId || known?.clientId || "").trim();
  const resolvedSecret = String(clientSecret || known?.clientSecret || "").trim();
  if (!resolvedId || !resolvedSecret) {
    throw new Error("尚未配置 OAuth client_id 或 client_secret。请先在「全局设置 → OAuth 客户端凭据」填写（DPAPI 加密保存），或配置环境变量 CAW_OAUTH_CLIENT_ID / CAW_OAUTH_CLIENT_SECRET。");
  }

  const state = crypto.randomBytes(16).toString("hex");
  const pkce = createPkcePair();
  let settled = false;
  let resolveCode;
  let rejectCode;
  const codePromise = new Promise((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://localhost");
    if (reqUrl.pathname !== CALLBACK_PATH && reqUrl.pathname !== "/callback" && reqUrl.pathname !== "/") {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    try {
      const { code } = parseCallbackUrl(reqUrl.href, state);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlResultPage(true, "授权成功，正在写入工作台", "请回到「Chrome 账号工作台」查看结果，现在可以关闭此标签页。"));
      finish(code, null);
    } catch (error) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlResultPage(false, "授权未完成", String(error.message || error)));
      finish(null, error);
    }
  });

  const port = await listenWithFallback(server, preferredPort ?? PREFERRED_CALLBACK_PORT);
  const redirectUri = `http://localhost:${port}${CALLBACK_PATH}`;
  const authUrl = buildAuthUrl({
    clientId: resolvedId,
    redirectUri,
    state,
    codeChallenge: pkce.challenge,
    loginHint,
    scope: scope || OAUTH_SCOPES,
  });

  const timer = setTimeout(() => {
    finish(null, new Error("网页授权等待超时（5 分钟）。请重新点击「网页授权登录」。"));
  }, FLOW_TIMEOUT_MS);

  function cleanup() {
    clearTimeout(timer);
    try { server.close(); } catch { /* ignore */ }
  }

  function finish(code, error) {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectCode(error);
    else resolveCode(code);
  }

  function submitManualCallback(callbackUrl) {
    const { code } = parseCallbackUrl(callbackUrl, state);
    finish(code, null);
  }

  function cancel() {
    finish(null, new Error("已取消本次网页授权。"));
  }

  async function waitForToken(fetchImpl) {
    const code = await codePromise;
    return exchangeAuthCode(
      {
        code,
        codeVerifier: pkce.verifier,
        redirectUri,
        clientId: resolvedId,
        clientSecret: resolvedSecret,
      },
      fetchImpl,
    );
  }

  return {
    port,
    redirectUri,
    authUrl,
    state,
    clientLabel: clientLabel || "antigravity",
    clientId: resolvedId,
    clientSecret: resolvedSecret,
    waitForToken,
    submitManualCallback,
    cancel,
  };
}

module.exports = {
  OAUTH_SCOPES,
  PREFERRED_CALLBACK_PORT,
  CALLBACK_PATH,
  buildAuthUrl,
  createPkcePair,
  parseCallbackUrl,
  exchangeAuthCode,
  startOAuthSession,
};
