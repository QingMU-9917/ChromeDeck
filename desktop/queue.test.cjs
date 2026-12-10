"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createVerifyQueue,
  createCdpPageAdapter,
  createAsyncMutex,
  wrapFiveSimBuyWithMutex,
  classifyLandingSnapshot,
  classifyVerifyMethodFromProbe,
  clickConsoleCloudShellAndVerify,
  probeConsoleLandingOnPage,
  pollLandingOnPage,
  fastPollDirectVerifyLanding,
  formatErrorWithStepCode,
  QUEUE_FILENAME,
} = require("./queue.cjs");
const profileProbe = require("./profile-probe.cjs");
const { VerifyFlowError } = require("../lib/verify-flow.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "caw-queue-test-"));
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildMockHarness(overrides = {}) {
  const dir = overrides.dataDirectory || makeTempDir();
  const events = [];
  const sleeps = [];
  let inFlight = 0;
  let maxConcurrency = 0;

  const emails = overrides.emails || {
    "acc-1": "one@example.com",
    "acc-2": "two@example.com",
    "acc-3": "three@example.com",
    "acc-qr": "qr@example.com",
    "acc-run": "running@example.com",
    "acc-ok": "already-ok@example.com",
  };

  const queue = createVerifyQueue({
    dataDirectory: dir,
    intervalMs: overrides.intervalMs ?? 15000,
    getAccountEmail: (id) => emails[id] || `${id}@example.com`,
    isAccountRunning: overrides.isAccountRunning || (async () => false),
    rtCheck: overrides.rtCheck || (async (accountId) => ({
      validationRequired: true,
      antigravityState: "needs_verification",
      checkStatus: "needs_verification",
      validationUrl: `https://accounts.google.com/v3/signin/challenge/iap?acct=${accountId}`,
    })),
    probeLanding: overrides.probeLanding || (async (_accountId, validationUrl) => ({
      hasPhoneInput: true,
      challengeType: "sms",
      finalUrl: validationUrl,
    })),
    openAccount: overrides.openAccount || (async (accountId, ctx) => {
      inFlight += 1;
      maxConcurrency = Math.max(maxConcurrency, inFlight);
      events.push(`open:${accountId}`);
      return {
        page: {
          accountId,
          validationUrl: ctx?.validationUrl || "",
          async evaluate() { return true; },
          async url() { return ctx?.validationUrl || ""; },
        },
      };
    }),
    closeAccount: overrides.closeAccount || (async (accountId) => {
      events.push(`close:${accountId}`);
      inFlight = Math.max(0, inFlight - 1);
    }),
    getFiveSimClient: overrides.getFiveSimClient || (async () => ({
      buy: async () => ({ id: 1, phone: "+628123456789" }),
      waitCode: async () => "123456",
      cancel: async () => {},
      finish: async () => {},
    })),
    getVerifyConfig: overrides.getVerifyConfig || (async () => ({
      country: "indonesia",
      operator: "virtual66",
      product: "google",
    })),
    verifyPhoneWith5sim: overrides.verifyPhoneWith5sim || (async (page) => {
      events.push(`verify:${page.accountId}`);
      return { ok: true };
    }),
    sleep: overrides.sleep || (async (ms) => {
      sleeps.push(ms);
    }),
  });

  return {
    dir,
    queue,
    events,
    sleeps,
    getMaxConcurrency: () => maxConcurrency,
  };
}

test("2.6a 三个账号串行执行，顺序严格一致且并发度固定为 1", async () => {
  const h = buildMockHarness({ intervalMs: 15000 });
  try {
    const enq = await h.queue.enqueue(["acc-1", "acc-2", "acc-3"]);
    assert.equal(enq.enqueued.length, 3);
    assert.equal(enq.skipped.length, 0);

    // 入队后绝不自动启动
    assert.equal(h.events.length, 0);
    assert.equal(h.queue.status().running, false);
    assert.equal(h.queue.status().counts.pending, 3);

    h.queue.start();
    const finalSnap = await h.queue.waitForIdle();

    assert.equal(h.getMaxConcurrency(), 1);
    assert.deepEqual(h.events, [
      "open:acc-1", "verify:acc-1", "close:acc-1",
      "open:acc-2", "verify:acc-2", "close:acc-2",
      "open:acc-3", "verify:acc-3", "close:acc-3",
    ]);
    // 三个账号之间共 2 次间隔，均为 15000ms
    assert.deepEqual(h.sleeps, [15000, 15000]);
    assert.equal(finalSnap.running, false);
    assert.deepEqual(finalSnap.counts, {
      pending: 0, running: 0, done: 3, failed: 0, skipped: 0, total: 3,
    });
    for (const item of finalSnap.items) {
      assert.equal(item.status, "done");
      assert.ok(item.startedAt);
      assert.ok(item.finishedAt);
      assert.equal(item.error, "");
    }

    // 确认已持久化至 data/queue.json
    const raw = JSON.parse(fs.readFileSync(path.join(h.dir, QUEUE_FILENAME), "utf8"));
    assert.equal(raw.items.length, 3);
    assert.deepEqual(raw.items.map((x) => x.status), ["done", "done", "done"]);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("2.6b 第二个账号失败时第三个仍继续执行，且错误包含 step 与 code", async () => {
  const h = buildMockHarness({
    verifyPhoneWith5sim: async (page) => {
      h.events.push(`verify:${page.accountId}`);
      if (page.accountId === "acc-2") {
        throw new VerifyFlowError("轮询等待 5sim 短信超时", {
          step: "waitCode",
          code: "TIMEOUT",
        });
      }
      return { ok: true };
    },
  });
  try {
    await h.queue.enqueue(["acc-1", "acc-2", "acc-3"]);
    h.queue.start();
    const snap = await h.queue.waitForIdle();

    // 即使第二个抛错，closeAccount("acc-2") 仍会被调用，且 acc-3 照常执行
    assert.deepEqual(h.events, [
      "open:acc-1", "verify:acc-1", "close:acc-1",
      "open:acc-2", "verify:acc-2", "close:acc-2",
      "open:acc-3", "verify:acc-3", "close:acc-3",
    ]);
    assert.deepEqual(snap.counts, {
      pending: 0, running: 0, done: 2, failed: 1, skipped: 0, total: 3,
    });
    const [i1, i2, i3] = snap.items;
    assert.equal(i1.status, "done");
    assert.equal(i2.status, "failed");
    assert.match(i2.error, /step=waitCode/);
    assert.match(i2.error, /code=TIMEOUT/);
    assert.ok(i2.finishedAt);
    assert.equal(i3.status, "done");
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("2.6c 暂停后不再取新账号，人工恢复 start() 后继续完成剩余账号", async () => {
  const firstEntered = makeDeferred();
  const releaseFirst = makeDeferred();

  const h = buildMockHarness({
    verifyPhoneWith5sim: async (page) => {
      h.events.push(`verify:${page.accountId}`);
      if (page.accountId === "acc-1") {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      return { ok: true };
    },
  });
  try {
    await h.queue.enqueue(["acc-1", "acc-2", "acc-3"]);
    h.queue.start();

    // 等待第 1 个账号进入执行后立即暂停
    await firstEntered.promise;
    const pausedSnap = h.queue.pause();
    assert.equal(pausedSnap.paused, true);

    // 放行第 1 个账号，等待若干事件循环周期，验证不会拉起第 2 个账号
    releaseFirst.resolve();
    await new Promise((r) => setTimeout(r, 40));

    const midSnap = h.queue.status();
    assert.equal(midSnap.paused, true);
    assert.deepEqual(h.events, ["open:acc-1", "verify:acc-1", "close:acc-1"]);
    assert.equal(midSnap.items[0].status, "done");
    assert.equal(midSnap.items[1].status, "pending");
    assert.equal(midSnap.items[2].status, "pending");

    // 人工再次点击「开始」恢复执行
    h.queue.start();
    const finalSnap = await h.queue.waitForIdle();

    assert.equal(finalSnap.paused, false);
    assert.equal(finalSnap.running, false);
    assert.deepEqual(h.events, [
      "open:acc-1", "verify:acc-1", "close:acc-1",
      "open:acc-2", "verify:acc-2", "close:acc-2",
      "open:acc-3", "verify:acc-3", "close:acc-3",
    ]);
    assert.deepEqual(finalSnap.counts, {
      pending: 0, running: 0, done: 3, failed: 0, skipped: 0, total: 3,
    });
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("2.6d 入队筛选：hasPhoneInput === false、浏览器运行中、无需验证均记入 skipped 并写明原因", async () => {
  const probedIds = [];
  const rtCheckedIds = [];

  const h = buildMockHarness({
    isAccountRunning: async (id) => id === "acc-run",
    rtCheck: async (id) => {
      rtCheckedIds.push(id);
      if (id === "acc-ok") {
        return {
          validationRequired: false,
          antigravityState: "available",
          checkStatus: "available",
          validationUrl: "",
        };
      }
      return {
        validationRequired: true,
        antigravityState: "needs_verification",
        checkStatus: "needs_verification",
        validationUrl: `https://accounts.google.com/challenge/${id}`,
      };
    },
    probeLanding: async (id, url) => {
      probedIds.push(id);
      if (id === "acc-qr") {
        return {
          hasPhoneInput: false,
          challengeType: "qr_or_selfie",
          finalUrl: `${url}/qrcode`,
        };
      }
      return {
        hasPhoneInput: true,
        challengeType: "sms",
        finalUrl: url,
      };
    },
  });
  try {
    const res = await h.queue.enqueue(["acc-1", "acc-qr", "acc-run", "acc-ok"]);

    assert.deepEqual(res.enqueued.map((x) => x.accountId), ["acc-1"]);
    assert.deepEqual(res.skipped.map((x) => x.accountId), ["acc-qr", "acc-run", "acc-ok"]);

    // 正在运行的账号不触发 rt_check 与页面探测；无需验证的账号不触发页面探测
    assert.ok(!rtCheckedIds.includes("acc-run"));
    assert.deepEqual(probedIds, ["acc-1", "acc-qr"]);

    const byId = new Map(res.snapshot.items.map((x) => [x.accountId, x]));
    assert.equal(byId.get("acc-1").status, "pending");
    assert.equal(byId.get("acc-qr").status, "skipped");
    assert.match(byId.get("acc-qr").reason, /hasPhoneInput=false/);
    assert.match(byId.get("acc-qr").reason, /qr_or_selfie/);

    assert.equal(byId.get("acc-run").status, "skipped");
    assert.match(byId.get("acc-run").reason, /浏览器在运行/);

    assert.equal(byId.get("acc-ok").status, "skipped");
    assert.match(byId.get("acc-ok").reason, /待验证/);

    // 重复入队已在队列中的 pending 账号不会产生重复条目
    const dup = await h.queue.enqueue(["acc-1"]);
    assert.equal(dup.enqueued.length, 0);
    assert.equal(dup.alreadyQueued.length, 1);
    assert.equal(dup.alreadyQueued[0].accountId, "acc-1");
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("2.6e 重启后从 queue.json 恢复 pending 与中断的 running，且绝不自动启动", async () => {
  const dir = makeTempDir();
  try {
    // 模拟上次运行到一半（acc-1 done, acc-2 中断在 running, acc-3 pending）后退出
    fs.writeFileSync(
      path.join(dir, QUEUE_FILENAME),
      JSON.stringify({
        version: 1,
        intervalMs: 15000,
        items: [
          {
            accountId: "acc-1",
            email: "one@example.com",
            status: "done",
            startedAt: "2026-12-08T10:00:00.000Z",
            finishedAt: "2026-12-08T10:00:25.000Z",
            error: "",
            reason: "",
            validationUrl: "https://accounts.google.com/challenge/acc-1",
          },
          {
            accountId: "acc-2",
            email: "two@example.com",
            status: "running",
            startedAt: "2026-12-08T10:00:40.000Z",
            finishedAt: "",
            error: "",
            reason: "",
            validationUrl: "https://accounts.google.com/challenge/acc-2",
          },
          {
            accountId: "acc-3",
            email: "three@example.com",
            status: "pending",
            startedAt: "",
            finishedAt: "",
            error: "",
            reason: "",
            validationUrl: "https://accounts.google.com/challenge/acc-3",
          },
        ],
      }, null, 2),
      "utf8",
    );

    const h = buildMockHarness({ dataDirectory: dir });

    // 重启加载后等待一段时间，确认完全不会自动触发执行
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.events.length, 0);

    const bootSnap = h.queue.status();
    assert.equal(bootSnap.running, false);
    assert.deepEqual(bootSnap.counts, {
      pending: 2, running: 0, done: 1, failed: 0, skipped: 0, total: 3,
    });
    assert.equal(bootSnap.items[0].status, "done");
    assert.equal(bootSnap.items[1].status, "pending");
    assert.equal(bootSnap.items[2].status, "pending");

    // 人工点击「开始」后仅续跑 acc-2 和 acc-3（跳过已 done 的 acc-1）
    h.queue.start();
    const afterSnap = await h.queue.waitForIdle();
    assert.deepEqual(h.events, [
      "open:acc-2", "verify:acc-2", "close:acc-2",
      "open:acc-3", "verify:acc-3", "close:acc-3",
    ]);
    assert.deepEqual(afterSnap.counts, {
      pending: 0, running: 0, done: 3, failed: 0, skipped: 0, total: 3,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("辅助功能：clearCompleted 仅清空已完成/失败/跳过并保留 pending，落点分类与错误格式化准确", async () => {
  const h = buildMockHarness({
    probeLanding: async (id) => ({
      hasPhoneInput: id !== "acc-qr",
      challengeType: id === "acc-qr" ? "qr_or_selfie" : "sms",
    }),
  });
  try {
    await h.queue.enqueue(["acc-1", "acc-qr"]);
    const cleared = h.queue.clearCompleted();
    assert.deepEqual(cleared.items.map((x) => x.accountId), ["acc-1"]);
    assert.equal(cleared.counts.pending, 1);
    assert.equal(cleared.counts.skipped, 0);

    assert.equal(classifyLandingSnapshot({ hasPhoneInput: true }).challengeType, "sms");
    assert.equal(
      classifyLandingSnapshot({
        hasPhoneInput: false,
        finalUrl: "https://accounts.google.com/v3/signin/challenge/iap/qrcode",
      }).challengeType,
      "qr_or_selfie",
    );
    assert.equal(
      classifyLandingSnapshot({
        hasPhoneInput: false,
        bodyText: "Take a selfie to verify your identity",
      }).challengeType,
      "qr_or_selfie",
    );
    assert.equal(
      classifyLandingSnapshot({
        hasPhoneInput: false,
        finalUrl: "https://accounts.google.com/disabled/appeal",
      }).challengeType,
      "appeal",
    );

    const formatted = formatErrorWithStepCode(
      new VerifyFlowError("未找到发送按钮", { step: "clickSend", code: "TIMEOUT" }),
    );
    assert.match(formatted, /step=clickSend/);
    assert.match(formatted, /code=TIMEOUT/);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 五、探测轮询 / 并发 / 互斥锁专项测试

test("5.1a 探测轮询：第 8 秒才出现 tel 框，轮询成功返回 hasPhoneInput === true", async () => {
  let virtualNow = 0;
  const fakeSleep = async (ms) => { virtualNow += ms; };
  const fakeNow = () => virtualNow;

  const res = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: fakeSleep,
    nowMs: fakeNow,
    evaluateLanding: async () => {
      if (virtualNow >= 8000) {
        return {
          finalUrl: "https://accounts.google.com/v3/signin/challenge/iap?idv_xdevice=1",
          hasPhoneInput: true,
          hasOtpInput: false,
          hasQrHint: false,
          bodyText: "Enter a phone number to get a text message",
        };
      }
      return {
        finalUrl: "https://accounts.google.com/v3/signin/challenge/iap/qrcode",
        hasPhoneInput: false,
        hasOtpInput: false,
        hasQrHint: true,
        bodyText: "Scan QR code...",
      };
    },
  });

  assert.equal(res.hasPhoneInput, true);
  assert.equal(res.challengeType, "sms");
  assert.equal(res.elapsedMs, 8000);
});

test("5.1b 探测轮询：始终停在二维码页，40 秒后返回 qr_or_selfie 且 reason 含 finalUrl 与 bodyText", async () => {
  let virtualNow = 0;
  const fakeSleep = async (ms) => { virtualNow += ms; };
  const fakeNow = () => virtualNow;
  const qrUrl = "https://accounts.google.com/v3/signin/challenge/iap/qrcode?flow=test40s";
  const qrBody = "Scan QR code with your phone camera to confirm it is really you.";

  const res = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: fakeSleep,
    nowMs: fakeNow,
    evaluateLanding: async () => ({
      finalUrl: qrUrl,
      hasPhoneInput: false,
      hasOtpInput: false,
      hasQrHint: true,
      bodyText: qrBody,
    }),
  });

  assert.equal(res.hasPhoneInput, false);
  assert.equal(res.challengeType, "qr_or_selfie");
  assert.equal(res.elapsedMs, 40000);
  assert.ok(res.reason.includes(qrUrl), `reason 应含 finalUrl，实际为: ${res.reason}`);
  assert.ok(res.reason.includes("Scan QR code"), `reason 应含 bodyText 片段，实际为: ${res.reason}`);
});

test("5.1c 探测轮询：命中 rate_limited 文案与 disabled URL 提前终止，普通加载超时区分 timeout 与 qr_or_selfie", async () => {
  // 场景 1：第 3 秒命中频控文案 → 提前终止
  let now1 = 0;
  const resRate = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: async (ms) => { now1 += ms; },
    nowMs: () => now1,
    evaluateLanding: async () => ({
      finalUrl: "https://accounts.google.com/v3/signin/challenge/iap",
      hasPhoneInput: false,
      hasOtpInput: false,
      hasQrHint: false,
      bodyText: now1 >= 3000 ? "设备验证次数过多，请稍后再试 (Too many attempts)" : "Loading...",
    }),
  });
  assert.equal(resRate.challengeType, "rate_limited");
  assert.equal(resRate.elapsedMs, 3000);
  assert.ok(resRate.elapsedMs < 40000);

  // 场景 2：第 2 秒跳转 disabled URL → 提前终止
  let now2 = 0;
  const resDisabled = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: async (ms) => { now2 += ms; },
    nowMs: () => now2,
    evaluateLanding: async () => ({
      finalUrl: now2 >= 2000 ? "https://accounts.google.com/ServiceLogin/disabled" : "https://console.cloud.google.com/",
      hasPhoneInput: false,
      hasOtpInput: false,
      hasQrHint: false,
      bodyText: "Account disabled",
    }),
  });
  assert.equal(resDisabled.challengeType, "disabled");
  assert.equal(resDisabled.elapsedMs, 2000);

  // 场景 3：40 秒仍停留在非扫码普通页面（等不到）→ 返回 timeout 而非 qr_or_selfie
  let now3 = 0;
  const stuckUrl = "https://console.cloud.google.com/?cloudshell=true&auto_qr_sms=1";
  const resTimeout = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: async (ms) => { now3 += ms; },
    nowMs: () => now3,
    evaluateLanding: async () => ({
      finalUrl: stuckUrl,
      hasPhoneInput: false,
      hasOtpInput: false,
      hasQrHint: false,
      bodyText: "Provisioning your Cloud Shell machine...",
    }),
  });
  assert.equal(resTimeout.challengeType, "timeout");
  assert.notEqual(resTimeout.challengeType, "qr_or_selfie");
  assert.ok(resTimeout.reason.includes(stuckUrl));
});

test("5.1d Console 入口点击：找不到 Cloud Shell 或 Verify 弹窗返回 no_cloudshell 而非 qr_or_selfie", async () => {
  let virtualNow = 0;
  const mockEmptyPage = {
    async evaluate(_fn, arg) {
      // 模拟 evaluateLandingOnPage / Cloud Shell 查询均找不到元素
      if (Array.isArray(arg) && arg.some((s) => String(s).includes("Cloud Shell"))) {
        return { clicked: false };
      }
      return {
        ready: true,
        finalUrl: "https://console.cloud.google.com/?cloudshell=true&auto_qr_sms=1",
        pageTitle: "Google Cloud Console",
        hasPhoneInput: false,
        hasOtpInput: false,
        bodyText: "Welcome to Google Cloud Console",
      };
    },
  };

  const res = await clickConsoleCloudShellAndVerify(mockEmptyPage, {
    spaSettleMs: 3000,
    cloudShellWaitMs: 1000,
    verifyDialogWaitMs: 1000,
    stepPollMs: 500,
    sleep: async (ms) => { virtualNow += ms; },
    nowMs: () => virtualNow,
  });

  assert.equal(res.ok, false);
  assert.equal(res.challengeType, "no_cloudshell");
  assert.notEqual(res.challengeType, "qr_or_selfie");
  assert.ok(virtualNow >= 3000);
});

test("5.2a 并发度 concurrency=2：两个账号真正并行执行（同一时刻 running 数为 2），暂停时不领新任务", async () => {
  const bothEntered = makeDeferred();
  const releaseBoth = makeDeferred();
  const inFlightIds = new Set();
  let observedRunningAtOnce = 0;

  const h = buildMockHarness({
    intervalMs: 0,
    verifyPhoneWith5sim: async (page) => {
      h.events.push(`verify:${page.accountId}`);
      inFlightIds.add(page.accountId);
      if (inFlightIds.size === 2) {
        observedRunningAtOnce = h.queue.status().counts.running;
        bothEntered.resolve();
      }
      if (page.accountId === "acc-1" || page.accountId === "acc-2") {
        await releaseBoth.promise;
      }
      inFlightIds.delete(page.accountId);
      return { ok: true };
    },
  });

  try {
    await h.queue.enqueue(["acc-1", "acc-2", "acc-3"]);
    const startSnap = h.queue.start({ concurrency: 2 });
    assert.equal(startSnap.concurrency, 2);

    await bothEntered.promise;
    assert.equal(observedRunningAtOnce, 2);
    assert.equal(h.getMaxConcurrency(), 2);

    // 暂停后，正在跑的 acc-1 和 acc-2 允许跑完，但不再领取 acc-3
    h.queue.pause();
    releaseBoth.resolve();
    const pausedDoneSnap = await h.queue.waitForIdle();

    assert.equal(pausedDoneSnap.paused, true);
    assert.deepEqual(pausedDoneSnap.counts, {
      pending: 1, running: 0, done: 2, failed: 0, skipped: 0, total: 3,
    });
    assert.equal(pausedDoneSnap.items[2].status, "pending");

    // 恢复后继续跑完第 3 个
    h.queue.start({ concurrency: 2 });
    const finalSnap = await h.queue.waitForIdle();
    assert.deepEqual(finalSnap.counts, {
      pending: 0, running: 0, done: 3, failed: 0, skipped: 0, total: 3,
    });
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("5.2b 并发写锁：三次连续并发 updateEntry 写入 queue.json 不丢条目", async () => {
  const h = buildMockHarness();
  try {
    await h.queue.enqueue(["acc-1", "acc-2", "acc-3"]);

    await Promise.all([
      h.queue.updateEntry("acc-1", { status: "done", finishedAt: "2026-12-08T11:00:01.000Z" }),
      h.queue.updateEntry("acc-2", { status: "failed", error: "[step=waitCode code=TIMEOUT] 超时", finishedAt: "2026-12-08T11:00:02.000Z" }),
      h.queue.updateEntry("acc-3", { status: "done", finishedAt: "2026-12-08T11:00:03.000Z" }),
    ]);

    const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, QUEUE_FILENAME), "utf8"));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.items.length, 3);
    const byId = new Map(onDisk.items.map((x) => [x.accountId, x]));
    assert.equal(byId.get("acc-1").status, "done");
    assert.equal(byId.get("acc-2").status, "failed");
    assert.match(byId.get("acc-2").error, /step=waitCode/);
    assert.equal(byId.get("acc-3").status, "done");
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("5.3 5sim 买号互斥锁：双 worker 同时 buy 严控并发为 1 且排队成功，waitCode 保持可并发", async () => {
  const buyMutex = createAsyncMutex();
  let buyInFlight = 0;
  let maxBuyInFlight = 0;
  let waitInFlight = 0;
  let maxWaitInFlight = 0;
  const buy1Started = makeDeferred();
  const releaseBuy1 = makeDeferred();
  const bothWaiting = makeDeferred();
  const releaseBothWait = makeDeferred();

  const rawClient = {
    async buy(cfg) {
      buyInFlight += 1;
      maxBuyInFlight = Math.max(maxBuyInFlight, buyInFlight);
      try {
        if (cfg.tag === "w1") {
          buy1Started.resolve();
          await releaseBuy1.promise;
        } else {
          await new Promise((r) => setTimeout(r, 10));
        }
        return { id: cfg.tag === "w1" ? 101 : 102, phone: "+628111111111" };
      } finally {
        buyInFlight -= 1;
      }
    },
    async waitCode(orderId) {
      waitInFlight += 1;
      maxWaitInFlight = Math.max(maxWaitInFlight, waitInFlight);
      if (waitInFlight === 2) bothWaiting.resolve();
      await releaseBothWait.promise;
      waitInFlight -= 1;
      return String(orderId === 101 ? "111111" : "222222");
    },
    async cancel() {},
  };

  // 两个 worker 各自构造包装后的客户端，共享同一把 buyMutex
  const c1 = wrapFiveSimBuyWithMutex(rawClient, buyMutex);
  const c2 = wrapFiveSimBuyWithMutex(rawClient, buyMutex);

  const pBuy1 = c1.buy({ tag: "w1" });
  const pBuy2 = c2.buy({ tag: "w2" });

  await buy1Started.promise;
  await new Promise((r) => setTimeout(r, 20));
  // 此时 w1 仍在买号，w2 必须排队等待而非并发进入 buy()
  assert.equal(buyInFlight, 1);
  assert.equal(maxBuyInFlight, 1);

  releaseBuy1.resolve();
  const [o1, o2] = await Promise.all([pBuy1, pBuy2]);
  assert.equal(maxBuyInFlight, 1);
  assert.equal(o1.id, 101);
  assert.equal(o2.id, 102);

  // 验证 waitCode 不受 buyMutex 串行限制，两个 worker 可真正并发轮询验证码
  const pWait1 = c1.waitCode(101);
  const pWait2 = c2.waitCode(102);
  await bothWaiting.promise;
  assert.equal(maxWaitInFlight, 2);
  releaseBothWait.resolve();
  const [code1, code2] = await Promise.all([pWait1, pWait2]);
  assert.equal(code1, "111111");
  assert.equal(code2, "222222");
});

test("5.1e Console 状态机：依次自动通过 Console 欢迎条款 → Cloud Shell 二次条款 → iframe Verify (userGesture)", async () => {
  let virtualNow = 0;
  let step = 0;
  let accountsOpened = false;
  const seenGestureFlags = [];

  const mockPage = {
    async hasAccountsTab() {
      return accountsOpened;
    },
    async evaluate() {
      return {
        ready: true,
        finalUrl: accountsOpened
          ? "https://accounts.google.com/v3/signin/continue?plt=xyz"
          : "https://console.cloud.google.com/welcome/new?cloudshell=true&auto_qr_sms=1",
        hasPhoneInput: false,
        hasOtpInput: false,
        bodyText: "",
      };
    },
    async evaluateInFrames(_fn, _arg, opts) {
      seenGestureFlags.push(Boolean(opts?.userGesture));
      step += 1;
      if (step === 1) return [{ origin: "https://console.cloud.google.com", value: { action: "ticked_console_tos", ticked: true } }];
      if (step === 2) return [{ origin: "https://console.cloud.google.com", value: { action: "clicked_console_tos", text: "Agree and continue" } }];
      if (step === 3) return [{ origin: "https://shell.cloud.google.com", value: { action: "ticked_cloudshell_tos", ticked: true } }];
      if (step === 4) return [{ origin: "https://shell.cloud.google.com", value: { action: "clicked_cloudshell_tos", text: "Start Cloud Shell" } }];
      if (step === 5) {
        accountsOpened = true;
        return [{ origin: "https://shell.cloud.google.com", value: { action: "clicked_verify", text: "Verify", inShellIframe: true } }];
      }
      return [];
    },
  };

  const res = await clickConsoleCloudShellAndVerify(mockPage, {
    spaSettleMs: 3000,
    consoleTimeoutMs: 45000,
    stepPollMs: 1000,
    sleep: async (ms) => { virtualNow += ms; },
    nowMs: () => virtualNow,
  });

  assert.equal(res.ok, true);
  assert.equal(res.navigatedToAccounts, true);
  assert.equal(step, 5);
  assert.ok(seenGestureFlags.every(Boolean), "所有点击均应携带 userGesture:true");
});

test("5.1f CDP 选页严格按 hostname 匹配，绝不把 oauth-callback?iss=accounts.google.com 误认作验证页", async () => {
  const http = require("node:http");
  let tabs = [
    {
      id: "tab-oauth",
      type: "page",
      url: "http://localhost:52483/oauth-callback?state=abc&iss=https://accounts.google.com&code=123",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/tab-oauth",
    },
    {
      id: "tab-console",
      type: "page",
      url: "https://console.cloud.google.com/welcome/new?cloudshell=true&auto_qr_sms=1",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/tab-console",
    },
  ];
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(tabs));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const adapter = createCdpPageAdapter({ port });
    assert.equal(await adapter.hasAccountsTab(), false);
    assert.equal(
      await adapter.url(),
      "https://console.cloud.google.com/welcome/new?cloudshell=true&auto_qr_sms=1",
    );

    tabs.push({
      id: "tab-verify",
      type: "page",
      url: "https://accounts.google.com/v3/signin/continue?plt=real",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/tab-verify",
    });
    assert.equal(await adapter.hasAccountsTab(), true);
    assert.equal(await adapter.url(), "https://accounts.google.com/v3/signin/continue?plt=real");
  } finally {
    srv.close();
  }
});

test("5.1g 选择页切换 SMS：/uplevelingstep/selection 提供 SMS 选项时自动点选并识别到 hasPhoneInput === true", async () => {
  let virtualNow = 0;
  let clickedSms = 0;
  let onPhonePage = false;

  const res = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: async (ms) => { virtualNow += ms; },
    nowMs: () => virtualNow,
    evaluateLanding: async () => {
      if (onPhonePage) {
        return {
          finalUrl: "https://accounts.google.com/v3/signin/challenge/iap",
          hasPhoneInput: true,
          hasOtpInput: false,
          hasSmsChoice: false,
          hasQrHint: false,
          bodyText: "Receive an SMS code Enter a phone number",
        };
      }
      return {
        finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=abc",
        hasPhoneInput: false,
        hasOtpInput: false,
        hasSmsChoice: true,
        hasQrHint: true,
        selectionOptions: ["Receive an SMS code [step=1]", "Scan QR code [step=5]"],
        bodyText: "Choose a way to verify Receive an SMS code Scan QR code",
      };
    },
    clickSmsChoice: async () => {
      clickedSms += 1;
      onPhonePage = true;
      return { clicked: true, label: "Receive an SMS code" };
    },
  });

  assert.equal(clickedSms, 1);
  assert.equal(res.hasPhoneInput, true);
  assert.equal(res.challengeType, "sms");
  assert.equal(res.elapsedMs, 1000);
});

test("5.1h 选择页纯扫码/自拍：无 SMS 选项时不误点扫码，40 秒后判定 qr_or_selfie 并附可选方式明细", async () => {
  let virtualNow = 0;
  let clickedSms = 0;
  const selUrl = "https://accounts.google.com/uplevelingstep/selection?TL=qr-only";

  const res = await pollLandingOnPage({}, {
    timeoutMs: 40000,
    pollIntervalMs: 1000,
    sleep: async (ms) => { virtualNow += ms; },
    nowMs: () => virtualNow,
    evaluateLanding: async () => ({
      finalUrl: selUrl,
      hasPhoneInput: false,
      hasOtpInput: false,
      hasSmsChoice: false,
      hasSelfieHint: true,
      hasQrHint: true,
      selectionOptions: ["Scan QR code [step=5]", "Take a selfie with your phone [step=2]"],
      bodyText: "Choose a way to verify Scan QR code Take a selfie with your phone",
    }),
    clickSmsChoice: async () => {
      clickedSms += 1;
      return { clicked: true };
    },
  });

  assert.equal(clickedSms, 0);
  assert.equal(res.hasPhoneInput, false);
  assert.equal(res.challengeType, "qr_or_selfie");
  assert.ok(res.reason.includes(selUrl));
  assert.ok(res.reason.includes("Scan QR code [step=5]"));
});

test("5.1i 极速直连探测 fastPollDirectVerifyLanding：确认无 SMS 选项 2 帧早停（忽略 continue 参数），命中 SMS 秒返", async () => {
  let now1 = 0;
  let tick1 = 0;
  const qrRes = await fastPollDirectVerifyLanding({}, {
    timeoutMs: 16000,
    pollIntervalMs: 700,
    sleep: async (ms) => { now1 += ms; },
    nowMs: () => now1,
    evaluateLanding: async () => {
      tick1 += 1;
      // 第 1 帧模拟 accounts.google.com/v3/signin/continue?continue=https://developers.google.com/.../auth_success_gemini，绝不能误判 already_verified
      if (tick1 === 1) {
        return {
          ready: true,
          finalUrl: "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini",
          hasPhoneInput: false,
          hasOtpInput: false,
          hasSmsChoice: false,
          hasQrHint: false,
          selectionOptions: [],
          bodyText: "Loading",
        };
      }
      return {
        ready: true,
        finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=fast&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini",
        hasPhoneInput: false,
        hasOtpInput: false,
        hasSmsChoice: false,
        hasQrHint: true,
        hasSelfieHint: true,
        selectionOptions: ["Scan QR code [step=5]", "Take a selfie with your phone [step=2]"],
        bodyText: "Choose a way to verify Scan QR code Take a selfie",
      };
    },
  });
  assert.equal(qrRes.challengeType, "qr_or_selfie");
  assert.ok(qrRes.elapsedMs < 3000, `应提前早停，实际耗时 ${qrRes.elapsedMs}ms`);
  assert.ok(qrRes.reason.includes("Scan QR code [step=5]"));

  let now2 = 0;
  const smsRes = await fastPollDirectVerifyLanding({}, {
    timeoutMs: 16000,
    pollIntervalMs: 700,
    sleep: async (ms) => { now2 += ms; },
    nowMs: () => now2,
    evaluateLanding: async () => ({
      ready: true,
      finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=sms",
      hasPhoneInput: false,
      hasOtpInput: false,
      hasSmsChoice: true,
      selectionOptions: ["Scan QR code [step=5]", "Verify your phone number [step=1]"],
      bodyText: "Choose a way to verify Verify your phone number",
    }),
  });
  assert.equal(smsRes.challengeType, "sms");
  assert.equal(smsRes.hasSmsChoice, true);
  assert.equal(smsRes.elapsedMs, 0);

  // 会话过期页应立刻提前终止，不死等 16 秒
  let now3 = 0;
  const expiredRes = await fastPollDirectVerifyLanding({}, {
    timeoutMs: 16000,
    pollIntervalMs: 700,
    sleep: async (ms) => { now3 += ms; },
    nowMs: () => now3,
    evaluateLanding: async () => ({
      ready: true,
      finalUrl: "https://accounts.google.com/v3/signin/info/sessionexpired?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini",
      hasPhoneInput: false,
      hasOtpInput: false,
      hasSmsChoice: false,
      selectionOptions: [],
      bodyText: "You're not signed in Your session ended because there was no activity.",
    }),
  });
  assert.equal(expiredRes.challengeType, "session_expired");
  assert.equal(expiredRes.elapsedMs, 0);

  // 随机成年出生日期生成校验
  for (let i = 0; i < 20; i++) {
    const bd = profileProbe.generateAdultBirthday({ minYear: 1990, maxYear: 2000 });
    assert.ok(bd.year >= 1990 && bd.year <= 2000);
    assert.ok(bd.month >= 1 && bd.month <= 12);
    assert.ok(bd.day >= 1 && bd.day <= 28);
    assert.match(bd.formatted, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test("5.1j 人脸 vs 仅扫码精准分类：同屏含 Scan QR [step=5] + Take a selfie [step=2] 归 face，纯 QR 归 qr，有 SMS 优先 sms", () => {
  // 1) /uplevelingstep/selection 同屏列出 Scan QR [step=5] + Take a selfie [step=2] → face（绝不误归仅扫码）
  const dualSnap = classifyLandingSnapshot({
    finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=dual",
    selectionOptions: ["Scan QR code [step=5]", "Take a selfie with your phone [step=2]"],
    bodyText: "Verify your info to continue Scan QR code Take a selfie with your phone",
  });
  assert.equal(dualSnap.challengeType, "qr_or_selfie");
  assert.equal(dualSnap.hasSelfieHint, true);
  assert.equal(classifyVerifyMethodFromProbe(dualSnap), "face");

  // 2) 纯自拍页不再误置 hasQrHint = true
  const selfieOnlySnap = classifyLandingSnapshot({
    finalUrl: "https://accounts.google.com/uplevelingstep/selfie?TL=face",
    selectionOptions: [],
    bodyText: "Take a selfie with your phone to verify",
  });
  assert.equal(selfieOnlySnap.hasSelfieHint, true);
  assert.equal(selfieOnlySnap.hasQrHint, false);
  assert.equal(classifyVerifyMethodFromProbe(selfieOnlySnap), "face");

  // 3) 纯二维码页（无自拍/人脸选项）→ qr
  const pureQrSnap = classifyLandingSnapshot({
    finalUrl: "https://accounts.google.com/v3/signin/challenge/iap/qrcode?TL=qr",
    selectionOptions: [],
    bodyText: "Scan the QR code with your phone",
  });
  assert.equal(pureQrSnap.hasQrHint, true);
  assert.equal(pureQrSnap.hasSelfieHint, false);
  assert.equal(classifyVerifyMethodFromProbe(pureQrSnap), "qr");

  // 4) 选择页仅含 Scan QR [step=5] 无自拍 → qr
  const qrSelectionOnly = classifyLandingSnapshot({
    finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=qronly",
    selectionOptions: ["Scan QR code [step=5]"],
    bodyText: "Choose a way to verify Scan QR code",
  });
  assert.equal(classifyVerifyMethodFromProbe(qrSelectionOnly), "qr");

  // 5) 同时出现 SMS 与扫码/自拍选项 → 优先归 sms
  const smsMixed = classifyLandingSnapshot({
    finalUrl: "https://accounts.google.com/uplevelingstep/selection?TL=sms",
    hasSmsChoice: true,
    selectionOptions: ["Scan QR code [step=5]", "Take a selfie with your phone [step=2]", "Receive an SMS code [step=1]"],
    bodyText: "Choose a way to verify Scan QR code Take a selfie Receive an SMS code",
  });
  assert.equal(classifyVerifyMethodFromProbe(smsMixed), "sms");
});

test("5.1k Cloud Console 终端识别：Cloud Shell 已就绪/持续预配且无 Verify 时返回 console_verified，弹 Verify 时标记 unverified", async () => {
  // 1) Cloud Shell 终端已就绪（无 Verify 弹窗）→ 连续 2 帧即返回 console_verified，绝不傻等 45s 报 no_cloudshell
  let clock1 = 0;
  const pageReady = {
    async hasAccountsTab() { return false; },
    async evaluate() {
      return { ready: true, finalUrl: "https://console.cloud.google.com/?cloudshell=true", bodyText: "Cloud Console" };
    },
    async evaluateInFrames() {
      return [
        { origin: "https://console.cloud.google.com", value: { action: "shell_iframe_mounted", href: "https://console.cloud.google.com/?cloudshell=true" } },
        { origin: "https://shell.cloud.google.com", value: { action: "shell_terminal_ready", snippet: "Welcome to Cloud Shell! Type \"help\" to get started.", href: "https://shell.cloud.google.com/embeddedcloudshell" } },
      ];
    },
  };
  const resReady = await probeConsoleLandingOnPage(pageReady, {
    spaSettleMs: 0,
    consoleTimeoutMs: 45000,
    stepPollMs: 1000,
    nowMs: () => clock1,
    sleep: async (ms) => { clock1 += ms; },
  });
  assert.equal(resReady.challengeType, "console_verified");
  assert.equal(resReady.consoleVerified, "verified");
  assert.equal(classifyVerifyMethodFromProbe(resReady), "console_verified");
  assert.ok(clock1 <= 3000, `应在 3s 内提前识别已过一验，实际 ${clock1}ms`);

  // 2) Cloud Shell 持续预配 5 帧且始终未弹 Verify → 返回 console_verified
  let clock2 = 0;
  const pageProv = {
    async hasAccountsTab() { return false; },
    async evaluate() {
      return { ready: true, finalUrl: "https://console.cloud.google.com/?cloudshell=true", bodyText: "Cloud Console" };
    },
    async evaluateInFrames() {
      return [
        { origin: "https://shell.cloud.google.com", value: { action: "shell_terminal_provisioning", snippet: "Provisioning your Cloud Shell machine...", href: "https://shell.cloud.google.com/embeddedcloudshell" } },
      ];
    },
  };
  const resProv = await probeConsoleLandingOnPage(pageProv, {
    spaSettleMs: 0,
    consoleTimeoutMs: 45000,
    stepPollMs: 1000,
    nowMs: () => clock2,
    sleep: async (ms) => { clock2 += ms; },
  });
  assert.equal(resProv.challengeType, "console_verified");
  assert.equal(resProv.consoleVerified, "verified");
  assert.ok(clock2 <= 6000);

  // 3) Cloud Console 弹出 Verify 并跳到短信页 → consoleVerified === "unverified"
  let clock3 = 0;
  let clicked = false;
  const pageUnv = {
    async hasAccountsTab() { return clicked; },
    async evaluate() {
      if (clicked) {
        return { ready: true, finalUrl: "https://accounts.google.com/v3/signin/challenge/iap", hasPhoneInput: true, bodyText: "Enter phone number" };
      }
      return { ready: true, finalUrl: "https://console.cloud.google.com/?cloudshell=true", bodyText: "Cloud Console" };
    },
    async evaluateInFrames() {
      clicked = true;
      return [
        { origin: "https://shell.cloud.google.com", value: { action: "clicked_verify", text: "Verify", inShellIframe: true } },
      ];
    },
  };
  const resUnv = await probeConsoleLandingOnPage(pageUnv, {
    spaSettleMs: 0,
    consoleTimeoutMs: 10000,
    timeoutMs: 10000,
    stepPollMs: 500,
    pollIntervalMs: 500,
    nowMs: () => clock3,
    sleep: async (ms) => { clock3 += ms; },
  });
  assert.equal(resUnv.challengeType, "sms");
  assert.equal(resUnv.hasPhoneInput, true);
  assert.equal(resUnv.consoleVerified, "unverified");
});
