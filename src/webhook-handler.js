import crypto from "crypto";
import { Events } from "discord.js";
import { readData, addCommitCount, getOrgChannelsByOrgName } from "./database.js";
import { createEventQueue } from "./event-queue.js";
import { buildEventLines, getEventColor, isPrivateRepo, getOwnCommits } from "./event-format.js";
import { statusTracker } from "./status-tracker.js";

const DISCORD_READY_TIMEOUT_MS = 8000;
const ROUTABLE_EVENTS = new Set(["push", "pull_request", "issues", "repository", "workflow_run"]);
let readyPromise = null;

function waitForDiscordReady(client, timeoutMs = DISCORD_READY_TIMEOUT_MS) {
  if (client.isReady()) return Promise.resolve(true);

  if (!readyPromise) {
    readyPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        readyPromise = null;
        resolve(false);
      }, timeoutMs);

      client.once(Events.ClientReady, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  return readyPromise;
}

async function getTextChannel(client, channelId) {
  let channel = client.channels.cache.get(channelId);
  if (!channel) {
    try {
      channel = await client.channels.fetch(channelId);
    } catch (error) {
      console.warn(`Could not fetch Discord channel ${channelId}:`, error.message);
      return null;
    }
  }
  return channel && channel.isTextBased() ? channel : null;
}

async function getAllStandardChannels() {
  const data = await readData();
  return data.tracked_channels.filter(tc => tc.mode === 'standard');
}

