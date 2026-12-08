import crypto from "crypto";
import { Events } from "discord.js";
import { readData, addCommitCount, getOrgChannelsByOrgName } from "./database.js";
import { createEventQueue } from "./event-queue.js";
import { buildEventLines, getEventColor } from "./event-format.js";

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

function getOwnCommits(payload, senderLogin) {
  const commits = payload.commits || [];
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

// Private repositories are fully masked: no repo name or links may leak.
function isPrivateRepoPayload(parsed) {
  return Boolean(parsed?.repository?.private || parsed?.workflow_run?.repository?.private);
}

// Build an Item from a parsed GitHub event using the Task 1/2 outputs
// (buildEventLines, getEventColor). Returns null when the event renders no row.
function buildEventItem(event, parsed, isOrgMode) {
  const lines = buildEventLines(event, parsed, isOrgMode ? { isOrgMode: true } : undefined);
  if (!lines || lines.length === 0) return null;

  const isPrivate = isPrivateRepoPayload(parsed);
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

// Queue whose send resolves the channel for a chunk payload and sends it.
// In standard mode `options.mention` (a Discord mention) is applied by the
// queue: the first chunk per channel carries the mention in content, and
// every payload carries allowedMentions limited to that user.
function createChannelQueue(client, options = {}) {
  return createEventQueue({
    send: async (channelId, payload) => {
      let channel = await getTextChannel(client, channelId);
      if (!channel) {
        console.warn(`Channel ${channelId} not found or not text-based`);
        return;
      }
      try {
        await channel.send(payload);
      } catch (error) {
        console.error(`Failed to send to channel ${channelId}:`, error);
      }
    },
    ...options,
  });
}

export async function webhookHandler(req, res) {
  const signature = req.headers["x-hub-signature-256"];
  if (!signature) {
    return res.status(401).send("Missing signature");
  }

  const payload = req.body.toString("utf-8");
  if (!verifySignature(payload, signature, process.env.GITHUB_WEBHOOK_SECRET)) {
    return res.status(401).send("Invalid signature");
  }

  const event = req.headers["x-github-event"];
  if (
    event === "star" ||
    event === "installation" ||
    event === "installation_repositories"
  ) {
    console.log(`Received ${event} event`);
    return res.status(200).send("OK");
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return res.status(400).send("Invalid JSON");
  }

  const sender = parsed.sender?.login;
  if (!sender) {
    return res.status(200).send("OK");
  }

  const client = global.discordClient;
  if (!client) {
    console.error("Discord client is not available");
    return res.status(503).send("Discord client unavailable");
  }

  if (!(await waitForDiscordReady(client))) {
    console.warn(
      `Discord client was not ready; rejecting ${event} delivery ${req.headers["x-github-delivery"] || ""}`
    );
    return res.status(503).send("Discord client not ready");
  }

  const repoOwner = parsed.repository?.owner?.login || parsed.workflow_run?.repository?.owner?.login;
  const orgChannels = repoOwner ? await getOrgChannelsByOrgName(repoOwner) : [];

  if (orgChannels.length > 0) {
    // Org mode: queue each parsed event's item for every target org channel.
    // No mention is used.
    const item = buildEventItem(event, parsed, true);
    if (!item) {
      if (ROUTABLE_EVENTS.has(event)) {
        console.log(`No Discord message for ${event}.${parsed.action || ""} in ${repoOwner}`);
      }
      return res.status(200).send("OK");
    }
    const queue = createChannelQueue(client);
    for (const tc of orgChannels) {
      queue.add(tc.channel_id, item);
    }
    return res.status(200).send("OK");
  }

  const user = await getUserByGithubLogin(sender);
  if (!user) {
    if (ROUTABLE_EVENTS.has(event)) {
      console.log(
        `Ignoring ${event}.${parsed.action || ""} for ${repoOwner || "unknown owner"}/${parsed.repository?.name || parsed.workflow_run?.repository?.name || "unknown repo"} from ${sender}: no org channel and sender is not linked`
      );
    }
    return res.status(200).send("OK");
  }

  const item = buildEventItem(event, parsed, false);
  if (!item) {
    return res.status(200).send("OK");
  }

  // Standard mode: the mention is attached to the first message chunk of
  // each channel by the queue (content + allowedMentions).
  const queue = createChannelQueue(client, { mention: `<@${user.discordId}>` });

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

  // Queue the item for each relevant channel; if none is relevant, fall back
  // to the configured fallback channel.
  const targetChannelIds = relevantChannels.map((tc) => tc.channel_id);
  if (targetChannelIds.length === 0) {
    const fallback = process.env.DISCORD_CHANNEL_ID;
    if (fallback) targetChannelIds.push(fallback);
  }
  for (const channelId of targetChannelIds) {
    queue.add(channelId, item);
  }

  if (event === "push") {
    const ownCount = getOwnCommits(parsed, parsed.sender?.login).length;
    if (ownCount > 0) {
      await addCommitCount(user.discordId, ownCount);
    }
  }

  res.status(200).send("OK");
}
