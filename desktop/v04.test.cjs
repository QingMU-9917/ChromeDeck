"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const autofill = require("./autofill.cjs");
const batchImport = require("./batch-import.cjs");
const browser = require("./browser.cjs");
const fingerprint = require("./fingerprint.cjs");
const fivesim = require("./fivesim.cjs");
const oauth = require("./oauth.cjs");
const profileProbe = require("./profile-probe.cjs");
const proxyBridge = require("./proxy-bridge.cjs");
const proxyPoolMod = require("./proxy-pool.cjs");
const rt = require("./rt.cjs");
const secrets = require("./secrets.cjs");
const settingsMod = require("./settings.cjs");
const storeMod = require("./store.cjs");
const verify = require("./verify.cjs");
const { buildZip } = require("./zip.cjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "caw-v04-test-"));
}

function fakeCipher() {
  return {
    available: true,
    encrypt: (text) => "ENC:" + Buffer.from(text, "utf8").toString("base64"),
    decrypt: (val) => {
      assert.ok(val.startsWith("ENC:"));
      return Buffer.from(val.slice(4), "base64").toString("utf8");
    },
  };
}

// ---------------------------------------------------------------- Store & Bugs

test("store: 账号增改删级联清理额度与 Token，且 rt_sync 来源真实落盘", () => {
  const dir = tempDir();
  const store = storeMod.createStore(dir);
  try {
    const acc = store.save({
      email: "Test@Example.com",
      name: "主力一",
      tags: ["主力", "美国"],
      networkMode: "proxy",
      launchUrl: "https://mail.google.com/",
      profileColor: "#2563eb",
    });
    assert.equal(acc.email, "test@example.com");
    assert.equal(acc.launchUrl, "https://mail.google.com/");

    // Bug #1 回归：source = "rt_sync" 必须原样落盘并读回
    store.saveUsage(acc.id, {
      kind: "quota",
      source: "rt_sync",
      observedAt: "2026-12-06T10:00:00.123Z",
      group: "Gemini",
      fivePercent: "85",
      weekPercent: "92",
    });
    store.saveUsage(acc.id, {
      kind: "token",
      observedAt: "2026-12-06T10:01:00Z",
      recordId: "r-1",
      total: "2048",
    });

    const details = store.usageDetails(acc.id);
    assert.equal(details.quotas.length, 1);
    assert.equal(details.quotas[0].source, "rt_sync");
    assert.equal(details.quotas[0].fivePercent, 85);

    // 导出 CSV 再导入另一个空库，无损往返
    const csv = store.exportAccountsCsv();
    assert.match(csv, /test@example\.com/);
    assert.match(csv, /https:\/\/mail\.google\.com\//);

    // ensureByEmail 支持指定 preferredId（用于新号隔离 Profile 直接转正）
    const stagingId = "11111111-2222-4333-8444-555555555555";
    const ensuredNew = store.ensureByEmail("Fresh@Example.com", stagingId);
    assert.equal(ensuredNew.created, true);
    assert.equal(ensuredNew.account.id, stagingId);
    const ensuredExisting = store.ensureByEmail("fresh@example.com", "99999999-9999-4999-8999-999999999999");
    assert.equal(ensuredExisting.created, false);
    assert.equal(ensuredExisting.account.id, stagingId);

    // 删除账号时级联清理 quota_snapshots & token_records
    const deleted = store.deleteAccount(acc.id);
    assert.equal(deleted.email, "test@example.com");
    assert.equal(store.list().length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store: CSV 导入导出往返与非法行整批回滚", () => {
  const dir = tempDir();
  const store = storeMod.createStore(dir);
  try {
    const res = store.importCsv("\uFEFF账号,名称,标签,备注,启动页\r\nUser@Gmail.com,A,\"工作,测试\",\"一行,\r\n两行\",restore\r\n");
    assert.deepEqual(res, { created: 1, updated: 0, unchanged: 0 });
    const acc = store.list()[0];
    assert.equal(acc.email, "user@gmail.com");
    assert.equal(acc.launchUrl, "restore");
    assert.equal(acc.notes, "一行,\r\n两行");

    assert.throws(
      () => store.importCsv("email,订阅到期日\nok@gmail.com,\nbad@gmail.com,2026-02-31"),
      /第 3 行/,
    );
    assert.equal(store.list().length, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store 3.4: CSV 导出导入完整保留 ageStatus 且兼容无该列的旧 CSV", () => {
  const dir1 = tempDir();
  const dir2 = tempDir();
  const dir3 = tempDir();
  const store1 = storeMod.createStore(dir1);
  const store2 = storeMod.createStore(dir2);
  const store3 = storeMod.createStore(dir3);
  try {
    store1.save({ email: "a1@gmail.com", ageStatus: "verified" });
    store1.save({ email: "a2@gmail.com", ageStatus: "needs_verification" });
    store1.save({ email: "a3@gmail.com", ageStatus: "needs_birthday" });
    store1.save({ email: "a4@gmail.com", ageStatus: "unknown" });

    const csv = store1.exportAccountsCsv();
    assert.ok(csv.includes("ageStatus"), "导出的 CSV 表头应包含 ageStatus 列");

    const impRes = store2.importCsv(csv);
    assert.deepEqual(impRes, { created: 4, updated: 0, unchanged: 0 });
    const byEmail = new Map(store2.list().map((a) => [a.email, a.ageStatus]));
    assert.equal(byEmail.get("a1@gmail.com"), "verified");
    assert.equal(byEmail.get("a2@gmail.com"), "needs_verification");
    assert.equal(byEmail.get("a3@gmail.com"), "needs_birthday");
    assert.equal(byEmail.get("a4@gmail.com"), "unknown");

    // 兼容旧 CSV（不含 ageStatus 列）→ 不报错且默认 unknown
    const legacyCsv = "账号,名称,地区\nlegacy@gmail.com,旧号,美国\n";
    const legacyRes = store3.importCsv(legacyCsv);
    assert.deepEqual(legacyRes, { created: 1, updated: 0, unchanged: 0 });
    assert.equal(store3.list()[0].ageStatus, "unknown");
  } finally {
    store1.close();
    store2.close();
    store3.close();
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Secrets & TOTP

test("secrets: RFC 6238 TOTP 动态验证码精确匹配标准向量，且支持 otpauth:// 解析", () => {
  // RFC 6238 Appendix B: key = "12345678901234567890" (Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ)
  // At T = 59s, SHA1 8-digit = 94287082, 6-digit = 287082
  const r6 = secrets.generateTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", { now: 59 * 1000, digits: 6, period: 30 });
  assert.equal(r6.code, "287082");
  assert.equal(r6.remaining, 1);

  const r8 = secrets.generateTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", { now: 59 * 1000, digits: 8, period: 30 });
  assert.equal(r8.code, "94287082");

  const parsed = secrets.parseTotpInput(
    "otpauth://totp/Google:alice@gmail.com?secret=JBSWY3DPEHPK3PXP&issuer=Google&digits=6&period=30",
  );
  assert.equal(parsed.secret, "JBSWY3DPEHPK3PXP");
  assert.equal(parsed.digits, 6);
});

test("secrets: DPAPI 加密存储、代理简写规范化与摘要脱敏", () => {
  const dir = tempDir();
  try {
    const vault = secrets.createSecretsVault({ directory: dir, cipher: fakeCipher() });
    assert.equal(
      secrets.normalizeProxyUrl("198.51.100.10:50100:alice:p@ss"),
      "http://alice:p%40ss@198.51.100.10:50100",
    );
    assert.equal(
      secrets.maskProxyUrl("http://alice:secret@198.51.100.10:50100"),
      "http://***@198.51.100.10:50100",
    );

    vault.put("acc-1", {
      password: "MySuperPassword!",
      totpSecret: "jbsw y3dp ehpk 3pxp",
      recoveryCodes: "12345678\n87654321",
      proxyUrl: "socks5://bob:pw123@1.2.3.4:1080",
    });

    const rawText = fs.readFileSync(vault.file, "utf8");
    assert.ok(!rawText.includes("MySuperPassword"));
    assert.ok(!rawText.includes("JBSWY3DP"));
    assert.ok(!rawText.includes("pw123"));

    const summary = vault.listSummaries();
    assert.equal(summary.items.length, 1);
    assert.equal(summary.items[0].hasPassword, true);
    assert.equal(summary.items[0].hasTotp, true);
    assert.equal(summary.items[0].totpPeriod, 30);
    assert.equal(summary.items[0].proxyDisplay, "socks5://***@1.2.3.4:1080");
    assert.equal(summary.items[0].password, undefined);

    const dec = vault.get("acc-1");
    assert.equal(dec.password, "MySuperPassword!");
    assert.equal(dec.totpSecret, "JBSWY3DPEHPK3PXP");
    assert.equal(dec.proxyUrl, "socks5://bob:pw123@1.2.3.4:1080");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Proxy Bridge (HTTP + SOCKS5 auth)

test("proxy-bridge: 本地代理桥自动注入 HTTP 代理 Basic 认证并透传请求", async () => {
  let receivedAuth = "";
  const mockUpstream = http.createServer((req, res) => {
    receivedAuth = req.headers["proxy-authorization"] || "";
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello-via-http-proxy:" + req.url);
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;

  const mgr = proxyBridge.createProxyBridgeManager();
  try {
    const bridge = await mgr.ensureBridge(`http://u1:p2@127.0.0.1:${upPort}`);
    const body = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: bridge.port,
        method: "GET",
        path: "http://example.test/ping",
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(body, "hello-via-http-proxy:http://example.test/ping");
    assert.equal(receivedAuth, "Basic " + Buffer.from("u1:p2").toString("base64"));
  } finally {
    mgr.closeAll();
    mockUpstream.close();
  }
});

test("proxy-bridge: 本地代理桥支持带账密认证的 SOCKS5 CONNECT 隧道", async () => {
  // Mock echo target
  const echoServer = net.createServer((sock) => {
    sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("ECHO:"), d])));
  });
  await new Promise((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = echoServer.address().port;

  // Mock SOCKS5 server requiring RFC 1929 auth ("suser" / "spass")
  let observedHost = "";
  const mockSocks = net.createServer((sock) => {
    let stage = 0;
    sock.on("data", (buf) => {
      if (stage === 0) {
        assert.equal(buf[0], 0x05);
        sock.write(Buffer.from([0x05, 0x02])); // select user/pass auth
        stage = 1;
      } else if (stage === 1) {
        const uLen = buf[1];
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pLen = buf[2 + uLen];
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        assert.equal(user, "suser");
        assert.equal(pass, "spass");
        sock.write(Buffer.from([0x01, 0x00])); // auth ok
        stage = 2;
      } else if (stage === 2) {
        assert.equal(buf[3], 0x03); // domain ATYP
        const hLen = buf[4];
        observedHost = buf.subarray(5, 5 + hLen).toString("utf8");
        const targetPort = buf.readUInt16BE(5 + hLen);
        const upstream = net.connect({ host: "127.0.0.1", port: targetPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 3;
          sock.pipe(upstream);
          upstream.pipe(sock);
        });
      }
    });
  });
  await new Promise((r) => mockSocks.listen(0, "127.0.0.1", r));
  const socksPort = mockSocks.address().port;

  const mgr = proxyBridge.createProxyBridgeManager();
  try {
    const bridge = await mgr.ensureBridge(`socks5://suser:spass@127.0.0.1:${socksPort}`);
    const response = await new Promise((resolve, reject) => {
      const client = net.connect({ host: "127.0.0.1", port: bridge.port }, () => {
        client.write(`CONNECT localhost:${echoPort} HTTP/1.1\r\nHost: localhost:${echoPort}\r\n\r\n`);
      });
      let connected = false;
      client.on("data", (chunk) => {
        const txt = chunk.toString("utf8");
        if (!connected && txt.includes("200 Connection Established")) {
          connected = true;
          client.write("ping-socks5");
        } else if (connected) {
          client.destroy();
          resolve(txt);
        }
      });
      client.on("error", reject);
    });
    assert.equal(observedHost, "localhost");
    assert.equal(response, "ECHO:ping-socks5");
  } finally {
    mgr.closeAll();
    mockSocks.close();
    echoServer.close();
  }
});

// ---------------------------------------------------------------- RT CPA Export & Bug #4 & Browser Cache

test("rt + zip: CPA 导出格式精确且 loadProject 不再把 allowedTier.id 错当 project", async () => {
  const entry = rt.buildCpaAuthEntry(
    {
      email: "Alice@Gmail.com",
      refreshToken: "1//0f_example_refresh_token_123456",
      accessToken: "ya29.test",
      projectId: "my-gcp-proj",
      expiresAt: "2026-12-07T00:00:00.000Z",
    },
    { proxyUrl: "http://u:p@198.51.100.10:50100" },
  );
  assert.equal(entry.filename, "antigravity-alice_gmail.com.json");
  assert.equal(entry.payload.type, "antigravity");
  assert.equal(entry.payload.project_id, "my-gcp-proj");
  assert.equal(entry.payload.proxy_url, "http://u:p@198.51.100.10:50100");

  const zipBuf = buildZip([{ name: entry.filename, content: JSON.stringify(entry.payload) }]);
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // valid PKZIP magic

  // Bug #4 回归：loadCodeAssist 只返回 allowedTier.id 时不应把它当 project 二次请求
  const bodies = [];
  const fakeFetch = async (url, opts) => {
    bodies.push({ url, body: opts?.body || "" });
    if (url.includes("loadCodeAssist")) {
      return { ok: true, status: 200, json: async () => ({ allowedTier: { id: "free-tier" } }), text: async () => "" };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ groups: [] }) };
  };
  await assert.rejects(() => rt.fetchQuota({}, "ya29.fake", fakeFetch), /两个入口都没有返回额度组/);
  assert.ok(!bodies.some((b) => b.body.includes("free-tier")));
});

test("browser: brandProfile 与 cleanProfileCache 保留登录态且仅删缓存", () => {
  const dir = tempDir();
  try {
    const def = path.join(dir, "Default");
    fs.mkdirSync(path.join(def, "Cache"), { recursive: true });
    fs.mkdirSync(path.join(def, "Network"), { recursive: true });
    fs.writeFileSync(path.join(def, "Cache", "blob1"), "x".repeat(4096));
    fs.writeFileSync(path.join(def, "Network", "Cookies"), "KEEP_SESSION_COOKIES");
    fs.writeFileSync(path.join(def, "Preferences"), JSON.stringify({ existingKey: true }));

    browser.brandProfile(dir, { id: "id-1", email: "a@b.com", name: "美西一号", profileColor: "#2563eb" });
    const prefs = JSON.parse(fs.readFileSync(path.join(def, "Preferences"), "utf8"));
    assert.equal(prefs.existingKey, true);
    assert.equal(prefs.profile.name, "美西一号");
    assert.equal(typeof prefs.browser.theme.user_color2, "number");

    const cleaned = browser.cleanProfileCache(dir);
    assert.ok(cleaned.freedBytes >= 4096);
    assert.equal(fs.existsSync(path.join(def, "Cache")), false);
    assert.equal(fs.readFileSync(path.join(def, "Network", "Cookies"), "utf8"), "KEEP_SESSION_COOKIES");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- OAuth Loopback + PKCE

test("oauth: 本机环回回调服务器自动捕获授权码并携带 PKCE 换取 refresh_token", async () => {
  const sess = await oauth.startOAuthSession({
    clientLabel: "antigravity",
    clientId: "test-client.apps.googleusercontent.com",
    clientSecret: "test-client-secret-value",
    loginHint: "alice@example.test",
    preferredPort: 0,
  });
  try {
    const authUrl = new URL(sess.authUrl);
    assert.equal(authUrl.origin, "https://accounts.google.com");
    assert.equal(authUrl.searchParams.get("login_hint"), "alice@example.test");
    assert.equal(authUrl.searchParams.get("hl"), "zh-CN");
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("access_type"), "offline");
    assert.equal(authUrl.searchParams.get("prompt"), "consent");

    let exchangedBody = "";
    const fakeFetch = async (url, opts) => {
      assert.equal(url, rt.TOKEN_ENDPOINT);
      exchangedBody = String(opts.body || "");
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: "ya29.fresh",
          refresh_token: "1//0f_new_oauth_refresh_token_999999",
          expires_in: 3600,
          scope: oauth.OAUTH_SCOPES,
        }),
      };
    };

    const waitPromise = sess.waitForToken(fakeFetch);
    // 模拟浏览器完成同意后重定向回 localhost 回调
    const cbRes = await fetch(`${sess.redirectUri}?code=test-auth-code-123&state=${sess.state}`);
    assert.equal(cbRes.status, 200);
    const html = await cbRes.text();
    assert.match(html, /授权成功/);

    const token = await waitPromise;
    assert.equal(token.refreshToken, "1//0f_new_oauth_refresh_token_999999");
    assert.equal(token.accessToken, "ya29.fresh");
    assert.match(exchangedBody, /code=test-auth-code-123/);
    assert.match(exchangedBody, /code_verifier=/);
  } finally {
    sess.cancel();
  }
});

test("oauth: 手动粘贴回调链接可用且 state 不匹配时拒绝", async () => {
  const sess = await oauth.startOAuthSession({
    clientLabel: "antigravity",
    clientId: "test-client.apps.googleusercontent.com",
    clientSecret: "test-client-secret-value",
    preferredPort: 0,
  });
  try {
    assert.throws(
      () => sess.submitManualCallback(`${sess.redirectUri}?code=abc&state=wrong_state`),
      /state 校验不匹配/,
    );
    const waitPromise = sess.waitForToken(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: "ya29.m", refresh_token: "1//0f_manual_cb_token_888888", expires_in: 3600 }),
    }));
    sess.submitManualCallback(`${sess.redirectUri}?code=manual-code-777&state=${sess.state}`);
    const token = await waitPromise;
    assert.equal(token.refreshToken, "1//0f_manual_cb_token_888888");
  } finally {
    sess.cancel();
  }
});

// ---------------------------------------------------------------- Batch Cards Import (cards-*.txt)

test("batch-import: 兼容 cards-*.txt 三列/四列/互换列/五列 RT、注释空行及含 -- 密码", () => {
  const sample = [
    "# 注释行应忽略",
    "",
    "Alice@Gmail.com----My--Pass!----JBSWY3DPEHPK3PXP",
    "bob@gmail.com----Pass2----backup@outlook.com----GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
    "carol@gmail.com\tPass3\tJBSWY3DPEHPK3PXP\tcarol.rec@gmail.com\t1//0f_example_refresh_token_abcdef123456",
    "dave@gmail.com|Pass4|dave.rec@outlook.com",
  ].join("\r\n");

  const rows = batchImport.parseBatchCards("\uFEFF" + sample);
  assert.equal(rows.length, 4);

  // 第 1 行：3 列标准 cards-*.txt，且密码里的 -- 未被误切分
  assert.equal(rows[0].email, "alice@gmail.com");
  assert.equal(rows[0].password, "My--Pass!");
  assert.equal(rows[0].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(rows[0].recoveryEmail, "");
  assert.equal(rows[0].refreshToken, "");

  // 第 2 行：第 3/4 列互换（辅助邮箱在前、2FA 密钥在后）自动识别
  assert.equal(rows[1].email, "bob@gmail.com");
  assert.equal(rows[1].recoveryEmail, "backup@outlook.com");
  assert.equal(rows[1].totpSecret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");

  // 第 3 行：Tab 分隔 + 5 列含 RT
  assert.equal(rows[2].email, "carol@gmail.com");
  assert.equal(rows[2].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(rows[2].recoveryEmail, "carol.rec@gmail.com");
  assert.equal(rows[2].refreshToken, "1//0f_example_refresh_token_abcdef123456");

  // 第 4 行：竖线分隔且仅有辅助邮箱无 2FA
  assert.equal(rows[3].email, "dave@gmail.com");
  assert.equal(rows[3].totpSecret, "");
  assert.equal(rows[3].recoveryEmail, "dave.rec@outlook.com");
});

test("batch-import: 非法邮箱或非法 2FA 密钥精确报出行号", () => {
  assert.throws(
    () => batchImport.parseBatchCards("ok@gmail.com----pass----JBSWY3DPEHPK3PXP\nnot-an-email----pass"),
    /第 2 行/,
  );
  assert.throws(
    () => batchImport.parseBatchCards("ok@gmail.com----pass----NOT_VALID_BASE32_0189!"),
    /第 1 行.*2FA 密钥无效/,
  );
  assert.throws(
    () => batchImport.parseBatchCards("  \n# only comments\n"),
    /没有解析出任何账号行/,
  );
});

// ---------------------------------------------------------------- Native UIA Autofill Detection

test("autofill: 精准识别 Google 登录全流程（邮箱 -> 密码 -> 2FA -> 辅邮 -> 授权确认页）且不循环重试", () => {
  const creds = {
    email: "alice@gmail.com",
    password: "Secret#Password1",
    recoveryEmail: "alice.rec@outlook.com",
    hasTotp: true,
  };
  const done = new Set();

  // 1. 邮箱页（含地址栏干扰项，应自动排除）
  const emailSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/identifier?hl=zh-CN",
    title: "登录 - Google 账号 - Google Chrome",
    edits: [
      { index: 0, name: "地址和搜索栏", autoId: "view_1012", isPassword: false, focused: false, value: "accounts.google.com/..." },
      { index: 0, name: "邮箱或电话号码", autoId: "identifierId", isPassword: false, focused: true, value: "" },
    ],
    buttons: [{ index: 0, name: "忘记了电子邮件地址？", autoId: "" }, { index: 1, name: "下一步", autoId: "" }],
  };
  const d1 = autofill.detectPageAction(emailSnap, creds, done);
  assert.equal(d1.action, "fill");
  assert.equal(d1.step, "email");
  assert.equal(d1.value, "alice@gmail.com");
  assert.equal(d1.submitButtonIndex, 1);

  // 已执行过的步骤不会死循环重试
  done.add("email");
  assert.equal(autofill.detectPageAction(emailSnap, creds, done).action, "idle");

  // 2. 密码页
  const pwdSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/challenge/pwd",
    title: "登录 - Google 账号 - Google Chrome",
    edits: [{ index: 0, name: "输入您的密码", autoId: "", isPassword: true, focused: true, value: "" }],
    buttons: [{ index: 0, name: "Next", autoId: "" }],
  };
  const d2 = autofill.detectPageAction(pwdSnap, creds, done);
  assert.equal(d2.action, "fill");
  assert.equal(d2.step, "password");
  assert.equal(d2.value, "Secret#Password1");
  assert.equal(d2.submitButtonIndex, 0);
  done.add("password");

  // 3. 2FA 动态码页
  const totpSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/challenge/totp",
    title: "两步验证 - Google Chrome",
    edits: [{ index: 0, name: "输入验证码", autoId: "totpPin", isPassword: false, focused: true, value: "" }],
    buttons: [{ index: 0, name: "下一步", autoId: "" }],
  };
  const d3 = autofill.detectPageAction(totpSnap, creds, done);
  assert.equal(d3.action, "fill_totp");
  assert.equal(d3.step, "totp");
  assert.equal(d3.submitButtonIndex, 0);
  done.add("totp");

  // 4. 辅助邮箱校验页
  const recSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/challenge/kpe",
    title: "验证身份 - Google Chrome",
    edits: [{ index: 0, name: "输入辅助邮箱", autoId: "knowledge-preregistered-email-response", isPassword: false, focused: true, value: "" }],
    buttons: [{ index: 0, name: "下一步", autoId: "" }],
  };
  const d4 = autofill.detectPageAction(recSnap, creds, done);
  assert.equal(d4.action, "fill");
  assert.equal(d4.step, "recovery");
  assert.equal(d4.value, "alice.rec@outlook.com");
  done.add("recovery");

  // 5. OAuth 同意页（不替用户乱点同意，友好提示）
  const consentSnap = {
    found: true,
    url: "accounts.google.com/signin/oauth/consent?client_id=123",
    title: "登录 - Google Chrome",
    edits: [],
    buttons: [{ index: 0, name: "继续", autoId: "" }],
  };
  assert.equal(autofill.detectPageAction(consentSnap, creds, done).action, "wait_consent");
});

test("autofill: 单页双输入框先填邮箱不提早提交，遇人机验证码立即安全暂停", () => {
  const creds = { email: "u@example.com", password: "pw", recoveryEmail: "", hasTotp: false };
  const bothSnap = {
    found: true,
    url: "app.example.com/login",
    title: "Sign in",
    edits: [
      { index: 0, name: "Email", autoId: "email", isPassword: false, focused: true, value: "" },
      { index: 1, name: "Password", autoId: "password", isPassword: true, focused: false, value: "" },
    ],
    buttons: [{ index: 0, name: "Sign in", autoId: "" }],
  };
  const done = new Set();
  const s1 = autofill.detectPageAction(bothSnap, creds, done);
  assert.equal(s1.step, "email");
  assert.equal(s1.submitButtonIndex, -1); // 关键：同页有密码框时绝不提早点提交
  done.add("email");

  const s2 = autofill.detectPageAction(bothSnap, creds, done);
  assert.equal(s2.step, "password");
  assert.equal(s2.submitButtonIndex, 0);

  // CAPTCHA 暂停守卫
  const capSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/challenge/recaptcha",
    title: "登录 - Google Chrome",
    edits: [{ index: 0, name: "输入图中字符", autoId: "ca", isPassword: false, focused: true, value: "" }],
    buttons: [{ index: 0, name: "下一步", autoId: "" }],
  };
  assert.equal(autofill.detectPageAction(capSnap, creds, new Set()).action, "pause_captcha");

  // Cloud Console /challenge/iap 二维码验证页自动暂停（交由 google-qr-sms-helper 接管），进入 Cloud Console 主页后自动结束
  const iapSnap = {
    found: true,
    url: "accounts.google.com/v3/signin/challenge/iap/qrcode",
    title: "验证身份",
    edits: [],
    buttons: [],
  };
  assert.equal(autofill.detectPageAction(iapSnap, creds, new Set()).action, "pause_captcha");

  const cloudSnap = {
    found: true,
    url: "console.cloud.google.com/welcome/new",
    title: "Google Cloud Console",
    edits: [],
    buttons: [],
  };
  assert.equal(autofill.detectPageAction(cloudSnap, creds, new Set()).action, "done_logged_in");
});

// ---------------------------------------------------------------- Antigravity Verify (Cloud Console + google-qr-sms-helper)

test("verify: 解析可选外部扩展 google-qr-sms-helper 目录支持数据目录外部加载与自定义覆盖", () => {
  assert.equal(verify.ANTIGRAVITY_VERIFY_URL, "https://console.cloud.google.com/");

  const tmpData = tempDir();
  const tmpExt = tempDir();
  try {
    // 1. 数据目录 extensions/google-qr-sms-helper 外部按需加载
    const dataExtDir = path.join(tmpData, "extensions", "google-qr-sms-helper");
    fs.mkdirSync(dataExtDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataExtDir, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "External Data Helper", version: "1.2.1" }),
    );
    const detected = verify.resolveQrSmsHelperDir({ dataDirectory: tmpData });
    assert.ok(detected);
    assert.equal(detected.manifestVersion, 3);
    assert.ok(fs.existsSync(path.join(detected.path, "manifest.json")));

    // 2. 覆盖目录优先
    fs.writeFileSync(
      path.join(tmpExt, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "Custom Helper Test", version: "9.9.9" }),
    );
    const custom = verify.resolveQrSmsHelperDir({ dataDirectory: tmpData, overrideDir: tmpExt });
    assert.equal(custom.path, path.normalize(tmpExt));
    assert.equal(custom.name, "Custom Helper Test");
    assert.equal(custom.version, "9.9.9");
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpExt, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Antigravity Eligibility & Verification Check

test("rt: checkAntigravityAccount 精准区分已过验证 Pro/普通账号、待验证(VALIDATION_REQUIRED+地区不符) 与 TOS 受限", async () => {
  // 1. 已过验证 AI Pro 账号
  const proFetch = async (url) => {
    if (url.includes("loadCodeAssist")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          currentTier: { id: "free-tier", name: "Antigravity" },
          paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
          cloudaicompanionProject: "aicode-consumers",
          isWorkspaceUser: false,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [{ window: "weekly", remainingFraction: 0.9, resetTime: "2026-12-14T00:00:00Z" }],
          },
        ],
      }),
    };
  };
  const rPro = await rt.checkAntigravityAccount({}, "ya29.pro", proFetch);
  assert.equal(rPro.checkStatus, "available");
  assert.equal(rPro.antigravityState, "available");
  assert.equal(rPro.tierLabel, "AI Pro");
  assert.equal(rPro.subscriptionName, "Google AI Pro");
  assert.equal(rPro.projectId, "aicode-consumers");
  assert.equal(rPro.quotaOk, true);
  assert.equal(rPro.groups.length, 1);

  // 2. 未过验证 + UNSUPPORTED_LOCATION（复现真实工作台返回）
  const unverifiedFetch = async (url) => {
    if (url.includes("loadCodeAssist")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          allowedTiers: [{ id: "standard-tier" }],
          ineligibleTiers: [{ reasonCode: "UNSUPPORTED_LOCATION", reasonMessage: "Not available in your location." }],
          isWorkspaceUser: false,
        }),
      };
    }
    return {
      ok: false,
      status: 403,
      text: async () => JSON.stringify({
        error: {
          code: 403,
          message: "Verify your account to continue.",
          status: "PERMISSION_DENIED",
          details: [{
            reason: "VALIDATION_REQUIRED",
            metadata: {
              validation_error_message: "Verify your account to continue.",
              validation_url: "https://accounts.google.com/signin/continue?sarp=1&plt=demo",
            },
          }],
        },
      }),
    };
  };
  const rUnv = await rt.checkAntigravityAccount({}, "ya29.unv", unverifiedFetch);
  assert.equal(rUnv.checkStatus, "needs_verification");
  assert.equal(rUnv.antigravityState, "needs_verification");
  assert.equal(rUnv.validationRequired, true);
  assert.equal(rUnv.validationUrl, "https://accounts.google.com/signin/continue?sarp=1&plt=demo");
  assert.equal(rUnv.ineligibleCode, "UNSUPPORTED_LOCATION");
  assert.equal(rUnv.tierLabel, "普通账号");
  assert.equal(rUnv.quotaOk, false);

  // 3. TOS_VIOLATION 受限账号
  const tosFetch = async (url) => {
    if (url.includes("loadCodeAssist")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ineligibleTiers: [{ reasonCode: "TOS_VIOLATION", reasonMessage: "Account violated terms." }],
        }),
      };
    }
    return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: 403, message: "TOS_VIOLATION" } }) };
  };
  const rTos = await rt.checkAntigravityAccount({}, "ya29.tos", tosFetch);
  assert.equal(rTos.checkStatus, "restricted");
  assert.equal(rTos.antigravityState, "restricted");
});

