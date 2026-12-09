"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const rt = require("./rt.cjs");

function temporaryVault(cipher) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rt-vault-"));
  return { directory, vault: rt.createVault({ directory, cipher }) };
}

const fakeCipher = {
  available: true,
  encrypt: (text) => Buffer.from("enc:" + text, "utf8").toString("base64"),
  decrypt: (value) => Buffer.from(value, "base64").toString("utf8").slice(4),
};

test("解析 antigravity_tokens.json 的多账号结构", () => {
  const rows = rt.parseCandidates(JSON.stringify({
    accounts: [
      { email: "A@Gmail.com", refresh_token: "1//0fAAAAAAAAAAAAAAAAAAAA", extracted_at: "2026-02-22T01:19:00Z" },
      { email: "b@gmail.com", refresh_token: "1//0fBBBBBBBBBBBBBBBBBBBB" },
    ],
    active: "a@gmail.com",
  }));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].email, "a@gmail.com");
  assert.equal(rows[1].refreshToken, "1//0fBBBBBBBBBBBBBBBBBBBB");
  assert.equal(rows[0].obtainedAt, "2026-02-22T01:19:00Z");
});

test("解析 Google 安装型凭据 JSON 并保留 client 凭据", () => {
  const rows = rt.parseCandidates(JSON.stringify({
    installed: {
      client_id: "123.apps.googleusercontent.com",
      client_secret: "mock-oauth-client-secret",
      refresh_token: "1//0fCCCCCCCCCCCCCCCCCCCC",
      type: "authorized_user",
    },
  }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].clientId, "123.apps.googleusercontent.com");
  assert.equal(rows[0].clientSecret, "mock-oauth-client-secret");
});

test("解析文本行：邮箱,刷新令牌 / 裸令牌", () => {
  const rows = rt.parseCandidates([
    "name@example.com,1//0fDDDDDDDDDDDDDDDDDDDD",
    "1//0fEEEEEEEEEEEEEEEEEEEE",
  ].join("\n"));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].email, "name@example.com");
  assert.equal(rows[1].email, "");
});

test("没有刷新令牌的 JSON 直接报错", () => {
  assert.throws(() => rt.parseCandidates('{"accounts":[{"email":"a@b.com"}]}'), /refresh_token/);
});

test("额度响应映射成 5 小时与周剩余百分比", () => {
  const groups = rt.quotaGroupsFrom({
    response: {
      groups: [
        {
          displayName: "Gemini Models",
          description: "Models within this group: Gemini Flash, Gemini Pro",
          buckets: [
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9481, resetTime: "2026-10-26T04:12:00Z" },
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.5, resetTime: "2026-10-29T00:00:00Z" },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-5h", window: "5h", remainingFraction: 0 },
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
          ],
        },
      ],
    },
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].group, "Gemini Models");
  assert.equal(groups[0].fivePercent, 94.8);
  assert.equal(groups[0].weekPercent, 50);
  assert.equal(groups[0].fiveReset, "2026-10-26T04:12:00Z");
  assert.equal(groups[1].fivePercent, 0);
  assert.equal(groups[1].weekPercent, 100);
});

test("凭据库加密落盘、可读回、可删除", () => {
  const { directory, vault } = temporaryVault(fakeCipher);
  vault.put("acc-1", { email: "a@b.com", refreshToken: "1//0fZZZZZZZZZZZZZZZZZZZZ" });

  const stored = fs.readFileSync(path.join(directory, "credentials", "rt-vault.json"), "utf8");
  assert.equal(JSON.parse(stored).encrypted, true);
  assert.ok(!stored.includes("1//0fZZZZ"), "明文令牌不应出现在磁盘上");

  assert.equal(vault.get("acc-1").refreshToken, "1//0fZZZZZZZZZZZZZZZZZZZZ");
  const list = vault.list();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].hasToken, true);
  assert.ok(!list.items[0].maskedToken.includes("ZZZZZZZZ"), "摘要里只保留掩码");

  assert.equal(vault.remove("acc-1"), true);
  assert.equal(vault.get("acc-1"), null);
});

test("没有加密后端时退回明文，但仍能读回", () => {
  const { directory, vault } = temporaryVault({ available: false });
  vault.put("acc-2", { email: "c@d.com", refreshToken: "1//0fYYYYYYYYYYYYYYYYYYYY" });
  const raw = JSON.parse(fs.readFileSync(path.join(directory, "credentials", "rt-vault.json"), "utf8"));
  assert.equal(raw.encrypted, false);
  assert.equal(vault.get("acc-2").refreshToken, "1//0fYYYYYYYYYYYYYYYYYYYY");
});

test("刷新失败时区分 invalid_grant 与 unauthorized_client", async () => {
  const record = {
    refreshToken: "1//0ftoken",
    clientLabel: "antigravity",
    clientId: "test-client.apps.googleusercontent.com",
    clientSecret: "test-client-secret-value",
  };
  const grant = async () => new Response(JSON.stringify({
    error: "invalid_grant",
    error_description: "Token has been expired or revoked.",
  }), { status: 400 });
  await assert.rejects(() => rt.refreshAccessToken(record, grant), /invalid_grant/);

  const client = async () => new Response(JSON.stringify({ error: "unauthorized_client" }), { status: 401 });
  const error = await rt.refreshAccessToken(record, client).catch((value) => value);
  assert.equal(error.code, "unauthorized_client");
  assert.match(error.message, /绑定的 OAuth 客户端/);
});

test("刷新成功返回新的 access_token 与到期时间", async () => {
  const record = {
    refreshToken: "1//0ftoken",
    clientLabel: "antigravity",
    clientId: "test-client.apps.googleusercontent.com",
    clientSecret: "test-client-secret-value",
  };
  let requested = null;
  const ok = async (url, options) => {
    requested = { url, body: String(options.body) };
    return new Response(JSON.stringify({
      access_token: "ya29.token", expires_in: 3600, scope: "cloud-platform", token_type: "Bearer",
    }), { status: 200 });
  };
  const token = await rt.refreshAccessToken(record, ok);
  assert.equal(token.accessToken, "ya29.token");
  assert.ok(Date.parse(token.expiresAt) > Date.now() + 3000 * 1000);
  assert.match(requested.body, /grant_type=refresh_token/);
  assert.match(requested.body, new RegExp(encodeURIComponent(record.refreshToken)));
});

test("额度请求在第一个入口失败后落到第二个入口", async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.includes("daily-cloudcode-pa")) {
      return new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 });
    }
    return new Response(JSON.stringify({
      response: { groups: [{ displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.25 }] }] },
    }), { status: 200 });
  };
  const result = await rt.fetchQuota({ refreshToken: "x" }, "ya29.token", fakeFetch);
  assert.equal(result.host, "https://cloudcode-pa.googleapis.com");
  assert.equal(result.groups[0].fivePercent, 25);
  assert.equal(calls.length, 2);
});

test("两个入口都没额度时抛出可读诊断", async () => {
  const fakeFetch = async () => new Response("{}", { status: 403 });
  const error = await rt.fetchQuota({ refreshToken: "x" }, "ya29.token", fakeFetch).catch((value) => value);
  assert.equal(error.code, "quota_unavailable");
  assert.match(error.message, /daily-cloudcode-pa/);
  assert.match(error.message, /cloudcode-pa\.googleapis\.com/);
});
