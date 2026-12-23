// In-memory status tracker: webhook deliveries, command runs, Discord
// sends, probe/official caches, and per-minute buckets. Singleton
// exported for production wiring; createStatusTracker allows fresh
// instances in tests. Recording must never throw into callers.
import { AsyncLocalStorage } from "node:async_hooks";

function sanitizeMessage(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
}

function emptyBucket(minuteStartMs) {
  return {
    minuteStart: new Date(minuteStartMs).toISOString(),
    services: {},
    webhooks: {},
    discordSends: { ok: 0, failed: 0 },
    commands: {},
  };
}

function emptyCommandAgg() {
  return {
    runs: 0,
    successes: 0,
    failures: 0,
    lastRunAtMs: null,
    lastSuccessAtMs: null,
    lastFailureAtMs: null,
    lastErrorKind: null,
    lastErrorMessage: null,
    lastDurationMs: null,
  };
}

export const COMMAND_DEPENDENCIES = {
  "stats:me": ["database", "discord", "github_api"],
  "stats:compare": ["database", "discord", "github_api"],
  "stats:top": ["database", "discord", "github_api"],
  "stats:top-day": ["database", "discord", "github_api"],
  "stats:streak": ["database", "discord", "github_api"],
  "github:link": ["database", "discord", "config:oauth"],
  "github:unlink": ["database", "discord"],
  setchannel: ["database", "discord"],
  "setchannel:standard_mode": ["database", "discord"],
  "setchannel:org_mode": ["database", "discord"],
  "setchannel:org_modal": ["database", "discord"],
  "request-review": ["database", "discord", "github_app"],
  "request-review:component": ["database", "discord", "github_app"],
  oauth_callback: ["database", "github_api"],
};

export function commandKeyForInteraction(input = {}) {
  const { commandName, subcommand, customId } = input;
  if (commandName === "stats") return subcommand ? `stats:${subcommand}` : null;
  if (commandName === "github") return subcommand ? `github:${subcommand}` : null;
  if (commandName === "setchannel") return "setchannel";
  if (commandName === "request-review") return "request-review";
  if (typeof customId === "string") {
    if (customId.startsWith("rr:")) return "request-review:component";
    if (
      customId === "standard_mode" ||
      customId === "confirm_std_override" ||
      customId === "cancel_std_override"
    ) {
      return "setchannel:standard_mode";
    }
    if (customId.startsWith("setchannel_")) return "setchannel";
    if (customId === "org_mode") return "setchannel:org_mode";
    if (customId === "org_modal") return "setchannel:org_modal";
  }
  return null;
}

function depStatus(value) {
  if (typeof value === "string") return value;
  return value?.status ?? "unknown";
}

export function deriveCommandStatus(aggregate, depStates = {}, nowMs = null) {
  const agg = aggregate ?? emptyCommandAgg();
  const entries = Object.entries(depStates ?? {});
  const downDep = entries.find(([, v]) => depStatus(v) === "down");
  if (downDep) {
    return {
      status: "down",
      reason: `${downDep[0]} is down`,
      lastErrorKind: agg.lastErrorKind ?? null,
    };
  }

  if (agg.failures > 0) {
    const lastFailedMostRecently =
      agg.lastFailureAtMs != null &&
      (agg.lastSuccessAtMs == null || agg.lastFailureAtMs > agg.lastSuccessAtMs);
    if (lastFailedMostRecently) {
      if (agg.lastErrorKind === "github_auth" && agg.successes > 0) {
        return {
          status: "degraded",
          reason: "GitHub token problems for some users",
          lastErrorKind: agg.lastErrorKind,
        };
      }
      return {
        status: "down",
        reason: sanitizeMessage(agg.lastErrorMessage) || "Last run failed",
        lastErrorKind: agg.lastErrorKind ?? null,
      };
    }
    return {
      status: "degraded",
      reason: "Recent failures, latest run succeeded",
      lastErrorKind: agg.lastErrorKind ?? null,
    };
  }

  const degradedDep = entries.find(([, v]) => depStatus(v) === "degraded");
  if (degradedDep) {
    return {
      status: "degraded",
      reason: `${degradedDep[0]} is degraded`,
      lastErrorKind: agg.lastErrorKind ?? null,
    };
  }

  if (agg.successes > 0) {
    return { status: "up", reason: "", lastErrorKind: agg.lastErrorKind ?? null };
  }
  return {
    status: "unknown",
    reason: "No runs since deploy — not tested yet",
    lastErrorKind: agg.lastErrorKind ?? null,
  };
}