// ---------------------------------------------------------------- v0.5.0 全局设置、代理池、地区/年龄探测与防关联

test("v0.5.0 settings: 默认值、保存落盘与重载校验", () => {
  const dir = tempDir();
  try {
    const store = settingsMod.createSettingsStore(dir);
    const def = store.get();
    assert.equal(def.defaultLaunchUrl, "");
    assert.equal(def.preventWebRtcLeak, true);
    assert.equal(def.varyWindowSize, true);
    assert.equal(def.enableFingerprintSeed, false);

    const saved = store.save({
      defaultLaunchUrl: "https://mail.google.com/",
      defaultNetworkMode: "proxy",
      defaultProxyId: "px-1",
      autoFloating: false,
      matchRegionLang: true,
      chromePath: "E:\\Tools\\fp\\chrome.exe",
      enableFingerprintSeed: true,
    });
    assert.equal(saved.defaultLaunchUrl, "https://mail.google.com/");
    assert.equal(saved.autoFloating, false);
    assert.equal(saved.matchRegionLang, true);
    assert.equal(saved.enableFingerprintSeed, true);

    const reloaded = settingsMod.createSettingsStore(dir).get();
    assert.deepEqual(reloaded, saved);
    assert.throws(() => store.save({ defaultLaunchUrl: "javascript:alert(1)" }), /启动页/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.5.0 proxy-pool: 批量解析多格式、DPAPI 加密保存、测速更新与删除", () => {
  const dir = tempDir();
  try {
    const parsed = proxyPoolMod.parseProxyLines([
      "# 注释行",
      "美西住宅|http://u1:secret1@198.51.100.10:50100",
      "socks5://u2:secret2@10.0.0.5:1080 #日本节点",
      "192.168.1.9:8080:u3:secret3",
    ].join("\n"));
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].name, "美西住宅");
    assert.equal(parsed[1].name, "日本节点");
    assert.equal(parsed[2].proxyUrl, "http://u3:secret3@192.168.1.9:8080");

    const pool = proxyPoolMod.createProxyPool({ directory: dir, cipher: fakeCipher() });
    const imp = pool.importBatch("美西住宅|http://u1:secret1@198.51.100.10:50100\n日本住宅|socks5://u2:secret2@10.0.0.5:1080");
    assert.equal(imp.created, 2);
    assert.equal(imp.items.length, 2);

    // 确认落盘文件不包含明文密码
    const rawDisk = fs.readFileSync(path.join(dir, "credentials", "proxy-pool.json"), "utf8");
    assert.ok(!rawDisk.includes("secret1"));
    assert.ok(!rawDisk.includes("secret2"));

    // 重复导入同一代理地址应去重更新名称而非重复新增
    const imp2 = pool.importBatch("美西住宅A|http://u1:secret1@198.51.100.10:50100");
    assert.equal(imp2.created, 0);
    assert.equal(imp2.updated, 1);

    const firstId = imp2.items[0].id;
    const probed = pool.updateProbe(firstId, { ok: true, ip: "198.51.100.10", loc: "US", latencyMs: 142 });
    assert.equal(probed.lastOk, true);
    assert.equal(probed.exitRegion, "US");
    assert.equal(probed.latencyMs, 142);

    const secretRec = pool.getSecret(firstId);
    assert.equal(secretRec.proxyUrl, "http://u1:secret1@198.51.100.10:50100");

    assert.equal(pool.remove(firstId), true);
    assert.equal(pool.list().items.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.5.0 profile-probe: Google 服务条款地区/生效日与年龄验证解析", () => {
  const termsZh = profileProbe.parseTermsPage(
    "Google 服务条款\n生效日期：2026年7月30日\n国家/地区版本：孟加拉国\n条款正文...",
    false,
  );
  assert.equal(termsZh.signedIn, true);
  assert.equal(termsZh.country, "孟加拉国");
  assert.equal(termsZh.effectiveDate, "2026-07-30");

  const termsSignedOut = profileProbe.parseTermsPage(
    "Google 服务条款\n生效日期：2026年7月30日\n国家/地区版本：日本",
    true,
  );
  assert.equal(termsSignedOut.signedIn, false);
  assert.equal(termsSignedOut.country, "日本");

  const termsEn = profileProbe.parseTermsPage(
    "Google Terms of Service\nEffective July 30, 2026\nCountry version: United States\n...",
    false,
  );
  assert.equal(termsEn.signedIn, true);
  assert.equal(termsEn.country, "United States");
  assert.equal(termsEn.effectiveDate, "2026-07-30");

  const ageNeeds = profileProbe.parseAgeVerificationPage(
    "https://myaccount.google.com/age-verification?hl=zh-CN",
    "验证您的年龄\n选择如何验证您的年龄\n使用您的身份证件\n使用自拍照",
  );
  assert.equal(ageNeeds.ageStatus, "needs_verification");
  assert.deepEqual(ageNeeds.methods, ["身份证件", "自拍照"]);

  const ageDone = profileProbe.parseAgeVerificationPage(
    "https://myaccount.google.com/age-verification?hl=zh-CN",
    "您的年龄已通过验证",
  );
  assert.equal(ageDone.ageStatus, "verified");

  const ageLoginRedirect = profileProbe.parseAgeVerificationPage(
    "https://accounts.google.com/v3/signin/identifier",
    "登录",
  );
  assert.equal(ageLoginRedirect.signedIn, false);
});

test("v0.5.0 store + browser: createdAt/rowOrder 保留、条款生效日、年龄状态与 WebRTC/分辨率防关联", () => {
  const dir = tempDir();
  const s = storeMod.createStore(dir);
  try {
    const a1 = s.save({ email: "first@example.test", region: "孟加拉国", termsEffectiveDate: "2026-07-30", ageStatus: "needs_verification", proxyId: "px-1" });
    const a2 = s.save({ email: "second@example.test", region: "日本", ageStatus: "verified" });
    assert.ok(a1.createdAt);
    assert.equal(a1.termsEffectiveDate, "2026-07-30");
    assert.equal(a1.ageStatus, "needs_verification");
    assert.equal(a1.proxyId, "px-1");
    assert.ok(a2.rowOrder > a1.rowOrder);

    // 编辑保存保留原 createdAt
    const edited = s.save({ ...a1, name: "一号" }, a1.id);
    assert.equal(edited.createdAt, a1.createdAt);

    // browser 防关联参数确定性校验
    const sz1 = browser.pickWindowSize(a1);
    const sz2 = browser.pickWindowSize(a1);
    assert.deepEqual(sz1, sz2);
    assert.ok(Array.isArray(sz1) && sz1[0] >= 1200 && sz1[1] >= 720);
    assert.equal(browser.pickRegionLang({ region: "日本" }), "ja");
    assert.equal(browser.pickRegionLang({ region: "美国" }), "en-US");
    assert.equal(browser.pickRegionTimezone({ region: "日本" }), "Asia/Tokyo");
    assert.equal(browser.pickRegionTimezone({ region: "美国" }), "America/Los_Angeles");
    assert.equal(browser.pickRegionTimezone({ region: "孟加拉国" }), "Asia/Dhaka");

    const profDir = s.profileDirectory(a1.id);
    browser.brandProfile(profDir, a1, { preventWebRtcLeak: true });
    const prefs = JSON.parse(fs.readFileSync(path.join(profDir, "Default", "Preferences"), "utf8"));
    assert.equal(prefs.webrtc.ip_handling_policy, "disable_non_proxied_udp");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.5.1 batch-import: 一键复制全套(可选RT)与批量导出 TXT/CSV 完整往返", () => {
  const entry = {
    email: "alice@example.test",
    password: "Pass#123",
    totpSecret: "JBSWY3DPEHPK3PXP",
    recoveryEmail: "rec@outlook.com",
    refreshToken: "1//0f_example_refresh_token_1234567890",
    account: {
      email: "alice@example.test",
      name: "美区一号",
      region: "美国",
      termsEffectiveDate: "2026-07-30",
      ageStatus: "verified",
      antigravityState: "available",
      networkMode: "proxy",
      proxyLabel: "美西1 (http://***@1.2.3.4:8080)",
      exitRegion: "US",
      subscription: "Google AI Pro",
      subscriptionExpires: "2027-01-01",
      tags: ["主力", "美区"],
      notes: "第一行,带逗号",
      createdAt: "2026-12-07T08:00:00.000Z",
    },
  };
  const noRtEntry = {
    email: "bob@example.test",
    password: "Pass#456",
    totpSecret: "GEZDGNBVGY3TQOJQ",
    recoveryEmail: "bob.rec@gmail.com",
    refreshToken: "",
    account: { email: "bob@example.test", name: "", region: "日本", tags: [], notes: "" },
  };

  // 1. 不含 RT 全套格式
  const bNoRt = batchImport.formatAccountBundleLine(entry, { includeRt: false });
  assert.equal(bNoRt.line, "alice@example.test----Pass#123----JBSWY3DPEHPK3PXP----rec@outlook.com");
  assert.equal(bNoRt.hasRt, false);

  // 2. 含 RT 全套格式且可被 parseBatchCards 100% 还原
  const bWithRt = batchImport.formatAccountBundleLine(entry, { includeRt: true });
  assert.equal(bWithRt.line, "alice@example.test----Pass#123----JBSWY3DPEHPK3PXP----rec@outlook.com----1//0f_example_refresh_token_1234567890");
  assert.equal(bWithRt.hasRt, true);

  const expTxt = batchImport.buildAccountsExport([entry, noRtEntry], { format: "txt", includeRt: true });
  assert.equal(expTxt.count, 2);
  assert.equal(expTxt.rtCount, 1);
  assert.equal(expTxt.missingRtCount, 1);
  const reParsed = batchImport.parseBatchCards(expTxt.text);
  assert.equal(reParsed.length, 2);
  assert.equal(reParsed[0].email, "alice@example.test");
  assert.equal(reParsed[0].password, "Pass#123");
  assert.equal(reParsed[0].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(reParsed[0].recoveryEmail, "rec@outlook.com");
  assert.equal(reParsed[0].refreshToken, "1//0f_example_refresh_token_1234567890");
  assert.equal(reParsed[1].refreshToken, "");

  // 3. CSV 导出：可选包含 RT，带 UTF-8 BOM 与逗号转义
  const expCsvNoRt = batchImport.buildAccountsExport([entry], { format: "csv", includeRt: false });
  assert.ok(expCsvNoRt.text.startsWith("\ufeff账号,名称,登录密码,2FA密钥,辅助邮箱,"));
  assert.ok(!expCsvNoRt.text.includes("刷新令牌RT"));
  assert.ok(expCsvNoRt.text.includes('"第一行,带逗号"'));

  const expCsvWithRt = batchImport.buildAccountsExport([entry], { format: "csv", includeRt: true });
  assert.ok(expCsvWithRt.text.includes("刷新令牌RT"));
  assert.ok(expCsvWithRt.text.includes("1//0f_example_refresh_token_1234567890"));
});

test("v0.6.0 fivesim: 默认印尼 Virtual66 预设、DPAPI 加密配置、验证码提取与 API 全链路", async () => {
  const dir = tempDir();
  try {
    const store = fivesim.createFiveSimStore({ directory: dir, cipher: fakeCipher() });
    const def = store.getPublic();
    assert.equal(def.country, "indonesia");
    assert.equal(def.operator, "virtual66");
    assert.equal(def.product, "google");
    assert.equal(def.hasApiKey, false);

    // 保存 API Key 加密落盘，不留明文
    const saved = store.save({ apiKey: "5sim_secret_demo_key_9999", maxPrice: 0.08 });
    assert.equal(saved.hasApiKey, true);
    assert.equal(saved.maxPrice, 0.08);
    const rawDisk = fs.readFileSync(path.join(dir, "credentials", "fivesim.json"), "utf8");
    assert.ok(!rawDisk.includes("5sim_secret_demo_key_9999"));

    // 仅改超时不传 apiKey 时应保留原加密密钥
    store.save({ smsTimeoutSec: 120 });
    assert.equal(store.getSecret().apiKey, "5sim_secret_demo_key_9999");
    assert.equal(store.getPublic().smsTimeoutSec, 120);

    // 验证码提取与号码规范化
    assert.equal(fivesim.normalizePhoneNumber("628123456789"), "+628123456789");
    assert.equal(fivesim.extractGoogleSmsCode([{ text: "G-482910 is your Google verification code.", code: "" }])?.code, "482910");
    assert.equal(fivesim.extractGoogleSmsCode([{ text: "Your code", code: "G-771234" }])?.code, "771234");

    // 模拟 5sim REST API（含 HTTP 200 纯文本 no free phones 错误）
    const calls = [];
    const client = fivesim.createFiveSimClient({
      fetchImpl: async (url, opts) => {
        calls.push({ url, auth: opts?.headers?.Authorization || "" });
        if (url.endsWith("/user/profile")) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: "u1", email: "me@example.test", balance: 1.25, rating: 96 }) };
        }
        if (url.includes("/guest/prices")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              indonesia: { google: { virtual66: { cost: 0.0469, count: 2088, rate: 48.97 }, virtual58: { cost: 0.0479, count: 8000, rate: 30.5 } } },
            }),
          };
        }
        if (url.includes("/buy/activation/indonesia/virtual66/google")) {
          if (url.includes("maxPrice=0.01")) {
            return { ok: true, status: 200, text: async () => "no free phones" };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ id: 1158222469, phone: "628123450001", operator: "virtual66", product: "google", country: "indonesia", price: 0.0469, status: "PENDING", sms: [] }),
          };
        }
        if (url.includes("/user/check/1158222469")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ id: 1158222469, phone: "+628123450001", status: "RECEIVED", sms: [{ text: "G-654321 is your Google verification code", code: "654321" }] }),
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 1158222469, status: "FINISHED" }) };
      },
    });

    const prof = await client.getProfile("k1");
    assert.equal(prof.balance, 1.25);

    const prices = await client.getPrices({ country: "indonesia", product: "google" });
    assert.equal(prices.operators[0].operator, "virtual66");
    assert.equal(prices.operators[0].cost, 0.0469);

    await assert.rejects(() => client.buyActivation("k1", { country: "indonesia", operator: "virtual66", product: "google", maxPrice: 0.01 }), /暂无空闲号码/);

    const ord = await client.buyActivation("k1", { country: "indonesia", operator: "virtual66", product: "google", maxPrice: 0.1 });
    assert.equal(ord.id, 1158222469);
    assert.equal(ord.phone, "+628123450001");

    const checked = await client.checkOrder("k1", 1158222469);
    assert.equal(checked.code, "654321");

    await client.finishOrder("k1", 1158222469);
    assert.ok(calls.some((c) => c.auth === "Bearer k1"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.7.0 fingerprint + hard profile isolation: ShardX 配置生成、模板选择、噪声种子与 --shardx 硬隔离目录", () => {
  const dir = tempDir();
  const s = storeMod.createStore(dir);
  try {
    // 1. 默认老账号/新账号锁定正版 chrome，且 shardx 使用独立 --shardx 目录绝不冲突
    const accChrome = s.save({ email: "legacy@example.test", region: "中国" });
    assert.equal(accChrome.browserEngine, "chrome");
    const chromeDir = s.profileDirectory(accChrome.id, "chrome");
    const shardxDir = s.profileDirectory(accChrome.id, "shardx");
    assert.notEqual(chromeDir, shardxDir);
    assert.ok(shardxDir.endsWith(`${accChrome.id}--shardx`));

    // 2. 保存自定义 ShardX 硬件指纹字段并验证写盘 fingerprint.json
    const accFp = s.save({
      email: "fp1@example.test",
      region: "日本",
      browserEngine: "shardx",
      fpCpu: 12,
      fpMemory: 8,
      fpTimezone: "Asia/Tokyo",
      fpLang: "ja-JP",
      fpSeed: 246813579,
    });
    assert.equal(accFp.browserEngine, "shardx");
    assert.equal(accFp.fpCpu, 12);
    assert.equal(accFp.fpMemory, 8);
    assert.equal(accFp.fpTimezone, "Asia/Tokyo");
    assert.equal(accFp.fpLang, "ja-JP");
    assert.equal(accFp.fpSeed, 246813579);

    const fpDir = s.profileDirectory(accFp.id, "shardx");
    const written = fingerprint.writeProfileFingerprint(fpDir, accFp);
    assert.ok(fs.existsSync(written.filePath));
    const parsed = JSON.parse(fs.readFileSync(written.filePath, "utf8"));
    assert.equal(parsed.timezone, "Asia/Tokyo");
    assert.equal(parsed.icu_locale, "ja_JP");
    assert.equal(parsed.navigator.language, "ja-JP");
    assert.equal(parsed.navigator.hardware_concurrency, 12);
    assert.equal(parsed.navigator.device_memory, 8);
    assert.equal(parsed.noise.canvas.enabled, true);
    assert.equal(parsed.noise.canvas.seed, 246813579);
    assert.equal(parsed.noise.webgl.enabled, true);
    assert.equal(parsed.noise.audio.enabled, true);
    assert.equal(parsed.noise.fonts.enabled, true);
    assert.equal(parsed.noise.client_rects.enabled, true);

    // 3. 验证地区自动推导不残留模板默认的波兰语/华沙时区
    const accAuto = s.save({ email: "us-auto@example.test", region: "美国", browserEngine: "shardx" });
    const builtAuto = fingerprint.buildShardXProfileConfig(accAuto);
    assert.equal(builtAuto.summary.timezone, "America/Los_Angeles");
    assert.equal(builtAuto.summary.lang, "en-US");
    assert.notEqual(builtAuto.summary.seed, written.summary.seed);

    // 4. 验证 settings 新增 defaultNewAccountEngine & shardxPath 落盘往返
    const setStore = settingsMod.createSettingsStore(dir);
    assert.equal(setStore.get().defaultNewAccountEngine, "chrome");
    const savedSet = setStore.save({ defaultNewAccountEngine: "shardx", shardxPath: "E:\\runtime\\shardx\\chrome.exe" });
    assert.equal(savedSet.defaultNewAccountEngine, "shardx");
    assert.equal(savedSet.shardxPath, "E:\\runtime\\shardx\\chrome.exe");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.8.0 rt livePing: 1-token 发消息活检精准揪出暗封/停用号、区分 429 限流并验证正常回复", async () => {
  const mkResp = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });
  const okLoad = {
    currentTier: { id: "free-tier", name: "Antigravity" },
    paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
    cloudaicompanionProject: "proj-live-123",
  };
  const okQuota = {
    groups: [{
      displayName: "Gemini Models",
      buckets: [{ window: "5h", remainingFraction: 1.0, resetTime: "2026-12-08T00:00:00Z" }],
    }],
  };

  // 1. 暗封号：loadCodeAssist 与 quota 全部 200 + 100% 额度，但发 1 条消息返回 403 SERVICE_SUSPENDED
  const shadowBannedFetch = async (url, opts) => {
    if (url.includes("loadCodeAssist")) return mkResp(200, okLoad);
    if (url.includes("retrieveUserQuotaSummary")) return mkResp(200, okQuota);
    if (url.includes("fetchAvailableModels")) {
      return mkResp(200, { models: { "gemini-2.5-flash-lite": {}, "gemini-2.5-pro": {} } });
    }
    if (url.includes("generateContent")) {
      const sent = JSON.parse(opts.body);
      assert.equal(sent.model, "gemini-2.5-flash-lite");
      assert.equal(sent.request.generationConfig.maxOutputTokens, 1);
      assert.equal(sent.userAgent, "antigravity");
      assert.ok(String(opts.headers["user-agent"]).startsWith("antigravity/hub/"));
      return mkResp(403, {
        error: {
          code: 403,
          message: "This service has been disabled in this account for violation of Terms of Service.",
          status: "PERMISSION_DENIED",
          details: [{
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "SERVICE_SUSPENDED",
            metadata: { service_suspended_enforcement_id: "enf-999" },
          }],
        },
      });
    }
    throw new Error("unexpected url: " + url);
  };
  const rBan = await rt.checkAntigravityAccount({}, "ya29.shadowban", shadowBannedFetch);
  assert.equal(rBan.checkStatus, "restricted");
  assert.equal(rBan.antigravityState, "restricted");
  assert.equal(rBan.pingStatus, "banned");
  assert.equal(rBan.pingReason, "SERVICE_SUSPENDED");
  assert.match(rBan.summaryError, /已封号|停用/);

  // 2. 429 额度耗尽/限流：绝不能误判为封号
  const rateLimitedFetch = async (url) => {
    if (url.includes("loadCodeAssist")) return mkResp(200, okLoad);
    if (url.includes("retrieveUserQuotaSummary")) return mkResp(200, okQuota);
    if (url.includes("fetchAvailableModels")) return mkResp(200, { models: { "gemini-2.5-flash": {} } });
    if (url.includes("generateContent")) {
      return mkResp(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } });
    }
    throw new Error("unexpected url: " + url);
  };
  const r429 = await rt.checkAntigravityAccount({}, "ya29.rl", rateLimitedFetch);
  assert.equal(r429.checkStatus, "available");
  assert.equal(r429.antigravityState, "available");
  assert.equal(r429.pingStatus, "rate_limited");

  // 3. 正常号（含首个模型 404 自动回退第二个 Flash 模型成功）
  const triedModels = [];
  const healthyFallbackFetch = async (url, opts) => {
    if (url.includes("loadCodeAssist")) return mkResp(200, okLoad);
    if (url.includes("retrieveUserQuotaSummary")) return mkResp(200, okQuota);
    if (url.includes("fetchAvailableModels")) {
      return mkResp(200, { models: { "gemini-2.5-flash-lite": {}, "gemini-2.5-flash": {} } });
    }
    if (url.includes("generateContent")) {
      const sent = JSON.parse(opts.body);
      triedModels.push(sent.model);
      if (sent.model === "gemini-2.5-flash-lite") {
        return mkResp(404, { error: { code: 404, message: "Model not found" } });
      }
      return mkResp(200, { response: { candidates: [{ content: { parts: [{ text: "1" }] } }] } });
    }
    throw new Error("unexpected url: " + url);
  };
  const rOk = await rt.checkAntigravityAccount({}, "ya29.ok", healthyFallbackFetch);
  assert.equal(rOk.checkStatus, "available");
  assert.equal(rOk.pingStatus, "ok");
  assert.equal(rOk.pingModel, "gemini-2.5-flash");
  assert.deepEqual(triedModels, ["gemini-2.5-flash-lite", "gemini-2.5-flash"]);
});

