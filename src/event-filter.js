// Which GitHub events a channel receives. tracked_channels.events holds a
// JSON array of category keys, or null for the defaults.
export const EVENT_CATEGORIES = [
  { key: "push", label: "Pushes" },
  { key: "pull_request", label: "Pull requests" },
  { key: "pull_request_review", label: "Pull request reviews" },
  { key: "issues", label: "Issues" },
  { key: "release", label: "Releases" },
  { key: "repository", label: "New repositories and forks" },
  { key: "ci_failure", label: "Failed CI runs" },
  { key: "ci_other", label: "Other CI runs (passed, skipped, cancelled)", offByDefault: true },
];

const DEFAULT_KEYS = EVENT_CATEGORIES.filter((c) => !c.offByDefault).map((c) => c.key);
const CI_FAILURES = new Set(["failure", "timed_out", "startup_failure"]);

export function categoryFor(event, parsed) {
  if (event !== "workflow_run") return event;
  return CI_FAILURES.has(parsed?.workflow_run?.conclusion) ? "ci_failure" : "ci_other";
}

export function enabledCategories(channel) {
  try {
    const saved = JSON.parse(channel?.events ?? "null");
    if (Array.isArray(saved)) return saved;
  } catch {
    // Unreadable selection: use the defaults.
  }
  return DEFAULT_KEYS;
}

export function channelWantsEvent(channel, event, parsed) {
  return enabledCategories(channel).includes(categoryFor(event, parsed));
}
