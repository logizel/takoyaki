import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MessageFlags } from "discord.js";
import { db, resetDb } from "./helpers/fake-db.js";
import { stubGitHub } from "./helpers/fake-github.js";
import { fakeInteraction, names, lastPayload, customIds } from "./helpers/fake-discord.js";
import { handleInteraction } from "../src/interactions.js";
import { statusTracker } from "../src/status-tracker.js";

Object.assign(process.env, {
  GITHUB_APP_ID: "1", GITHUB_APP_NAME: "takoyaki", GITHUB_CLIENT_ID: "cid", GITHUB_CLIENT_SECRET: "sec", BASE_URL: "https://bot.example",
  GITHUB_APP_PRIVATE_KEY: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
});
const orgRow = { guild_id: "g1", channel_id: "c1", mode: "org", org_name: "acme", verified_by: "5" };
const contributions = (n) => [200, { data: { user: { contributionsCollection: { contributionCalendar: { totalContributions: n } } } } }];
const GQL = "POST /graphql";
const stats = (subcommand, over) => fakeInteraction({ commandName: "stats", subcommand, ...over });
const linked = (id, login = `u${id}`) => ({ discord_id: id, github_login: login, access_token: `t${id}` });

test("every slash command acknowledges Discord before touching the database", async (t) => {
  const gh = stubGitHub([[GQL, contributions(1)]]); t.after(gh.restore);
  const commands = [
    ["stats", "me"], ["stats", "compare"], ["stats", "top"], ["stats", "top-day"], ["stats", "streak"],
    ["github", "link"], ["github", "unlink"], ["setchannel"], ["request-review"],
  ];
  for (const [commandName, subcommand] of commands) {
    resetDb();
    let queriesAtAck = null;
    const ix = fakeInteraction({ commandName, subcommand, admin: true, targetUser: { id: "2" } });
    const defer = ix.deferReply;
    ix.deferReply = async (p) => { queriesAtAck = db.queries.length; return defer(p); };
    await handleInteraction(ix);
    assert.equal(names(ix)[0], "deferReply", `${commandName} ${subcommand ?? ""}`);
    assert.equal(queriesAtAck, 0);
    assert.equal(names(ix).at(-1), "editReply");
  }
});

test("an unexpected failure tells the user and is recorded", async () => {
  resetDb(); db.failWith = new Error("db down"); statusTracker.reset();
  const ix = stats("me");
  await handleInteraction(ix);
  assert.match(lastPayload(ix).content, /went wrong/);
  assert.equal(statusTracker.getState().commands["stats:me"].failures, 1);
});

test("/stats top ranks members and says how many could not be loaded", async (t) => {
  resetDb({ users: [linked("1"), linked("2"), linked("3")] });
  const counts = { "Bearer t1": contributions(5), "Bearer t2": contributions(9), "Bearer t3": [401, {}] };
  const gh = stubGitHub([[GQL, (init) => counts[init.headers.Authorization]]]); t.after(gh.restore);
  const ix = stats("top", { guildId: "gtop", guild: { members: { fetch: async () => [{ id: "1" }, { id: "2" }, { id: "3" }] } } });
  await handleInteraction(ix);
  const text = lastPayload(ix).embeds[0].data.description;
  assert.ok(text.indexOf("<@2>") < text.indexOf("<@1>"));
  assert.match(text, /1 member.*\/github link/);
});

test("/stats top with nobody loadable explains itself", async (t) => {
  resetDb({ users: [linked("1")] });
  const gh = stubGitHub([[GQL, [401, {}]]]); t.after(gh.restore);
  for (const sub of ["top", "top-day"]) {
    const ix = stats(sub, { guildId: `g-${sub}`, guild: { members: { fetch: async () => [{ id: "1" }] } } });
    await handleInteraction(ix);
    assert.match(lastPayload(ix).content, /\/github link/);
  }
});

test("/stats me with a dead token tells the user to relink", async (t) => {
  resetDb({ users: [linked("900")] });
  const gh = stubGitHub([[GQL, [401, {}]]]); t.after(gh.restore);
  const ix = stats("me");
  await handleInteraction(ix);
  assert.match(lastPayload(ix).content, /\/github link/);
});

test("stats stay disabled in org-mode servers, but linking works there", async () => {
  resetDb({ tracked: [orgRow] });
  const ix = stats("me");
  await handleInteraction(ix);
  assert.match(lastPayload(ix).content, /org mode/i);
  const link = fakeInteraction({ commandName: "github", subcommand: "link" });
  await handleInteraction(link);
  assert.deepEqual(link.log[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
  assert.equal(lastPayload(link).components.length, 1);
  assert.equal(db.states[0].discord_name, "mallory");
});

const INSTALL = [
  ["GET /orgs/acme/installation", [200, { id: 9 }]],
  ["POST /app/installations/9/access_tokens", [201, { token: "x", expires_at: new Date(Date.now() + 3.6e6).toISOString() }]],
  ["GET /orgs/acme/repos", [200, [{ name: "secret", full_name: "acme/secret", private: true, owner: { login: "acme" }, pushed_at: "2026-12-01T00:00:00Z" }]]],
  ["GET /repos/acme/secret/pulls", [200, [{ number: 7, title: "Ship it", html_url: "https://github.com/acme/secret/pull/7", updated_at: "2026-12-01T00:00:00Z", user: { login: "alice" } }]]],
];

test("/request-review shows nothing from GitHub until the org has been verified", async (t) => {
  resetDb({ tracked: [{ ...orgRow, verified_by: null }] });
  const gh = stubGitHub([]); t.after(gh.restore);
  const ix = fakeInteraction({ commandName: "request-review" });
  await handleInteraction(ix);
  assert.match(lastPayload(ix).content, /\/setchannel/);
  assert.equal(gh.calls.length, 0);
});

test("/request-review posts a request with a mention setting Discord accepts", async (t) => {
  resetDb({ tracked: [orgRow] });
  const gh = stubGitHub(INSTALL); t.after(gh.restore);
  const posted = [];
  const client = { channels: { fetch: async () => ({ isTextBased: () => true, send: async (p) => posted.push(p) }) }, users: { fetch: async (id) => ({ id, bot: false }) } };
  const start = fakeInteraction({ commandName: "request-review", client });
  await handleInteraction(start);
  const menu = (p) => p.components[0].toJSON().components[0];
  assert.ok(!menu(lastPayload(start)).options[0].description.includes("<t:"), "menus do not render timestamps");
  let payload = lastPayload(start);
  for (const value of ["secret", "7", "222"]) {
    const step = fakeInteraction({ kind: "select", customId: customIds(payload)[0], values: [value], client });
    await handleInteraction(step);
    payload = lastPayload(step);
  }
  assert.match(payload.content, /✅/);
  assert.deepEqual(posted[0].allowedMentions, { users: ["222"] });
});

test("/stats compare shows a negative difference when you are behind", async (t) => {
  resetDb({ users: [linked("900"), linked("2")] });
  const counts = { "Bearer t900": contributions(3), "Bearer t2": contributions(10) };
  const gh = stubGitHub([[GQL, (init) => counts[init.headers.Authorization]]]); t.after(gh.restore);
  const ix = stats("compare", { targetUser: { id: "2" } });
  await handleInteraction(ix);
  const difference = lastPayload(ix).embeds[0].data.fields.find((f) => f.name === "Difference");
  assert.equal(difference.value, "**-7**");
});
