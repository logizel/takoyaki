import { EmbedBuilder } from "discord.js";

export const MAX_COMMIT_SUBJECTS = 5;

// Events that buildEventLines can turn into a Discord message.
export const ROUTABLE_EVENTS = new Set([
  "push", "pull_request", "pull_request_review", "issues", "release", "repository", "workflow_run",
]);

const MAX_TEXT_LENGTH = 120;

// Characters that can break out of (or fake) Discord markdown.
const MARKDOWN_ESCAPE_RE = /([\\`*_[\]~>|])/g;

export function escapeMarkdown(text) {
  return String(text).replace(MARKDOWN_ESCAPE_RE, "\\$&");
}

// Payload-derived text is trimmed and capped at 120 characters, then
// markdown-escaped so titles/subjects cannot inject links or mentions.
function sanitizeText(text) {
  return escapeMarkdown(limitText(text));
}

function limitText(text) {
  return String(text ?? "").trim().slice(0, MAX_TEXT_LENGTH);
}

// Render `label` as a markdown link only when `url` is a non-empty string;
// otherwise return the plain label (no `[label](undefined)`).
function linkOrText(label, url) {
  if (typeof url === "string" && url) return `[${label}](${url})`;
  return label;
}

// Real push payloads expose the compare URL as top-level `parsed.compare`
// (with `parsed.compareUrl` and `parsed.repository.compare_url` as
// additional fallbacks).
function resolvePushCompareUrl(parsed) {
  const candidates = [parsed.compareUrl, parsed.compare, parsed?.repository?.compare_url];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return null;
}

// Backslash escapes are literal inside a code span, so only backticks need
// neutralising there.
function codeSpan(text) {
  return `\`${limitText(text).replace(/`/g, "'")}\``;
}

// " to `main`" for branch and tag pushes, "" when the ref is missing.
function pushTarget(ref) {
  const match = /^refs\/(heads|tags)\/(.+)$/.exec(ref ?? "");
  if (!match) return "";
  return ` to ${match[1] === "tags" ? "tag " : ""}${codeSpan(match[2])}`;
}

function commitSubject(commit) {
  return sanitizeText(String((commit && commit.message) || "").split("\n")[0]);
}

export function isPrivateRepo(parsed) {
  return Boolean(parsed.repository?.private || parsed.workflow_run?.repository?.private);
}

// Standard mode only counts commits authored by the sender (falling back to
// the committer); Org mode counts every distinct commit.
export function getOwnCommits(parsed, senderLogin) {
  const commits = parsed?.commits || [];
  if (!senderLogin) return [];
  const sender = senderLogin.toLowerCase();
  return commits.filter((c) => {
    if (c.distinct === false) return false;
    const authorLogin = c.author?.username?.toLowerCase();
    if (authorLogin) return authorLogin === sender;
    const committerLogin = c.committer?.username?.toLowerCase();
    if (committerLogin) return committerLogin === sender;
    return false;
  });
}

function buildPushLines(parsed, isOrgMode, isPrivate, actor) {
  let commits;
  if (isOrgMode) {
    commits = (parsed.commits || []).filter((c) => c.distinct !== false);
  } else {
    commits = getOwnCommits(parsed, parsed.sender?.login);
  }
  if (commits.length === 0) return null;

  const count = commits.length;
  if (isPrivate) {
    // The design template is always "**N commits**", even for a single commit.
    return [`**${actor}** pushed **${count} commits**`];
  }

  const compareUrl = resolvePushCompareUrl(parsed);
  const target = pushTarget(parsed.ref);
  if (count === 1) {
    return [`**${actor}** pushed ${linkOrText("1 commit", compareUrl)}${target} — ${commitSubject(commits[0])}`];
  }

  const lines = [`**${actor}** pushed ${linkOrText(`${count} commits`, compareUrl)}${target}`];
  for (const commit of commits.slice(0, MAX_COMMIT_SUBJECTS)) {
    lines.push(`-# ${commitSubject(commit)}`);
  }
  if (count > MAX_COMMIT_SUBJECTS) {
    lines.push(`-# …and ${count - MAX_COMMIT_SUBJECTS} more`);
  }
  return lines;
}