test("v0.9.0 auto-oauth: 全链路页面状态识别、人机/手机验证严格跳过与 OAuth 自动授权确认", () => {
  const autoOAuth = require("./auto-oauth.cjs");
  const creds = {
    email: "alice@gmail.com",
    password: "Secret#123",
    hasTotp: true,
    recoveryEmail: "backup@outlook.com",
  };

  // 1. 邮箱页 -> 自动填邮箱
  const sEmail = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn",
    bodyText: "使用您的 Google 账号登录 电子邮件地址或电话号码",
    inputs: [{ index: 0, type: "email", id: "identifierId", name: "identifier", ariaLabel: "电子邮件地址或电话号码", visible: true }],
    buttons: [{ index: 0, id: "identifierNext", text: "下一步" }],
  }, creds, {});
  assert.equal(sEmail.action, "fill_input");
  assert.equal(sEmail.step, "email");
  assert.equal(sEmail.value, "alice@gmail.com");

  // 2. 密码页 -> 自动填密码（即使顶部存在 data-email 邮箱下拉胶囊也绝不误判为选号页）；密码错误直接 fail
  const sPwd = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/pwd",
    bodyText: "欢迎 alice@gmail.com 输入您的密码",
    inputs: [{ index: 0, type: "password", id: "", name: "Passwd", ariaLabel: "输入您的密码", visible: true }],
    buttons: [{ index: 0, id: "passwordNext", text: "下一步" }],
    chooserEmails: [{ email: "alice@gmail.com" }],
  }, creds, { email: 1 });
  assert.equal(sPwd.action, "fill_input");
  assert.equal(sPwd.step, "password");

  const sPwdWait = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/pwd",
    bodyText: "欢迎 alice@gmail.com 输入您的密码",
    inputs: [{ index: 0, type: "password", id: "", name: "Passwd", ariaLabel: "输入您的密码", visible: true }],
    buttons: [{ index: 0, id: "passwordNext", text: "下一步" }],
    chooserEmails: [{ email: "alice@gmail.com" }],
  }, creds, { email: 1, password: 1 });
  assert.equal(sPwdWait.action, "wait");

  const sWrongPwd = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/pwd",
    bodyText: "密码错误。请重试或点击“忘记密码”以重置密码。",
    errorText: "密码错误",
    inputs: [{ index: 0, type: "password", id: "", name: "Passwd", ariaLabel: "密码", visible: true }],
    buttons: [{ index: 0, id: "passwordNext", text: "下一步" }],
  }, creds, { email: 1, password: 1 });
  assert.equal(sWrongPwd.action, "fail");
  assert.equal(sWrongPwd.code, "wrong_password");

  // 3. 2FA 验证码页 -> 自动填 TOTP（不误判为手机验证）
  const sTotp = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/totp",
    bodyText: "验证您的身份 从 Google 身份验证器获取验证码",
    inputs: [{ index: 0, type: "tel", id: "totpPin", name: "totpPin", ariaLabel: "输入验证码", visible: true }],
    buttons: [{ index: 0, id: "totpNext", text: "下一步" }],
  }, creds, { email: 1, password: 1 });
  assert.equal(sTotp.action, "fill_totp");
  assert.equal(sTotp.step, "totp");

  // 4. 校验方式选择页：有 TOTP 自动点身份验证器；仅剩手机验证时跳过
  const sSelTotp = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/selection",
    bodyText: "选择登录方式",
    options: [
      { index: 0, text: "在手机上点按“是”" },
      { index: 1, text: "从 Google 身份验证器获取验证码" },
    ],
  }, creds, {});
  assert.equal(sSelTotp.action, "click_option");
  assert.equal(sSelTotp.optionIndex, 1);

  const sSelPhoneOnly = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/selection",
    bodyText: "选择登录方式",
    options: [{ index: 0, text: "接收短信验证码" }],
  }, creds, {});
  assert.equal(sSelPhoneOnly.action, "manual_required");

  // 5. 严格安全边界：图形验证码 & 手机扫码验证均立即 manual_required 跳过
  const sCaptcha = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/recaptcha",
    bodyText: "人机验证",
    hasRecaptcha: true,
    inputs: [],
    buttons: [],
  }, creds, {});
  assert.equal(sCaptcha.action, "manual_required");
  assert.equal(sCaptcha.code, "captcha");

  const sQr = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/iap/qrcode",
    bodyText: "扫描二维码 g.co/verify/abc",
    hasQrCode: true,
    inputs: [],
    buttons: [],
  }, creds, {});
  assert.equal(sQr.action, "manual_required");
  assert.equal(sQr.code, "phone_or_qr");

  // 6. 登录后的 Passkey 引导 -> 自动跳过「以后再说」
  const sSpeedbump = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/passkeyenrollment",
    bodyText: "使用通行密钥简化登录",
    inputs: [],
    buttons: [{ index: 0, text: "以后再说" }, { index: 1, text: "继续" }],
  }, creds, {});
  assert.equal(sSpeedbump.action, "click_button");
  assert.equal(sSpeedbump.step, "speedbump");
  assert.equal(sSpeedbump.buttonIndex, 0);

  // 7. Google OAuth 授权确认页（涵盖 v3/firstparty/nativeapp -> v3/consent 两步确认）
  const sNativeApp = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/signin/oauth/v3/firstparty/nativeapp?authuser=0&part=xyz",
    bodyText: "您即将登录 Google Antigravity",
    inputs: [],
    buttons: [{ index: 0, text: "取消" }, { index: 1, text: "登录" }],
  }, creds, {});
  assert.equal(sNativeApp.action, "click_consent");
  assert.equal(sNativeApp.buttonIndex, 1);

  const sConsent = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/signin/oauth/v3/consent?authuser=0&part=xyz",
    bodyText: "选择 Antigravity 可以访问哪些信息",
    inputs: [],
    buttons: [{ index: 0, text: "取消" }, { index: 1, id: "submit_approve_access", text: "继续", isApproveId: true }],
    uncheckedConsentBoxes: 2,
  }, creds, { consent: 1 });
  assert.equal(sConsent.action, "click_consent");
  assert.equal(sConsent.buttonIndex, 1);
  assert.equal(sConsent.checkUncheckedBoxes, true);

  // 7b. 找不到此账号快速 fail
  const sNotFound = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/identifier",
    bodyText: "邮箱或电话号码 找不到此账号 下一步",
    errorText: "找不到此账号",
    inputs: [{ index: 0, type: "email", id: "identifierId", visible: true }],
    buttons: [{ index: 0, id: "identifierNext", text: "下一步" }],
  }, creds, { email: 1 });
  assert.equal(sNotFound.action, "fail");
  assert.equal(sNotFound.code, "account_not_found");

  // 8. 回调完成页 -> 等待 token 交换
  const sCb = autoOAuth.classifyGooglePage({
    url: "http://localhost:52341/oauth-callback?code=4/abc&state=123",
    bodyText: "授权成功",
  }, creds, {});
  assert.equal(sCb.action, "wait_callback");
});

