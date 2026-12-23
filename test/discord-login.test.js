import { test } from "node:test";
import assert from "node:assert/strict";

import { watchDiscordLogin, createLoginRetry, createLoginFailureHandler } from "../src/discord-login.js";
import { DiscordBlockedError } from "../src/discord-rest.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silentLog = { error: () => {}, warn: () => {}, info: () => {} };

test("login retry coalesces schedules, destroys client, then restarts login", async () => {
  let destroys = 0;
  let starts = 0;
  const retry = createLoginRetry({
    destroyClient: async () => { destroys += 1; },
    startLogin: () => { starts += 1; },
    delayMs: 20,
  });
  retry.schedule();
  retry.schedule();
  await sleep(70);
  assert.equal(destroys, 1);
  assert.equal(starts, 1);

  retry.schedule();
  retry.cancel();
  await sleep(70);
  assert.equal(starts, 1);
});

test("login retry proceeds even if destroying the stuck client hangs", async () => {
  let starts = 0;
  const retry = createLoginRetry({
    destroyClient: () => new Promise(() => {}),
    destroyTimeoutMs: 30,
    startLogin: () => { starts += 1; },
    delayMs: 10,
  });
  retry.schedule();
  await sleep(150);
  assert.equal(starts, 1);
});

test("watchdog fails when login never resolves and gateway never becomes ready", async () => {
  const failures = [];
  watchDiscordLogin({
    loginPromise: new Promise(() => {}),
    isReady: () => false,
    timeoutMs: 40,
    onFailure: (err) => failures.push(err),
    log: silentLog,
  });
  await sleep(90);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /not ready|timed out/i);
});

test("watchdog fails promptly when login rejects", async () => {
  const failures = [];
  const boom = new Error("TokenInvalid");
  watchDiscordLogin({
    loginPromise: Promise.reject(boom),
    isReady: () => false,
    timeoutMs: 60000,
    onFailure: (err) => failures.push(err),
    log: silentLog,
  });
  await sleep(20);
  assert.deepEqual(failures, [boom]);
});

test("watchdog stays quiet when markReady is called before the timeout", async () => {
  const failures = [];
  const watch = watchDiscordLogin({
    loginPromise: Promise.resolve(),
    isReady: () => false,
    timeoutMs: 40,
    onFailure: (err) => failures.push(err),
    log: silentLog,
  });
  watch.markReady();
  await sleep(90);
  assert.deepEqual(failures, []);
});

test("watchdog stays quiet when gateway is ready by the deadline", async () => {
  const failures = [];
  watchDiscordLogin({
    loginPromise: Promise.resolve(),
    isReady: () => true,
    timeoutMs: 40,
    onFailure: (err) => failures.push(err),
    log: silentLog,
  });
  await sleep(90);
  assert.deepEqual(failures, []);
});

// --- login failure policy ---

function policy() {
  const scheduled = [], exits = [];
  const handler = createLoginFailureHandler({
    schedule: (ms) => scheduled.push(ms), exit: (code) => exits.push(code), log: silentLog,
  });
  return { handler, scheduled, exits };
}

test("three ordinary login failures restart the process", () => {
  const { handler, scheduled, exits } = policy();
  for (let i = 0; i < 3; i++) handler.onFailure(new Error("stuck"));
  assert.deepEqual(scheduled, [undefined, undefined]);
  assert.deepEqual(exits, [1]);
});

test("a rate-limited login waits out the limit and never restarts the process", () => {
  const { handler, scheduled, exits } = policy();
  for (let i = 0; i < 5; i++) handler.onFailure(new DiscordBlockedError(90_000));
  assert.deepEqual(scheduled, Array(5).fill(91_000));
  assert.deepEqual(exits, []);
});

test("a successful login resets the failure count", () => {
  const { handler, exits } = policy();
  handler.onFailure(new Error("stuck")); handler.onFailure(new Error("stuck"));
  handler.onReady();
  handler.onFailure(new Error("stuck")); handler.onFailure(new Error("stuck"));
  assert.deepEqual(exits, []);
});

test("schedule(delayMs) overrides the default retry delay", async () => {
  let starts = 0;
  const retry = createLoginRetry({ destroyClient: () => {}, startLogin: () => { starts += 1; }, delayMs: 60_000 });
  retry.schedule(10);
  await sleep(50);
  assert.equal(starts, 1);
});
