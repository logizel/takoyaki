import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createStatusTracker,
  deriveCommandStatus,
  commandKeyForInteraction,
  mergeHistoryBuckets,
} from "../src/status-tracker.js";

const T0 = Date.UTC(2026, 11, 10, 12, 0, 30); // 12:00:30

function makeTracker(overrides = {}) {
  let nowMs = T0;
  const tracker = createStatusTracker({ now: () => nowMs, ...overrides });
  return { tracker, setNow: (ms) => { nowMs = ms; } };
}

function delivery(outcome, extra = {}) {
  return {
    deliveryId: "d1",
    event: "push",
    action: null,
    senderLogin: "octocat",
    repoKey: "octocat/hello",
    outcome,
    reason: "test reason",
    channelIds: ["c1"],
    ...extra,
  };
}

test("recordDelivery stores newest first and counts by outcome", () => {
  const { tracker } = makeTracker();
  tracker.recordDelivery(delivery("queued"));
  tracker.recordDelivery(delivery("invalid_signature", { deliveryId: "d2" }));
  const state = tracker.getState();
  assert.equal(state.deliveries.length, 2);
  assert.equal(state.deliveries[0].deliveryId, "d2");
  assert.equal(state.counters.webhooks.queued, 1);
  assert.equal(state.counters.webhooks.invalid_signature, 1);
});

test("recordDelivery evicts oldest beyond the cap", () => {
  const { tracker } = makeTracker({ deliveryCap: 3 });
  for (let i = 0; i < 5; i++) {
    tracker.recordDelivery(delivery("queued", { deliveryId: `d${i}` }));
  }
  const ids = tracker.getState().deliveries.map((d) => d.deliveryId);
  assert.deepEqual(ids, ["d4", "d3", "d2"]);
});

test("an explicitly failed command counts as failed even when it returns cleanly", () => {
  const { tracker } = makeTracker();
  const ctx = tracker.beginCommand("stats:me");
  tracker.failCommand(ctx, "github_api", "GitHub API: 500");
  tracker.endCommand(ctx);
  const agg = tracker.getState().commands["stats:me"];
  assert.equal(agg.runs, 1);
  assert.equal(agg.successes, 0);
  assert.equal(agg.failures, 1);
  assert.equal(agg.lastErrorKind, "github_api");
  assert.equal(agg.lastErrorMessage, "GitHub API: 500");
});

test("a thrown error counts as a failed command run", () => {
  const { tracker } = makeTracker();
  const ctx = tracker.beginCommand("github:link");
  tracker.endCommand(ctx, new Error("db gone"));
  const agg = tracker.getState().commands["github:link"];
  assert.equal(agg.failures, 1);
  assert.equal(agg.lastErrorKind, "internal");
  assert.equal(agg.lastErrorMessage, "db gone");
});

test("failCurrentCommand marks the newest active run and tolerates no active run", () => {
  const { tracker } = makeTracker();
  assert.doesNotThrow(() => tracker.failCurrentCommand("db", "no ctx"));
  assert.equal(tracker.getState().orphanFailures, 1);

  const a = tracker.beginCommand("stats:me");
  const b = tracker.beginCommand("stats:compare");
  tracker.failCurrentCommand("github_auth", "bad token");
  tracker.endCommand(a);
  tracker.endCommand(b);
  assert.equal(tracker.getState().commands["stats:me"].successes, 1);
  assert.equal(tracker.getState().commands["stats:compare"].failures, 1);
  assert.equal(
    tracker.getState().commands["stats:compare"].lastErrorKind,
    "github_auth",
  );
});

test("concurrent runCommand runs attribute explicit failures per-context (final-review fix)", async () => {
  const { tracker } = makeTracker();
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const runA = tracker.runCommand("stats:me", async () => {
    await gateA;
    tracker.failCurrentCommand("github_api", "A failed");
  });
  const runB = tracker.runCommand("stats:compare", async () => {});
  await runB; // B finishes while A is still suspended
  releaseA();
  await runA;
  const state = tracker.getState();
  assert.equal(state.commands["stats:me"].failures, 1);
  assert.equal(state.commands["stats:compare"].successes, 1);
  assert.equal(state.commands["stats:compare"].failures, 0);
});

