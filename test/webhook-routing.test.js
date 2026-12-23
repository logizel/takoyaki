import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db, resetDb } from "./helpers/fake-db.js";
import { webhookHandler, getChannelQueue } from "../src/webhook-handler.js";
import { DiscordBlockedError } from "../src/discord-rest.js";
import { statusTracker } from "../src/status-tracker.js";

process.env.GITHUB_WEBHOOK_SECRET = "test";
const std = (guild_id, channel_id, more) => ({ guild_id, channel_id, mode: "standard", ...more });
const org = (guild_id, channel_id, more) => ({ guild_id, channel_id, mode: "org", org_name: "acme", verified_by: "5", ...more });
const alice = { discord_id: "111", github_login: "Alice" };
let delivery = 0;

beforeEach(() => { delete process.env.DISCORD_CHANNEL_ID; statusTracker.reset(); });

function makeClient({ channels, members = {}, send }) {
  const sent = [];
  const cache = new Map(channels.map((id) => [id, { isTextBased: () => true, send: send ?? (async (p) => { sent.push([id, p]); }) }]));
  const guilds = new Map(Object.entries(members).map(([id, users]) => [id, { members: { fetch: async (u) => {
    if (users instanceof Error) throw users;
    if (!users.includes(u)) throw new Error("Unknown Member");
    return {};
  } } }]));
  return { sent, isReady: () => true, channels: { cache, fetch: async () => { throw new Error("Unknown Channel"); } }, guilds: { cache: guilds } };
}

const push = (over = {}) => ({
  ref: "refs/heads/main", sender: { login: "alice" },
  repository: { id: 1, name: "app", full_name: "acme/app", private: false, owner: { login: "acme" }, ...over },
  commits: [{ message: "fix", distinct: true, author: { username: "alice" } }],
});

async function deliver(client, body, { event = "push", id = `d${++delivery}` } = {}) {
  global.discordClient = client;
  const raw = Buffer.from(JSON.stringify(body));
  const res = { headersSent: false, status(c) { this.code = c; return this; }, send() { return this; } };
  await webhookHandler({ body: raw, headers: {
    "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", "test").update(raw).digest("hex")}`,
    "x-github-event": event, "x-github-delivery": id,
  } }, res);
  await getChannelQueue(client).flushAll();
  return res.code;
}
const outcome = () => statusTracker.getState().deliveries[0].outcome;
const targets = (client) => client.sent.map(([id]) => id).sort();

test("another server tracking the org does not silence a Standard channel", async () => {
  resetDb({ users: [alice], tracked: [std("home", "h1"), org("other", "o1")] });
  const client = makeClient({ channels: ["h1", "o1"], members: { home: ["111"], other: [] } });
  assert.equal(await deliver(client, push()), 200);
  assert.deepEqual(targets(client), ["h1", "o1"]);
  assert.equal(client.sent.find(([id]) => id === "h1")[1].content, "<@111>");
});

test("a server with both modes gets the event once, in its org channel", async () => {
  resetDb({ users: [alice], tracked: [std("g", "s1"), org("g", "o1")] });
  process.env.DISCORD_CHANNEL_ID = "fallback";
  const client = makeClient({ channels: ["s1", "o1", "fallback"], members: { g: ["111"] } });
  await deliver(client, push());
  assert.deepEqual(targets(client), ["o1"]);
});

test("another server's org channel does not suppress the fallback channel", async () => {
  resetDb({ users: [alice], tracked: [org("other", "o1")] });
  process.env.DISCORD_CHANNEL_ID = "fallback";
  const client = makeClient({ channels: ["o1", "fallback"], members: { other: [] } });
  await deliver(client, push());
  assert.deepEqual(targets(client), ["fallback", "o1"]);
});

test("an unverified org channel keeps public events but gets nothing from private repos", async () => {
  resetDb({ tracked: [org("g", "o1", { verified_by: null })] });
  const client = makeClient({ channels: ["o1"] });
  await deliver(client, push());
  assert.deepEqual(targets(client), ["o1"]);
  await deliver(client, push({ private: true }));
  assert.equal(client.sent.length, 1);
  assert.equal(outcome(), "org_unverified");
});

test("passing CI runs are filtered by default and do not leak to the fallback", async () => {
  resetDb({ users: [alice], tracked: [std("home", "h1")] });
  process.env.DISCORD_CHANNEL_ID = "fallback";
  const client = makeClient({ channels: ["h1", "fallback"], members: { home: ["111"] } });
  const run = (conclusion) => ({ ...push(), action: "completed", workflow_run: { name: "CI", conclusion } });
  await deliver(client, run("success"), { event: "workflow_run" });
  assert.equal(client.sent.length, 0);
  assert.equal(outcome(), "filtered");
  await deliver(client, run("failure"), { event: "workflow_run" });
  assert.deepEqual(targets(client), ["h1"]);
});

test("a redelivered event is posted only once", async () => {
  resetDb({ tracked: [org("g", "o1")] });
  const client = makeClient({ channels: ["o1"] });
  await deliver(client, push(), { id: "same" });
  assert.equal(await deliver(client, push(), { id: "same" }), 200);
  assert.equal(client.sent.length, 1);
  assert.equal(outcome(), "duplicate");
});

test("a rate limit while routing returns 503 and posts nothing, so the event can be redelivered whole", async () => {
  resetDb({ users: [alice], tracked: [std("home", "h1"), org("other", "o1")] });
  const client = makeClient({ channels: ["h1", "o1"], members: { home: new DiscordBlockedError(1000), other: [] } });
  assert.equal(await deliver(client, push(), { id: "again" }), 503);
  assert.equal(client.sent.length, 0);
});

test("a rate-limited send is retried instead of dropped", async () => {
  resetDb({ tracked: [org("g", "o1")] });
  let tries = 0;
  const client = makeClient({ channels: ["o1"], send: async () => { if (++tries < 3) throw new DiscordBlockedError(5); } });
  await deliver(client, push());
  assert.equal(tries, 3);
  assert.equal(statusTracker.getState().counters.discordSends.ok, 1);
});

test("routing a push never loads tokens, and stays at four queries", async () => {
  resetDb({ users: [alice], tracked: [std("home", "h1")] });
  const client = makeClient({ channels: ["h1"], members: { home: ["111"] } });
  await deliver(client, push());
  assert.ok(db.queries.length <= 4, db.queries.join("\n"));
  assert.ok(!db.queries.some((q) => /FROM users/.test(q) && /\*|token/.test(q)));
});
