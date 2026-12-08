import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_COMMIT_SUBJECTS,
  escapeMarkdown,
  buildEventLines,
  getEventColor,
} from "../src/event-format.js";

// URL placeholders are literal in the expected row strings.
const COMPARE_URL = "<compare-url>";
const PR_URL = "<pr-url>";
const ISSUE_URL = "<issue-url>";
const RUN_URL = "<run-url>";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function commit(message, { author = "alice", distinct = true } = {}) {
  return {
    message,
    author: { username: author },
    committer: { username: author },
    distinct,
  };
}

// A commit with no author info; the committer is the only possible match.
function commitWithCommitterOnly(message, { username = "alice", distinct = true } = {}) {
  return { message, committer: { username }, distinct };
}

function baseParsed() {
  return {
    sender: { login: "alice" },
    repository: {
      name: "repo",
      private: false,
      html_url: "https://github.com/octocat/repo",
      owner: { login: "octocat" },
    },
  };
}

function pushParsed({ commits, privateRepo = false } = {}) {
  const parsed = baseParsed();
  parsed.repository.private = privateRepo;
  parsed.compareUrl = COMPARE_URL;
  parsed.commits = commits || [];
  return parsed;
}

function prParsed({
  action = "opened",
  number = 42,
  title = "Add feature",
  merged = false,
  privateRepo = false,
} = {}) {
  const parsed = baseParsed();
  parsed.action = action;
  parsed.pull_request = { number, title, html_url: PR_URL, merged };
  parsed.repository.private = privateRepo;
  return parsed;
}

function issueParsed({
  action = "opened",
  number = 7,
  title = "An issue",
  privateRepo = false,
} = {}) {
  const parsed = baseParsed();
  parsed.action = action;
  parsed.issue = { number, title, html_url: ISSUE_URL };
  parsed.repository.private = privateRepo;
  return parsed;
}

function repoParsed({
  action = "created",
  privateRepo = false,
  fork = false,
  parentFullName = null,
} = {}) {
  const parsed = baseParsed();
  parsed.action = action;
  parsed.repository.private = privateRepo;
  if (fork) parsed.repository.fork = true;
  if (parentFullName) parsed.repository.parent = { full_name: parentFullName };
  return parsed;
}

function runParsed({
  action = "completed",
  name = "Build",
  conclusion = "success",
  branch = "main",
  privateRepo = false,
} = {}) {
  const parsed = baseParsed();
  parsed.action = action;
  parsed.workflow_run = { name, conclusion, head_branch: branch, html_url: RUN_URL };
  parsed.repository.private = privateRepo;
  return parsed;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

test("MAX_COMMIT_SUBJECTS is 5", () => {
  assert.equal(MAX_COMMIT_SUBJECTS, 5);
});

test("escapeMarkdown escapes markdown metacharacters", () => {
  assert.equal(escapeMarkdown("plain"), "plain");
  assert.equal(escapeMarkdown("a*b"), "a\\*b");
  assert.equal(escapeMarkdown("[x]"), "\\[x\\]");
  assert.equal(escapeMarkdown("`c`"), "\\`c\\`");
  assert.equal(escapeMarkdown("a_b"), "a\\_b");
  assert.equal(escapeMarkdown("back\\slash"), "back\\\\slash");
});

// ---------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------

test("push with 1 own commit renders one line", () => {
  const lines = buildEventLines("push", pushParsed({ commits: [commit("fix: one")] }));
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — fix: one`,
  ]);
});

test("push with 3 commits renders a summary plus 3 subject lines", () => {
  const parsed = pushParsed({ commits: [commit("one"), commit("two"), commit("three")] });
  const lines = buildEventLines("push", parsed);
  assert.deepEqual(lines, [
    `**alice** pushed [3 commits](${COMPARE_URL})`,
    "-# one",
    "-# two",
    "-# three",
  ]);
});

test("push with 10 commits shows 5 subjects and an and-more line", () => {
  const parsed = pushParsed({
    commits: Array.from({ length: 10 }, (_, i) => commit(`c${i + 1}`)),
  });
  const lines = buildEventLines("push", parsed);
  assert.deepEqual(lines, [
    `**alice** pushed [10 commits](${COMPARE_URL})`,
    "-# c1",
    "-# c2",
    "-# c3",
    "-# c4",
    "-# c5",
    "-# …and 5 more",
  ]);
});

test("standard mode keeps only commits authored by the sender", () => {
  const parsed = pushParsed({
    commits: [commit("mine"), commit("theirs", { author: "bob" })],
  });
  const lines = buildEventLines("push", parsed);
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — mine`,
  ]);
});

