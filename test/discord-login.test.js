import { test } from "node:test";
import assert from "node:assert/strict";

import { watchDiscordLogin } from "../src/discord-login.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silentLog = { error: () => {}, warn: () => {}, info: () => {} };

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
