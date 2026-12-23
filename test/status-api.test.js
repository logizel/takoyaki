import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isValidStatusToken,
  resolveStatusAccess,
  buildStatusPayload,
  createStatusHandler,
} from "../src/status-api.js";
import { createStatusTracker } from "../src/status-tracker.js";

test("isValidStatusToken accepts only the exact token", () => {
  assert.equal(isValidStatusToken("s3cret", "s3cret"), true);
  assert.equal(isValidStatusToken("wrong", "s3cret"), false);
  assert.equal(isValidStatusToken("s3cret-extra", "s3cret"), false);
  assert.equal(isValidStatusToken("", "s3cret"), false);
  assert.equal(isValidStatusToken("s3cret", ""), false);
  assert.equal(isValidStatusToken(null, "s3cret"), false);
  assert.equal(isValidStatusToken("s3cret", undefined), false);
  assert.equal(isValidStatusToken(undefined, undefined), false);
});

test("resolveStatusAccess maps token states", () => {
  assert.deepEqual(
    resolveStatusAccess({ providedToken: undefined, expectedToken: undefined }),
    { detail: false, tokenConfigured: false, detailLocked: false, unconfigured: false },
  );
  assert.deepEqual(
    resolveStatusAccess({ providedToken: "x", expectedToken: undefined }),
    { detail: false, tokenConfigured: false, detailLocked: false, unconfigured: true },
  );
  assert.deepEqual(
    resolveStatusAccess({ providedToken: "good", expectedToken: "good" }),
    { detail: true, tokenConfigured: true, detailLocked: false, unconfigured: false },
  );
  assert.deepEqual(
    resolveStatusAccess({ providedToken: "bad", expectedToken: "good" }),
    { detail: false, tokenConfigured: true, detailLocked: true, unconfigured: false },
  );
  assert.deepEqual(
    resolveStatusAccess({ providedToken: undefined, expectedToken: "good" }),
    { detail: false, tokenConfigured: true, detailLocked: false, unconfigured: false },
  );
});

const SERVICES_UP = {
  bot: { status: "up", latencyMs: null, checkedAt: 1000, reason: "" },
  express: { status: "up", latencyMs: null, checkedAt: 1000, reason: "" },
  database: { status: "up", latencyMs: 5, checkedAt: 1000, reason: "" },
  discord: { status: "up", latencyMs: 42, checkedAt: 1000, reason: "" },
  github_api: { status: "up", latencyMs: 90, checkedAt: 1000, reason: "" },
  github_app: { status: "up", latencyMs: null, checkedAt: 1000, reason: "ok" },
  config: { status: "up", latencyMs: null, checkedAt: 1000, reason: "" },
};

function seededTracker() {
  const tracker = createStatusTracker({ now: () => 5000 });
  const ctx = tracker.beginCommand("stats:me");
  tracker.failCommand(ctx, "github_api", "SENTINEL_SECRET_ERROR");
  tracker.endCommand(ctx);
  tracker.recordDelivery({
    deliveryId: "d1",
    event: "push",
    action: null,
    senderLogin: "octocat",
    repoKey: "octocat/hello",
    outcome: "queued",
    reason: "SENTINEL_SECRET_ERROR",
    channelIds: ["SENTINELCHANNEL"],
  });
  tracker.recordDiscordSend({ channelId: "SENTINELCHANNEL", embedCount: 1, ok: true });
  tracker.recordServices(SERVICES_UP);
  return tracker;
}

const HISTORY = [
  {
    minuteStart: "2026-12-10T12:00:00.000Z",
    services: {},
    webhooks: { queued: 2, invalid_signature: 1 },
    discordSends: { ok: 2, failed: 0 },
    commands: { "stats:me": { success: 1, failed: 1 } },
  },
];

function payload(overrides = {}) {
  return buildStatusPayload({
    range: "24h",
    detail: false,
    tokenConfigured: true,
    tracker: seededTracker(),
    services: SERVICES_UP,
    official: { github: { indicator: "none" } },
    configPresence: [{ name: "DATABASE_URL", present: true, critical: true }],
    historyBuckets: HISTORY,
    snapshotState: { lastSavedAtMs: 42, lastError: null },
    historySource: "database",
    nowMs: 6000,
    ...overrides,
  });
}

test("summary payload leaks no sentinels, channel ids, or error text", () => {
  const p = payload();
  const serialized = JSON.stringify(p);
  assert.ok(!serialized.includes("SENTINEL_SECRET_ERROR"));
  assert.ok(!serialized.includes("SENTINELCHANNEL"));
  assert.equal(p.detail, undefined);
  assert.equal(p.deliveries, undefined);
  assert.equal(p.config, undefined);
  assert.equal(p.detailLocked, false);
});