test("error messages are sanitised (newlines stripped, capped)", () => {
  const { tracker } = makeTracker();
  const ctx = tracker.beginCommand("stats:me");
  tracker.failCommand(ctx, "internal", "line1\nline2 " + "x".repeat(500));
  tracker.endCommand(ctx);
  const msg = tracker.getState().commands["stats:me"].lastErrorMessage;
  assert.ok(!msg.includes("\n"));
  assert.ok(msg.length <= 200);
});

test("recordDiscordSend logs, counts, and caps the send log", () => {
  const { tracker } = makeTracker({ sendCap: 2 });
  tracker.recordDiscordSend({ channelId: "c1", embedCount: 1, ok: true });
  tracker.recordDiscordSend({
    channelId: "c2",
    embedCount: 3,
    ok: false,
    errorMessage: "Missing Access",
  });
  tracker.recordDiscordSend({ channelId: "c3", embedCount: 1, ok: true });
  const state = tracker.getState();
  assert.equal(state.discordSends.length, 2);
  assert.equal(state.discordSends[0].channelId, "c3");
  assert.equal(state.counters.discordSends.ok, 2);
  assert.equal(state.counters.discordSends.failed, 1);
});

test("minute buckets roll over and carry outcome/command/send counts", () => {
  const { tracker, setNow } = makeTracker();
  tracker.recordServices({ database: { status: "up", latencyMs: 12 } });
  tracker.recordDelivery(delivery("queued"));
  const ctx = tracker.beginCommand("stats:me");
  tracker.endCommand(ctx);

  setNow(Date.UTC(2026, 11, 10, 12, 1, 10));
  tracker.recordDelivery(delivery("invalid_signature", { deliveryId: "d2" }));
  const failed = tracker.beginCommand("stats:me");
  tracker.failCommand(failed, "github_api", "boom");
  tracker.endCommand(failed);

  const buckets = tracker.getMinuteBuckets(T0 - 60000);
  assert.equal(buckets.length, 2);
  assert.equal(buckets[0].minuteStart, "2026-12-10T12:00:00.000Z");
  assert.equal(buckets[0].webhooks.queued, 1);
  assert.equal(buckets[0].services.database.status, "up");
  assert.equal(buckets[0].commands["stats:me"].success, 1);
  assert.equal(buckets[1].minuteStart, "2026-12-10T12:01:00.000Z");
  assert.equal(buckets[1].webhooks.invalid_signature, 1);
  assert.equal(buckets[1].commands["stats:me"].failed, 1);
});

test("recordOfficial and setSnapshotState are reflected in state", () => {
  const { tracker } = makeTracker();
  tracker.recordOfficial("github", { indicator: "none" });
  tracker.setSnapshotState({ lastSavedAtMs: 123, lastError: null });
  const state = tracker.getState();
  assert.deepEqual(state.official.github, { indicator: "none" });
  assert.equal(state.snapshotState.lastSavedAtMs, 123);
});

test("reset clears all recorded state", () => {
  const { tracker } = makeTracker();
  tracker.recordDelivery(delivery("queued"));
  tracker.reset();
  const state = tracker.getState();
  assert.equal(state.deliveries.length, 0);
  assert.deepEqual(state.counters.webhooks, {});
});

function agg(overrides = {}) {
  return {
    runs: 0,
    successes: 0,
    failures: 0,
    lastRunAtMs: null,
    lastSuccessAtMs: null,
    lastFailureAtMs: null,
    lastErrorKind: null,
    lastErrorMessage: null,
    ...overrides,
  };
}

const DEPS_UP = {
  database: { status: "up" },
  discord: { status: "up" },
  github_api: { status: "up" },
};

test("deriveCommandStatus: down dependency forces down with its name", () => {
  const a = agg({
    runs: 2,
    successes: 2,
    lastSuccessAtMs: 100,
    lastRunAtMs: 100,
  });
  const r = deriveCommandStatus(
    a,
    { ...DEPS_UP, database: { status: "down" } },
    200,
  );
  assert.equal(r.status, "down");
  assert.match(r.reason, /database/);
});

test("deriveCommandStatus: no runs since deploy is unknown, never up", () => {
  const r = deriveCommandStatus(agg(), DEPS_UP, 200);
  assert.equal(r.status, "unknown");
});

test("deriveCommandStatus: success-only is up", () => {
  const a = agg({ runs: 1, successes: 1, lastSuccessAtMs: 100, lastRunAtMs: 100 });
  assert.equal(deriveCommandStatus(a, DEPS_UP, 200).status, "up");
});