test("v0.10.0 export + family-probe + settings: AGY JSON/SOCKS5 转换、家庭组解析与 8 分钟自动刷额配置", () => {
  // 1. Proxy-Seller :50100 -> socks5 :50101 转换与 AGY 批量上号 JSON 生成
  assert.equal(
    batchImport.formatProxyForExport("http://user1:pass1@203.0.113.10:50100", { convertProxySellerToSocks5: true }),
    "socks5://user1:pass1@203.0.113.10:50101",
  );
  assert.equal(
    batchImport.formatProxyForExport("http://user2:pass2@203.0.113.20:61234", { convertProxySellerToSocks5: true }),
    "http://user2:pass2@203.0.113.20:61234",
  );

  const agy = batchImport.buildAgyBatchJson([
    {
      email: "ok1@gmail.com",
      refreshToken: "1//0f_token_ok1",
      proxyUrl: "http://u1:p1@203.0.113.10:50100",
      account: { antigravityState: "available" },
    },
    {
      email: "banned@gmail.com",
      refreshToken: "1//0f_token_ban",
      proxyUrl: "http://u2:p2@16.8.8.126:50100",
      account: { antigravityState: "restricted" },
    },
    {
      email: "noproxy@gmail.com",
      refreshToken: "1//0f_token_np",
      proxyUrl: "",
      account: { antigravityState: "available" },
    },
  ], { convertProxySellerToSocks5: true, onlyAvailable: true, requireProxy: true });

  assert.equal(agy.count, 1);
  assert.equal(agy.skippedBanned, 1);
  assert.equal(agy.skippedNoProxy, 1);
  const parsedAgy = JSON.parse(agy.text);
  assert.deepEqual(parsedAgy, [{
    email: "ok1@gmail.com",
    refresh_token: "1//0f_token_ok1",
    proxy_url: "socks5://u1:p1@203.0.113.10:50101",
  }]);

  // 2. 纯代理连接串导出自动去重
  const pxLines = batchImport.buildProxyLinesExport([
    { proxyUrl: "http://u1:p1@203.0.113.10:50100" },
    { proxyUrl: "http://u1:p1@203.0.113.10:50100" },
    { proxyUrl: "http://u2:p2@203.0.113.20:61234" },
  ], { convertProxySellerToSocks5: true });
  assert.equal(pxLines.count, 2);
  assert.ok(pxLines.text.includes("socks5://u1:p1@203.0.113.10:50101"));
  assert.ok(pxLines.text.includes("http://u2:p2@203.0.113.20:61234"));

  // 3. Google 家庭组详情页与成员子页纯函数解析
  const fam = profileProbe.parseFamilyDetailsPage({
    href: "https://myaccount.google.com/family/details?hl=zh-CN",
    text: "Google 家人群组\n发送邀请（还剩 3 个名额）\nGoogle AI Ultra\n已使用 0 GB，共 30 TB",
    links: [
      { href: "family/member/g/107352090848777338089", text: "Martian Joie 家人群组管理员" },
      { href: "family/member/g/100562340609149814022", text: "Abby Dubois 成员" },
      { href: "family/member/g/110705355335826506574", text: "Mahesh Megala 成员" },
      { href: "https://calendar.google.com/calendar/r?cid=family01063105527191128989@group.calendar.google.com&authuser=0", text: "家庭活动" },
    ],
  });
  assert.equal(fam.signedIn, true);
  assert.equal(fam.hasFamilyGroup, true);
  assert.equal(fam.familyGroupId, "family01063105527191128989");
  assert.equal(fam.remainingSlots, 3);
  assert.equal(fam.sharedPlan, "Google AI Ultra");
  assert.equal(fam.members.length, 3);
  assert.equal(fam.members[0].role, "manager");
  assert.equal(fam.members[1].role, "member");

  const mem = profileProbe.parseFamilyMemberPage("家庭成员的详细信息\nAbby Dubois\nabby.test@gmail.com\n成员");
  assert.equal(mem.email, "abby.test@gmail.com");

  // 4. store 家庭组字段 & settings 默认 8 分钟自动刷额校验
  const dir = tempDir();
  const s = storeMod.createStore(dir);
  try {
    const saved = s.save({
      email: "mgr@example.test",
      familyGroupId: "family01063105527191128989",
      familyGroupName: "美区 Ultra 1 组",
      familyRole: "manager",
      familySlot: 1,
    });
    assert.equal(saved.familyGroupId, "family01063105527191128989");
    assert.equal(saved.familyGroupName, "美区 Ultra 1 组");
    assert.equal(saved.familyRole, "manager");
    assert.equal(saved.familySlot, 1);

    const cfgStore = settingsMod.createSettingsStore(dir);
    const def = cfgStore.get();
    assert.equal(def.autoQuotaEnabled, true);
    assert.equal(def.autoQuotaIntervalMin, 8);
    const updated = cfgStore.save({ autoQuotaIntervalMin: 12, preferSocks5Export: true });
    assert.equal(updated.autoQuotaIntervalMin, 12);
    assert.equal(updated.preferSocks5Export, true);

    // 5. Gmail 中间带点与 googlemail 别名规范化匹配（非 Gmail 严格保留点号）
    assert.equal(storeMod.canonicalEmailKey("foo.bar@gmail.com"), "foobar@gmail.com");
    assert.equal(storeMod.canonicalEmailKey("F.o.o.Bar+tag@googlemail.com"), "foobar@gmail.com");
    assert.equal(storeMod.canonicalEmailKey("foo.bar@outlook.com"), "foo.bar@outlook.com");

    // 6. 缺生日识别与验证卡点历史分析（无法降级回弹闭环 / 短信后二次人脸 / 缺生日 / 已可用账号不误标）
    const bdayRes = profileProbe.parseAgeVerificationPage("https://myaccount.google.com/interstitials/birthday?flow=1", "Birthday");
    assert.equal(bdayRes.signedIn, true);
    assert.equal(bdayRes.ageStatus, "needs_birthday");

    const hNoDown = profileProbe.analyzeVerificationHistory([
      { url: "https://accounts.google.com/v3/signin/challenge/iap/qrcode?TL=a" },
      { url: "https://accounts.google.com/uplevelingstep/selection?TL=a&idv_xdevice=1" },
      { url: "https://accounts.google.com/signin/continue?plt=1" },
      { url: "https://accounts.google.com/v3/signin/challenge/iap/qrcode?TL=b" },
    ], { antigravityState: "needs_verification" });
    assert.deepEqual(hNoDown.tagsToAdd, ["无法降级"]);

    const hFace = profileProbe.analyzeVerificationHistory([
      { url: "https://myaccount.google.com/interstitials/birthday?flow=1" },
      { url: "https://accounts.google.com/v3/signin/challenge/iap/verify?TL=a" },
      { url: "https://accounts.google.com/uplevelingstep/selection?TL=a" },
      { url: "https://accounts.google.com/uplevelingstep/spinner?TL=a" },
    ], { antigravityState: "needs_verification" });
    assert.deepEqual(hFace.tagsToAdd, ["人脸", "缺生日"]);

    const hAvail = profileProbe.analyzeVerificationHistory([
      { url: "https://accounts.google.com/v3/signin/challenge/iap/verify?TL=a" },
      { url: "https://accounts.google.com/uplevelingstep/selection?TL=a" },
    ], { antigravityState: "available" });
    assert.deepEqual(hAvail.tagsToAdd, []);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profile-probe: parsePaymentProfilePage 精准区分已有付款资料 / 无付款资料 / 未登录", () => {
  const hasZh = profileProbe.parsePaymentProfilePage(
    "https://payments.google.com/gp/w/u/0/home/settings?hl=zh-CN",
    "付款中心 付款用户 管理付款用户 支付资料状态 关闭支付资料",
  );
  assert.deepEqual(hasZh, { signedIn: true, paymentProfileStatus: "has_profile" });

  const hasEn = profileProbe.parsePaymentProfilePage(
    "https://payments.google.com/gp/w/u/0/home/settings",
    "Payments profile status Close payments profile Manage payments users",
  );
  assert.deepEqual(hasEn, { signedIn: true, paymentProfileStatus: "has_profile" });

  const noRedirect = profileProbe.parsePaymentProfilePage(
    "https://payments.google.com/gp/w/u/0/home/signup",
    "payments center Add a payment method Enjoy fast and secure payments",
  );
  assert.deepEqual(noRedirect, { signedIn: true, paymentProfileStatus: "no_profile" });

  const notSigned = profileProbe.parsePaymentProfilePage(
    "https://accounts.google.com/v3/signin/identifier",
    "Sign in",
  );
  assert.deepEqual(notSigned, { signedIn: false, paymentProfileStatus: "unknown" });
});

test("profile-probe: reauthprompt 重验拦截页与 myaccount 钱包页交叉实锤付款资料", () => {
  assert.equal(
    profileProbe.isPaymentReauthPrompt(
      "https://payments.google.com/gp/w/home/reauthprompt?hl=zh-CN&rtrp=/home/settings?hl%3Dzh-CN",
      "付款中心 需完成验证才能查看付款信息 验证是您本人",
    ),
    true,
  );
  assert.equal(
    profileProbe.isPaymentReauthPrompt(
      "https://payments.google.com/gp/w/u/0/home/signup",
      "payments center Add a payment method",
    ),
    false,
  );

  // 已绑卡账号在 myaccount/payments-and-subscriptions 的真实结构
  const withCard = profileProbe.parseMyAccountPaymentsPage(
    "https://myaccount.google.com/payments-and-subscriptions?hl=zh-CN",
    "钱包和订阅 Google 钱包中的支付方式 Mastercard •••• 3459 添加付款方式 管理付款方式 1 订阅 Google One 30 GB 续订日期：2027年1月7日 管理订阅",
    [
      "https://wallet.google.com/?p=paymentmethods&eid=C123",
      "https://myaccount.google.com/paymentmethods/add?ecc=AAA",
      "https://myaccount.google.com/paymentmethods?ecc=BBB",
    ],
  );
  assert.equal(withCard.signedIn, true);
  assert.equal(withCard.hasSavedPaymentMethods, true);
  assert.equal(withCard.hasSetupPrompt, false);
  assert.equal(withCard.hasActiveSubscription, true);
  assert.equal(withCard.paymentProfileStatus, "has_profile");

  // 无付款资料账号在 myaccount 的真实结构（仅 /paymentmethods/add 与 /paymentmethods/addfromalert，无已保存卡）
  const noProfileAccount = profileProbe.parseMyAccountPaymentsPage(
    "https://myaccount.google.com/payments-and-subscriptions?hl=zh-CN",
    "钱包和订阅 继续设置您的账号 在 Google 钱包中添加银行卡 关闭 添加卡 Google 钱包中的支付方式 添加付款方式 Google 钱包设置",
    [
      "https://myaccount.google.com/paymentmethods/addfromalert?ecc=AAA",
      "https://myaccount.google.com/paymentmethods/add?ecc=BBB",
    ],
  );
  assert.equal(noProfileAccount.signedIn, true);
  assert.equal(noProfileAccount.hasSavedPaymentMethods, false);
  assert.equal(noProfileAccount.hasSetupPrompt, true);
  assert.equal(noProfileAccount.paymentProfileStatus, "unknown");

  // 空壳付款资料（无卡，且无继续设置添加卡引导条）
  const emptyProfileAccount = profileProbe.parseMyAccountPaymentsPage(
    "https://myaccount.google.com/payments-and-subscriptions?hl=zh-CN",
    "钱包和订阅 Google 钱包中的支付方式 添加付款方式 Google 钱包设置 订阅 您定期付款的订阅服务",
    ["https://myaccount.google.com/paymentmethods/add?ecc=CCC"],
  );
  assert.equal(emptyProfileAccount.signedIn, true);
  assert.equal(emptyProfileAccount.hasSavedPaymentMethods, false);
  assert.equal(emptyProfileAccount.hasSetupPrompt, false);

  // 未登录跳转到 accounts.google.com
  const signedOutAccount = profileProbe.parseMyAccountPaymentsPage(
    "https://accounts.google.com/v3/signin/confirmidentifier",
    "登录 - Google 账号",
    [],
  );
  assert.equal(signedOutAccount.signedIn, false);

  // 综合裁决测试
  assert.deepEqual(
    profileProbe.resolvePaymentProfileDecision({
      primary: { signedIn: true, paymentProfileStatus: "unknown" },
      reauthPrompted: true,
      myAccount: withCard,
    }),
    { signedIn: true, paymentProfileStatus: "has_profile", reason: "reauth_myaccount_verified" },
  );
  assert.deepEqual(
    profileProbe.resolvePaymentProfileDecision({
      primary: { signedIn: true, paymentProfileStatus: "unknown" },
      reauthPrompted: true,
      myAccount: emptyProfileAccount,
    }),
    { signedIn: true, paymentProfileStatus: "has_profile", reason: "reauth_profile_protected" },
  );
  assert.deepEqual(
    profileProbe.resolvePaymentProfileDecision({
      primary: { signedIn: true, paymentProfileStatus: "unknown" },
      reauthPrompted: true,
      myAccount: noProfileAccount,
    }),
    { signedIn: true, paymentProfileStatus: "unknown", reason: "reauth_ambiguous" },
  );
  assert.deepEqual(
    profileProbe.resolvePaymentProfileDecision({
      primary: { signedIn: true, paymentProfileStatus: "no_profile" },
      reauthPrompted: false,
      myAccount: null,
    }),
    { signedIn: true, paymentProfileStatus: "no_profile", reason: "signup_redirect" },
  );
});

test("store + settings: 付款资料状态、自定义账号分组 CSV 往返与双模式分类配置落盘", () => {
  const d1 = tempDir();
  const d2 = tempDir();
  const s1 = storeMod.createStore(d1);
  const s2 = storeMod.createStore(d2);
  try {
    s1.save({ email: "me1@gmail.com", paymentProfileStatus: "has_profile", accountGroup: "我的主力号" });
    s1.save({ email: "friend1@gmail.com", paymentProfileStatus: "no_profile", accountGroup: "朋友老王" });
    s1.save({ email: "plain@gmail.com", paymentProfileStatus: "unknown", accountGroup: "" });

    const csv = s1.exportAccountsCsv();
    assert.ok(csv.includes("paymentProfileStatus"));
    assert.ok(csv.includes("accountGroup"));

    const res = s2.importCsv(csv);
    assert.deepEqual(res, { created: 3, updated: 0, unchanged: 0 });
    const byEmail = new Map(s2.list().map((a) => [a.email, a]));
    assert.equal(byEmail.get("me1@gmail.com").paymentProfileStatus, "has_profile");
    assert.equal(byEmail.get("me1@gmail.com").accountGroup, "我的主力号");
    assert.equal(byEmail.get("friend1@gmail.com").paymentProfileStatus, "no_profile");
    assert.equal(byEmail.get("friend1@gmail.com").accountGroup, "朋友老王");
    assert.equal(byEmail.get("plain@gmail.com").paymentProfileStatus, "unknown");
    assert.equal(byEmail.get("plain@gmail.com").accountGroup, "");

    const cfgStore = settingsMod.createSettingsStore(d1);
    const saved = cfgStore.save({
      classificationMode: "filter",
      customGroups: [" 我的主力号 ", "朋友老王", "我的主力号", ""],
    });
    assert.equal(saved.classificationMode, "filter");
    assert.deepEqual(saved.customGroups, ["我的主力号", "朋友老王"]);
    const reloaded = cfgStore.get();
    assert.equal(reloaded.classificationMode, "filter");
    assert.deepEqual(reloaded.customGroups, ["我的主力号", "朋友老王"]);
  } finally {
    s1.close();
    s2.close();
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test("settings: 8 套主题配色与自定义主色调校验及持久化", () => {
  const d = tempDir();
  try {
    const cfgStore = settingsMod.createSettingsStore(d);
    assert.equal(cfgStore.get().theme, "cobalt");
    assert.equal(cfgStore.get().customAccent, "");

    const validThemes = ["jade", "cobalt", "amber", "iris", "rose", "obsidian", "aurora", "nordic"];
    for (const t of validThemes) {
      const s = cfgStore.save({ theme: t, customAccent: "#3B82F6" });
      assert.equal(s.theme, t);
      assert.equal(s.customAccent, "#3b82f6");
    }

    const sanitized = cfgStore.save({ theme: "invalid_theme", customAccent: "red" });
    assert.equal(sanitized.theme, "cobalt");
    assert.equal(sanitized.customAccent, "");

    const finalSaved = cfgStore.save({ theme: "obsidian", customAccent: "#10b981" });
    assert.equal(finalSaved.theme, "obsidian");
    assert.equal(cfgStore.get().theme, "obsidian");
    assert.equal(cfgStore.get().customAccent, "#10b981");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("ux-p0-p2: 回收站 DPAPI 加密快照/按批还原/清空，与窗口尺寸/托盘/浮窗偏好持久化", () => {
  const trashMod = require("./trash.cjs");
  const d = tempDir();
  try {
    // 1. 回收站加密落盘与撤销还原
    const trash = trashMod.createTrashStore({ directory: d, cipher: fakeCipher() });
    const bk = trash.backupMany([
      {
        account: { id: "11111111-1111-4111-8111-111111111111", email: "trash1@example.test", name: "一号", accountGroup: "主力", tags: ["美区"] },
        secrets: { password: "SuperSecretPassword!", totpSecret: "JBSWY3DPEHPK3PXP" },
        rt: { refreshToken: "1//0f_trash_token_secret_123456" },
      },
      {
        account: { id: "22222222-2222-4222-8222-222222222222", email: "trash2@example.test", name: "二号", tags: [] },
        secrets: null,
        rt: null,
      },
    ], { reason: "batch_delete" });
    assert.ok(bk.batchId);
    assert.equal(bk.count, 2);

    // 确认磁盘文件不含明文密码和明文 RT
    const diskRaw = fs.readFileSync(trash.file, "utf8");
    assert.ok(!diskRaw.includes("SuperSecretPassword!"));
    assert.ok(!diskRaw.includes("1//0f_trash_token_secret_123456"));

    const list = trash.listSummaries();
    assert.equal(list.length, 2);
    assert.equal(list[0].email, "trash1@example.test");
    assert.equal(list[0].hadSecrets, true);
    assert.equal(list[0].hadRt, true);

    // 单条恢复
    const poppedOne = trash.popEntries({ trashIds: [list[0].trashId] });
    assert.equal(poppedOne.length, 1);
    assert.equal(poppedOne[0].secrets.password, "SuperSecretPassword!");
    assert.equal(poppedOne[0].rt.refreshToken, "1//0f_trash_token_secret_123456");
    assert.equal(trash.listSummaries().length, 1);

    // 按批次恢复剩余条
    const poppedBatch = trash.popEntries({ batchId: bk.batchId });
    assert.equal(poppedBatch.length, 1);
    assert.equal(poppedBatch[0].account.email, "trash2@example.test");
    assert.equal(trash.listSummaries().length, 0);

    // 2. 窗口尺寸 / 托盘 / 浮窗偏好持久化与边界校验
    const cfgStore = settingsMod.createSettingsStore(d);
    assert.equal(cfgStore.get().minimizeToTray, false);
    assert.equal(cfgStore.get().windowBounds, null);
    assert.equal(cfgStore.get().floatingPrefs, null);

    const saved = cfgStore.save({
      minimizeToTray: true,
      windowBounds: { x: 120, y: 80, width: 1440, height: 900, maximized: false },
      floatingPrefs: { x: 960, y: 30, opacity: 0.88, alwaysOnTop: true, runningOnly: true },
    });
    assert.equal(saved.minimizeToTray, true);
    assert.deepEqual(saved.windowBounds, { x: 120, y: 80, width: 1440, height: 900, maximized: false });
    assert.deepEqual(saved.floatingPrefs, { x: 960, y: 30, opacity: 0.88, alwaysOnTop: true, runningOnly: true, compact: false });

    // 异常超小尺寸应自动置 null
    const bad = cfgStore.save({ windowBounds: { width: 100, height: 100 } });
    assert.equal(bad.windowBounds, null);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("phase2: 安全修改邮箱（默认拦截 / 显式放行 / 重复邮箱拒绝 / 保留 UUID 与关联数据）", () => {
  const storeMod = require("./store.cjs");
  const d = tempDir();
  const store = storeMod.createStore(d);
  try {
    const a = store.save({ email: "wrong-typo@example.test", name: "错传号", notes: "原备注" }, null);
    const b = store.save({ email: "occupied@example.test", name: "已有号" }, null);

    // 1. 默认不允许直接通过 save 修改邮箱（防止误改）
    assert.throws(
      () => store.save({ ...a, email: "fixed-email@example.test" }, a.id),
      /保留原账号邮箱/,
    );

    // 2. 显式 allowEmailChange 可改邮箱且保留 UUID、原导入时间与备注
    const renamedViaSave = store.save(
      { ...a, email: "fixed-email@example.test", notes: "已更正" },
      a.id,
      { allowEmailChange: true },
    );
    assert.equal(renamedViaSave.id, a.id);
    assert.equal(renamedViaSave.email, "fixed-email@example.test");
    assert.equal(renamedViaSave.createdAt, a.createdAt);
    assert.equal(renamedViaSave.notes, "已更正");
    assert.equal(store.getByEmail("wrong-typo@example.test"), null);
    assert.equal(store.getByEmail("fixed-email@example.test").id, a.id);

    // 3. renameEmail 拒绝改成已被其他账号占用的邮箱
    assert.throws(
      () => store.renameEmail(a.id, b.email),
      /已存在于工作台/,
    );

    // 4. renameEmail 成功改名且保留同一 UUID
    const r = store.renameEmail(a.id, "final-email@example.test");
    assert.equal(r.changed, true);
    assert.equal(r.previousEmail, "fixed-email@example.test");
    assert.equal(r.account.id, a.id);
    assert.equal(r.account.email, "final-email@example.test");

    // 5. 同名调用返回 changed: false
    const same = store.renameEmail(a.id, "FINAL-EMAIL@example.test");
    assert.equal(same.changed, false);
  } finally {
    store.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("phase2: 批量导入支持英文/中文冒号、含冒号密码、otpauth保护、RT含--、AGY JSON与预览", () => {
  const batchMod = require("./batch-import.cjs");
  const rtSample1 = "1//0fABCDEF--12345678901234567890";
  const rtSample2 = "1//0gZYXWVU98765432109876543210";
  const raw = [
    "# 混合冒号分隔测试",
    `user1@example.test:My:Complex:Pass:JBSWY3DPEHPK3PXP:rec1@example.test:${rtSample1}`,
    `user2@example.test：中文冒号密码：JBSWY3DPEHPK3PXP：rec2@example.test：${rtSample2}`,
    `user3@example.test:${rtSample1}`,
    `user4@example.test:PassWith,Comma:otpauth://totp/Google:user4@example.test?secret=JBSWY3DPEHPK3PXP&issuer=Google:rec4@example.test:${rtSample2}`,
  ].join("\n");

  const rows = batchMod.parseBatchCards(raw);
  assert.equal(rows.length, 4);

  // 第 1 行：含冒号密码 + 2FA + 辅邮 + 含 -- 的 RT
  assert.equal(rows[0].email, "user1@example.test");
  assert.equal(rows[0].password, "My:Complex:Pass");
  assert.equal(rows[0].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(rows[0].recoveryEmail, "rec1@example.test");
  assert.equal(rows[0].refreshToken, rtSample1);

  // 第 2 行：全角中文冒号
  assert.equal(rows[1].email, "user2@example.test");
  assert.equal(rows[1].password, "中文冒号密码");
  assert.equal(rows[1].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(rows[1].recoveryEmail, "rec2@example.test");
  assert.equal(rows[1].refreshToken, rtSample2);

  // 第 3 行：2 列 email:RT
  assert.equal(rows[2].email, "user3@example.test");
  assert.equal(rows[2].password, "");
  assert.equal(rows[2].refreshToken, rtSample1);

  // 第 4 行：含逗号密码 + otpauth:// 含冒号标签后接 :rec:RT
  assert.equal(rows[3].email, "user4@example.test");
  assert.equal(rows[3].password, "PassWith,Comma");
  assert.equal(rows[3].totpSecret, "JBSWY3DPEHPK3PXP");
  assert.equal(rows[3].recoveryEmail, "rec4@example.test");
  assert.equal(rows[3].refreshToken, rtSample2);

  // previewBatchCards 统计准确
  const preview = batchMod.previewBatchCards(raw);
  assert.equal(preview.ok, true);
  assert.equal(preview.total, 4);
  assert.equal(preview.withPassword, 3);
  assert.equal(preview.withTotp, 3);
  assert.equal(preview.withRecovery, 3);
  assert.equal(preview.withRt, 4);

  // 直接粘贴 AGY JSON 数组
  const jsonText = JSON.stringify([
    {
      email: "json1@example.test",
      password: "JsonPass!",
      totpSecret: "JBSWY3DPEHPK3PXP",
      recoveryEmail: "recj@example.test",
      refresh_token: rtSample1,
    },
  ]);
  const jsonRows = batchMod.parseBatchCards(jsonText);
  assert.equal(jsonRows.length, 1);
  assert.equal(jsonRows[0].email, "json1@example.test");
  assert.equal(jsonRows[0].refreshToken, rtSample1);
});

test("phase2: CSV 可选 RT 列解析与向后兼容返回结构", () => {
  const storeMod = require("./store.cjs");
  const d = tempDir();
  const store = storeMod.createStore(d);
  try {
    const rtVal = "1//0fCsvRefreshTokenExample1234567890";
    const csv = [
      "账号,名称,RT",
      `csv-rt@example.test,含RT号,${rtVal}`,
      "csv-no-rt@example.test,普通号,",
    ].join("\r\n");

    const parsed = storeMod.parseAccountsCsv(csv);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].refreshToken, rtVal);
    assert.equal(parsed[1].refreshToken, undefined);

    // 默认调用保持既有返回结构（不含 rtCandidates，不破坏旧契约）
    const legacyRes = store.importCsv(csv);
    assert.deepEqual(legacyRes, { created: 2, updated: 0, unchanged: 0 });

    // 开启 returnRtCandidates 时附带解析出的 RT 候选列表
    const richRes = store.importCsv(csv, { returnRtCandidates: true });
    assert.equal(richRes.unchanged, 2);
    assert.equal(richRes.rtCandidates.length, 1);
    assert.equal(richRes.rtCandidates[0].email, "csv-rt@example.test");
    assert.equal(richRes.rtCandidates[0].refreshToken, rtVal);
    assert.ok(richRes.rtCandidates[0].accountId);
  } finally {
    store.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("phase2: RT 文本冒号解析（含--裸RT保护）与 verifyRefreshTokenIdentity 归属核验", async () => {
  const rtMod = require("./rt.cjs");
  const rtWithDashes = "1//0fTokenWith--Dashes12345678901234";
  const rtPlain = "1//0gAnotherValidToken12345678901234";

  const parsed = rtMod.parseCandidates([
    `alpha@example.test:${rtWithDashes}`,
    `beta@example.test：${rtPlain}`,
    `gamma@example.test:Pass123:JBSWY3DPEHPK3PXP:rec@example.test:${rtPlain}`,
    rtWithDashes,
  ].join("\n"));

  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].email, "alpha@example.test");
  assert.equal(parsed[0].refreshToken, rtWithDashes);
  assert.equal(parsed[1].email, "beta@example.test");
  assert.equal(parsed[1].refreshToken, rtPlain);
  assert.equal(parsed[2].email, "gamma@example.test");
  assert.equal(parsed[2].refreshToken, rtPlain);
  assert.equal(parsed[3].email, "");
  assert.equal(parsed[3].refreshToken, rtWithDashes);

  // Mock fetch：成功换取 AT 并核验出真实邮箱
  const okFetch = async (url) => {
    if (String(url).includes("oauth2.googleapis.com/token")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "ya29.mock_at", expires_in: 3600, scope: "email" }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ email: "RealOwner@Gmail.com", verified_email: true, name: "Real Owner" }),
    };
  };
  const idInfo = await rtMod.verifyRefreshTokenIdentity(
    { refreshToken: rtPlain, clientLabel: "antigravity", clientId: "test-id.apps.googleusercontent.com", clientSecret: "test-sec" },
    okFetch,
  );
  assert.equal(idInfo.email, "realowner@gmail.com");
  assert.equal(idInfo.accessToken, "ya29.mock_at");
  assert.equal(idInfo.verified, true);

  // Mock fetch：RT 已撤销时抛出 invalid_grant
  const badFetch = async () => ({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
  });
  await assert.rejects(
    () => rtMod.verifyRefreshTokenIdentity(
      { refreshToken: rtPlain, clientLabel: "antigravity", clientId: "test-id.apps.googleusercontent.com", clientSecret: "test-sec" },
      badFetch,
    ),
    (err) => err && err.code === "invalid_grant",
  );
});

test("phase3-oss: OAuth 默认客户端无硬编码密钥，支持环境变量注入与 DPAPI 加密界面配置", () => {
  const prevId = process.env.CAW_OAUTH_CLIENT_ID;
  const prevSec = process.env.CAW_OAUTH_CLIENT_SECRET;
  const d = tempDir();
  try {
    delete process.env.CAW_OAUTH_CLIENT_ID;
    delete process.env.CAW_OAUTH_CLIENT_SECRET;
    rt.setDefaultClientCredentials({ clientId: "", clientSecret: "" });

    // 1. 默认状态绝无硬编码密钥
    const emptyClient = rt.clientByLabel("antigravity");
    assert.equal(emptyClient.clientId, "");
    assert.equal(emptyClient.clientSecret, "");
    assert.equal(rt.getDefaultClientSummary().configured, false);
    assert.equal(rt.getDefaultClientSummary().source, "none");

    // 2. 环境变量注入生效
    process.env.CAW_OAUTH_CLIENT_ID = "env-client.apps.googleusercontent.com";
    process.env.CAW_OAUTH_CLIENT_SECRET = "env-secret-value-123456";
    assert.equal(rt.clientByLabel("antigravity").clientId, "env-client.apps.googleusercontent.com");
    assert.equal(rt.clientByLabel("antigravity").clientSecret, "env-secret-value-123456");
    assert.equal(rt.getDefaultClientSummary().source, "env");

    // 3. 本地 DPAPI 加密配置落盘不含明文，且优先级高于环境变量
    const oaStore = rt.createOAuthClientStore({ directory: d, cipher: fakeCipher() });
    const saved = oaStore.save({
      clientId: "ui-client.apps.googleusercontent.com",
      clientSecret: "ui-super-secret-value-999",
    });
    const rawDisk = fs.readFileSync(oaStore.file, "utf8");
    assert.ok(!rawDisk.includes("ui-super-secret-value-999"), "磁盘文件不得包含明文 client_secret");
    assert.equal(oaStore.get().clientSecret, "ui-super-secret-value-999");

    rt.setDefaultClientCredentials(saved);
    assert.equal(rt.clientByLabel("antigravity").clientId, "ui-client.apps.googleusercontent.com");
    assert.equal(rt.getDefaultClientSummary().source, "ui");

    // 4. keepExistingSecret 保留原 secret 仅更新 clientId
    const updated = oaStore.save({
      clientId: "ui-client-2.apps.googleusercontent.com",
      clientSecret: "",
      keepExistingSecret: true,
    });
    assert.equal(updated.clientId, "ui-client-2.apps.googleusercontent.com");
    assert.equal(updated.clientSecret, "ui-super-secret-value-999");

    // 5. clear 后回退环境变量
    oaStore.clear();
    rt.setDefaultClientCredentials({ clientId: "", clientSecret: "" });
    assert.equal(rt.getDefaultClientSummary().source, "env");
  } finally {
    rt.setDefaultClientCredentials({ clientId: "", clientSecret: "" });
    if (prevId === undefined) delete process.env.CAW_OAUTH_CLIENT_ID;
    else process.env.CAW_OAUTH_CLIENT_ID = prevId;
    if (prevSec === undefined) delete process.env.CAW_OAUTH_CLIENT_SECRET;
    else process.env.CAW_OAUTH_CLIENT_SECRET = prevSec;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("v0.10.1 payments: autofill 重验页自动点击、reauth 状态机、付款详情解析与 wipeout 阻塞识别", () => {
  // 1. UIA autofill: 付款中心 reauthprompt 自动点击「验证是您本人」，遇 signin/rejected 立即暂停
  const clickAct = autofill.detectPageAction(
    {
      found: true,
      url: "https://payments.google.com/gp/w/home/reauthprompt?hl=zh-CN&rtrp=/home/settings",
      title: "重新验证提示",
      edits: [],
      buttons: [
        { index: 0, name: "付款中心" },
        { index: 1, name: "验证是您本人" },
      ],
    },
    { email: "demo@example.test", password: "pw", hasTotp: true },
    new Set(),
  );
  assert.equal(clickAct.action, "click_button");
  assert.equal(clickAct.step, "payments_reauth");
  assert.equal(clickAct.buttonIndex, 1);

  const rejectedAct = autofill.detectPageAction(
    {
      found: true,
      url: "https://accounts.google.com/v3/signin/rejected?rrk=110&rhlk=ve",
      title: "登录 - Google 账号",
      edits: [],
      buttons: [],
    },
    { email: "demo@example.test", password: "pw", hasTotp: true },
    new Set(["payments_reauth"]),
  );
  assert.equal(rejectedAct.action, "pause_captcha");

  const donePayAct = autofill.detectPageAction(
    {
      found: true,
      url: "https://payments.google.com/gp/w/u/0/home/settings?hl=zh-CN",
      title: "设置",
      edits: [],
      buttons: [],
    },
    { email: "demo@example.test", password: "pw", hasTotp: true },
    new Set(["payments_reauth", "totp"]),
  );
  assert.equal(donePayAct.action, "done_logged_in");

  // 2. CDP detectPaymentsReauthStep 状态机
  const stepClick = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://payments.google.com/gp/w/home/reauthprompt?hl=zh-CN&rtrp=/home/settings",
      text: "付款中心 需完成验证才能查看付款信息 验证是您本人",
      buttons: [{ tag: "BUTTON", text: "验证是您本人", cx: 640, cy: 480 }],
      inputs: [],
    },
    { password: "pw", totpSecret: "JBSWY3DPEHPK3PXP" },
    new Set(),
  );
  assert.equal(stepClick.action, "click_verify");
  assert.equal(stepClick.button.cx, 640);

  const stepTotp = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://accounts.google.com/v3/signin/challenge/totp?hl=zh-CN",
      text: "验证身份 输入验证码",
      buttons: [{ tag: "BUTTON", text: "下一步", cx: 800, cy: 420 }],
      inputs: [{ type: "tel", id: "totpPin", name: "totpPin", aria: "输入验证码", cx: 700, cy: 350 }],
    },
    { password: "pw", totpSecret: "JBSWY3DPEHPK3PXP" },
    new Set(["click_verify"]),
  );
  assert.equal(stepTotp.action, "fill_totp");

  const stepPwd = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://accounts.google.com/v3/signin/challenge/pwd?hl=en",
      text: "To continue, first verify it’s you Enter your password",
      buttons: [{ tag: "BUTTON", text: "Next", cx: 800, cy: 420 }],
      inputs: [{ type: "password", id: "", name: "Passwd", aria: "Enter your password", cx: 700, cy: 350 }],
    },
    { password: "pw", totpSecret: "" },
    new Set(),
  );
  assert.equal(stepPwd.action, "fill_password");

  const stepMissing = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://accounts.google.com/v3/signin/challenge/totp?hl=zh-CN",
      text: "输入验证码",
      buttons: [],
      inputs: [{ type: "tel", id: "totpPin", name: "totpPin", aria: "", cx: 700, cy: 350 }],
    },
    { password: "pw", totpSecret: "" },
    new Set(),
  );
  assert.equal(stepMissing.action, "missing_cred");

  const stepRejected = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://accounts.google.com/v3/signin/rejected?rrk=110",
      text: "我们无法验证您的身份",
      buttons: [],
      inputs: [],
    },
    { password: "pw", totpSecret: "JBSWY3DPEHPK3PXP" },
    new Set(["click_verify"]),
  );
  assert.equal(stepRejected.action, "rejected");

  const stepSettings = profileProbe.detectPaymentsReauthStep(
    {
      ready: "complete",
      href: "https://payments.google.com/gp/w/home/settings?hl=zh-CN",
      text: "付款中心 付款用户 管理付款用户 隐私设置 支付资料状态 关闭支付资料 参见 Google Payments 隐私权声明和 Google Pay/Google Payments 服务条款",
      buttons: [],
      inputs: [],
    },
    {},
    new Set(["click_verify", "totp"]),
  );
  assert.equal(stepSettings.action, "done_settings");

  // 3. parsePaymentProfileDetails 精准提取同源 embedded_settings iframe 与 myaccount 卡/订阅摘要（不被顶栏「地址\n设置」误匹配）
  const details = profileProbe.parsePaymentProfileDetails({
    topText: "付款中心\n活动\n支付方式\n订阅及服务\n地址\n设置\n付款用户",
    iframeTexts: [
      "支付资料\n支付资料 ID\n1234-5678-9012\n国家/地区\n美国 (US)\n账号类型\n个人\n美国免税与豁免\n姓名\nJane Doe\n地址\n美国 OR PORTLAND 邮政编码: 97201\n电话号码\n首选的单据语言\n简体中文",
    ],
    myAccountText: "钱包和订阅 Google 钱包中的支付方式 Bybit Mastercard •••• 1234 添加付款方式 管理付款方式 1 订阅 YouTube Premium 家庭订阅 续订日期：2026年12月9日 管理订阅",
    myAccountHrefs: [
      "https://wallet.google.com/?p=paymentmethods&eid=TEST",
      "https://myaccount.google.com/paymentmethods?ecc=TEST",
    ],
  });
  assert.equal(details.profileId, "1234-5678-9012");
  assert.equal(details.country, "美国 (US)");
  assert.equal(details.accountType, "个人");
  assert.equal(details.name, "Jane Doe");
  assert.ok(details.address.includes("97201"));
  assert.deepEqual(details.paymentMethods, ["Bybit Mastercard •••• 1234"]);
  assert.equal(details.hasSavedPaymentMethods, true);
  assert.equal(details.hasActiveSubscription, true);

  // 4. parseWipeoutDialogState 区分 ready / blocked / loading
  const wReady = profileProbe.parseWipeoutDialogState(
    "正在关闭您的付款资料 要关闭此支付资料，请选择原因，然后点击关闭支付资料 您为何要关闭自己的支付资料？",
    [
      { tag: "DIV", role: "listbox", vis: true, disabled: false, text: "" },
      { tag: "DIV", role: "button", vis: true, disabled: false, text: "关闭支付资料" },
    ],
  );
  assert.equal(wReady.status, "ready");
  assert.equal(wReady.hasListbox, true);

  const wBlocked = profileProbe.parseWipeoutDialogState(
    "无法关闭您的支付资料 您必须先取消所有有效订阅才能关闭此资料。",
    [{ tag: "DIV", role: "button", vis: true, disabled: false, text: "取消" }],
  );
  assert.equal(wBlocked.status, "blocked");

  const wLoading = profileProbe.parseWipeoutDialogState("正在关闭您的付款资料", []);
  assert.equal(wLoading.status, "loading");
});

test("autofill + auto-oauth: 仅匹配剥离 query 的 URL pathname，绝不被 OAuth %2Fa / PKCE / continue= 误判为 2FA 或已登录", () => {
  const autoOAuth = require("./auto-oauth.cjs");
  const creds = {
    email: "alice@gmail.com",
    password: "Secret#Password1",
    recoveryEmail: "alice.rec@outlook.com",
    hasTotp: true,
  };

  // 1. parseUrlParts 剥离 query/hash，兼容 Chrome UIA 省略协议头的地址栏值
  const p1 = autofill.parseUrlParts(
    "accounts.google.com/v3/signin/identifier?scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&code_challenge=xxOtPyyMFaZZ&continue=https%3A%2F%2Fmyaccount.google.com%2F#frag",
  );
  assert.equal(p1.host, "accounts.google.com");
  assert.equal(p1.pathname, "/v3/signin/identifier");
  assert.equal(p1.hostPath, "accounts.google.com/v3/signin/identifier");

  // 2. 真实 Google OAuth 邮箱页：query 含 %2Fauth（含 "2Fa" 子串）、%2Faccounts（含 "2Fa"）、随机 OtP/mFa、continue=myaccount.google.com
  const trickyOAuthUrls = [
    "accounts.google.com/v3/signin/identifier?client_id=123&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&code_challenge=abcOtP123mFa&continue=https%3A%2F%2Fmyaccount.google.com%2F",
    "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Faccounts.google.com%2Fsignin%2Foauth%2Fv3%2Fconsent%3Fscope%3Dhttps%253A%252F%252Fwww.googleapis.com%252Fauth%252Fuserinfo.email",
    "accounts.google.com/v3/signin/identifier?dsh=S-123:OtP456&continue=https://console.cloud.google.com/?cloudshell=true",
  ];

  for (const url of trickyOAuthUrls) {
    // 2a. 带标准 identifierId 控件：必须判定为 email，绝不误判为 fill_totp
    const dNormal = autofill.detectPageAction({
      found: true,
      url,
      title: "登录 - Google 账号 - Google Chrome",
      edits: [{ index: 0, name: "电子邮件地址或电话号码", autoId: "identifierId", isPassword: false, focused: true, value: "" }],
      buttons: [{ index: 0, name: "下一步", autoId: "" }],
    }, creds, new Set());
    assert.equal(dNormal.action, "fill", `应填邮箱而非 2FA: ${url}`);
    assert.equal(dNormal.step, "email");
    assert.equal(dNormal.value, "alice@gmail.com");

    // 2b. 即使 UIA 暂未返回控件名/autoId（仅靠路径兜底），也必须判定为 email，绝不落入 fill_totp
    const dBare = autofill.detectPageAction({
      found: true,
      url,
      title: "登录 - Google 账号 - Google Chrome",
      edits: [{ index: 0, name: "", autoId: "", isPassword: false, focused: true, value: "" }],
      buttons: [{ index: 0, name: "下一步", autoId: "" }],
    }, creds, new Set());
    assert.equal(dBare.action, "fill");
    assert.equal(dBare.step, "email");

    // 2c. 页面刚打开尚未渲染出输入框（edits: []）：必须返回 idle，绝不被 continue=myaccount/console/consent 误判为已登录或同意页
    const dLoading = autofill.detectPageAction({
      found: true,
      url,
      title: "登录 - Google 账号 - Google Chrome",
      edits: [],
      buttons: [],
    }, creds, new Set());
    assert.equal(dLoading.action, "idle", `加载中不应误判完成: ${url}`);
  }

  // 3. 真正的 Google /challenge/totp 与第三方 /auth/2fa 页面仍准确识别为 fill_totp
  const realGoogleTotp = autofill.detectPageAction({
    found: true,
    url: "accounts.google.com/v3/signin/challenge/totp?TL=abc",
    title: "两步验证 - Google Chrome",
    edits: [{ index: 0, name: "", autoId: "", isPassword: false, focused: true, value: "" }],
    buttons: [{ index: 0, name: "Next", autoId: "" }],
  }, creds, new Set(["email", "password"]));
  assert.equal(realGoogleTotp.action, "fill_totp");
  assert.equal(realGoogleTotp.step, "totp");

  const realGenericTotp = autofill.detectPageAction({
    found: true,
    url: "app.example.test/auth/2fa?next=%2Fdashboard",
    title: "Two-Factor Verification",
    edits: [{ index: 0, name: "", autoId: "", isPassword: false, focused: true, value: "" }],
    buttons: [{ index: 0, name: "Verify", autoId: "" }],
  }, creds, new Set(["email", "password"]));
  assert.equal(realGenericTotp.action, "fill_totp");
  assert.equal(realGenericTotp.step, "totp");

  // 4. auto-oauth.cjs：邮箱页 query 携带 continue=signin/oauth/v3/consent 或 continue=uplevelingstep/selection 时绝不误跳或提前判 consent/phone_or_qr
  const aoConsentQuery = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Faccounts.google.com%2Fsignin%2Foauth%2Fv3%2Fconsent%3Fclient_id%3D1&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform",
    bodyText: "登录 使用您的 Google 账号",
    inputs: [{ index: 0, type: "email", id: "identifierId", name: "identifier", ariaLabel: "电子邮件地址或电话号码", visible: true }],
    buttons: [{ index: 0, id: "identifierNext", text: "下一步" }, { index: 1, text: "继续" }],
  }, creds, {});
  assert.equal(aoConsentQuery.action, "fill_input");
  assert.equal(aoConsentQuery.step, "email");

  const aoUplevelQuery = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/ServiceLogin?continue=https://accounts.google.com/uplevelingstep/selection?sarp=1",
    bodyText: "Sign in Use your Google Account",
    inputs: [{ index: 0, type: "email", id: "identifierId", name: "identifier", ariaLabel: "Email or phone", visible: true }],
    buttons: [{ index: 0, id: "identifierNext", text: "Next" }],
  }, creds, {});
  assert.equal(aoUplevelQuery.action, "fill_input");
  assert.equal(aoUplevelQuery.step, "email");
});

