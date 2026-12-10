import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isValidStatusToken,
  resolveStatusAccess,
  buildStatusPayload,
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
  assert.equal(payload().overall, "up"); // stats down does not drag overall (services only)

  const dbDown = payload({
    services: { ...SERVICES_UP, database: { status: "down", latencyMs: null, checkedAt: 1, reason: "x" } },
  });
  assert.equal(dbDown.overall, "down");

  const degraded = payload({
    services: { ...SERVICES_UP, config: { status: "degraded", latencyMs: null, checkedAt: 1, reason: "x" } },
  });
  assert.equal(degraded.overall, "degraded");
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