function verifySignature(payload, signature, secret) {
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (sigBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(sigBuffer, expectedBuffer);
}

async function getUserByGithubLogin(githubLogin) {
  const data = await readData();
  for (const [discordId, userObj] of Object.entries(data.users)) {
    let login;
    if (typeof userObj === 'object' && userObj !== null) {
      login = userObj.githubLogin;
    } else if (typeof userObj === 'string') {
      login = userObj;
    } else {
      continue;
    }
    if (login.toLowerCase() === githubLogin.toLowerCase()) {
      return { discordId, githubLogin: login };
    }
  }
  return null;
}

// Repo key for status reporting, with the same private masking as
// buildEventItem: a private repo is only ever "private-<id>"/"private".
export function maskedRepoKey(parsed) {
  const safe = parsed && typeof parsed === "object" ? parsed : {};
  const repo = safe.repository || safe.workflow_run?.repository || {};
  if (isPrivateRepo(safe)) {
    return repo.id ? `private-${repo.id}` : "private";
  }
  return (
    repo.full_name ||
    (repo.owner?.login && repo.name ? `${repo.owner.login}/${repo.name}` : "unknown")
  );
}

function recordDelivery(req, { parsed = null, outcome, reason = "", channelIds = [], startedAtMs = null } = {}) {
  try {
    statusTracker.recordDelivery({
      deliveryId: req.headers?.["x-github-delivery"] || null,
      event: req.headers?.["x-github-event"] || null,
      action: parsed?.action || null,
      senderLogin: parsed?.sender?.login || null,
      repoKey: maskedRepoKey(parsed ?? {}),
      outcome,
      reason,
      channelIds,
      durationMs: startedAtMs == null ? null : Math.max(0, Date.now() - startedAtMs),
    });
  } catch {
    // Status recording must never break webhook handling.
  }
}

// Build an Item from a parsed GitHub event using the Task 1/2 outputs
// (buildEventLines, getEventColor). Returns null when the event renders no row.
function buildEventItem(event, parsed, isOrgMode) {
  const lines = buildEventLines(event, parsed, isOrgMode ? { isOrgMode: true } : undefined);
  if (!lines || lines.length === 0) return null;

  const isPrivate = isPrivateRepo(parsed);
  const repo = parsed.repository || (parsed.workflow_run && parsed.workflow_run.repository) || {};
  let repoKey;
  if (isPrivate) {
    // Opaque key: the private repo name must not leak.
    repoKey = repo.id ? `private-${repo.id}` : "private";
  } else {
    repoKey = repo.full_name || (repo.owner?.login && repo.name ? `${repo.owner.login}/${repo.name}` : "unknown");
  }

  return {
    repoKey,
    repoDisplay: repoKey,
    isPrivate,
    lines,
    color: getEventColor(event, parsed),
    avatarUrl: repo.owner?.avatar_url,
  };
}

// Queue instances are cached per client: one queue per Discord client,
// reused across webhook requests so the burst window coalesces items
// from different requests.
const queueCache = new WeakMap();

// Returns the shared queue for `client`, creating it lazily. The queue's
// send resolves the channel for a chunk payload and sends it.
// Exported for tests.
export function getChannelQueue(client, options = {}) {
  let entry = queueCache.get(client);
  if (!entry) {
    entry = {};
    queueCache.set(client, entry);
  }
  if (!entry.queue) {
    entry.queue = createEventQueue({
      ...options,
      send: async (channelId, payload) => {
        const embedCount = payload?.embeds?.length ?? 0;
        let channel = await getTextChannel(client, channelId);
        if (!channel) {
          statusTracker.recordDiscordSend({
            channelId,
            embedCount,
            ok: false,
            errorMessage: "Channel not found or not text-based",
          });
          console.warn(`Channel ${channelId} not found or not text-based`);
          return;
        }
        try {
          await channel.send(payload);
          statusTracker.recordDiscordSend({ channelId, embedCount, ok: true });
        } catch (error) {
          statusTracker.recordDiscordSend({
            channelId,
            embedCount,
            ok: false,
            errorMessage: error?.message ?? "Discord send failed",
          });
          console.error(`Failed to send to channel ${channelId}:`, error);
        }
      },
    });
  }
  return entry.queue;
}

// Resolve one channel id, logging a warning and returning null when the
// channel is missing or not text-based.
async function resolveChannelTarget(client, channelId, warnLabel) {
  const channel = await getTextChannel(client, channelId);
  if (!channel) {
    console.warn(`${warnLabel} ${channelId} not found or not text-based`);
  }
  return channel;
}

// Eagerly resolve the given channel ids for queueing: channels that are
// missing or not text-based are skipped (with a warning). The fallback
// channel is used only when none of the relevant standard channels
// resolved.
// Exported for tests.
export async function selectTargetChannelIds(client, channelIds, warnLabel) {
  const targetChannelIds = [];
  for (const channelId of channelIds) {
    if (await resolveChannelTarget(client, channelId, warnLabel)) {
      targetChannelIds.push(channelId);
    }
  }
  if (targetChannelIds.length === 0) {
    const fallback = process.env.DISCORD_CHANNEL_ID;
    if (fallback) {
      const channel = await resolveChannelTarget(client, fallback, "Fallback channel");
      if (channel) {
        targetChannelIds.push(fallback);
      }
    }
  }
  return targetChannelIds;
}

export async function webhookHandler(req, res) {
  const startedAtMs = Date.now();
  const signature = req.headers["x-hub-signature-256"];
  if (!signature) {
    recordDelivery(req, { outcome: "missing_signature", reason: "Missing x-hub-signature-256 header", startedAtMs });
    return res.status(401).send("Missing signature");
  }

  const payload = req.body.toString("utf-8");
  if (!verifySignature(payload, signature, process.env.GITHUB_WEBHOOK_SECRET)) {
    recordDelivery(req, { outcome: "invalid_signature", reason: "Webhook signature verification failed", startedAtMs });
    return res.status(401).send("Invalid signature");
  }

  const event = req.headers["x-github-event"];
  if (
    event === "star" ||
    event === "installation" ||
    event === "installation_repositories"
  ) {
    console.log(`Received ${event} event`);
    recordDelivery(req, { outcome: "received_ignored_event", reason: `${event} events are ignored by design`, startedAtMs });
    return res.status(200).send("OK");
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    recordDelivery(req, { outcome: "invalid_json", reason: "Request body was not valid JSON", startedAtMs });
    return res.status(400).send("Invalid JSON");
  }

  const sender = parsed.sender?.login;
  if (!sender) {
    recordDelivery(req, { parsed, outcome: "no_sender", reason: "Payload had no sender login", startedAtMs });
    return res.status(200).send("OK");
  }

  const client = global.discordClient;
  if (!client) {
    console.error("Discord client is not available");
    recordDelivery(req, { parsed, outcome: "discord_unavailable", reason: "Discord client is not available", startedAtMs });
    return res.status(503).send("Discord client unavailable");
  }

  if (!(await waitForDiscordReady(client))) {
    console.warn(
      `Discord client was not ready; rejecting ${event} delivery ${req.headers["x-github-delivery"] || ""}`
    );
    recordDelivery(req, { parsed, outcome: "discord_not_ready", reason: "Discord client was not ready within 8s", startedAtMs });
    return res.status(503).send("Discord client not ready");
  }

  try {
    const repoOwner = parsed.repository?.owner?.login || parsed.workflow_run?.repository?.owner?.login;
    const orgChannels = repoOwner ? await getOrgChannelsByOrgName(repoOwner) : [];

    if (orgChannels.length > 0) {
      // Org mode: queue each parsed event's item for every target org channel.
      // No mention is used.
      const item = buildEventItem(event, parsed, true);
      if (!item) {
        if (ROUTABLE_EVENTS.has(event)) {
          console.log(`No Discord message for ${event}.${parsed.action || ""} in ${repoOwner}`);
          recordDelivery(req, {
            parsed,
            outcome: "no_message",
            reason: `No Discord message for ${event}.${parsed.action || ""} in ${repoOwner}`,
            startedAtMs,
          });
        } else {
          recordDelivery(req, {
            parsed,
            outcome: "ok_noop_nonroutable",
            reason: `Event ${event} produces no Discord message`,
            startedAtMs,
          });
        }
        return res.status(200).send("OK");
      }
      const queue = getChannelQueue(client);
      const queuedChannelIds = [];
      for (const tc of orgChannels) {
        // Eager channel resolution: skip channels that are missing or not
        // text-based instead of dropping the items at flush time.
        const channel = await getTextChannel(client, tc.channel_id);
        if (!channel) {
          console.warn(`Org channel ${tc.channel_id} for ${repoOwner} not found or not text-based`);
          continue;
        }
        queue.add(tc.channel_id, item);
        queuedChannelIds.push(tc.channel_id);
      }
      recordDelivery(
        req,
        queuedChannelIds.length > 0
          ? {
              parsed,
              outcome: "queued",
              reason: `Queued for ${queuedChannelIds.length} org channel(s)`,
              channelIds: queuedChannelIds,
              startedAtMs,
            }
          : {
              parsed,
              outcome: "no_channel",
              reason: `No org channel could be resolved for ${repoOwner}`,
              startedAtMs,
            },
      );
      return res.status(200).send("OK");
    }

    const user = await getUserByGithubLogin(sender);
    if (!user) {
      if (ROUTABLE_EVENTS.has(event)) {
        console.log(
          `Ignoring ${event}.${parsed.action || ""} for ${repoOwner || "unknown owner"}/${parsed.repository?.name || parsed.workflow_run?.repository?.name || "unknown repo"} from ${sender}: no org channel and sender is not linked`
        );
        recordDelivery(req, {
          parsed,
          outcome: "no_org_channel_or_unlinked",
          reason: `Sender ${sender} is not linked and no org channel tracks ${repoOwner || "this repo"}`,
          startedAtMs,
        });
      } else {
        recordDelivery(req, {
          parsed,
          outcome: "ok_noop_nonroutable",
          reason: `Event ${event} produces no Discord message`,
          startedAtMs,
        });
      }
      return res.status(200).send("OK");
    }

    const item = buildEventItem(event, parsed, false);
    if (!item) {
      recordDelivery(
        req,
        ROUTABLE_EVENTS.has(event)
          ? { parsed, outcome: "no_message", reason: `No Discord message for ${event}.${parsed.action || ""}`, startedAtMs }
          : { parsed, outcome: "ok_noop_nonroutable", reason: `Event ${event} produces no Discord message`, startedAtMs },
      );
      return res.status(200).send("OK");
    }

    // Standard mode: the mention is passed per add, so each queued item
    // carries its own mention.
    const queue = getChannelQueue(client);

    const standardChannels = await getAllStandardChannels();

    const userGuildIds = new Set();
    for (const tc of standardChannels) {
      if (userGuildIds.has(tc.guild_id)) continue;
      const guild = client.guilds.cache.get(tc.guild_id);
      if (!guild) continue;
      try {
        await guild.members.fetch(user.discordId);
        userGuildIds.add(tc.guild_id);
      } catch {
        // user not in this guild
      }
    }
    const relevantChannels = standardChannels.filter(tc => userGuildIds.has(tc.guild_id));

    // Queue the item for each target channel. Channels are resolved
    // eagerly; the fallback is used only when no relevant standard channel
    // resolved.
    const targetChannelIds = await selectTargetChannelIds(
      client,
      relevantChannels.map((tc) => tc.channel_id),
      "Standard channel"
    );
    for (const channelId of targetChannelIds) {
      queue.add(channelId, item, `<@${user.discordId}>`);
    }

    if (event === "push") {
      const ownCount = getOwnCommits(parsed, parsed.sender?.login).length;
      if (ownCount > 0) {
        await addCommitCount(user.discordId, ownCount);
      }
    }

    recordDelivery(
      req,
      targetChannelIds.length > 0
        ? {
            parsed,
            outcome: "queued",
            reason: `Queued for ${targetChannelIds.length} standard channel(s)`,
            channelIds: targetChannelIds,
            startedAtMs,
          }
        : {
            parsed,
            outcome: "no_channel",
            reason: "No standard channel resolved for this linked user (and no fallback)",
            startedAtMs,
          },
    );
    return res.status(200).send("OK");
  } catch (error) {
    // Database (or other routing) failure: answer 503 so GitHub
    // retries instead of the request hanging (spec §7.3).
    console.error("Webhook routing failed:", error);
    recordDelivery(req, {
      parsed,
      outcome: "db_error",
      reason: `Database/routing error: ${error?.message ?? "unknown error"}`,
      startedAtMs,
    });
    if (!res.headersSent) {
      return res.status(503).send("Database unavailable");
    }
    return undefined;
  }
}