function buildPullRequestLines(parsed, isPrivate, actor) {
  const action = parsed.action;
  const pr = parsed.pull_request;
  if (!pr) return null;

  if (action === "opened") {
    if (isPrivate) return [`**${actor}** opened a PR`];
    return [`**${actor}** opened ${linkOrText(`#${pr.number}`, pr.html_url)} — ${sanitizeText(pr.title)}`];
  }
  if (action === "closed") {
    const verb = pr.merged ? "merged" : "closed";
    if (isPrivate) return [`**${actor}** ${verb} a PR`];
    return [`**${actor}** ${verb} ${linkOrText(`#${pr.number}`, pr.html_url)} — ${sanitizeText(pr.title)}`];
  }
  return null;
}

const REVIEW_VERBS = { approved: "approved", changes_requested: "requested changes on" };

// Plain "commented" reviews are skipped: GitHub sends one for every batch of
// inline comments.
function buildReviewLines(parsed, isPrivate, actor) {
  const verb = REVIEW_VERBS[parsed.review?.state?.toLowerCase()];
  const pr = parsed.pull_request;
  if (parsed.action !== "submitted" || !verb || !pr) return null;
  if (isPrivate) return [`**${actor}** ${verb} a PR`];
  return [`**${actor}** ${verb} ${linkOrText(`#${pr.number}`, parsed.review.html_url)} — ${sanitizeText(pr.title)}`];
}

function buildReleaseLines(parsed, isPrivate, actor) {
  const release = parsed.release;
  if (parsed.action !== "published" || !release) return null;
  if (isPrivate) return [`**${actor}** published a release`];
  const tag = sanitizeText(release.tag_name);
  const name = sanitizeText(release.name);
  return [`**${actor}** released ${linkOrText(tag, release.html_url)}${name && name !== tag ? ` — ${name}` : ""}`];
}

function buildIssuesLines(parsed, isPrivate, actor) {
  const action = parsed.action;
  const issue = parsed.issue;
  if (!issue) return null;

  if (action === "opened") {
    if (isPrivate) return [`**${actor}** opened an issue`];
    return [`**${actor}** opened ${linkOrText(`#${issue.number}`, issue.html_url)} — ${sanitizeText(issue.title)}`];
  }
  if (action === "closed") {
    if (isPrivate) return [`**${actor}** closed an issue`];
    return [`**${actor}** closed ${linkOrText(`#${issue.number}`, issue.html_url)} — ${sanitizeText(issue.title)}`];
  }
  return null;
}

function buildRepositoryLines(parsed, isPrivate, actor) {
  // Only repository "created" actions render a row; other actions (for
  // example "deleted") produce none, even when fork/forkee flags are set.
  if (parsed.action !== "created") return null;
  const repo = parsed.repository || {};
  if (Boolean(repo.fork || parsed.forkee)) {
    if (isPrivate) return [`**${actor}** forked the repository`];
    const parent = repo.parent?.full_name || parsed.forkee?.parent?.full_name;
    if (parent) {
      return [`**${actor}** forked the repository from **${sanitizeText(parent)}**`];
    }
    return [`**${actor}** forked the repository`];
  }
  return [`**${actor}** created the repository`];
}

function buildWorkflowRunLines(parsed, isPrivate, actor) {
  if (parsed.action !== "completed") return null;
  const run = parsed.workflow_run;
  if (!run || !run.conclusion) return null;

  if (isPrivate) {
    return [`**${actor}** CI **${sanitizeText(run.conclusion)}**`];
  }
  let line = `**${actor}** CI ${linkOrText(sanitizeText(run.name), run.html_url)} **${sanitizeText(run.conclusion)}**`;
  // Omit the branch suffix when head_branch is missing or empty.
  if (typeof run.head_branch === "string" && run.head_branch.trim() !== "") {
    line += ` on ${codeSpan(run.head_branch)}`;
  }
  return [line];
}

export function buildEventLines(event, parsed, options) {
  if (!parsed || typeof parsed !== "object") return null;

  const isOrgMode = Boolean(options && options.isOrgMode);
  const isPrivate = isPrivateRepo(parsed);
  const actor = parsed.sender?.login ? escapeMarkdown(parsed.sender.login) : "";

  switch (event) {
    case "push":
      return buildPushLines(parsed, isOrgMode, isPrivate, actor);
    case "pull_request":
      return buildPullRequestLines(parsed, isPrivate, actor);
    case "pull_request_review":
      return buildReviewLines(parsed, isPrivate, actor);
    case "release":
      return buildReleaseLines(parsed, isPrivate, actor);
    case "issues":
      return buildIssuesLines(parsed, isPrivate, actor);
    case "repository":
      return buildRepositoryLines(parsed, isPrivate, actor);
    case "workflow_run":
      return buildWorkflowRunLines(parsed, isPrivate, actor);
    default:
      return null;
  }
}

export function getEventColor(event, parsed) {
  if (parsed && isPrivateRepo(parsed)) return "#6e7781";

  switch (event) {
    case "push":
      return "#2da44e";
    case "pull_request": {
      if (!parsed || parsed.action === "opened") return "#2f81f7";
      return parsed.pull_request?.merged ? "#8250df" : "#cf222e";
    }
    case "issues": {
      if (!parsed || parsed.action !== "closed") return "#2da44e";
      return "#8250df";
    }
    case "pull_request_review":
      return parsed?.review?.state?.toLowerCase() === "changes_requested" ? "#cf222e" : "#2da44e";
    case "release":
      return "#8250df";
    case "repository":
      return "#bf8700";
    case "workflow_run": {
      const conclusion = parsed?.workflow_run?.conclusion;
      if (conclusion === "success") return "#2da44e";
      if (conclusion === "failure") return "#cf222e";
      return "#6e7781";
    }
    default:
      return "#6e7781";
  }
}

// ---------------------------------------------------------------------------
// Repo grouping and embed cards
// ---------------------------------------------------------------------------

// Item = { repoKey, repoDisplay, isPrivate, lines, color, avatarUrl? }
// RepoCard = { repoKey, repoDisplay, isPrivate, rows, color, avatarUrl? }
// rows holds one array of lines per event, in event order.
const EMBED_DESCRIPTION_LIMIT = 4096;
const PRIVATE_REPO_DISPLAY = "🔒 Private repository";
const NEUTRAL_COLOR = "#6e7781";

export function groupItemsByRepo(items) {
  const groups = new Map();
  for (const item of items || []) {
    if (!item || typeof item.repoKey !== "string") continue;
    let group = groups.get(item.repoKey);
    if (!group) {
      group = { items: [] };
      groups.set(item.repoKey, group);
    }
    group.items.push(item);
  }

  const map = new Map();
  for (const [repoKey, group] of groups) {
    const isPrivate = group.items.some((item) => item.isPrivate);
    const repoDisplay = isPrivate
      ? PRIVATE_REPO_DISPLAY
      : (group.items[0].repoDisplay || repoKey);
    const colors = new Set();
    for (const item of group.items) {
      if (item.color) colors.add(item.color);
    }
    // Card color is the shared color when every item agrees; mixed events
    // (or private repositories) fall back to the neutral gray.
    let color = NEUTRAL_COLOR;
    if (!isPrivate && colors.size === 1) {
      color = [...colors][0];
    }
    const rows = group.items.map((item) => (Array.isArray(item.lines) ? item.lines : []));
    map.set(repoKey, { repoKey, repoDisplay, isPrivate, rows, color, avatarUrl: firstAvatarUrl(group.items) });
  }
  return map;
}

// The card inherits the first item's avatarUrl, if any.
function firstAvatarUrl(items) {
  for (const item of items) {
    if (item && typeof item.avatarUrl === "string" && item.avatarUrl) return item.avatarUrl;
  }
  return undefined;
}

function rowBlock(row) {
  return (Array.isArray(row) ? row : []).join("\n");
}

// Split rows into groups whose combined description (rows joined by a blank
// line) stays within the embed description limit.
function groupRows(rows) {
  const groups = [];
  let blocks = [];
  let length = 0;
  for (const row of rows) {
    const block = rowBlock(row);
    if (blocks.length > 0 && length + 2 + block.length > EMBED_DESCRIPTION_LIMIT) {
      groups.push(blocks);
      blocks = [];
      length = 0;
    }
    if (blocks.length > 0) length += 2;
    blocks.push(block);
    length += block.length;
  }
  if (blocks.length > 0) groups.push(blocks);
  return groups;
}

// The first embed of a card is titled with the repo display; every further
// embed for the same card is titled "<repoDisplay> (continued)". Private
// cards always keep the lock display and gain no repo name.
function cardAuthor(card, index) {
  if (card.isPrivate) return { name: PRIVATE_REPO_DISPLAY };
  const base = card.repoDisplay || card.repoKey;
  const name = index > 0 ? `${base} (continued)` : base;
  const author = { name, url: `https://github.com/${card.repoKey}` };
  if (typeof card.avatarUrl === "string" && card.avatarUrl) {
    author.iconURL = card.avatarUrl;
  }
  return author;
}

export function buildEmbeds(card, timestamp = new Date()) {
  if (!card || !Array.isArray(card.rows) || card.rows.length === 0) return [];
  // The queue passes the flush timestamp so every embed of a flush (and
  // every card of the flush) shares it.
  return groupRows(card.rows).map((blocks, index) => {
    const embed = new EmbedBuilder();
    embed.setAuthor(cardAuthor(card, index));
    const description = blocks.join("\n\n");
    if (description) embed.setDescription(description);
    const count = blocks.length;
    embed.setFooter({ text: `${count} ${count === 1 ? "event" : "events"}` });
    if (card.color) embed.setColor(card.color);
    embed.setTimestamp(timestamp);
    return embed;
  });
}
