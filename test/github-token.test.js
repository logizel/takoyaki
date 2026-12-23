import { test } from "node:test";
import assert from "node:assert/strict";
import { db, resetDb } from "./helpers/fake-db.js";
import { stubGitHub } from "./helpers/fake-github.js";
import { getUser } from "../src/database.js";
import { getFreshAccessToken, RelinkRequiredError } from "../src/github-token.js";

process.env.GITHUB_CLIENT_ID = "cid";
process.env.GITHUB_CLIENT_SECRET = "sec";
const REFRESH = "POST https://github.com/login/oauth/access_token";
const seed = (over = {}) => resetDb({ users: [{ discord_id: "1", github_login: "alice", access_token: "old", ...over }] });
const granted = [200, { access_token: "new", refresh_token: "r2", expires_in: 28800 }];

test("a token that is still valid is used as is", async (t) => {
  seed({ refresh_token: "r1", token_expires_at: String(Date.now() + 3_600_000) });
  const gh = stubGitHub([]); t.after(gh.restore);
  assert.equal(await getFreshAccessToken(await getUser("1")), "old");
});

test("a token without a recorded expiry is used as is", async () => {
  seed();
  assert.equal(await getFreshAccessToken(await getUser("1")), "old");
});

test("an expired token is refreshed and the rotated refresh token is saved", async (t) => {
  seed({ refresh_token: "r1", token_expires_at: String(Date.now() - 1) });
  const gh = stubGitHub([[REFRESH, granted]]); t.after(gh.restore);
  assert.equal(await getFreshAccessToken(await getUser("1")), "new");
  const body = JSON.parse(gh.calls[0].init.body);
  assert.deepEqual([body.grant_type, body.refresh_token], ["refresh_token", "r1"]);
  assert.equal(db.users[0].access_token, "new");
  assert.equal(db.users[0].refresh_token, "r2");
  assert.ok(Number(db.users[0].token_expires_at) > Date.now() + 28_000_000);
});

test("simultaneous requests share one refresh, because refresh tokens are single-use", async (t) => {
  seed({ refresh_token: "r1", token_expires_at: "1" });
  const gh = stubGitHub([[REFRESH, granted]]); t.after(gh.restore);
  const user = await getUser("1");
  assert.deepEqual(await Promise.all([getFreshAccessToken(user), getFreshAccessToken(user)]), ["new", "new"]);
  assert.equal(gh.calls.length, 1);
});

test("a rejected refresh token asks the user to relink", async (t) => {
  seed({ refresh_token: "r1", token_expires_at: "1" });
  const gh = stubGitHub([[REFRESH, [200, { error: "bad_refresh_token" }]]]); t.after(gh.restore);
  await assert.rejects(getFreshAccessToken(await getUser("1")), RelinkRequiredError);
});

test("a GitHub outage during refresh is not reported as a broken link", async (t) => {
  seed({ refresh_token: "r1", token_expires_at: "1" });
  const gh = stubGitHub([[REFRESH, [502, {}]]]); t.after(gh.restore);
  await assert.rejects(getFreshAccessToken(await getUser("1")), (e) => !(e instanceof RelinkRequiredError));
});

test("an expired token with no refresh token asks the user to relink", async () => {
  seed({ token_expires_at: "1" });
  await assert.rejects(getFreshAccessToken(await getUser("1")), RelinkRequiredError);
});