test("auto-oauth login_only: 后台仅登录浏览器模式（留存 Cookie 不动 RT，防未登录 /intro 与串号误判，兼容补填生日落点）", () => {
  const autoOAuth = require("./auto-oauth.cjs");
  const creds = {
    email: "alice@gmail.com",
    password: "Secret#Password1",
    recoveryEmail: "alice.rec@outlook.com",
    hasTotp: true,
  };
  const opts = { mode: "login_only" };

  assert.ok(autoOAuth.GOOGLE_LOGIN_URL.includes("myaccount.google.com"));

  // 1. ServiceLogin 邮箱页 -> 正常填邮箱
  const sEmail = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmyaccount.google.com%2F",
    bodyText: "登录 使用您的 Google 账号",
    inputs: [{ index: 0, type: "email", id: "identifierId", name: "identifier", ariaLabel: "电子邮件地址或电话号码", visible: true }],
    buttons: [{ index: 0, id: "identifierNext", text: "下一步" }],
  }, creds, {}, opts);
  assert.equal(sEmail.action, "fill_input");
  assert.equal(sEmail.step, "email");

  // 2. 已登录落点 myaccount.google.com（带 SignOutOptions / 账号头像匹配）-> login_done
  const sDone = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/?pli=1",
    bodyText: "欢迎使用，Alice 管理您的 Google 账号 隐私与个性化",
    hasSignOutLink: true,
    signedInEmail: "alice@gmail.com",
    inputs: [],
    buttons: [],
  }, creds, { email: 1, password: 1 }, opts);
  assert.equal(sDone.action, "login_done");
  assert.equal(sDone.code, "ok");

  // 3. 未登录的 myaccount.google.com/intro 宣传页 -> 绝不误判为 login_done
  const sIntro = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/intro",
    bodyText: "Google Account Create an account Go to Google Account",
    hasSignOutLink: false,
    signedInEmail: "",
    inputs: [],
    buttons: [{ index: 0, text: "Go to Google Account" }],
  }, creds, {}, opts);
  assert.notEqual(sIntro.action, "login_done");

  // 4. 浏览器已登录其他 Gmail 邮箱 -> 串号保护，返回 manual_required(wrong_signed_in_account)
  const sWrong = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/",
    bodyText: "欢迎使用，Bob 管理您的 Google 账号",
    hasSignOutLink: true,
    signedInEmail: "bob@gmail.com",
    inputs: [],
    buttons: [],
  }, creds, {}, opts);
  assert.equal(sWrong.action, "manual_required");
  assert.equal(sWrong.code, "wrong_signed_in_account");

  // 5. 登录后跳转到 myaccount.google.com/interstitials/birthday -> 登录态已成，返回 login_done + birthdayInterstitial
  const sBday = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/interstitials/birthday",
    bodyText: "更新您的出生日期以继续",
    hasSignOutLink: false,
    inputs: [],
    buttons: [],
  }, creds, { email: 1, password: 1 }, opts);
  assert.equal(sBday.action, "login_done");
  assert.equal(sBday.birthdayInterstitial, true);

  // 6. login_only 模式下不触发 OAuth consent 自动点击
  const sNoConsent = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/signin/oauth/v3/consent?authuser=0",
    bodyText: "选择 Antigravity 可以访问哪些信息",
    inputs: [],
    buttons: [{ index: 0, id: "submit_approve_access", text: "继续", isApproveId: true }],
  }, creds, {}, opts);
  assert.notEqual(sNoConsent.action, "click_consent");

  // 7. 登录后跳到 myaccount.google.com/verification/selfie/precollection（已有登录 Cookie）：有跳过按钮先点一次，否则/点完后直接判 login_done 不再卡 85s 超时
  const sSelfieSkip = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/verification/selfie/precollection?ef=2&immf=false&hl=en",
    bodyText: "Selfie for sign-in Add a selfie for easier sign-in",
    inputs: [],
    buttons: [{ index: 0, text: "Not now" }, { index: 1, text: "Continue" }],
  }, creds, { email: 1, password: 1, totp: 1 }, opts);
  assert.equal(sSelfieSkip.action, "click_button");
  assert.equal(sSelfieSkip.step, "post_login_skip");

  const sSelfieDone = autoOAuth.classifyGooglePage({
    url: "https://myaccount.google.com/verification/selfie/precollection?ef=2&immf=false&hl=en",
    bodyText: "Selfie for sign-in",
    inputs: [],
    buttons: [],
  }, creds, { email: 1, password: 1, totp: 1, post_login_skip: 1 }, opts);
  assert.equal(sSelfieDone.action, "login_done");
  assert.equal(sSelfieDone.code, "logged_in_post_prompt");

  const sGdsDone = autoOAuth.classifyGooglePage({
    url: "https://gds.google.com/web/landing?continue=https://myaccount.google.com/",
    bodyText: "Protect your account",
    inputs: [],
    buttons: [],
  }, creds, { email: 1, password: 1 }, opts);
  assert.equal(sGdsDone.action, "login_done");

  // 8. /challenge/dp 与 /challenge/selection 切方式竞态保护：动画未渲染完先等、点完「试试其他方式」后给足 8s 跳转窗口，绝不 1.2s 误杀
  const sDpHydrating = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/dp?TL=abc",
    bodyText: "Check your phone",
    inputs: [],
    buttons: [],
  }, creds, { email: 1, password: 1 }, { mode: "login_only", sameUrlMs: 600, sinceLastActionMs: 9999 });
  assert.equal(sDpHydrating.action, "wait");

  const sDpAfterClick = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/dp?TL=abc",
    bodyText: "Check your phone",
    inputs: [],
    buttons: [{ index: 0, text: "Try another way" }],
  }, creds, { email: 1, password: 1, try_another_way: 1 }, { mode: "login_only", sameUrlMs: 3000, sinceLastActionMs: 1500 });
  assert.equal(sDpAfterClick.action, "wait");

  const sSelAfterClick = autoOAuth.classifyGooglePage({
    url: "https://accounts.google.com/v3/signin/challenge/selection?TL=abc",
    bodyText: "Choose how you want to sign in",
    options: [{ index: 0, text: "Get a verification code from the Google Authenticator app" }],
  }, creds, { email: 1, password: 1, select_totp: 1 }, { mode: "login_only", sameUrlMs: 3000, sinceLastActionMs: 1500 });
  assert.equal(sSelAfterClick.action, "wait");
});

