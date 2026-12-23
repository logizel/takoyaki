import { test } from "node:test";
import assert from "node:assert/strict";
import { db, resetDb } from "./helpers/fake-db.js";
import { stubGitHub } from "./helpers/fake-github.js";
import { oauthCallbackHandler, oauthConfirmHandler } from "../src/oauth-handler.js";

Object.assign(process.env, { GITHUB_CLIENT_ID: "cid", GITHUB_CLIENT_SECRET: "sec", DISCORD_CLIENT_ID: "app" });
const makeRes = () => ({ headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(c) { this.code = c; return this; }, send(b) { this.body = b; return this; } });
const github = [
  ["POST https://github.com/login/oauth/access_token", [200, { access_token: "a1", refresh_token: "r1", expires_in: 28800 }]],
  ["GET /user", [200, { login: "victim" }]],
  ["POST https://discord.com/api/webhooks/", [204, null]],
];
async function callback(state = "s1") {
  const res = makeRes();
  await oauthCallbackHandler({ query: { code: "c", state } }, res);
  return res;
}
const seed = () => resetDb({ states: [{ state: "s1", discord_id: "900", discord_name: "<b>mallory", interaction_token: "it", created_at: Date.now() }] });
const tokenIn = (html) => /name="token" value="([0-9a-f]+)"/.exec(html)?.[1];

test("authorizing alone links nothing: the page names both accounts and asks to confirm", async (t) => {
  seed(); const gh = stubGitHub(github); t.after(gh.restore);
  const res = await callback();
  assert.deepEqual(db.users, []);
  assert.match(res.body, /victim/);
  assert.match(res.body, /&lt;b&gt;mallory/);
  assert.ok(tokenIn(res.body));
  assert.equal(res.headers["x-frame-options"], "DENY");
});

test("confirming links the account with its refresh token, once", async (t) => {
  seed(); const gh = stubGitHub(github); t.after(gh.restore);
  const dms = [];
  global.discordClient = { users: { fetch: async (id) => ({ send: async (text) => dms.push([id, text]) }) } };
  t.after(() => { delete global.discordClient; });
  const token = tokenIn((await callback()).body);
  const done = makeRes();
  await oauthConfirmHandler({ body: { token } }, done);
  assert.match(done.body, /Successfully Linked/);
  assert.deepEqual([db.users[0].discord_id, db.users[0].github_login, db.users[0].refresh_token], ["900", "victim", "r1"]);
  assert.equal(dms[0][0], "900");
  db.users = [];
  const again = makeRes();
  await oauthConfirmHandler({ body: { token } }, again);
  assert.deepEqual(db.users, []);
  assert.match(again.body, /Expired/);
});

test("a link URL works only once", async (t) => {
  seed(); const gh = stubGitHub(github); t.after(gh.restore);
  await callback();
  assert.match((await callback()).body, /Expired/);
});

test("confirming without a token is refused", async () => {
  for (const body of [undefined, {}, { token: ["x"] }]) {
    const res = makeRes();
    await oauthConfirmHandler({ body }, res);
    assert.match(res.body, /Expired/);
  }
});
