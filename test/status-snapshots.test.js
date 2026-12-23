import { test } from "node:test";
import assert from "node:assert/strict";

import { createSnapshotWriter } from "../src/status-snapshots.js";

const NOW = Date.UTC(2026, 11, 10, 12, 5, 30); // 12:05:30

function bucket(minute, marker = 1) {
  return {
    minuteStart: `2026-12-10T12:0${minute}:00.000Z`,
    services: {},
    webhooks: { queued: marker },
    discordSends: { ok: 0, failed: 0 },
    commands: {},
  };
}

function makeWriter({ buckets, saveImpl, pruneImpl } = {}) {
  const saved = [];
  const pruned = [];
  const states = [];
  const tracker = {
    getMinuteBuckets: () => buckets ?? [bucket(3), bucket(4), bucket(5)],
    setSnapshotState: (s) => states.push(s),
  };
  const writer = createSnapshotWriter({
    tracker,
    saveSnapshot: async (minuteStart, payload) => {
      if (saveImpl) return saveImpl(minuteStart, payload);
      saved.push({ minuteStart, payload });
    },
    pruneSnapshots: async (beforeISO) => {
      if (pruneImpl) return pruneImpl(beforeISO);
      pruned.push(beforeISO);
      return 0;
    },
    now: () => NOW,
    retentionDays: 30,
  });
  return { writer, saved, pruned, states };
}

test("tick saves only frozen buckets, not the current live minute", async () => {
  const { writer, saved } = makeWriter();
  const result = await writer.tick();
  assert.equal(result.saved, 2);
  assert.deepEqual(
    saved.map((s) => s.minuteStart),
    ["2026-12-10T12:03:00.000Z", "2026-12-10T12:04:00.000Z"],
  );
  assert.equal(saved[0].payload.webhooks.queued, 1);
});

test("second tick saves nothing already saved", async () => {
  const { writer, saved } = makeWriter();
  await writer.tick();
  const again = await writer.tick();
  assert.equal(again.saved, 0);
  assert.equal(saved.length, 2);
});

test("save failure is reported, recorded, and retried next tick", async () => {
  let attempts = 0;
  const savedOk = [];
  const { writer, states } = makeWriter({
    saveImpl: async (minuteStart) => {
      attempts += 1;
      if (attempts === 1) throw new Error("db connection lost");
      savedOk.push(minuteStart);
    },
  });

  const first = await writer.tick();
  assert.equal(first.saved, 1); // second bucket saved, first failed
  assert.match(first.error, /db connection lost/);
  assert.ok(states.some((s) => /db connection lost/.test(s.lastError ?? "")));

  const second = await writer.tick();
  assert.equal(second.saved, 1); // only the failed one retried
  assert.equal(second.error, null);
  assert.deepEqual(savedOk, [
    "2026-12-10T12:04:00.000Z",
    "2026-12-10T12:03:00.000Z",
  ]);
});

test("tick prunes snapshots older than retention", async () => {
  const { writer, pruned } = makeWriter();
  await writer.tick();
  assert.deepEqual(pruned, [new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString()]);
});

test("tick times out a never-resolving save and retries it next tick (final-review fix)", async () => {
  let attempts = 0;
  const writer = createSnapshotWriter({
    tracker: {
      getMinuteBuckets: () => [bucket(3)],
      setSnapshotState: () => {},
    },
    saveSnapshot: () => {
      attempts += 1;
      return new Promise(() => {});
    },
    pruneSnapshots: async () => 0,
    now: () => NOW,
    timeoutMs: 50,
  });
  const raced = await Promise.race([
    writer.tick().then((r) => ({ done: true, result: r })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false }), 1500)),
  ]);
  assert.equal(raced.done, true);
  assert.equal(raced.result.saved, 0);
  assert.match(raced.result.error, /timed out/);
  assert.equal(attempts, 1);

  const second = await writer.tick();
  assert.equal(attempts, 2); // retried, not wedged
  assert.equal(second.saved, 0);
});

test("tick never throws even if reading buckets fails", async () => {
  const { writer } = makeWriter({
    buckets: undefined,
  });
  // Replace tracker buckets by making the fake throw via a fresh writer:
  const broken = createSnapshotWriter({
    tracker: {
      getMinuteBuckets: () => {
        throw new Error("tracker exploded");
      },
      setSnapshotState: () => {},
    },
    saveSnapshot: async () => {},
    pruneSnapshots: async () => 0,
    now: () => NOW,
  });
  const result = await broken.tick();
  assert.equal(result.saved, 0);
  assert.match(result.error, /tracker exploded/);
  assert.equal(typeof writer.tick, "function");
});