test("v0.10.2 rt: ineligibleCode 优先级高于基础 Gemini 桶，且精准区分完整额度 vs 仅基础 Gemini", async () => {
  // 1. classifyQuotaCompleteness：仅 Gemini 周桶 vs 含 5h 或 Claude/GPT
  const basicOnly = rt.classifyQuotaCompleteness([
    { group: "Gemini Models", fivePercent: null, weekPercent: 100, buckets: [{ window: "weekly", percent: 100 }] },
  ]);
  assert.equal(basicOnly.hasFullQuota, false);
  assert.equal(basicOnly.quotaKind, "basic_gemini");

  const fullClaude = rt.classifyQuotaCompleteness([
    { group: "Gemini Models", fivePercent: 100, weekPercent: 100, buckets: [{ window: "5h", percent: 100 }] },
    { group: "Claude and GPT models", fivePercent: 100, weekPercent: 100, buckets: [{ window: "5h", percent: 100 }] },
  ]);
  assert.equal(fullClaude.hasFullQuota, true);
  assert.equal(fullClaude.quotaKind, "full");

  assert.equal(rt.classifyQuotaCompleteness([]).quotaKind, "none");

  // 2. loadCodeAssist 返回 UNSUPPORTED_LOCATION，但 quota 临时返回基础 Gemini 周桶 → 必须判 ineligible 而非 available
  const ineligibleWithBasicQuota = async (url) => {
    if (url.includes("loadCodeAssist")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          currentTier: { id: "free-tier" },
          cloudaicompanionProject: "aicode-consumers",
          ineligibleTiers: [{ reasonCode: "UNSUPPORTED_LOCATION", reasonMessage: "Not supported" }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        groups: [{ displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 1 }] }],
      }),
    };
  };
  const rInelig = await rt.checkAntigravityAccount({}, "ya29.inelig", ineligibleWithBasicQuota, { livePing: false });
  assert.equal(rInelig.checkStatus, "ineligible");
  assert.equal(rInelig.antigravityState, "ineligible");
  assert.equal(rInelig.ineligibleCode, "UNSUPPORTED_LOCATION");
  assert.equal(rInelig.hasFullQuota, false);
  assert.equal(rInelig.quotaKind, "basic_gemini");

  // 3. loadCodeAssist 多个 ineligibleTiers 中第 2 条含 VALIDATION_REQUIRED，且 quota 临时返回基础 Gemini 桶 → 必须判 needs_verification
  const verifyHiddenInList = async (url) => {
    if (url.includes("loadCodeAssist")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          currentTier: { id: "free-tier" },
          ineligibleTiers: [
            { reasonCode: "UNDER_AGE", reasonMessage: "Under age" },
            { reasonCode: "VALIDATION_REQUIRED", validationUrl: "https://accounts.google.com/v3/signin/continue?sarp=1" },
          ],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        groups: [{ displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 1 }] }],
      }),
    };
  };
  const rVer = await rt.checkAntigravityAccount({}, "ya29.ver", verifyHiddenInList, { livePing: false });
  assert.equal(rVer.checkStatus, "needs_verification");
  assert.equal(rVer.antigravityState, "needs_verification");
  assert.equal(rVer.validationRequired, true);
  assert.equal(rVer.validationUrl, "https://accounts.google.com/v3/signin/continue?sarp=1");
});