export function mergeHistoryBuckets(dbBuckets = [], memoryBuckets = []) {
  const byMinute = new Map();
  for (const bucket of dbBuckets ?? []) {
    if (bucket?.minuteStart) byMinute.set(bucket.minuteStart, bucket);
  }
  for (const bucket of memoryBuckets ?? []) {
    if (bucket?.minuteStart) byMinute.set(bucket.minuteStart, bucket);
  }
  return [...byMinute.values()].sort((a, b) =>
    a.minuteStart < b.minuteStart ? -1 : a.minuteStart > b.minuteStart ? 1 : 0,
  );
}

export function createStatusTracker({
  now = () => Date.now(),
  deliveryCap = 200,
  sendCap = 100,
  bucketCap = 10080,
} = {}) {
  let startedAtMs;
  let deliveries = [];
  let discordSends = [];
  let commands = {};
  let counters;
  let services = {};
  let official = {};
  let snapshotState = {};
  let orphanFailures = 0;
  let activeCmds = [];
  let frozenBuckets = []; // [{ startMs, data }]
  let currentBucket = null; // { startMs, data }
  const commandContext = new AsyncLocalStorage();

  function freshCounters() {
    return {
      webhooks: {},
      discordSends: { ok: 0, failed: 0 },
      commands: { success: 0, failed: 0 },
    };
  }

  function ensureBucket(nowMs) {
    const startMs = Math.floor(nowMs / 60000) * 60000;
    if (!currentBucket || currentBucket.startMs !== startMs) {
      if (currentBucket) {
        frozenBuckets.push(currentBucket);
        while (frozenBuckets.length > bucketCap) frozenBuckets.shift();
      }
      currentBucket = { startMs, data: emptyBucket(startMs) };
    }
    return currentBucket.data;
  }

  function reset() {
    startedAtMs = now();
    deliveries = [];
    discordSends = [];
    commands = {};
    counters = freshCounters();
    services = {};
    official = {};
    snapshotState = {};
    orphanFailures = 0;
    activeCmds = [];
    frozenBuckets = [];
    currentBucket = null;
    ensureBucket(startedAtMs);
  }

  function ensureAgg(key) {
    if (!commands[key]) commands[key] = emptyCommandAgg();
    return commands[key];
  }

  function bucketCommand(key, field) {
    const bucket = ensureBucket(now());
    if (!bucket.commands[key]) bucket.commands[key] = { success: 0, failed: 0 };
    bucket.commands[key][field] += 1;
  }

  reset();

  return {
    recordDelivery({
      deliveryId = null,
      event = null,
      action = null,
      senderLogin = null,
      repoKey = "unknown",
      outcome,
      reason = "",
      channelIds = [],
      durationMs = null,
    } = {}) {
      const nowMs = now();
      deliveries.unshift({
        receivedAtMs: nowMs,
        deliveryId,
        event,
        action,
        senderLogin,
        repoKey,
        outcome,
        reason: sanitizeMessage(reason),
        channelIds: [...channelIds],
        durationMs,
      });
      while (deliveries.length > deliveryCap) deliveries.pop();
      counters.webhooks[outcome] = (counters.webhooks[outcome] ?? 0) + 1;
      const bucket = ensureBucket(nowMs);
      bucket.webhooks[outcome] = (bucket.webhooks[outcome] ?? 0) + 1;
    },

    beginCommand(key) {
      const ctx = { key, startedAtMs: now(), explicitFailure: null, ended: false };
      activeCmds.push(ctx);
      ensureAgg(key);
      return ctx;
    },

    failCommand(ctx, kind, message) {
      if (!ctx) return;
      ctx.explicitFailure = {
        kind: kind ?? "internal",
        message: sanitizeMessage(message),
      };
    },

    // Bind a begun command context to the current async context so
    // failCurrentCommand attributes failures to the right run even
    // when interactions overlap.
    enterCommand(ctx) {
      if (ctx) commandContext.enterWith(ctx);
    },

    async runCommand(key, fn) {
      if (!key) return fn(null);
      const ctx = this.beginCommand(key);
      return commandContext.run(ctx, async () => {
        let error = null;
        try {
          return await fn(ctx);
        } catch (caught) {
          error = caught;
          throw caught;
        } finally {
          this.endCommand(ctx, error);
        }
      });
    },

    failCurrentCommand(kind, message) {
      const ctx = commandContext.getStore() ?? activeCmds[activeCmds.length - 1];
      if (!ctx) {
        orphanFailures += 1;
        return;
      }
      ctx.explicitFailure = {
        kind: kind ?? "internal",
        message: sanitizeMessage(message),
      };
    },

    endCommand(ctx, error = null) {
      if (!ctx || ctx.ended) return;
      ctx.ended = true;
      activeCmds = activeCmds.filter((c) => c !== ctx);
      const nowMs = now();
      const agg = ensureAgg(ctx.key);
      agg.runs += 1;
      agg.lastRunAtMs = nowMs;
      agg.lastDurationMs = Math.max(0, nowMs - ctx.startedAtMs);

      let failure = ctx.explicitFailure;
      if (!failure && error) {
        failure = {
          kind: "internal",
          message: sanitizeMessage(error.message ?? String(error)),
        };
      }

      if (failure) {
        agg.failures += 1;
        agg.lastFailureAtMs = nowMs;
        agg.lastErrorKind = failure.kind;
        agg.lastErrorMessage = failure.message;
        counters.commands.failed += 1;
        bucketCommand(ctx.key, "failed");
      } else {
        agg.successes += 1;
        agg.lastSuccessAtMs = nowMs;
        counters.commands.success += 1;
        bucketCommand(ctx.key, "success");
      }
    },

    recordDiscordSend({ channelId, embedCount = 0, ok, errorMessage = null } = {}) {
      const nowMs = now();
      discordSends.unshift({
        sentAtMs: nowMs,
        channelId,
        embedCount,
        ok: Boolean(ok),
        errorMessage: ok ? null : sanitizeMessage(errorMessage ?? "send failed"),
      });
      while (discordSends.length > sendCap) discordSends.pop();
      if (ok) counters.discordSends.ok += 1;
      else counters.discordSends.failed += 1;
      const bucket = ensureBucket(nowMs);
      if (ok) bucket.discordSends.ok += 1;
      else bucket.discordSends.failed += 1;
    },

    recordServices(serviceMap) {
      services = { ...serviceMap };
      ensureBucket(now()).services = { ...serviceMap };
    },

    recordOfficial(key, payload) {
      official[key] = payload;
    },

    setSnapshotState({ lastSavedAtMs, lastError } = {}) {
      snapshotState = {
        lastSavedAtMs: lastSavedAtMs ?? snapshotState.lastSavedAtMs ?? null,
        lastError: lastError == null ? null : sanitizeMessage(lastError),
      };
    },

    getMinuteBuckets(sinceMs = 0) {
      ensureBucket(now());
      const all = [...frozenBuckets, currentBucket];
      return all
        .filter((b) => b.startMs >= sinceMs)
        .map((b) => structuredClone(b.data));
    },

    getState() {
      return {
        startedAtMs,
        counters: structuredClone(counters),
        deliveries: structuredClone(deliveries),
        discordSends: structuredClone(discordSends),
        commands: structuredClone(commands),
        services: structuredClone(services),
        official: structuredClone(official),
        snapshotState: { ...snapshotState },
        orphanFailures,
      };
    },

    reset,
  };
}

export const statusTracker = createStatusTracker();