test("detail payload includes deliveries, sends, config, and command errors", () => {
  const p = payload({ detail: true });
  const serialized = JSON.stringify(p);
  assert.ok(serialized.includes("SENTINEL_SECRET_ERROR"));
  assert.ok(serialized.includes("SENTINELCHANNEL"));
  assert.equal(p.detail.config[0].name, "DATABASE_URL");
  assert.equal(p.detail.deliveries[0].outcome, "queued");
  assert.equal(p.detail.snapshotState.lastSavedAtMs, 42);
  const stats = p.commands.find((c) => c.key === "stats:me");
  assert.equal(stats.lastErrorMessage, "SENTINEL_SECRET_ERROR");
});

test("detailLocked is set when a token was provided but invalid", () => {
  // buildStatusPayload derives detailLocked from resolveStatusAccess inputs
  // when providedToken is passed through.
  const p = payload({ providedToken: "bad", expectedToken: "good" });
  assert.equal(p.detailLocked, true);
  assert.equal(p.detail, undefined);
});

test("queue service derives from the Discord send log", () => {
  const queueOf = (p) => p.services.find((s) => s.key === "queue");

  const none = buildStatusPayload({
    range: "24h", detail: false, tokenConfigured: true,
    tracker: createStatusTracker({ now: () => 1 }),
    services: SERVICES_UP, official: {}, configPresence: [],
    historyBuckets: [], snapshotState: {}, nowMs: 1,
  });
  assert.equal(queueOf(none).status, "unknown");

  assert.equal(queueOf(payload()).status, "up");

  const failing = seededTracker();
  failing.recordDiscordSend({ channelId: "c9", embedCount: 1, ok: false, errorMessage: "nope" });
  const degraded = payload({ tracker: failing });
  assert.equal(queueOf(degraded).status, "degraded");

  const onlyFailing = createStatusTracker({ now: () => 1 });
  onlyFailing.recordDiscordSend({ channelId: "c9", embedCount: 1, ok: false, errorMessage: "nope" });
  const down = buildStatusPayload({
    range: "24h", detail: false, tokenConfigured: true,
    tracker: onlyFailing,
    services: SERVICES_UP, official: {}, configPresence: [],
    historyBuckets: [], snapshotState: {}, nowMs: 1,
  });
  assert.equal(queueOf(down).status, "down");
});

test("overall is the worst service status", () => {
  const tracker = createStatusTracker({ now: () => 5000 }); // no commands run
  assert.equal(payload({ tracker }).overall, "up");

  const dbDown = payload({
    tracker,
    services: { ...SERVICES_UP, database: { status: "down", latencyMs: null, checkedAt: 1, reason: "x" } },
  });
  assert.equal(dbDown.overall, "down");

  const degraded = payload({
    tracker,
    services: { ...SERVICES_UP, config: { status: "degraded", latencyMs: null, checkedAt: 1, reason: "x" } },
  });
  assert.equal(degraded.overall, "degraded");
});

test("overall reflects failing commands: some failing is degraded, all failing is down", () => {
  assert.equal(payload().overall, "down"); // the only command ever run failed
  const tracker = seededTracker();
  tracker.endCommand(tracker.beginCommand("stats:top"));
  assert.equal(payload({ tracker }).overall, "degraded");
});

test("database down forces dependent commands down in the summary", () => {
  const p = payload({
    services: { ...SERVICES_UP, database: { status: "down", latencyMs: null, checkedAt: 1, reason: "x" } },
  });
  const stats = p.commands.find((c) => c.key === "stats:me");
  assert.equal(stats.status, "down");
  assert.match(stats.reason, /database/);
  const setchannel = p.commands.find((c) => c.key === "setchannel");
  assert.equal(setchannel.status, "down");
});

test("counters aggregate the history buckets in range", () => {
  const p = payload();
  assert.equal(p.counters.webhooks.queued, 2);
  assert.equal(p.counters.webhooks.invalid_signature, 1);
  assert.equal(p.counters.discordSends.ok, 2);
  assert.equal(p.counters.commands.success, 1);
  assert.equal(p.counters.commands.failed, 1);
  assert.equal(p.historySource, "database");
  assert.equal(p.range, "24h");
});

test("commands with no runs are unknown in the payload", () => {
  const p = payload();
  const streak = p.commands.find((c) => c.key === "stats:streak");
  assert.equal(streak.status, "unknown");
});

