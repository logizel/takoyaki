import { test } from "node:test";
import assert from "node:assert/strict";
import { EmbedBuilder } from "discord.js";

import {
  MAX_COMMIT_SUBJECTS,
  escapeMarkdown,
  buildEventLines,
  getEventColor,
  groupItemsByRepo,
  buildEmbeds,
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

// ---------------------------------------------------------------------------
// groupItemsByRepo / buildEmbeds
// ---------------------------------------------------------------------------

const PRIVATE_REPO_DISPLAY = "🔒 Private repository";
const NEUTRAL_COLOR = "#6e7781";

function makeItem(repoKey, lines, { repoDisplay = repoKey, isPrivate = false, color = "#2da44e", avatarUrl } = {}) {
  return { repoKey, repoDisplay, isPrivate, lines, color, avatarUrl };
}

function makeCard({ repoKey, repoDisplay = repoKey, isPrivate = false, rows, color = "#2da44e", avatarUrl } = {}) {
  return { repoKey, repoDisplay, isPrivate, rows, color, avatarUrl };
}

test("groupItemsByRepo groups three items sharing a repoKey into one RepoCard with three rows in event order", () => {
  const items = [
    makeItem("octocat/repo", ["**alice** pushed [1 commit](<compare-url>) — one"]),
    makeItem("octocat/repo", ["**bob** opened [#7](<issue-url>) — two", "-# detail"]),
    makeItem("octocat/repo", ["**carol** closed the repository"]),
  ];
  const map = groupItemsByRepo(items);
  assert.equal(map.size, 1);
  const card = map.get("octocat/repo");
  assert.equal(card.repoKey, "octocat/repo");
  assert.equal(card.repoDisplay, "octocat/repo");
  assert.equal(card.isPrivate, false);
  assert.equal(card.color, "#2da44e");
  assert.equal(card.rows.length, 3);
  assert.deepEqual(card.rows, [items[0].lines, items[1].lines, items[2].lines]);
});

test("items with different colors produce a neutral card color", () => {
  const items = [
    makeItem("octocat/repo", ["a"], { color: "#2da44e" }),
    makeItem("octocat/repo", ["b"], { color: "#2f81f7" }),
  ];
  const card = groupItemsByRepo(items).get("octocat/repo");
  assert.equal(card.color, NEUTRAL_COLOR);
});

test("private items produce the lock display, isPrivate true, and neutral color", () => {
  const items = [makeItem("secret/repo", ["**alice** pushed **1 commit**"], { isPrivate: true })];
  const card = groupItemsByRepo(items).get("secret/repo");
  assert.equal(card.repoDisplay, PRIVATE_REPO_DISPLAY);
  assert.equal(card.isPrivate, true);
  assert.equal(card.color, NEUTRAL_COLOR);
});

test("groupItemsByRepo preserves first-appearance repo order", () => {
  const items = [
    makeItem("b/repo", ["1"]),
    makeItem("a/repo", ["2"]),
    makeItem("b/repo", ["3"]),
  ];
  const map = groupItemsByRepo(items);
  assert.deepEqual([...map.keys()], ["b/repo", "a/repo"]);
  assert.equal(map.get("b/repo").rows.length, 2);
  assert.equal(map.get("a/repo").rows.length, 1);
});

test("buildEmbeds produces one embed with author (repo link), joined description, footer, and card color", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [
      ["**alice** opened [#42](<pr-url>) — Add feature"],
      ["**bob** closed [#7](<issue-url>) — Bug", "-# note"],
    ],
    color: "#2da44e",
  });
  const embeds = buildEmbeds(card);
  assert.equal(embeds.length, 1);
  assert.ok(embeds[0] instanceof EmbedBuilder);
  const json = embeds[0].toJSON();
  assert.equal(json.author.name, "octocat/repo");
  assert.equal(json.author.url, "https://github.com/octocat/repo");
  assert.equal(
    json.description,
    "**alice** opened [#42](<pr-url>) — Add feature\n\n**bob** closed [#7](<issue-url>) — Bug\n-# note"
  );
  assert.equal(json.footer.text, "2 events");
  assert.equal(json.color, new EmbedBuilder().setColor(card.color).toJSON().color);
});