test("org mode keeps all distinct commits", () => {
  const parsed = pushParsed({
    commits: [commit("mine"), commit("theirs", { author: "bob" })],
  });
  const lines = buildEventLines("push", parsed, { isOrgMode: true });
  assert.deepEqual(lines, [
    `**alice** pushed [2 commits](${COMPARE_URL})`,
    "-# mine",
    "-# theirs",
  ]);
});

test("push with no sender-matching commits returns null", () => {
  const parsed = pushParsed({ commits: [commit("theirs", { author: "bob" })] });
  assert.equal(buildEventLines("push", parsed), null);
});

test("push without a sender returns null in standard mode", () => {
  const parsed = pushParsed({ commits: [commit("mine")] });
  delete parsed.sender;
  assert.equal(buildEventLines("push", parsed), null);
});

test("push with no commits returns null", () => {
  assert.equal(buildEventLines("push", pushParsed()), null);
});

test("standard mode falls back to the committer when the author is missing", () => {
  const parsed = pushParsed({
    commits: [commitWithCommitterOnly("committed by alice"), commit("theirs", { author: "bob" })],
  });
  const lines = buildEventLines("push", parsed);
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — committed by alice`,
  ]);
});

test("standard mode excludes commits with no matching author or committer", () => {
  const parsed = pushParsed({
    commits: [commitWithCommitterOnly("committed by bob", { username: "bob" })],
  });
  assert.equal(buildEventLines("push", parsed), null);
});

test("standard mode excludes commits with distinct:false", () => {
  const parsed = pushParsed({
    commits: [commit("mine"), commit("duplicate", { distinct: false })],
  });
  const lines = buildEventLines("push", parsed);
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — mine`,
  ]);
});

test("org mode excludes commits with distinct:false", () => {
  const parsed = pushParsed({
    commits: [commit("mine"), commit("duplicate", { distinct: false })],
  });
  const lines = buildEventLines("push", parsed, { isOrgMode: true });
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — mine`,
  ]);
});

// ---------------------------------------------------------------------------
// pull_request
// ---------------------------------------------------------------------------

test("pull_request opened/merged/closed render one line each", () => {
  assert.deepEqual(buildEventLines("pull_request", prParsed({ action: "opened" })), [
    `**alice** opened [#42](${PR_URL}) — Add feature`,
  ]);
  assert.deepEqual(
    buildEventLines("pull_request", prParsed({ action: "closed", merged: true })),
    [`**alice** merged [#42](${PR_URL}) — Add feature`]
  );
  assert.deepEqual(
    buildEventLines("pull_request", prParsed({ action: "closed", merged: false })),
    [`**alice** closed [#42](${PR_URL}) — Add feature`]
  );
});

test("pull_request synchronize returns null", () => {
  assert.equal(buildEventLines("pull_request", prParsed({ action: "synchronize" })), null);
});

// ---------------------------------------------------------------------------
// issues
// ---------------------------------------------------------------------------

test("issues opened/closed render one line each", () => {
  assert.deepEqual(buildEventLines("issues", issueParsed({ action: "opened" })), [
    `**alice** opened [#7](${ISSUE_URL}) — An issue`,
  ]);
  assert.deepEqual(
    buildEventLines("issues", issueParsed({ action: "closed" })),
    [`**alice** closed [#7](${ISSUE_URL}) — An issue`]
  );
});

test("issues reopened returns null", () => {
  assert.equal(buildEventLines("issues", issueParsed({ action: "reopened" })), null);
});

// ---------------------------------------------------------------------------
// repository
// ---------------------------------------------------------------------------

test("repository created renders a created line", () => {
  assert.deepEqual(buildEventLines("repository", repoParsed({ action: "created" })), [
    `**alice** created the repository`,
  ]);
});

test("repository forked renders the parent repository", () => {
  const lines = buildEventLines(
    "repository",
    repoParsed({ action: "created", fork: true, parentFullName: "bob/parent" })
  );
  assert.deepEqual(lines, [`**alice** forked the repository from **bob/parent**`]);
});

test("repository deleted returns null", () => {
  assert.equal(buildEventLines("repository", repoParsed({ action: "deleted" })), null);
});

// ---------------------------------------------------------------------------
// workflow_run
// ---------------------------------------------------------------------------