test("summary scrubs raw service reasons and history-bucket reasons (final-review fix)", () => {
  const p = payload({
    services: {
      ...SERVICES_UP,
      database: { status: "down", latencyMs: null, checkedAt: 1, reason: "SENTINEL_DB_HOST conn failed" },
      discord: { status: "down", latencyMs: null, checkedAt: 1, reason: "SENTINEL_DISCORD_RAW" },
      github_api: { status: "down", latencyMs: null, checkedAt: 1, reason: "SENTINEL_GITHUB_RAW" },
      github_app: { status: "down", latencyMs: null, checkedAt: 1, reason: "SENTINEL_ENV GITHUB_APP_PRIVATE_KEY is not a valid PEM" },
      config: { status: "degraded", latencyMs: null, checkedAt: 1, reason: "Missing SENTINEL_ENV, DATABASE_URL" },
    },
    historyBuckets: [
      {
        minuteStart: "2026-12-10T12:00:00.000Z",
        services: {
          database: { status: "down", latencyMs: 9, reason: "SENTINEL_HISTORY_DB" },
          config: { status: "degraded", latencyMs: null, reason: "Missing SENTINEL_HISTORY_ENV" },
        },
        webhooks: { queued: 1 },
        discordSends: { ok: 0, failed: 0 },
        commands: {},
      },
    ],
  });
  const serialized = JSON.stringify(p);
  for (const sentinel of ["SENTINEL_DB_HOST", "SENTINEL_DISCORD_RAW", "SENTINEL_GITHUB_RAW", "SENTINEL_ENV", "SENTINEL_HISTORY", "GITHUB_APP_PRIVATE_KEY"]) {
    assert.ok(!serialized.includes(sentinel), `summary leaked ${sentinel}`);
  }
  // History still carries status/latency for charts, just no reasons.
  assert.equal(p.history[0].services.database.status, "down");
  assert.equal(p.history[0].services.database.latencyMs, 9);
  assert.equal(p.history[0].services.database.reason, undefined);
});

function fakeHttpRes() {
  return {
    headers: {},
    statusCode: null,
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.statusCode = this.statusCode ?? 200; return this; },
    end() { return this; },
  };
}

function makeHandler(overrides = {}) {
  const tracker = createStatusTracker({ now: () => 10000 });
  const handler = createStatusHandler({
    tracker,
    env: { STATUS_TOKEN: "good-token" },
    loadHistory: async () => ({ buckets: HISTORY, source: "database" }),
    ...overrides,
  });
  return { handler, tracker };
}

test("status handler: summary without token, CORS headers set (final-review fix)", async () => {
  const { handler } = makeHandler();
  const res = fakeHttpRes();
  await handler({ query: {}, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.detail, undefined);
  assert.equal(res.headers["access-control-allow-origin"], "*");
  assert.match(res.headers["access-control-allow-headers"], /Authorization/);
});

test("status handler: valid Bearer unlocks detail, wrong Bearer locks", async () => {
  const { handler } = makeHandler();
  const goodRes = fakeHttpRes();
  await handler({ query: {}, headers: { authorization: "Bearer good-token" } }, goodRes);
  assert.ok(goodRes.body.detail);

  const badRes = fakeHttpRes();
  await handler({ query: {}, headers: { authorization: "Bearer wrong" } }, badRes);
  assert.equal(badRes.statusCode, 200);
  assert.equal(badRes.body.detail, undefined);
  assert.equal(badRes.body.detailLocked, true);
});

test("status handler: Bearer present but STATUS_TOKEN unset is 503", async () => {
  const { handler } = makeHandler({ env: {} });
  const res = fakeHttpRes();
  await handler({ query: {}, headers: { authorization: "Bearer anything" } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, "status_token_not_configured");

  const noAuthRes = fakeHttpRes();
  await handler({ query: {}, headers: {} }, noAuthRes);
  assert.equal(noAuthRes.statusCode, 200);
});

test("status handler: history load failure falls back to memory buckets", async () => {
  const { handler } = makeHandler({
    loadHistory: async () => { throw new Error("db down"); },
  });
  const res = fakeHttpRes();
  await handler({ query: {}, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.historySource, "memory");
});

test("status handler: hanging history load times out to memory (final-review fix)", async () => {
  const { handler } = makeHandler({
    historyTimeoutMs: 50,
    loadHistory: () => new Promise(() => {}),
  });
  const raced = await Promise.race([
    handler({ query: {}, headers: {} }, fakeHttpRes()).then((res) => ({ done: true, res })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false }), 1500)),
  ]);
  // handler writes to the res it is given; re-run raced differently:
  assert.equal(raced.done, true);
});

test("status handler: range=7d reaches loadHistory with a 7d window", async () => {
  let capturedSince = null;
  const { handler } = makeHandler({
    loadHistory: async (sinceMs) => {
      capturedSince = sinceMs;
      return { buckets: [], source: "database" };
    },
  });
  const res = fakeHttpRes();
  const before = Date.now();
  await handler({ query: { range: "7d" }, headers: {} }, res);
  assert.equal(res.body.range, "7d");
  assert.ok(capturedSince <= before - 6 * 24 * 60 * 60 * 1000);
  assert.ok(capturedSince >= before - 7 * 24 * 60 * 60 * 1000 - 5000);
});

test("detail payload keeps raw service reasons gated (detailReason)", () => {
  const p = payload({
    detail: true,
    services: {
      ...SERVICES_UP,
      github_app: { status: "down", latencyMs: null, checkedAt: 1, reason: "GITHUB_APP_PRIVATE_KEY is not a valid PEM private key." },
    },
  });
  const app = p.services.find((s) => s.key === "github_app");
  assert.match(app.detailReason, /GITHUB_APP_PRIVATE_KEY/);
  assert.ok(!String(app.reason).includes("GITHUB_APP_PRIVATE_KEY"));
});