test("buildEmbeds footer is singular for a single row", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["**alice** opened a PR"]],
    color: "#2da44e",
  });
  const embeds = buildEmbeds(card);
  assert.equal(embeds.length, 1);
  assert.equal(embeds[0].toJSON().footer.text, "1 event");
});

test("buildEmbeds uses the private lock as author for private cards", () => {
  const card = makeCard({
    repoKey: "secret/repo",
    repoDisplay: PRIVATE_REPO_DISPLAY,
    isPrivate: true,
    rows: [["**alice** pushed **1 commit**"]],
    color: NEUTRAL_COLOR,
  });
  const embeds = buildEmbeds(card);
  assert.equal(embeds.length, 1);
  const json = embeds[0].toJSON();
  assert.equal(json.author.name, PRIVATE_REPO_DISPLAY);
  assert.equal(json.author.url, undefined);
  assert.equal(json.footer.text, "1 event");
  assert.equal(json.color, new EmbedBuilder().setColor(card.color).toJSON().color);
});

test("buildEmbeds splits rows whose combined description exceeds 4096 characters", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: "#2da44e",
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    assert.ok(embed instanceof EmbedBuilder);
    const json = embed.toJSON();
    assert.ok(json.description.length <= 4096);
  }
  const expected = card.rows.map((row) => row.join("\n")).join("\n\n");
  const actual = embeds.map((embed) => embed.toJSON().description).join("\n\n");
  assert.equal(actual, expected);
});

test("buildEmbeds titles the first split embed with the repo display and later split embeds with '(continued)'", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: "#2da44e",
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  const first = embeds[0].toJSON();
  assert.equal(first.author.name, "octocat/repo");
  assert.equal(first.author.url, "https://github.com/octocat/repo");
  for (let i = 1; i < embeds.length; i++) {
    const json = embeds[i].toJSON();
    assert.equal(json.author.name, "octocat/repo (continued)");
    assert.equal(json.author.url, "https://github.com/octocat/repo");
  }
});

test("buildEmbeds keeps the private lock author on every split embed", () => {
  const card = makeCard({
    repoKey: "secret/repo",
    repoDisplay: PRIVATE_REPO_DISPLAY,
    isPrivate: true,
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: NEUTRAL_COLOR,
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    const json = embed.toJSON();
    assert.equal(json.author.name, PRIVATE_REPO_DISPLAY);
    assert.equal(json.author.url, undefined);
  }
});

test("buildEmbeds sets the flush timestamp on every embed", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: "#2da44e",
  });
  const before = Date.now();
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    const json = embed.toJSON();
    assert.equal(typeof json.timestamp, "string");
    const ts = new Date(json.timestamp);
    assert.ok(!Number.isNaN(ts.getTime()));
    assert.ok(Math.abs(ts.getTime() - before) <= 60000);
  }
});

test("groupItemsByRepo output feeds buildEmbeds", () => {
  const items = [
    makeItem("octocat/repo", ["row one"]),
    makeItem("octocat/repo", ["row two"]),
    makeItem("other/repo", ["row three"]),
  ];
  const map = groupItemsByRepo(items);
  const cards = [...map.values()];
  assert.equal(cards.length, 2);
  const embeds = cards.flatMap((card) => buildEmbeds(card));
  assert.equal(embeds.length, 2);
  cards.forEach((card, i) => {
    const json = embeds[i].toJSON();
    assert.ok(json.author && typeof json.author.name === "string");
    assert.equal(json.description, card.rows.map((row) => row.join("\n")).join("\n\n"));
    const expectedFooter = `${card.rows.length} ${card.rows.length === 1 ? "event" : "events"}`;
    assert.equal(json.footer.text, expectedFooter);
    assert.notEqual(json.color, undefined);
  });
});

// ---------------------------------------------------------------------------
// avatarUrl → embed author iconURL
// ---------------------------------------------------------------------------