test("v0.10.2 store: 一验/二验/三验状态机、完整额度历史自动回填（不误回填基础 Gemini）与 CSV 往返", () => {
  // 1. resolveVerifyRound 状态机断言
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "available", verifyPassCount: 1, consoleVerified: "verified" }), 0);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 0, consoleVerified: "unknown" }), 1);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 0, consoleVerified: "unverified" }), 1);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 0, consoleVerified: "verified" }), 2);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 1, consoleVerified: "verified" }), 2);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 2, consoleVerified: "verified" }), 3);
  assert.equal(storeMod.resolveVerifyRound({ antigravityState: "needs_verification", verifyPassCount: 3, consoleVerified: "verified" }), 4);

  const dir1 = tempDir();
  const dir2 = tempDir();
  try {
    const s1 = storeMod.createStore(dir1);
    const fullUltra = s1.save({ email: "full-ultra@gmail.com", antigravityState: "available", subscription: "Google AI Ultra" });
    const droppedUltra = s1.save({ email: "dropped-ultra@gmail.com", antigravityState: "needs_verification", subscription: "Google AI Ultra" });
    const basicNew = s1.save({ email: "basic-new@gmail.com", antigravityState: "needs_verification", subscription: "Google AI Ultra" });

    const ts = "2026-12-10T02:13:00Z";
    // fullUltra & droppedUltra 拥有完整 Claude/GPT + 5h 桶
    s1.saveUsage(fullUltra.id, { kind: "quota", observedAt: ts, group: "Claude and GPT models", fivePercent: "100", weekPercent: "100" });
    s1.saveUsage(droppedUltra.id, { kind: "quota", observedAt: ts, group: "Gemini Models", fivePercent: "100", weekPercent: "100" });
    // basicNew 仅拥有基础 Gemini 周额度（无 5h、无 Claude/GPT）
    s1.saveUsage(basicNew.id, { kind: "quota", observedAt: ts, group: "Gemini Models", fivePercent: "", weekPercent: "100" });

    // 执行自动历史回填
    const bf1 = s1.backfillVerificationFromQuotas();
    assert.equal(bf1.updated, 2);
    // 再次调用应幂等
    const bf2 = s1.backfillVerificationFromQuotas();
    assert.equal(bf2.updated, 0);

    const aFull = s1.get(fullUltra.id);
    const aDrop = s1.get(droppedUltra.id);
    const aBasic = s1.get(basicNew.id);

    assert.equal(aFull.consoleVerified, "verified");
    assert.equal(aFull.verifyPassCount, 1);
    assert.equal(aDrop.consoleVerified, "verified");
    assert.equal(aDrop.verifyPassCount, 1);
    assert.equal(storeMod.resolveVerifyRound(aDrop), 2);
    // 仅基础 Gemini 周额度绝不误回填为已过一验
    assert.equal(aBasic.consoleVerified, "unknown");
    assert.equal(aBasic.verifyPassCount, 0);
    assert.equal(storeMod.resolveVerifyRound(aBasic), 1);

    // CSV 导出与导入完整往返保留 consoleVerified 与 verifyPassCount
    s1.save({ ...aDrop, verifyPassCount: 2 }, aDrop.id);
    const csv = s1.exportAccountsCsv();
    assert.ok(csv.includes("consoleVerified"));
    assert.ok(csv.includes("verifyPassCount"));

    const s2 = storeMod.createStore(dir2);
    s2.importCsv(csv);
    const restoredDrop = s2.getByEmail("dropped-ultra@gmail.com");
    const restoredBasic = s2.getByEmail("basic-new@gmail.com");
    assert.equal(restoredDrop.consoleVerified, "verified");
    assert.equal(restoredDrop.verifyPassCount, 2);
    assert.equal(storeMod.resolveVerifyRound(restoredDrop), 3);
    assert.equal(restoredBasic.consoleVerified, "unknown");
    assert.equal(restoredBasic.verifyPassCount, 0);

    s1.close();
    s2.close();
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- v0.11.0 全部 4 个 Wave 专项测试

test("v0.11.0 wave1: 小浮窗 Win32 折叠序列、默认钴蓝主题与新设置项、OAuth JSON 解析与连通测试、外部扩展挂载", async () => {
  const floatingMod = require("./floating.cjs");
  const verifyMod = require("./verify.cjs");

  // 1) Win32 折叠序列：必须先 setResizable(true) -> setMinimumSize -> setBounds -> setResizable(false)
  const ops = [];
  const fakeWin = {
    isDestroyed: () => false,
    setResizable: (v) => ops.push(["resizable", v]),
    setMinimumSize: (w, h) => ops.push(["min", w, h]),
    getBounds: () => ({ x: 900, y: 40, width: 448, height: 556 }),
    setBounds: (b, anim) => ops.push(["bounds", b.x, b.y, b.width, b.height, anim]),
  };
  assert.equal(floatingMod.resizeFloatingWindow(fakeWin, floatingMod.FLOAT_H_COMPACT), true);
  assert.deepEqual(ops, [
    ["resizable", true],
    ["min", 448, 46],
    ["bounds", 900, 40, 448, 46, false],
    ["resizable", false],
  ]);

  // 2) 新默认设置与持久化（cobalt / uiLanguage / minimalMode / compact）
  const d = tempDir();
  try {
    const cfgStore = settingsMod.createSettingsStore(d);
    const def = cfgStore.get();
    assert.equal(def.theme, "cobalt");
    assert.equal(def.uiLanguage, "zh-CN");
    assert.equal(def.minimalMode, false);
    assert.equal(def.checkUpdatesEnabled, true);
    const saved = cfgStore.save({
      uiLanguage: "en-US",
      minimalMode: true,
      antigravityExePath: "C:\\Apps\\Antigravity.exe",
      floatingPrefs: { x: 100, y: 200, opacity: 0.9, alwaysOnTop: true, runningOnly: false, compact: true },
    });
    assert.equal(saved.uiLanguage, "en-US");
    assert.equal(saved.minimalMode, true);
    assert.equal(saved.floatingPrefs.compact, true);

    // 3) OAuth JSON 解析（Google installed/web/扁平/.env）+ 连通探针
    const pInstalled = rt.parseOAuthClientJson(JSON.stringify({
      installed: { client_id: "123456-abc.apps.googleusercontent.com", client_secret: "GOCSPX-TestSecretValue999" },
    }));
    assert.equal(pInstalled.clientId, "123456-abc.apps.googleusercontent.com");
    assert.equal(pInstalled.clientSecret, "GOCSPX-TestSecretValue999");
    assert.equal(pInstalled.sourceType, "google_installed");

    const pEnv = rt.parseOAuthClientJson("CAW_OAUTH_CLIENT_ID=999999-xyz.apps.googleusercontent.com\nCAW_OAUTH_CLIENT_SECRET=GOCSPX-EnvSecret12345");
    assert.equal(pEnv.clientId, "999999-xyz.apps.googleusercontent.com");
    assert.equal(pEnv.clientSecret, "GOCSPX-EnvSecret12345");

    const probeOk = await rt.testOAuthClientCredentials(
      { clientId: "123456-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-Valid" },
      async () => ({ status: 400, text: async () => JSON.stringify({ error: "invalid_grant", error_description: "Bad Request" }) }),
    );
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.code, "valid");

    const probeBad = await rt.testOAuthClientCredentials(
      { clientId: "123456-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-Wrong" },
      async () => ({ status: 401, text: async () => JSON.stringify({ error: "invalid_client", error_description: "Unauthorized" }) }),
    );
    assert.equal(probeBad.ok, false);
    assert.equal(probeBad.code, "invalid_client");

    // 4) 外部扩展挂载器：目录挂载、列举、安全越界拦截与删除
    const extSrc = path.join(d, "src-ext");
    fs.mkdirSync(extSrc, { recursive: true });
    fs.writeFileSync(path.join(extSrc, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Demo Helper", version: "1.4.0" }));
    fs.writeFileSync(path.join(extSrc, "content.js"), "console.log('ok');");

    const installed = verifyMod.installExtensionFromDirectory(extSrc, d);
    assert.equal(installed.name, "Demo Helper");
    assert.equal(installed.version, "1.4.0");
    const listed = verifyMod.listInstalledExtensions(d, installed.path);
    assert.equal(listed.active.name, "Demo Helper");
    assert.equal(listed.items.some((x) => x.managed && x.active), true);
    assert.throws(() => verifyMod.removeInstalledExtension(extSrc, d), /仅允许删除工作台托管目录/);
    verifyMod.removeInstalledExtension(installed.path, d);
    assert.equal(fs.existsSync(installed.path), false);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("v0.11.0 wave2: default-chrome 首次原子备份、缓存剔除热切、不覆盖原备份、改动回写与无损还原", () => {
  const dcMod = require("./default-chrome.cjs");
  const root = tempDir();
  try {
    const dataDir = path.join(root, "data");
    const userData = path.join(root, "Chrome", "User Data");
    const accADir = path.join(dataDir, "profiles", "acc-a");
    const accBDir = path.join(dataDir, "profiles", "acc-b");

    // 构造原系统默认 Chrome 数据（含 app_bound_encrypted_key）
    fs.mkdirSync(path.join(userData, "Default", "Network"), { recursive: true });
    fs.writeFileSync(path.join(userData, "Local State"), JSON.stringify({ os_crypt: { app_bound_encrypted_key: "ORIGIN_APP_BOUND" } }));
    fs.writeFileSync(path.join(userData, "Default", "Network", "Cookies"), "ORIGIN_COOKIES");

    // 构造账号 A（含大缓存 Cache/GPUCache 应被过滤）
    fs.mkdirSync(path.join(accADir, "Default", "Network"), { recursive: true });
    fs.mkdirSync(path.join(accADir, "Default", "Cache"), { recursive: true });
    fs.mkdirSync(path.join(accADir, "Default", "GPUCache"), { recursive: true });
    fs.writeFileSync(path.join(accADir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "KEY_A" } }));
    fs.writeFileSync(path.join(accADir, "Default", "Network", "Cookies"), "COOKIES_A");
    fs.writeFileSync(path.join(accADir, "Default", "Cache", "junk.bin"), "HUGE_CACHE");
    fs.writeFileSync(path.join(accADir, "Default", "GPUCache", "shader.bin"), "GPU_JUNK");

    // 构造账号 B
    fs.mkdirSync(path.join(accBDir, "Default", "Network"), { recursive: true });
    fs.writeFileSync(path.join(accBDir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "KEY_B" } }));
    fs.writeFileSync(path.join(accBDir, "Default", "Network", "Cookies"), "COOKIES_B");

    let running = [12345];
    const killed = [];
    const mgr = dcMod.createDefaultChromeManager({
      dataDirectory: dataDir,
      userDataDir: userData,
      listRunningPids: () => running,
      killPids: (pids) => { killed.push(...pids); running = []; },
    });

    // 运行中且未传 forceClose 时必须阻断
    assert.throws(
      () => mgr.activateAccount({ account: { id: "acc-a", email: "a@example.com" }, sourceProfileDir: accADir, forceClose: false }),
      /正在运行/,
    );

    // 首次切换至账号 A（forceClose=true）
    const rA = mgr.activateAccount({ account: { id: "acc-a", email: "a@example.com" }, sourceProfileDir: accADir, forceClose: true });
    assert.equal(rA.ok, true);
    assert.equal(rA.createdOriginBackup, true);
    assert.deepEqual(killed, [12345]);
    assert.equal(fs.readFileSync(path.join(userData, "Default", "Network", "Cookies"), "utf8"), "COOKIES_A");
    assert.ok(fs.readFileSync(path.join(userData, "Local State"), "utf8").includes("KEY_A"));
    // 缓存目录必须被过滤
    assert.equal(fs.existsSync(path.join(userData, "Default", "Cache")), false);
    assert.equal(fs.existsSync(path.join(userData, "Default", "GPUCache")), false);
    // 原始备份目录完好存在
    const originDir = dcMod.originBackupDirFor(userData);
    assert.ok(fs.readFileSync(path.join(originDir, "Local State"), "utf8").includes("ORIGIN_APP_BOUND"));

    // 模拟用户在默认 Chrome 中为账号 A 新登了站点，更新 Cookies
    fs.writeFileSync(path.join(userData, "Default", "Network", "Cookies"), "COOKIES_A_UPDATED");

    // 切换到账号 B 并回写账号 A 改动，绝不覆盖原始备份
    const rB = mgr.activateAccount({
      account: { id: "acc-b", email: "b@example.com" },
      sourceProfileDir: accBDir,
      writeBackPrevious: true,
      forceClose: true,
    });
    assert.equal(rB.createdOriginBackup, false);
    assert.equal(rB.wroteBackPrevious, true);
    assert.equal(fs.readFileSync(path.join(accADir, "Default", "Network", "Cookies"), "utf8"), "COOKIES_A_UPDATED");
    assert.equal(fs.readFileSync(path.join(userData, "Default", "Network", "Cookies"), "utf8"), "COOKIES_B");
    assert.ok(fs.readFileSync(path.join(originDir, "Local State"), "utf8").includes("ORIGIN_APP_BOUND"));

    // 100% 无损恢复原始默认 Chrome 数据
    const restored = mgr.restoreOriginal({ writeBackCurrent: false, forceClose: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.status.active, false);
    assert.equal(restored.status.hasOriginBackup, false);
    assert.equal(fs.readFileSync(path.join(userData, "Default", "Network", "Cookies"), "utf8"), "ORIGIN_COOKIES");
    assert.ok(fs.readFileSync(path.join(userData, "Local State"), "utf8").includes("ORIGIN_APP_BOUND"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.11.0 wave3: antigravity-switch 纯 Node Protobuf 编解码、state.vscdb 滚动备份注入、反向读 RT 与多开启动", () => {
  const agMod = require("./antigravity-switch.cjs");
  const root = tempDir();
  try {
    // 1) Protobuf 编码与解码往返
    const expSec = 1797000123;
    const encoded = agMod.encodeUnifiedOAuthTopic({
      accessToken: "ya29.a0FakeAccessToken_1234567890",
      tokenType: "Bearer",
      refreshToken: "1//0fFakeRefreshToken_9876543210",
      expiresAtSec: expSec,
    });
    const decoded = agMod.decodeUnifiedOAuthTopic(encoded);
    assert.equal(decoded.accessToken, "ya29.a0FakeAccessToken_1234567890");
    assert.equal(decoded.tokenType, "Bearer");
    assert.equal(decoded.refreshToken, "1//0fFakeRefreshToken_9876543210");
    assert.equal(decoded.expiresAtSec, expSec);

    // 2) 写入 state.vscdb + 反向读取 + 滚动备份最多保留 3 份
    const dataDir = path.join(root, "data");
    const vscdb = path.join(root, "Antigravity", "User", "globalStorage", "state.vscdb");
    const fakeExe = path.join(root, "Antigravity", "Antigravity.exe");
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, "MZ");

    for (let i = 1; i <= 5; i++) {
      agMod.writeOAuthToVscdb(vscdb, {
        email: `user${i}@example.com`,
        name: `User ${i}`,
        accessToken: `ya29.token_${i}`,
        refreshToken: `1//0f_refresh_${i}`,
        expiresAtSec: expSec + i,
      });
    }
    const readBack = agMod.readAuthFromVscdb(vscdb);
    assert.equal(readBack.email, "user5@example.com");
    assert.equal(readBack.refreshToken, "1//0f_refresh_5");
    assert.equal(readBack.accessToken, "ya29.token_5");
    const bakFiles = fs.readdirSync(path.dirname(vscdb)).filter((f) => f.includes(".cdeck-bak-"));
    assert.ok(bakFiles.length <= 3 && bakFiles.length >= 1, `滚动备份数应在 1..3，实际 ${bakFiles.length}`);

    // 3) Switcher 自动检测 1.x、vscdb_inject 与 multi_instance 启动参数
    const launches = [];
    const switcher = agMod.createAntigravitySwitcher({
      dataDirectory: dataDir,
      getCustomExePath: () => fakeExe,
      vscdbPathOverride: vscdb,
      homeDirOverride: path.join(root, "home"),
      appDataDirOverride: path.join(root, "appdata"),
      exeVersionOverride: "1.18.0",
      readSystemCredential: () => null,
      writeSystemCredential: () => ({ bytes: 128 }),
      listPids: () => [],
      listLanguageServerPids: () => [],
      killApp: () => {},
      launchExe: (exe, args) => { launches.push({ exe, args }); return { pid: 9001 }; },
    });
    const env = switcher.detectEnvironment();
    assert.equal(env.mode, "vscdb_1x");
    assert.equal(env.activeEmail, "user5@example.com");

    const sw1 = switcher.switchAndLaunch({
      account: { id: "uuid-1", email: "target@example.com", name: "Target" },
      accessToken: "ya29.target_at",
      refreshToken: "1//0f_target_rt",
      expiresAtSec: expSec,
      strategy: "auto",
    });
    assert.equal(sw1.strategy, "vscdb_inject");
    assert.equal(agMod.readAuthFromVscdb(vscdb).email, "target@example.com");
    assert.equal(launches.length, 1);

    const swMulti = switcher.switchAndLaunch({
      account: { id: "uuid-2", email: "multi@example.com" },
      accessToken: "ya29.multi_at",
      refreshToken: "1//0f_multi_rt",
      expiresAtSec: expSec,
      strategy: "multi_instance",
    });
    assert.equal(swMulti.strategy, "multi_instance");
    assert.ok(launches[1].args[0].startsWith("--user-data-dir="));
    const instVscdb = path.join(swMulti.instanceDir, "User", "globalStorage", "state.vscdb");
    assert.equal(agMod.readAuthFromVscdb(instVscdb).refreshToken, "1//0f_multi_rt");
    assert.equal(swMulti.launched, true);

    // 4) 仅切换不启动（launch: false）：写入 state.vscdb 但不拉起 Antigravity.exe
    const swOnly = switcher.switchAndLaunch({
      account: { id: "uuid-3", email: "switch-only@example.com" },
      accessToken: "ya29.only_at",
      refreshToken: "1//0f_only_rt",
      expiresAtSec: expSec + 60,
      strategy: "auto",
      launch: false,
    });
    assert.equal(swOnly.strategy, "vscdb_inject");
    assert.equal(swOnly.launched, false);
    assert.equal(swOnly.launchedPid, 0);
    assert.equal(launches.length, 2, "仅切换不启动不应额外调用 launchExe");
    assert.equal(agMod.readAuthFromVscdb(vscdb).email, "switch-only@example.com");

    // 验证 1.x vscdb 补齐了 authStateWithContextSentinelKey / userStatus / onboarding
    const { DatabaseSync } = require("node:sqlite");
    const checkDb = new DatabaseSync(vscdb, { readOnly: true });
    const rawTopic = checkDb.prepare("SELECT value FROM ItemTable WHERE key = ?").get(agMod.OAUTH_TOPIC_KEY).value;
    assert.ok(Buffer.from(rawTopic, "base64").toString("utf8").includes(agMod.AUTH_STATE_SENTINEL_KEY));
    assert.equal(checkDb.prepare("SELECT value FROM ItemTable WHERE key = ?").get("antigravityOnboarding").value, "true");
    assert.equal(checkDb.prepare("SELECT value FROM ItemTable WHERE key = ?").get("agy.onboarding.lastLoginUsername").value, "switch-only@example.com");
    checkDb.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.11.1: Antigravity 2.0 系统凭据直写、无感热切、2.0 独立多开、反向读 RT 与默认浏览器探测", () => {
  const agMod = require("./antigravity-switch.cjs");
  const dcMod = require("./default-chrome.cjs");
  const root = tempDir();
  try {
    // 1) Payload 构造、超 2560B 自动省略 id_token、以及 go-keyring-base64 解析
    const expSec = Math.floor(Date.now() / 1000) + 3599;
    const hugeIdToken = "eyJ" + "x".repeat(3000);
    const trimmedPayload = agMod.buildSystemCredentialPayload({
      email: "User2@Gmail.com",
      accessToken: "ya29.test_at",
      refreshToken: "1//0f_test_rt",
      expiresAtSec: expSec,
      idToken: hugeIdToken,
    });
    assert.ok(Buffer.byteLength(trimmedPayload, "utf8") <= agMod.CRED_MAX_BYTES, "超过 2560B 时应自动省略 id_token");
    const parsedCred = agMod.parseSystemCredentialPayload("go-keyring-base64:" + Buffer.from(trimmedPayload, "utf8").toString("base64"));
    assert.equal(parsedCred.email, "user2@gmail.com");
    assert.equal(parsedCred.refreshToken, "1//0f_test_rt");
    assert.equal(parsedCred.accessToken, "ya29.test_at");

    // 2) Antigravity 2.0 模拟环境（含 app_storage.json + antigravity-cli 目录 + 运行中 language_server）
    const dataDir = path.join(root, "data");
    const homeDir = path.join(root, "home");
    const appDataDir = path.join(root, "appdata");
    const fakeExe = path.join(root, "Programs", "Antigravity", "Antigravity.exe");
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, "MZ");
    fs.mkdirSync(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    fs.mkdirSync(path.join(appDataDir, "Antigravity"), { recursive: true });
    const appStoragePath = path.join(appDataDir, "Antigravity", "app_storage.json");
    fs.writeFileSync(appStoragePath, JSON.stringify({ existingKey: "keep-me", "agy.onboarding.lastLoginUsername": "old@gmail.com" }));

    let memCred = null;
    let credWrites = 0;
    let appKills = 0;
    const lsKills = [];
    const launches = [];
    const switcher = agMod.createAntigravitySwitcher({
      dataDirectory: dataDir,
      getCustomExePath: () => fakeExe,
      vscdbPathOverride: path.join(root, "nonexistent.vscdb"),
      homeDirOverride: homeDir,
      appDataDirOverride: appDataDir,
      exeVersionOverride: "2.39.0.0",
      fileStorageSupportedOverride: true,
      readSystemCredential: () => memCred,
      writeSystemCredential: (p) => { memCred = p; credWrites += 1; return { bytes: Buffer.byteLength(p, "utf8") }; },
      listPids: () => [40428],
      listLanguageServerPids: () => [12048],
      killLanguageServerPids: (pids) => { lsKills.push(...pids); return pids; },
      killApp: () => { appKills += 1; },
      launchExe: (exe, args, opts) => { launches.push({ exe, args, opts }); return { pid: 7777 }; },
    });

    const env0 = switcher.detectEnvironment();
    assert.equal(env0.mode, "system_credential_2x");
    assert.equal(env0.supportsDirectSwitch, true);
    assert.equal(env0.supportsHotSwitch, true);
    assert.equal(env0.supportsMultiInstance, true);
    assert.equal(env0.activeEmail, "old@gmail.com");

    // 3) 仅切换不启动（launch: false）：写入 WinCred + 回退文件 + app_storage，不杀进程不拉起
    const rOnly = switcher.switchAndLaunch({
      account: { id: "u-only", email: "only@gmail.com" },
      accessToken: "ya29.only",
      refreshToken: "1//0f_only_rt",
      expiresAtSec: expSec,
      strategy: "auto",
      launch: false,
    });
    assert.equal(rOnly.strategy, "system_credential");
    assert.equal(rOnly.hotSwitched, false);
    assert.equal(rOnly.launched, false);
    assert.equal(credWrites, 1);
    assert.equal(lsKills.length, 0);
    assert.equal(appKills, 0);
    assert.equal(launches.length, 0);
    assert.ok(fs.existsSync(path.join(homeDir, ".gemini", agMod.DESKTOP_FALLBACK_FILE)));
    assert.ok(fs.existsSync(path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")));
    const as1 = JSON.parse(fs.readFileSync(appStoragePath, "utf8"));
    assert.equal(as1.existingKey, "keep-me");
    assert.equal(as1["agy.onboarding.lastLoginUsername"], "only@gmail.com");
    assert.equal(as1["agy.onboarding.lastLoginIsGcpTos"], "false");

    // 4) 默认无感热切（auto + 运行中 + launch: true）：写凭据 → 仅杀 language_server → 补写一次防回写，绝不杀主窗口
    const rHot = switcher.switchAndLaunch({
      account: { id: "u-hot", email: "hot@gmail.com" },
      accessToken: "ya29.hot",
      refreshToken: "1//0f_hot_rt",
      expiresAtSec: expSec,
      strategy: "auto",
      launch: true,
    });
    assert.equal(rHot.strategy, "hot_switch");
    assert.equal(rHot.hotSwitched, true);
    assert.deepEqual(rHot.killedLanguageServerPids, [12048]);
    assert.equal(appKills, 0, "无感热切绝不能关闭 Antigravity 主窗口");
    assert.equal(launches.length, 0, "无感热切由 supervisor 自动重启子进程，不重复拉起主程序");
    assert.equal(credWrites, 3, "热切前后各写一次（共 1 + 2 = 3 次）防旧子进程回写");

    // 5) 2.0 反向读取当前账号 RT
    const curAuth = switcher.readCurrentAuth();
    assert.equal(curAuth.email, "hot@gmail.com");
    assert.equal(curAuth.refreshToken, "1//0f_hot_rt");

    // 6) 2.0 真正独立多开（AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 + 独立 USERPROFILE + --user-data-dir）
    const rMulti = switcher.switchAndLaunch({
      account: { id: "u-iso", email: "iso@gmail.com" },
      accessToken: "ya29.iso",
      refreshToken: "1//0f_iso_rt",
      expiresAtSec: expSec,
      strategy: "multi_instance",
      launch: true,
    });
    assert.equal(rMulti.launched, true);
    assert.equal(launches.length, 1);
    assert.ok(launches[0].args[0].startsWith("--user-data-dir="));
    assert.equal(launches[0].opts.envOverrides[agMod.FILE_STORAGE_ENV], "1");
    assert.ok(fs.existsSync(path.join(launches[0].opts.envOverrides.USERPROFILE, ".gemini", agMod.DESKTOP_FALLBACK_FILE)));

    // 7) 默认浏览器注册表分类 + Device Bound Sessions 过滤
    assert.deepEqual(dcMod.classifyDefaultBrowserProgId("MSEdgeHTM"), { progId: "MSEdgeHTM", name: "Microsoft Edge", isChrome: false });
    assert.deepEqual(dcMod.classifyDefaultBrowserProgId("ChromeHTML"), { progId: "ChromeHTML", name: "Google Chrome", isChrome: true });
    assert.equal(dcMod.shouldCopyPath("C:\\tmp\\Device Bound Sessions"), false);
    assert.equal(dcMod.shouldCopyPath("C:\\tmp\\Cookies"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.11.0 wave4: .cdeck AES-256-GCM 跨机加密备份往返/错口令/防篡改、GitHub 更新比较与 i18n 双语翻译", async () => {
  const backupMod = require("./backup-cdeck.cjs");
  const updaterMod = require("./updater.cjs");
  const secretsMod = require("./secrets.cjs");
  const i18n = require("../src/renderer/i18n.js");

  const d1 = tempDir();
  const d2 = tempDir();
  const mockCipher = {
    available: true,
    encrypt: (t) => Buffer.from("ENC:" + t, "utf8").toString("base64"),
    decrypt: (v) => {
      const s = Buffer.from(v, "base64").toString("utf8");
      if (!s.startsWith("ENC:")) throw new Error("bad cipher");
      return s.slice(4);
    },
  };
  let s1 = null;
  let s2 = null;
  try {
    // 1) 在源机器 d1 写入完整账号 + 额度 + 密码/2FA + RT + 代理池 + 设置
    s1 = storeMod.createStore(d1);
    const sec1 = secretsMod.createSecretsVault({ directory: d1, cipher: mockCipher });
    const rt1 = rt.createVault({ directory: d1, cipher: mockCipher });
    const pool1 = proxyPoolMod.createProxyPool({ directory: d1, cipher: mockCipher });
    const cfg1 = settingsMod.createSettingsStore(d1);
    const oa1 = rt.createOAuthClientStore({ directory: d1, cipher: mockCipher });

    const pEntry = pool1.upsertOne({ name: "US-1", proxyUrl: "http://u:p@198.51.100.1:50100" });
    const acc = s1.save({
      email: "migrate@example.com",
      name: "迁移测试号",
      antigravityState: "available",
      consoleVerified: "verified",
      verifyPassCount: 2,
      networkMode: "proxy",
      proxyId: pEntry.id,
    });
    s1.saveUsage(acc.id, { kind: "quota", observedAt: "2026-12-10T10:00:00Z", group: "Claude and GPT models", fivePercent: "85", weekPercent: "95" });
    sec1.put(acc.id, { password: "SuperPassword!9", totpSecret: "JBSWY3DPEHPK3PXP" });
    rt1.put(acc.id, { email: acc.email, refreshToken: "1//0fMigrateRT_123456", clientLabel: "antigravity" });
    cfg1.save({ theme: "obsidian", uiLanguage: "en-US", minimalMode: true });
    oa1.save({ clientId: "123-mig.apps.googleusercontent.com", clientSecret: "GOCSPX-MigSecret123" });

    const snap = backupMod.collectWorkspaceSnapshot({
      store: s1, secretsVault: sec1, rtVault: rt1, proxyPool: pool1, settingsStore: cfg1, oauthClientStore: oa1, appVersion: "0.11.0",
    });
    const encryptedText = backupMod.encryptBackupPayload(snap, "StrongPass#2026");
    assert.ok(!encryptedText.includes("SuperPassword!9"));
    assert.ok(!encryptedText.includes("1//0fMigrateRT_123456"));

    // 错口令与密文篡改必须拒绝
    assert.throws(() => backupMod.decryptBackupEnvelope(encryptedText, "WrongPass#2026"), /口令错误|篡改/);
    const tampered = JSON.parse(encryptedText);
    tampered.ciphertext = Buffer.from("tampered-bytes").toString("base64");
    assert.throws(() => backupMod.decryptBackupEnvelope(JSON.stringify(tampered), "StrongPass#2026"), /口令错误|篡改/);

    // 在全新目标机器 d2 还原并验证全部数据无损恢复
    const decrypted = backupMod.decryptBackupEnvelope(encryptedText, "StrongPass#2026");
    s2 = storeMod.createStore(d2);
    const sec2 = secretsMod.createSecretsVault({ directory: d2, cipher: mockCipher });
    const rt2 = rt.createVault({ directory: d2, cipher: mockCipher });
    const pool2 = proxyPoolMod.createProxyPool({ directory: d2, cipher: mockCipher });
    const cfg2 = settingsMod.createSettingsStore(d2);
    const oa2 = rt.createOAuthClientStore({ directory: d2, cipher: mockCipher });

    const rStats = backupMod.restoreWorkspaceSnapshot(decrypted, {
      store: s2, secretsVault: sec2, rtVault: rt2, proxyPool: pool2, settingsStore: cfg2, oauthClientStore: oa2, mode: "merge",
    });
    assert.equal(rStats.accountsCreated, 1);
    assert.equal(rStats.secretsRestored, 1);
    assert.equal(rStats.rtRestored, 1);
    assert.equal(rStats.proxiesRestored, 1);
    const restoredAcc = s2.getByEmail("migrate@example.com");
    assert.equal(restoredAcc.verifyPassCount, 2);
    assert.equal(sec2.get(restoredAcc.id).password, "SuperPassword!9");
    assert.equal(rt2.get(restoredAcc.id).refreshToken, "1//0fMigrateRT_123456");
    assert.equal(cfg2.get().theme, "obsidian");
    assert.equal(cfg2.get().uiLanguage, "en-US");
    assert.equal(cfg2.get().minimalMode, true);
    assert.equal(oa2.get().clientId, "123-mig.apps.googleusercontent.com");

    s1.close();
    s2.close();

    // 2) GitHub Release Semver 比较与更新检查
    assert.equal(updaterMod.compareSemver("0.12.0", "0.11.0"), 1);
    assert.equal(updaterMod.compareSemver("0.11.0", "0.11.0"), 0);
    assert.equal(updaterMod.compareSemver("0.10.2", "0.11.0"), -1);
    const up = await updaterMod.checkLatestRelease({
      currentVersion: "0.11.0",
      force: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ tag_name: "v0.12.0", name: "ChromeDeck v0.12.0", html_url: "https://github.com/QingMU-9917/ChromeDeck/releases/tag/v0.12.0", body: "New features" }),
      }),
    });
    assert.equal(up.hasUpdate, true);
    assert.equal(up.latestVersion, "0.12.0");

    // 3) i18n 双语翻译验证（精确词条 + 动态正则）
    assert.equal(i18n.translateText("全部账号", "en-US"), "All Accounts");
    assert.equal(i18n.translateText("旧记录", "en-US"), "Stale");
    assert.equal(i18n.translateText("待二验", "en-US"), "2nd Verify");
    assert.equal(i18n.translateText("137 个账号 · 2 窗口活跃", "en-US"), "137 accounts · 2 active");
    assert.equal(i18n.translateText("全部账号", "zh-CN"), "全部账号");
  } finally {
    try { if (s1) s1.close(); } catch { /* ignore */ }
    try { if (s2) s2.close(); } catch { /* ignore */ }
    try { fs.rmSync(d1, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
    try { fs.rmSync(d2, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
  }
});





