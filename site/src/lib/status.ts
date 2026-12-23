import { statusApiUrl } from "@/lib/site-config";

/* The shape of the bot's `GET /status.json` (built in `src/status-api.js`). */

export type Health = "up" | "degraded" | "down" | "unknown";
export type Range = "24h" | "7d";

type Bucket = {
  minuteStart: string;
  services?: Record<string, { status: Health; latencyMs: number | null }>;
  webhooks?: Record<string, number>;
  commands?: Record<string, { success?: number; failed?: number }>;
};

export type Service = {
  key: string;
  status: Health;
  latencyMs: number | null;
  reason: string;
  detailReason?: string;
};

export type Command = {
  key: string;
  status: Health;
  reason: string;
  runs: number;
  lastRunAtMs: number | null;
  lastErrorMessage?: string | null;
};

export type StatusPayload = {
  startedAt: string | null;
  range: Range;
  overall: Health;
  tokenConfigured: boolean;
  detailLocked: boolean;
  services: Service[];
  commands: Command[];
  official: { key: string; indicator: string; description?: string; incidents?: string[]; pageUrl?: string }[];
  history: Bucket[];
  counters: {
    webhooks: Record<string, number>;
    discordSends: { ok: number; failed: number };
    commands: { success: number; failed: number };
  };
  detail?: {
    config: { name: string; present: boolean; critical?: boolean }[];
    deliveries: {
      receivedAtMs: number;
      event?: string;
      action?: string;
      repoKey?: string;
      senderLogin?: string;
      outcome: string;
      reason?: string;
    }[];
    discordSends: { sentAtMs: number; channelId?: string; embedCount?: number; ok: boolean; errorMessage?: string }[];
  };
};

/** The bot has no STATUS_TOKEN set, so it refuses any request that sends one. */
export class TokenNotConfigured extends Error {}

