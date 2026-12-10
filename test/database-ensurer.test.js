import { test } from "node:test";
import assert from "node:assert/strict";

import { createTablesEnsurer } from "../src/database.js";

test("tables ensurer retries after failure and caches success (final-review fix)", async () => {
  let calls = 0;
  const ensureReady = createTablesEnsurer(async () => {
    calls += 1;
    if (calls === 1) throw new Error("db down at startup");
  });

  await assert.rejects(() => ensureReady(), /db down at startup/);
  await ensureReady(); // retries and succeeds
  await ensureReady(); // cached
  assert.equal(calls, 2);
});

test("tables ensurer coalesces concurrent calls into one attempt", async () => {
  let calls = 0;
  const ensureReady = createTablesEnsurer(async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
  });
  await Promise.all([ensureReady(), ensureReady(), ensureReady()]);
  assert.equal(calls, 1);
});
