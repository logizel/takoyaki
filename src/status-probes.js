import { checkGitHubAppConfig as defaultCheckGitHubAppConfig } from "./github.js";

// Dependency probes + official provider status feeds. Every probe
// returns { status, latencyMs, checkedAt, reason } and never throws;
// feed failures degrade to "unknown", never "down".

export const OFFICIAL_STATUS_FEEDS = {
  github: {
    url: "https://www.githubstatus.com/api/v2/summary.json",
    pageUrl: "https://www.githubstatus.com",
    components: ["Webhooks", "API Requests"],
  },
  discord: {
    url: "https://discordstatus.com/api/v2/summary.json",
    pageUrl: "https://discordstatus.com",
    components: ["API", "Gateway"],
  },
  supabase: {
    url: "https://status.supabase.com/api/v2/summary.json",
    pageUrl: "https://status.supabase.com",
    components: [],
  },
};

const ENV_SPEC = [
  ["DISCORD_BOT_TOKEN", true],
  ["GITHUB_WEBHOOK_SECRET", true],
  ["DATABASE_URL", true],
  ["DISCORD_CHANNEL_ID", false],
  ["GITHUB_CLIENT_ID", false],
  ["GITHUB_CLIENT_SECRET", false],
  ["BASE_URL", false],
  ["GITHUB_APP_NAME", false],
  ["GITHUB_APP_ID", false],
  ["GITHUB_APP_PRIVATE_KEY", false],
  ["STATUS_TOKEN", false],
];

export function checkEnvPresence(env = process.env) {
  return ENV_SPEC.map(([name, critical]) => ({
    name,
    present: typeof env?.[name] === "string" && env[name].trim().length > 0,
    critical,
  }));
}

export function parseOfficialSummary(feedKey, json, nowMs) {
  const feed = OFFICIAL_STATUS_FEEDS[feedKey] ?? {};
  const indicator =
    typeof json?.status?.indicator === "string" && json.status.indicator
      ? json.status.indicator
      : "unknown";
  const description =
    typeof json?.status?.description === "string" ? json.status.description : "";
  const wanted = new Set(feed.components ?? []);
  const components = Array.isArray(json?.components)
    ? json.components
        .filter((c) => wanted.has(c?.name))
        .map((c) => ({ name: c.name, status: String(c.status ?? "unknown") }))
    : [];
  const incidents = Array.isArray(json?.incidents)
    ? json.incidents
        .map((i) => (typeof i?.name === "string" ? i.name.trim() : ""))
        .filter(Boolean)
    : [];
  return {
    indicator,
    description,
    components,
    incidents,
    pageUrl: feed.pageUrl ?? null,
    fetchedAtMs: nowMs,
  };
}

function cleanReason(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
}

export function createStatusProbes({
  fetchImpl = fetch,
  now = () => Date.now(),
  timeoutMs = 3000,
  pingDatabase,
  getDiscordClient,
  env = process.env,
  checkGitHubAppConfig = defaultCheckGitHubAppConfig,
  isListening = () => true,
} = {}) {
  function service(status, { latencyMs = null, reason = "" } = {}) {
    return { status, latencyMs, checkedAt: now(), reason: cleanReason(reason) };
  }

  async function probeDatabase() {
    if (typeof pingDatabase !== "function") {
      return service("unknown", { reason: "database probe not wired" });
    }
    try {
      const pending = Promise.resolve().then(() => pingDatabase());
      pending.catch(() => {}); // avoid unhandled rejection if the race times out first
      const result = await Promise.race([
        pending,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`database probe timed out after ${timeoutMs}ms`)), timeoutMs),
        ),
      ]);
      return service("up", { latencyMs: result?.latencyMs ?? null });
    } catch (error) {
      return service("down", { reason: error?.message ?? "database unreachable" });
    }
  }

  function probeDiscord() {
    let client = null;
    try {
      client = getDiscordClient?.();
    } catch {
      client = null;
    }
    if (!client) return service("down", { reason: "Discord client unavailable" });
    if (!client.isReady()) {
      return service("down", { reason: "Discord client not ready" });
    }
    return service("up", { latencyMs: client.ws?.ping ?? null });
  }

  async function probeGithubApi() {
    const started = now();
    try {
      await fetchImpl("https://api.github.com/", {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Takoyaki" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Any HTTP response (even 401) proves reachability.
      return service("up", { latencyMs: Math.max(0, now() - started) });
    } catch (error) {
      return service("down", { reason: error?.message ?? "GitHub API unreachable" });
    }
  }

  function probeGithubApp() {
    try {
      const check = checkGitHubAppConfig();
      if (!check.configured || check.keyValid === false) {
        return service("down", { reason: check.reason ?? "GitHub App not configured" });
      }
      return service("up", { reason: check.reason ?? "" });
    } catch (error) {
      return service("down", { reason: error?.message ?? "GitHub App check failed" });
    }
  }

  function probeConfig() {
    const presence = checkEnvPresence(env);
    const missingCritical = presence.filter((p) => p.critical && !p.present);
    if (missingCritical.length > 0) {
      return service("down", {
        reason: `Missing required config: ${missingCritical.map((p) => p.name).join(", ")}`,
      });
    }
    // Without STATUS_TOKEN only the public summary is served, by design.
    const missingOptional = presence.filter((p) => !p.critical && !p.present && p.name !== "STATUS_TOKEN");
    if (missingOptional.length > 0) {
      return service("degraded", {
        reason: `Missing optional config: ${missingOptional.map((p) => p.name).join(", ")}`,
      });
    }
    return service("up");
  }

  async function runProbes() {
    const [database, githubApi] = await Promise.all([probeDatabase(), probeGithubApi()]);
    return {
      bot: service("up"),
      express: isListening()
        ? service("up")
        : service("down", { reason: "server not listening" }),
      database,
      discord: probeDiscord(),
      github_api: githubApi,
      github_app: probeGithubApp(),
      config: probeConfig(),
    };
  }

  async function fetchOfficialStatuses() {
    const result = {};
    await Promise.all(
      Object.entries(OFFICIAL_STATUS_FEEDS).map(async ([key, feed]) => {
        try {
          const response = await fetchImpl(feed.url, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const json = await response.json();
          result[key] = parseOfficialSummary(key, json, now());
        } catch {
          result[key] = parseOfficialSummary(key, null, now());
        }
      }),
    );
    return result;
  }

  return { runProbes, fetchOfficialStatuses };
}
