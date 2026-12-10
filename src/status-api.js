import crypto from "node:crypto";
import {
  COMMAND_DEPENDENCIES,
  deriveCommandStatus,
} from "./status-tracker.js";
import { checkEnvPresence } from "./status-probes.js";

// Payload builder + token logic for GET /status.json. The summary is
// safe to expose publicly: no error message text, channel ids, env
// names, or delivery details. Detail (valid token only) adds them.

export function isValidStatusToken(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function resolveStatusAccess({ providedToken, expectedToken } = {}) {
  const tokenConfigured =
    typeof expectedToken === "string" && expectedToken.length > 0;
  const provided = typeof providedToken === "string" && providedToken.length > 0;
  if (!tokenConfigured) {
    return {
      detail: false,
      tokenConfigured: false,
      detailLocked: false,
      unconfigured: provided,
    };
  }
  const valid = provided && isValidStatusToken(providedToken, expectedToken);
  return {
    detail: valid,
    tokenConfigured: true,
    detailLocked: provided && !valid,
    unconfigured: false,
  };
}

const SERVICE_KEYS = [
  "bot",
  "express",
  "database",
  "discord",
  "github_api",
  "github_app",
  "config",
  "queue",
];

function stateOf(tracker) {
  if (!tracker) return {};
  if (typeof tracker.getState === "function") return tracker.getState();
  return tracker;
}

function publicServiceReason(key, svc) {
  if (!svc) return "";
  if (svc.status === "up") return key === "github_app" ? svc.reason ?? "" : "";
  switch (key) {
    case "database":
      return "Database unreachable";
    case "express":
      return "Server not listening";
    case "config":
      return "Configuration incomplete";
    default:
      return svc.reason ?? "";
  }
}

function deriveQueueService(state, nowMs) {
  const sends = state.discordSends ?? [];
  const base = { latencyMs: null, checkedAt: nowMs, reason: "" };
  if (sends.length === 0) {
    return { status: "unknown", ...base, reason: "No Discord sends yet" };
  }
  const last = sends[0];
  if (last.ok) return { status: "up", ...base };
  const anyOk = sends.some((s) => s.ok) || (state.counters?.discordSends?.ok ?? 0) > 0;
  return anyOk
    ? { status: "degraded", ...base, reason: "Last Discord send failed" }
    : { status: "down", ...base, reason: "Discord sends failing" };
}

function oauthConfigState(configPresence) {
  const needed = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "BASE_URL"];
  const byName = new Map((configPresence ?? []).map((p) => [p.name, p.present]));
  if (!needed.some((n) => byName.has(n))) return "unknown";
  return needed.every((n) => byName.get(n)) ? "up" : "down";
}

function aggregateCounters(historyBuckets) {
  const counters = {
    webhooks: {},
    discordSends: { ok: 0, failed: 0 },
    commands: { success: 0, failed: 0 },
  };
  for (const bucket of historyBuckets ?? []) {
    for (const [outcome, n] of Object.entries(bucket.webhooks ?? {})) {
      counters.webhooks[outcome] = (counters.webhooks[outcome] ?? 0) + (n ?? 0);
    }
    counters.discordSends.ok += bucket.discordSends?.ok ?? 0;
    counters.discordSends.failed += bucket.discordSends?.failed ?? 0;
    for (const counts of Object.values(bucket.commands ?? {})) {
      counters.commands.success += counts?.success ?? 0;
      counters.commands.failed += counts?.failed ?? 0;
    }
  }
  return counters;
}

const OVERALL_RANK = { unknown: 0, up: 1, degraded: 2, down: 3 };

export function buildStatusPayload({
  range = "24h",
  detail = false,
  detailLocked: detailLockedInput = null,
  providedToken,
  expectedToken,
  tokenConfigured = true,
  tracker,
  services = {},
  official = {},
  configPresence,
  historyBuckets = [],
  snapshotState = {},
  historySource = "memory",
  nowMs = Date.now(),
} = {}) {
  const state = stateOf(tracker);
  const presence = configPresence ?? checkEnvPresence();
  const queue = deriveQueueService(state, nowMs);

  const mergedServices = { ...services, queue };
  const servicesArray = SERVICE_KEYS.map((key) => {
    const svc = mergedServices[key];
    if (!svc) {
      return {
        key,
        status: "unknown",
        latencyMs: null,
        checkedAt: nowMs,
        reason: "Not tested yet",
      };
    }
    return {
      key,
      status: svc.status ?? "unknown",
      latencyMs: svc.latencyMs ?? null,
      checkedAt: svc.checkedAt ?? nowMs,
      reason: publicServiceReason(key, svc),
    };
  });

  let overall = "unknown";
  for (const svc of servicesArray) {
    if ((OVERALL_RANK[svc.status] ?? 0) > (OVERALL_RANK[overall] ?? 0)) {
      overall = svc.status;
    }
  }

  const depStates = {};
  for (const [key, svc] of Object.entries(mergedServices)) {
    if (svc) depStates[key] = svc.status;
  }
  depStates["config:oauth"] = oauthConfigState(presence);

  const commands = Object.entries(COMMAND_DEPENDENCIES).map(([key, deps]) => {
    const agg = state.commands?.[key] ?? null;
    const subset = {};
    for (const dep of deps) subset[dep] = depStates[dep] ?? "unknown";
    const derived = deriveCommandStatus(agg, subset, nowMs);
    const downDep = deps.find((d) => subset[d] === "down");
    let reason;
    if (downDep) reason = `${downDep} is down`;
    else if (derived.status === "down") reason = "Last run failed";
    else reason = derived.reason ?? "";

    const entry = {
      key,
      status: derived.status,
      reason,
      runs: agg?.runs ?? 0,
      successes: agg?.successes ?? 0,
      failures: agg?.failures ?? 0,
      lastRunAtMs: agg?.lastRunAtMs ?? null,
      lastSuccessAtMs: agg?.lastSuccessAtMs ?? null,
      lastFailureAtMs: agg?.lastFailureAtMs ?? null,
      lastDurationMs: agg?.lastDurationMs ?? null,
      lastErrorKind: derived.lastErrorKind ?? agg?.lastErrorKind ?? null,
    };
    if (detail) entry.lastErrorMessage = agg?.lastErrorMessage ?? null;
    return entry;
  });

  let detailLocked = false;
  if (!detail) {
    if (detailLockedInput != null) detailLocked = Boolean(detailLockedInput);
    else if (providedToken !== undefined && expectedToken !== undefined) {
      detailLocked = !isValidStatusToken(providedToken, expectedToken);
    }
  }

  const payload = {
    generatedAt: new Date(nowMs).toISOString(),
    startedAt: state.startedAtMs ? new Date(state.startedAtMs).toISOString() : null,
    range,
    overall,
    historySource,
    tokenConfigured,
    detailLocked,
    services: servicesArray,
    commands,
    official: Object.entries(official ?? {}).map(([key, value]) => ({ key, ...value })),
    history: historyBuckets,
    counters: aggregateCounters(historyBuckets),
  };

  if (detail) {
    payload.detail = {
      config: presence,
      deliveries: state.deliveries ?? [],
      discordSends: state.discordSends ?? [],
      snapshotState:
        snapshotState && Object.keys(snapshotState).length > 0
          ? snapshotState
          : (state.snapshotState ?? {}),
    };
  }
  return payload;
}
