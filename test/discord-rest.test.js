import { test } from "node:test";
import assert from "node:assert/strict";
import { REST } from "discord.js";
import { createDiscordRestOptions, rateLimitWaitMs } from "../src/discord-rest.js";

const headersOf = (h) => new Headers(h);
const response = (status, headers = {}) => ({
  status, ok: status < 300, headers: headersOf(headers), body: null, bodyUsed: false,
  arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}), text: async () => "",
});

function setup(reply) {
  let now = 1_000_000, hits = 0;
  const logs = [];
  const rest = new REST({
    ...createDiscordRestOptions({
      now: () => now, log: { error: (m) => logs.push(m) },
      makeRequest: async () => { hits += 1; return reply(); },
    }),
  }).setToken("x");
  const post = () => rest.post("/interactions/111111111111111111/tok/callback", { body: {}, auth: false });
  return { post, rest, logs, hits: () => hits, advance: (ms) => { now += ms; } };
}

test("a long global rate limit rejects at once and is logged, instead of hanging silently", async () => {
  const s = setup(() => response(429, { "retry-after": "1800", "x-ratelimit-global": "true", via: "1.1 google" }));
  await assert.rejects(s.post(), (e) => rateLimitWaitMs(e) === 1_800_000);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /1800s/);
});

test("a Cloudflare block (no via header) rejects at once too", async () => {
  const s = setup(() => response(429, { "retry-after": "1800" }));
  await assert.rejects(s.post(), (e) => rateLimitWaitMs(e) === 1_800_000);
  assert.match(s.logs[0], /Cloudflare/);
});

test("while blocked, further requests fail without contacting Discord, then resume", async () => {
  let blocked = true;
  const s = setup(() => (blocked ? response(429, { "retry-after": "60" }) : response(204)));
  await assert.rejects(s.post());
  s.advance(20_000);
  await assert.rejects(s.rest.get("/gateway/bot"), (e) => rateLimitWaitMs(e) === 40_000);
  assert.equal(s.hits(), 1);
  blocked = false;
  s.advance(41_000);
  await s.post();
  assert.equal(s.hits(), 2);
});

test("a short rate limit is still waited out by discord.js", async () => {
  let first = true;
  const s = setup(() => { const r = first ? response(429, { "retry-after": "0.02", via: "1.1 google" }) : response(204); first = false; return r; });
  await s.post();
  assert.equal(s.hits(), 2);
});

test("a long per-route limit rejects with a wait time", async () => {
  const s = setup(() => response(429, { "retry-after": "600", via: "1.1 google", "x-ratelimit-scope": "shared" }));
  await assert.rejects(s.post(), (e) => rateLimitWaitMs(e) >= 600_000);
});

test("ordinary errors are not mistaken for rate limits", () => {
  assert.equal(rateLimitWaitMs(new Error("Missing Access")), null);
  assert.equal(rateLimitWaitMs(null), null);
});