test("groupItemsByRepo carries item avatarUrl into the RepoCard", () => {
  const items = [
    makeItem("octocat/repo", ["**alice** opened a PR"], {
      avatarUrl: "https://avatars.githubusercontent.com/octocat",
    }),
    makeItem("octocat/repo", ["**bob** closed the repository"]),
  ];
  const card = groupItemsByRepo(items).get("octocat/repo");
  assert.equal(card.avatarUrl, "https://avatars.githubusercontent.com/octocat");
});

test("groupItemsByRepo leaves avatarUrl undefined when no item has one", () => {
  const items = [makeItem("octocat/repo", ["a"])];
  const card = groupItemsByRepo(items).get("octocat/repo");
  assert.equal(card.avatarUrl, undefined);
});

test("buildEmbeds sets the author iconURL from the card avatarUrl for public cards", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["**alice** opened a PR"]],
    color: "#2da44e",
    avatarUrl: "https://avatars.githubusercontent.com/octocat",
  });
  const embeds = buildEmbeds(card);
  assert.equal(embeds.length, 1);
  const json = embeds[0].toJSON();
  // discord.js serializes the author icon as icon_url in embed JSON.
  assert.equal(json.author.icon_url, "https://avatars.githubusercontent.com/octocat");
});

test("buildEmbeds does not set the author iconURL for private cards even when avatarUrl is set", () => {
  const card = makeCard({
    repoKey: "secret/repo",
    repoDisplay: PRIVATE_REPO_DISPLAY,
    isPrivate: true,
    rows: [["**alice** pushed **1 commit**"]],
    color: NEUTRAL_COLOR,
    avatarUrl: "https://avatars.githubusercontent.com/secret",
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length >= 1);
  for (const embed of embeds) {
    assert.equal(embed.toJSON().author.icon_url, undefined);
  }
});

// ---------------------------------------------------------------------------
// Final-review fix wave tests
// ---------------------------------------------------------------------------

test("escapeMarkdown escapes ~, |, and >", () => {
  assert.equal(escapeMarkdown("a~b"), "a\\~b");
  assert.equal(escapeMarkdown("a|b"), "a\\|b");
  assert.equal(escapeMarkdown("a>b"), "a\\>b");
});

test("push resolves the compare URL from parsed.compare when compareUrl is absent", () => {
  const parsed = pushParsed({ commits: [commit("one")] });
  delete parsed.compareUrl;
  parsed.compare = COMPARE_URL;
  assert.deepEqual(buildEventLines("push", parsed), [
    `**alice** pushed [1 commit](${COMPARE_URL}) — one`,
  ]);
});

test("push resolves the compare URL from parsed.repository.compare_url", () => {
  const parsed = pushParsed({ commits: [commit("one")] });
  delete parsed.compareUrl;
  parsed.repository.compare_url = COMPARE_URL;
  assert.deepEqual(buildEventLines("push", parsed), [
    `**alice** pushed [1 commit](${COMPARE_URL}) — one`,
  ]);
});

test("push with no compare URL renders the commit label as plain text", () => {
  const parsed = pushParsed({ commits: [commit("one")] });
  delete parsed.compareUrl;
  assert.deepEqual(buildEventLines("push", parsed), [
    `**alice** pushed 1 commit — one`,
  ]);
});

test("push with multiple commits and no compare URL renders no compare link", () => {
  const parsed = pushParsed({ commits: [commit("one"), commit("two")] });
  delete parsed.compareUrl;
  assert.deepEqual(buildEventLines("push", parsed), [
    `**alice** pushed 2 commits`,
    "-# one",
    "-# two",
  ]);
});

test("pull_request opened without html_url renders the number without a link", () => {
  const parsed = prParsed();
  delete parsed.pull_request.html_url;
  assert.deepEqual(buildEventLines("pull_request", parsed), [
    `**alice** opened #42 — Add feature`,
  ]);
});

test("pull_request closed without html_url renders the number without a link", () => {
  const parsed = prParsed({ action: "closed", merged: false });
  delete parsed.pull_request.html_url;
  assert.deepEqual(buildEventLines("pull_request", parsed), [
    `**alice** closed #42 — Add feature`,
  ]);
});

test("issues opened without html_url renders the number without a link", () => {
  const parsed = issueParsed();
  delete parsed.issue.html_url;
  assert.deepEqual(buildEventLines("issues", parsed), [
    `**alice** opened #7 — An issue`,
  ]);
});

test("workflow_run completed without html_url renders the run name without a link", () => {
  const parsed = runParsed();
  delete parsed.workflow_run.html_url;
  assert.deepEqual(buildEventLines("workflow_run", parsed), [
    `**alice** CI Build **success** on \`main\``,
  ]);
});

test("private push with a single commit renders **1 commits**", () => {
  const lines = buildEventLines(
    "push",
    pushParsed({ commits: [commit("a")], privateRepo: true })
  );
  assert.deepEqual(lines, [`**alice** pushed **1 commits**`]);
});

test("repository deleted with fork flag returns null", () => {
  const lines = buildEventLines(
    "repository",
    repoParsed({ action: "deleted", fork: true, parentFullName: "bob/parent" })
  );
  assert.equal(lines, null);
});

test("workflow_run completed without head_branch omits the branch suffix", () => {
  const parsed = runParsed({ branch: null });
  assert.deepEqual(buildEventLines("workflow_run", parsed), [
    `**alice** CI [Build](${RUN_URL}) **success**`,
  ]);
});

test("private pull_request closed merged renders a generic merged line", () => {
  assert.deepEqual(
    buildEventLines("pull_request", prParsed({ action: "closed", merged: true, privateRepo: true })),
    [`**alice** merged a PR`]
  );
});

test("private pull_request closed unmerged renders a generic closed line", () => {
  assert.deepEqual(
    buildEventLines("pull_request", prParsed({ action: "closed", merged: false, privateRepo: true })),
    [`**alice** closed a PR`]
  );
});

test("private issues closed renders a generic closed line", () => {
  assert.deepEqual(
    buildEventLines("issues", issueParsed({ action: "closed", privateRepo: true })),
    [`**alice** closed an issue`]
  );
});

test("private repository forked renders a generic fork line", () => {
  assert.deepEqual(
    buildEventLines("repository", repoParsed({ action: "created", fork: true, privateRepo: true })),
    [`**alice** forked the repository`]
  );
});

test("buildEmbeds sets the author iconURL on every split embed for public cards", () => {
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: "#2da44e",
    avatarUrl: "https://avatars.githubusercontent.com/octocat",
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    assert.equal(embed.toJSON().author.icon_url, "https://avatars.githubusercontent.com/octocat");
  }
});

