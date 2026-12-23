import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/fake-db.js";
import { stubGitHub } from "./helpers/fake-github.js";
import { verifyOrgOwner } from "../src/org-access.js";

const alice = { discordId: "1", githubLogin: "alice", accessToken: "t" };
const installs = (...accounts) => ["GET /user/installations", [200, { total_count: accounts.length, installations: accounts.map((account, id) => ({ id, account })) }]];
const membership = (status, body = {}) => ["GET /user/memberships/orgs/", [status, body]];
const acme = { login: "Acme", type: "Organization" };
const code = (c) => (e) => { assert.equal(e.code, c); return true; };

test("an active org owner is accepted and the canonical name returned", async (t) => {
  const gh = stubGitHub([installs(acme), membership(200, { state: "active", role: "admin" })]); t.after(gh.restore);
  assert.equal(await verifyOrgOwner(alice, "acme"), "Acme");
  assert.equal(gh.calls[0].init.headers.Authorization, "Bearer t");
});

for (const [label, reply, expected] of [
  ["an ordinary member", membership(200, { state: "active", role: "member" }), "NOT_OWNER"],
  ["a pending owner", membership(200, { state: "pending", role: "admin" }), "NOT_OWNER"],
  ["an outside collaborator", membership(404), "NOT_OWNER"],
  ["anyone whose role GitHub will not disclose", membership(403, { message: "Resource not accessible by integration" }), "ROLE_UNKNOWN"],
]) {
  test(`${label} is refused`, async (t) => {
    const gh = stubGitHub([installs(acme), reply]); t.after(gh.restore);
    await assert.rejects(verifyOrgOwner(alice, "acme"), code(expected));
  });
}

test("an org the user cannot see an installation for is refused", async (t) => {
  const gh = stubGitHub([installs(acme)]); t.after(gh.restore);
  await assert.rejects(verifyOrgOwner(alice, "victim"), code("NOT_INSTALLED"));
});

test("a personal account can only be tracked by its own user", async (t) => {
  const gh = stubGitHub([installs({ login: "Alice", type: "User" }, { login: "bob", type: "User" })]); t.after(gh.restore);
  assert.equal(await verifyOrgOwner(alice, "alice"), "Alice");
  await assert.rejects(verifyOrgOwner(alice, "bob"), code("NOT_OWNER"));
});

test("installations beyond the first page are found", async (t) => {
  const page1 = Array.from({ length: 100 }, (_, id) => ({ id, account: { login: `o${id}`, type: "Organization" } }));
  const gh = stubGitHub([
    ["GET /user/installations?per_page=100&page=1", [200, { installations: page1 }]],
    ["GET /user/installations?per_page=100&page=2", [200, { installations: [{ id: 999, account: acme }] }]],
    membership(200, { state: "active", role: "admin" }),
  ]); t.after(gh.restore);
  assert.equal(await verifyOrgOwner(alice, "acme"), "Acme");
});
