import crypto from "crypto";
import { Events } from "discord.js";
import { addCommitCount, getOrgChannelsByOrgName, getStandardChannels, getUserByGithubLogin } from "./database.js";
import { rateLimitWaitMs } from "./discord-rest.js";
import { channelWantsEvent } from "./event-filter.js";
import { createEventQueue } from "./event-queue.js";
import { ROUTABLE_EVENTS, buildEventLines, getEventColor, isPrivateRepo, getOwnCommits } from "./event-format.js";
import { statusTracker } from "./status-tracker.js";

const DISCORD_READY_TIMEOUT_MS = 8000;
const MAX_SEND_ATTEMPTS = 5;
const MAX_REMEMBERED_DELIVERIES = 2000;
let readyPromise = null;

// GitHub reuses the delivery id when it redelivers, so remembering the ids
// already queued prevents posting an event twice.
const queuedDeliveries = new Set();

function rememberDelivery(id) {
  if (!id) return;
  queuedDeliveries.add(id);
  if (queuedDeliveries.size > MAX_REMEMBERED_DELIVERIES) {
    queuedDeliveries.delete(queuedDeliveries.values().next().value);
  }
}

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
      // A rate limit says nothing about whether the channel exists.
      if (rateLimitWaitMs(error) != null) throw error;
      console.warn(`Could not fetch Discord channel ${channelId}:`, error.message);
      return null;
    }
  }
  return channel && channel.isTextBased() ? channel : null;
}

function verifySignature(payload, signature, secret) {
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (sigBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(sigBuffer, expectedBuffer);
}

async function isGuildMember(client, guildId, discordId) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return false;
  try {
    await guild.members.fetch(discordId);
    return true;
  } catch (error) {
    if (rateLimitWaitMs(error) != null) throw error;
    return false;
  }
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
        for (let attempt = 1; ; attempt++) {
          try {
            const channel = await getTextChannel(client, channelId);
            if (!channel) throw new Error("Channel not found or not text-based");
            await channel.send(payload);
            statusTracker.recordDiscordSend({ channelId, embedCount, ok: true });
            return;
          } catch (error) {
            const waitMs = rateLimitWaitMs(error);
            if (waitMs != null && attempt < MAX_SEND_ATTEMPTS) {
              await new Promise((resolve) => setTimeout(resolve, waitMs + 100));
              continue;
            }
            statusTracker.recordDiscordSend({
              channelId,
              embedCount,
              ok: false,
              errorMessage: error?.message ?? "Discord send failed",
            });
            console.error(`Failed to send to channel ${channelId}:`, error);
            return;
          }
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

// Decide which channels an event goes to. Org channels get every event of the
// repository owner they track; Standard channels get events of linked members.
// A server that covers the event with an org channel does not also get it in
// its Standard channel. Nothing is queued here.
async function routeEvent(client, event, parsed) {
  const sender = parsed.sender.login;
  const repoOwner = parsed.repository?.owner?.login || parsed.workflow_run?.repository?.owner?.login;
  const label = `${event}.${parsed.action || ""}`;

  const trackedByOrg = repoOwner ? await getOrgChannelsByOrgName(repoOwner) : [];
  const user = await getUserByGithubLogin(sender);
  const none = (outcome, reason) => ({ targets: [], outcome, reason, user });

  if (!ROUTABLE_EVENTS.has(event)) return none("ok_noop_nonroutable", `Event ${event} produces no Discord message`);
  if (trackedByOrg.length === 0 && !user) {
    const reason = `Sender ${sender} is not linked and no org channel tracks ${repoOwner || "this repo"}`;
    console.log(`Ignoring ${label}: ${reason}`);
    return none("no_org_channel_or_unlinked", reason);
  }

  const orgItem = trackedByOrg.length > 0 ? buildEventItem(event, parsed, true) : null;
  const standardItem = user ? buildEventItem(event, parsed, false) : null;
  if (!orgItem && !standardItem) return none("no_message", `No Discord message for ${label}`);

  // Channels set up before ownership was checked keep public events only.
  const orgChannels = trackedByOrg.filter((tc) => tc.verified_by || !isPrivateRepo(parsed));
  const targets = [];
  let filtered = false;

  if (orgItem) {
    for (const tc of orgChannels) {
      if (!channelWantsEvent(tc, event, parsed)) filtered = true;
      else if (await resolveChannelTarget(client, tc.channel_id, `Org channel for ${repoOwner}`)) {
        targets.push({ channelId: tc.channel_id, item: orgItem });
      }
    }
  }

  if (standardItem) {
    const isMember = (guildId) => isGuildMember(client, guildId, user.discordId);
    const coveredGuilds = new Set(orgChannels.map((tc) => tc.guild_id));
    const relevant = [];
    for (const tc of await getStandardChannels()) {
      if (!coveredGuilds.has(tc.guild_id) && (await isMember(tc.guild_id))) relevant.push(tc);
    }

    let covered = false;
    if (relevant.length === 0) {
      for (const guildId of coveredGuilds) covered ||= await isMember(guildId);
    }

    // selectTargetChannelIds falls back to DISCORD_CHANNEL_ID, which has no
    // settings of its own and so uses the default filter.
    const wanted = relevant.filter((tc) => channelWantsEvent(tc, event, parsed));
    const wantsFallback = relevant.length === 0 && !covered && channelWantsEvent(null, event, parsed);
    if (wanted.length > 0 || wantsFallback) {
      const ids = await selectTargetChannelIds(client, wanted.map((tc) => tc.channel_id), "Standard channel");
      for (const channelId of ids) targets.push({ channelId, item: standardItem, mention: `<@${user.discordId}>` });
    } else if (!covered) {
      filtered = true;
    }
  }

  if (targets.length > 0) return { targets, outcome: "queued", reason: `Queued for ${targets.length} channel(s)`, user };
  if (filtered) return none("filtered", `${label} is turned off for every matching channel`);
  if (trackedByOrg.length > orgChannels.length) {
    return none("org_unverified", `Private event withheld: ownership of ${repoOwner} has not been verified`);
  }
  return none("no_channel", "No matching Discord channel could be reached");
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

  const deliveryId = req.headers["x-github-delivery"];
  if (queuedDeliveries.has(deliveryId)) {
    recordDelivery(req, { parsed, outcome: "duplicate", reason: "This delivery was already queued", startedAtMs });
    return res.status(200).send("OK");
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
    const { targets, outcome, reason, user } = await routeEvent(client, event, parsed);

    // Everything that can fail has already happened, so an event is queued
    // for all of its channels or, after an error, for none of them.
    const queue = getChannelQueue(client);
    for (const { channelId, item, mention } of targets) queue.add(channelId, item, mention);
    if (targets.length > 0) rememberDelivery(deliveryId);

    if (event === "push" && user) {
      const ownCount = getOwnCommits(parsed, sender).length;
      if (ownCount > 0) {
        await addCommitCount(user.discordId, ownCount).catch((error) => {
          console.error("Could not save commit count:", error.message);
        });
      }
    }

    recordDelivery(req, { parsed, outcome, reason, channelIds: targets.map((t) => t.channelId), startedAtMs });
    return res.status(200).send("OK");
  } catch (error) {
    // Answer 503 so GitHub records the delivery as failed. GitHub does not
    // retry by itself; webhook-redelivery.js asks it to.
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