test("workflow_run completed renders the CI line", () => {
  const lines = buildEventLines("workflow_run", runParsed({}));
  assert.deepEqual(lines, [
    `**alice** CI [Build](${RUN_URL}) **success** on \`main\``,
  ]);
});

test("workflow_run in_progress returns null", () => {
  assert.equal(buildEventLines("workflow_run", runParsed({ action: "in_progress" })), null);
});

// ---------------------------------------------------------------------------
// private repositories
// ---------------------------------------------------------------------------

test("private push renders a generic commit-count line with no URLs", () => {
  const lines = buildEventLines(
    "push",
    pushParsed({ commits: [commit("a"), commit("b"), commit("c")], privateRepo: true })
  );
  assert.deepEqual(lines, [`**alice** pushed **3 commits**`]);
  assert.ok(!lines[0].includes("http"));
});

test("private pull_request opened renders a generic PR line", () => {
  const lines = buildEventLines("pull_request", prParsed({ privateRepo: true }));
  assert.deepEqual(lines, [`**alice** opened a PR`]);
});

test("private issues opened renders a generic issue line", () => {
  const lines = buildEventLines("issues", issueParsed({ privateRepo: true }));
  assert.deepEqual(lines, [`**alice** opened an issue`]);
});

test("private repository created renders a generic created line", () => {
  const lines = buildEventLines("repository", repoParsed({ action: "created", privateRepo: true }));
  assert.deepEqual(lines, [`**alice** created the repository`]);
});

test("private workflow_run completed renders a generic CI line", () => {
  const lines = buildEventLines("workflow_run", runParsed({ privateRepo: true }));
  assert.deepEqual(lines, [`**alice** CI **success**`]);
});

// ---------------------------------------------------------------------------
// markdown escaping of payload text
// ---------------------------------------------------------------------------

test("markdown injection in a PR title is escaped", () => {
  const lines = buildEventLines("pull_request", prParsed({ title: "*[x](y)*" }));
  assert.deepEqual(lines, [
    `**alice** opened [#42](${PR_URL}) — \\*\\[x\\](y)\\*`,
  ]);
});

test("markdown injection in a commit subject is escaped", () => {
  const lines = buildEventLines("push", pushParsed({ commits: [commit("*[x](y)*")] }));
  assert.deepEqual(lines, [
    `**alice** pushed [1 commit](${COMPARE_URL}) — \\*\\[x\\](y)\\*`,
  ]);
});

test("long titles are truncated to 120 characters", () => {
  const lines = buildEventLines("pull_request", prParsed({ title: "x".repeat(130) }));
  assert.equal(
    lines[0],
    `**alice** opened [#42](${PR_URL}) — ${"x".repeat(120)}`
  );
});

test("long commit subjects are truncated to 120 characters", () => {
  const parsed = pushParsed({ commits: [commit("y".repeat(130))] });
  const lines = buildEventLines("push", parsed);
  assert.equal(
    lines[0],
    `**alice** pushed [1 commit](${COMPARE_URL}) — ${"y".repeat(120)}`
  );
});

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

test("buildEventLines returns null for missing parsed data or unknown events", () => {
  assert.equal(buildEventLines("push", null), null);
  assert.equal(buildEventLines("unknown_event", baseParsed()), null);
});

test("getEventColor maps events to design colors", () => {
  assert.equal(getEventColor("push"), "#2da44e");
  assert.equal(getEventColor("pull_request", { action: "opened" }), "#2f81f7");
  assert.equal(
    getEventColor("pull_request", { action: "closed", pull_request: { merged: true } }),
    "#8250df"
  );
  assert.equal(
    getEventColor("pull_request", { action: "closed", pull_request: { merged: false } }),
    "#cf222e"
  );
  assert.equal(getEventColor("issues", { action: "opened" }), "#2da44e");
  assert.equal(getEventColor("issues", { action: "closed" }), "#8250df");
  assert.equal(getEventColor("repository"), "#bf8700");
  assert.equal(
    getEventColor("workflow_run", { workflow_run: { conclusion: "success" } }),
    "#2da44e"
  );
  assert.equal(
    getEventColor("workflow_run", { workflow_run: { conclusion: "failure" } }),
    "#cf222e"
  );
  assert.equal(getEventColor("workflow_run"), "#6e7781");
  assert.equal(getEventColor("push", { repository: { private: true } }), "#6e7781");
});