test("buildEmbeds does not set the author iconURL on split embeds for private cards even when avatarUrl is set", () => {
  const card = makeCard({
    repoKey: "secret/repo",
    repoDisplay: PRIVATE_REPO_DISPLAY,
    isPrivate: true,
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: NEUTRAL_COLOR,
    avatarUrl: "https://avatars.githubusercontent.com/secret",
  });
  const embeds = buildEmbeds(card);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    assert.equal(embed.toJSON().author.icon_url, undefined);
  }
});

test("buildEmbeds accepts an optional timestamp applied to every embed", () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const card = makeCard({
    repoKey: "octocat/repo",
    repoDisplay: "octocat/repo",
    rows: [["a".repeat(1500)], ["b".repeat(1500)], ["c".repeat(1500)]],
    color: "#2da44e",
  });
  const embeds = buildEmbeds(card, timestamp);
  assert.ok(embeds.length > 1);
  for (const embed of embeds) {
    assert.equal(embed.toJSON().timestamp, timestamp.toISOString());
  }
});

test("issues closed without html_url renders the number without a link", () => {
  const parsed = issueParsed({ action: "closed" });
  delete parsed.issue.html_url;
  assert.deepEqual(buildEventLines("issues", parsed), [
    `**alice** closed #7 — An issue`,
  ]);
});
