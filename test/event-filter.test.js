import { test } from "node:test";
import assert from "node:assert/strict";
import { EVENT_CATEGORIES, categoryFor, channelWantsEvent, enabledCategories } from "../src/event-filter.js";
import { buildEventLines, getEventColor } from "../src/event-format.js";

const run = (conclusion) => ({ action: "completed", workflow_run: { conclusion } });

test("CI runs are split into failures and everything else", () => {
  for (const c of ["failure", "timed_out", "startup_failure"]) assert.equal(categoryFor("workflow_run", run(c)), "ci_failure");
  for (const c of ["success", "skipped", "cancelled"]) assert.equal(categoryFor("workflow_run", run(c)), "ci_other");
});

test("by default a channel gets failed CI runs but not passing ones", () => {
  assert.equal(channelWantsEvent({ events: null }, "workflow_run", run("failure")), true);
  assert.equal(channelWantsEvent({ events: null }, "workflow_run", run("success")), false);
  assert.equal(channelWantsEvent({ events: null }, "push", {}), true);
});

test("a saved selection replaces the defaults", () => {
  const row = { events: JSON.stringify(["issues", "ci_other"]) };
  assert.equal(channelWantsEvent(row, "push", {}), false);
  assert.equal(channelWantsEvent(row, "issues", {}), true);
  assert.equal(channelWantsEvent(row, "workflow_run", run("success")), true);
});

test("an unreadable saved selection falls back to the defaults", () => {
  assert.deepEqual(enabledCategories({ events: "{oops" }), enabledCategories({ events: null }));
  assert.ok(EVENT_CATEGORIES.length <= 25, "must fit in one Discord select menu");
});

const base = { sender: { login: "alice" }, repository: { full_name: "o/r", name: "r", private: false, owner: { login: "o" } } };
const priv = { ...base, repository: { ...base.repository, private: true } };
const commits = [{ message: "fix", distinct: true, author: { username: "alice" } }];

test("push cards name the branch", () => {
  assert.deepEqual(buildEventLines("push", { ...base, ref: "refs/heads/feature/a_b", commits }), ["**alice** pushed 1 commit to `feature/a_b` — fix"]);
  assert.deepEqual(buildEventLines("push", { ...base, ref: "refs/heads/main", commits: [...commits, ...commits] })[0], "**alice** pushed 2 commits to `main`");
});

test("a branch name cannot break out of its code span, and stays hidden for private repos", () => {
  assert.match(buildEventLines("push", { ...base, ref: "refs/heads/a`b", commits })[0], /to `a'b` —/);
  assert.deepEqual(buildEventLines("push", { ...priv, ref: "refs/heads/secret", commits }), ["**alice** pushed **1 commits**"]);
});

const review = (state, b = base) => ({ ...b, action: "submitted", review: { state, html_url: "https://x/r" }, pull_request: { number: 7, title: "Add it" } });

test("approvals and change requests are posted; plain review comments are not", () => {
  assert.deepEqual(buildEventLines("pull_request_review", review("approved")), ["**alice** approved [#7](https://x/r) — Add it"]);
  assert.deepEqual(buildEventLines("pull_request_review", review("changes_requested")), ["**alice** requested changes on [#7](https://x/r) — Add it"]);
  assert.equal(buildEventLines("pull_request_review", review("commented")), null);
  assert.deepEqual(buildEventLines("pull_request_review", review("approved", priv)), ["**alice** approved a PR"]);
  assert.equal(getEventColor("pull_request_review", review("changes_requested")), "#cf222e");
});

const release = (action, b = base) => ({ ...b, action, release: { tag_name: "v1.2", name: "Big one", html_url: "https://x/v" } });

test("published releases are posted and private ones are masked", () => {
  assert.deepEqual(buildEventLines("release", release("published")), ["**alice** released [v1.2](https://x/v) — Big one"]);
  assert.equal(buildEventLines("release", release("created")), null);
  assert.deepEqual(buildEventLines("release", release("published", priv)), ["**alice** published a release"]);
});