test("deriveCommandStatus: most recent run failed is down", () => {
  const a = agg({
    runs: 3,
    successes: 2,
    failures: 1,
    lastSuccessAtMs: 100,
    lastFailureAtMs: 150,
    lastRunAtMs: 150,
    lastErrorKind: "github_api",
  });
  const r = deriveCommandStatus(a, DEPS_UP, 200);
  assert.equal(r.status, "down");
  assert.equal(r.lastErrorKind, "github_api");
});

test("deriveCommandStatus: failure followed by success is degraded", () => {
  const a = agg({
    runs: 3,
    successes: 2,
    failures: 1,
    lastFailureAtMs: 100,
    lastSuccessAtMs: 150,
    lastRunAtMs: 150,
    lastErrorKind: "github_api",
  });
  assert.equal(deriveCommandStatus(a, DEPS_UP, 200).status, "degraded");
});

test("deriveCommandStatus: auth failures with successes are degraded, without are down", () => {
  const withSuccess = agg({
    runs: 3,
    successes: 2,
    failures: 1,
    lastSuccessAtMs: 100,
    lastFailureAtMs: 150,
    lastRunAtMs: 150,
    lastErrorKind: "github_auth",
  });
  assert.equal(deriveCommandStatus(withSuccess, DEPS_UP, 200).status, "degraded");

  const noSuccess = agg({
    runs: 1,
    failures: 1,
    lastFailureAtMs: 150,
    lastRunAtMs: 150,
    lastErrorKind: "github_auth",
  });
  assert.equal(deriveCommandStatus(noSuccess, DEPS_UP, 200).status, "down");
});

test("deriveCommandStatus: degraded dependency forces degraded", () => {
  const a = agg({ runs: 1, successes: 1, lastSuccessAtMs: 100, lastRunAtMs: 100 });
  const r = deriveCommandStatus(
    a,
    { ...DEPS_UP, discord: { status: "degraded" } },
    200,
  );
  assert.equal(r.status, "degraded");
});

test("commandKeyForInteraction maps every command and component family", () => {
  assert.equal(
    commandKeyForInteraction({ commandName: "stats", subcommand: "me" }),
    "stats:me",
  );
  assert.equal(
    commandKeyForInteraction({ commandName: "stats", subcommand: "streak" }),
    "stats:streak",
  );
  assert.equal(
    commandKeyForInteraction({ commandName: "github", subcommand: "link" }),
    "github:link",
  );
  assert.equal(
    commandKeyForInteraction({ commandName: "github", subcommand: "unlink" }),
    "github:unlink",
  );
  assert.equal(commandKeyForInteraction({ commandName: "setchannel" }), "setchannel");
  assert.equal(
    commandKeyForInteraction({ commandName: "request-review" }),
    "request-review",
  );
  assert.equal(
    commandKeyForInteraction({ customId: "rr:repo:select:abc" }),
    "request-review:component",
  );
  assert.equal(
    commandKeyForInteraction({ customId: "standard_mode" }),
    "setchannel:standard_mode",
  );
  assert.equal(
    commandKeyForInteraction({ customId: "confirm_std_override" }),
    "setchannel:standard_mode",
  );
  assert.equal(
    commandKeyForInteraction({ customId: "org_mode" }),
    "setchannel:org_mode",
  );
  assert.equal(
    commandKeyForInteraction({ customId: "org_modal" }),
    "setchannel:org_modal",
  );
  assert.equal(commandKeyForInteraction({ customId: "setchannel_stop" }), "setchannel");
  assert.equal(commandKeyForInteraction({ commandName: "unknown-thing" }), null);
  assert.equal(commandKeyForInteraction({}), null);
});

test("mergeHistoryBuckets dedupes by minute with memory winning, ascending", () => {
  const b = (min, marker) => ({
    minuteStart: `2026-12-10T12:0${min}:00.000Z`,
    webhooks: { queued: marker },
  });
  const merged = mergeHistoryBuckets([b(0, 1), b(1, 2)], [b(1, 99), b(2, 3)]);
  assert.deepEqual(
    merged.map((x) => x.minuteStart),
    [b(0).minuteStart, b(1).minuteStart, b(2).minuteStart],
  );
  assert.equal(merged[1].webhooks.queued, 99);
});
