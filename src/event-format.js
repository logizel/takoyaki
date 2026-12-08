export const MAX_COMMIT_SUBJECTS = 5;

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

function commitSubject(commit) {
  return sanitizeText(String((commit && commit.message) || "").split("\n")[0]);
}

function isPrivateRepo(parsed) {
  return Boolean(parsed.repository?.private || parsed.workflow_run?.repository?.private);
}

// Standard mode only counts commits authored by the sender (falling back to
// the committer); Org mode counts every distinct commit.
function getOwnCommits(parsed, senderLogin) {
  const commits = parsed?.commits || [];
  if (!senderLogin) return commits;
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
    return [`**${actor}** pushed **${count} commit${count === 1 ? "" : "s"}**`];
  }

  if (count === 1) {
    return [`**${actor}** pushed [1 commit](${parsed.compareUrl}) — ${commitSubject(commits[0])}`];
  }

  const lines = [`**${actor}** pushed [${count} commits](${parsed.compareUrl})`];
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
    return [`**${actor}** opened [#${pr.number}](${pr.html_url}) — ${sanitizeText(pr.title)}`];
  }
  if (action === "closed") {
    const verb = pr.merged ? "merged" : "closed";
    if (isPrivate) return [`**${actor}** ${verb} a PR`];
    return [`**${actor}** ${verb} [#${pr.number}](${pr.html_url}) — ${sanitizeText(pr.title)}`];
  }
  return null;
}

function buildIssuesLines(parsed, isPrivate, actor) {
  const action = parsed.action;
  const issue = parsed.issue;
  if (!issue) return null;

  if (action === "opened") {
    if (isPrivate) return [`**${actor}** opened an issue`];
    return [`**${actor}** opened [#${issue.number}](${issue.html_url}) — ${sanitizeText(issue.title)}`];
  }
  if (action === "closed") {
    if (isPrivate) return [`**${actor}** closed an issue`];
    return [`**${actor}** closed [#${issue.number}](${issue.html_url}) — ${sanitizeText(issue.title)}`];
  }
  return null;
}

function buildRepositoryLines(parsed, isPrivate, actor) {
  const repo = parsed.repository || {};
  const isFork = Boolean(repo.fork || parsed.forkee);
  if (isFork) {
    if (isPrivate) return [`**${actor}** forked the repository`];
    const parent = repo.parent?.full_name || parsed.forkee?.parent?.full_name;
    if (parent) {
      return [`**${actor}** forked the repository from **${sanitizeText(parent)}**`];
    }
    return [`**${actor}** forked the repository`];
  }
  if (parsed.action === "created") {
    return [`**${actor}** created the repository`];
  }
  return null;
}

function buildWorkflowRunLines(parsed, isPrivate, actor) {
  if (parsed.action !== "completed") return null;
  const run = parsed.workflow_run;
  if (!run || !run.conclusion) return null;

  if (isPrivate) {
    return [`**${actor}** CI **${sanitizeText(run.conclusion)}**`];
  }
  return [
    `**${actor}** CI [${sanitizeText(run.name)}](${run.html_url}) **${sanitizeText(run.conclusion)}** on \`${sanitizeText(run.head_branch)}\``,
  ];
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