export async function fetchStatus(range: Range, token: string, signal: AbortSignal): Promise<StatusPayload> {
  const response = await fetch(`${statusApiUrl}/status.json?range=${range}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    // The bot's host can take a while to wake up.
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  });
  if (response.status === 503 && token) throw new TokenNotConfigured();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/* ---------- Names ---------- */

export const healthLabel: Record<Health, string> = {
  up: "Working",
  degraded: "Struggling",
  down: "Down",
  unknown: "No data yet",
};

const serviceNames: Record<string, string> = {
  bot: "Bot",
  express: "Web server",
  database: "Database",
  discord: "Discord connection",
  github_api: "GitHub API",
  github_app: "GitHub App",
  config: "Configuration",
  queue: "Message delivery",
};
export const serviceName = (key: string) => serviceNames[key] ?? key;

const officialNames: Record<string, string> = { github: "GitHub", discord: "Discord", supabase: "Supabase" };
export const officialName = (key: string) => officialNames[key] ?? key;

const commandNames: Record<string, string> = {
  "setchannel:standard_mode": "/setchannel, standard mode",
  "setchannel:org_mode": "/setchannel, org mode",
  "setchannel:org_modal": "/setchannel, org form",
  "request-review:component": "/request-review, menu",
  oauth_callback: "GitHub sign-in",
};
export const commandName = (key: string) => commandNames[key] ?? `/${key.replace(":", " ")}`;

/* What became of a webhook. Skipping is normal: most events are not meant for
   any channel. Anything unrecognised counts as skipped. */
const failedOutcomes = [
  "invalid_signature",
  "missing_signature",
  "payload_too_large",
  "invalid_json",
  "db_error",
  "discord_not_ready",
  "discord_unavailable",
];

const outcomeNames: Record<string, string> = {
  no_org_channel_or_unlinked: "Sender or org not linked to a channel",
  no_channel: "No channel set",
  no_message: "Nothing to announce",
  received_ignored_event: "Event type not announced",
  ok_noop_nonroutable: "Not about a repository",
  no_sender: "No sender",
  filtered: "Filtered out",
  duplicate: "Already delivered",
  org_unverified: "Org not verified",
  invalid_signature: "Bad signature",
  missing_signature: "No signature",
  payload_too_large: "Too large",
  invalid_json: "Unreadable",
  db_error: "Database error",
  discord_not_ready: "Discord not ready",
  discord_unavailable: "Discord unavailable",
};
export const outcomeName = (key: string) => outcomeNames[key] ?? key.replaceAll("_", " ");
export const isFailedOutcome = (key: string) => failedOutcomes.includes(key);

export function sortWebhooks(outcomes: Record<string, number> = {}) {
  const sorted = { delivered: 0, skipped: 0, failed: 0 };
  for (const [key, count] of Object.entries(outcomes)) {
    sorted[key === "queued" ? "delivered" : isFailedOutcome(key) ? "failed" : "skipped"] += count;
  }
  return sorted;
}

/* ---------- History, minute by minute, gathered into even slots ---------- */

const HOUR = 3_600_000;
const severity: Record<Health, number> = { unknown: 0, up: 1, degraded: 2, down: 3 };

/** Start of the slot a moment falls in, aligned to the reader's own clock. */
function slotStart(ms: number, size: number) {
  const offset = new Date(ms).getTimezoneOffset() * 60_000;
  return Math.floor((ms - offset) / size) * size + offset;
}

function gather(history: Bucket[], size: number, count: number) {
  const last = slotStart(Date.now(), size);
  const slots = Array.from({ length: count }, (_, i) => ({
    start: last - (count - 1 - i) * size,
    buckets: [] as Bucket[],
  }));
  for (const bucket of history) {
    const index = count - 1 - Math.round((last - slotStart(Date.parse(bucket.minuteStart), size)) / size);
    slots[index]?.buckets.push(bucket);
  }
  return slots;
}

/* One slot more than the range divides into, for the part-filled one at each end. */
const coarse: Record<Range, [size: number, count: number]> = { "24h": [HOUR, 25], "7d": [6 * HOUR, 29] };
const fine: Record<Range, [size: number, count: number]> = { "24h": [HOUR / 4, 97], "7d": [2 * HOUR, 85] };

const median = (values: number[]) =>
  values.length ? values.sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;

export type UptimeSlot = { start: number; status: Health };
export type LatencyPoint = { start: number; database: number | null; discord: number | null };
export type WebhookSlot = { start: number; delivered: number; skipped: number; failed: number };

export function summarise({ history, range }: StatusPayload) {
  const slots = gather(history, ...coarse[range]);

  const uptime: Record<string, { slots: UptimeSlot[]; share: number }> = {};
  const keys = new Set(history.flatMap((bucket) => Object.keys(bucket.services ?? {})));
  for (const key of keys) {
    let recorded = 0;
    let down = 0;
    const line = slots.map(({ start, buckets }) => {
      let worst: Health = "unknown";
      for (const bucket of buckets) {
        const status = bucket.services?.[key]?.status ?? "unknown";
        if (status !== "unknown") recorded++;
        if (status === "down") down++;
        if (severity[status] > severity[worst]) worst = status;
      }
      return { start, status: worst };
    });
    if (recorded) uptime[key] = { slots: line, share: 1 - down / recorded };
  }

  const latency: LatencyPoint[] = gather(history, ...fine[range]).map(({ start, buckets }) => {
    const typical = (key: string) =>
      median(buckets.map((b) => b.services?.[key]?.latencyMs).filter((ms): ms is number => ms != null));
    return { start, database: typical("database"), discord: typical("discord") };
  });

  const webhooks: WebhookSlot[] = slots.map(({ start, buckets }) => {
    const total = { start, delivered: 0, skipped: 0, failed: 0 };
    for (const bucket of buckets) {
      const sorted = sortWebhooks(bucket.webhooks);
      total.delivered += sorted.delivered;
      total.skipped += sorted.skipped;
      total.failed += sorted.failed;
    }
    return total;
  });

  const commandRuns: Record<string, { success: number; failed: number }> = {};
  for (const bucket of history) {
    for (const [key, runs] of Object.entries(bucket.commands ?? {})) {
      const total = (commandRuns[key] ??= { success: 0, failed: 0 });
      total.success += runs.success ?? 0;
      total.failed += runs.failed ?? 0;
    }
  }

  return { uptime, latency, webhooks, commandRuns };
}

/* ---------- Formatting ---------- */

/** Never rounds an outage away: anything short of perfect stays under 100%. */
export const formatShare = (share: number) =>
  share === 1 ? "100%" : `${(Math.floor(share * 10_000) / 100).toFixed(2)}%`;

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayClock = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric" });
const full = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export const formatClock = (ms: number) => clock.format(ms);
export const formatFull = (ms: number) => full.format(ms);
export const formatSlot = (ms: number, range: Range) => (range === "24h" ? clock : dayClock).format(ms);
export const formatTick = (ms: number, range: Range) => (range === "24h" ? clock : day).format(ms);
