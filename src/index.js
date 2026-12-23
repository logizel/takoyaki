import "dotenv/config";
import { Client, GatewayIntentBits, Events, ActivityType } from "discord.js";
import express from "express";
import { oauthCallbackHandler, oauthConfirmHandler, setupCallbackHandler } from "./oauth-handler.js";
import { getChannelQueue, webhookHandler } from "./webhook-handler.js";
import { handleInteraction } from "./interactions.js";
import {
  pingDatabase,
  getStatusSnapshots,
  saveStatusSnapshot,
  pruneStatusSnapshots,
} from "./database.js";
import { createDiscordRestOptions } from "./discord-rest.js";
import { isGitHubAppConfigured, listAppDeliveries, redeliverAppDelivery } from "./github.js";
import { createRedeliverySweeper } from "./webhook-redelivery.js";
import { statusTracker, mergeHistoryBuckets } from "./status-tracker.js";
import { createStatusProbes } from "./status-probes.js";
import { createSnapshotWriter } from "./status-snapshots.js";
import { createStatusHandler, setStatusCorsHeaders } from "./status-api.js";
import { watchDiscordLogin, createLoginRetry, createLoginFailureHandler } from "./discord-login.js";

const app = express();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  rest: createDiscordRestOptions(),
});

// Make client globally accessible for webhook handler
global.discordClient = client;

// Raw body parser for webhook (large pushes + workflow_run events exceed the 100kb default)
app.use("/webhook", express.raw({ type: "application/json", limit: "5mb" }));
app.post("/webhook", webhookHandler);
app.use("/webhook", (err, req, res, next) => {
  if (err) {
    try {
      statusTracker.recordDelivery({
        deliveryId: req.headers["x-github-delivery"] || null,
        event: req.headers["x-github-event"] || null,
        action: null,
        senderLogin: null,
        repoKey: "unknown",
        outcome: "payload_too_large",
        reason: err.type || err.message || "Webhook parse failed",
        channelIds: [],
        durationMs: null,
      });
    } catch {
      // Status recording must never break webhook handling.
    }
    console.error(
      `Webhook parse failed: ${err.type || err.message} | event=${req.headers["x-github-event"]} delivery=${req.headers["x-github-delivery"]} content-length=${req.headers["content-length"]}`
    );
    return res.status(413).send("Payload too large");
  }
  next();
});

// JSON parser for other routes
app.use(express.json());
app.get("/health", (_, res) => res.send("OK"));
app.get("/auth/callback", oauthCallbackHandler);
app.post("/auth/confirm", express.urlencoded({ extended: false }), oauthConfirmHandler);
app.get("/auth/setup", setupCallbackHandler);

// Status dashboard API (docs/status.html polls this every 10s).
// Summary is public; delivery details require STATUS_TOKEN.
const statusHandler = createStatusHandler({
  tracker: statusTracker,
  env: process.env,
  loadHistory: async (sinceMs) => ({
    buckets: mergeHistoryBuckets(
      await getStatusSnapshots(new Date(sinceMs).toISOString()),
      statusTracker.getMinuteBuckets(sinceMs),
    ),
    source: "database",
  }),
});
app.options("/status.json", (_req, res) => {
  setStatusCorsHeaders(res);
  return res.status(204).end();
});
app.get("/status.json", statusHandler);

// Status probes + official-feed refresh + snapshot persistence.
let serverListening = false;
const statusProbes = createStatusProbes({
  pingDatabase,
  getDiscordClient: () => client,
  env: process.env,
  isListening: () => serverListening,
});
let probesRunning = false;
async function refreshStatusProbes() {
  if (probesRunning) return;
  probesRunning = true;
  try {
    statusTracker.recordServices(await statusProbes.runProbes());
  } catch (error) {
    console.error("Status probe cycle failed:", error);
  } finally {
    probesRunning = false;
  }
}
async function refreshOfficialStatuses() {
  try {
    const official = await statusProbes.fetchOfficialStatuses();
    for (const [key, value] of Object.entries(official)) {
      statusTracker.recordOfficial(key, value);
    }
  } catch (error) {
    console.error("Official status fetch failed:", error);
  }
}
const snapshotWriter = createSnapshotWriter({
  tracker: statusTracker,
  saveSnapshot: saveStatusSnapshot,
  pruneSnapshots: pruneStatusSnapshots,
});
snapshotWriter.start(60000);
refreshStatusProbes();
refreshOfficialStatuses();
setInterval(() => { refreshStatusProbes(); }, 30000).unref?.();
setInterval(() => { refreshOfficialStatuses(); }, 300000).unref?.();

const PORT = process.env.PORT || 3000;

if (!process.env.GITHUB_WEBHOOK_SECRET || process.env.GITHUB_WEBHOOK_SECRET.trim().length === 0) {
  console.error("FATAL: GITHUB_WEBHOOK_SECRET is not set or is empty. Refusing to start.");
  process.exit(1);
}

const server = app.listen(PORT, () => {
  serverListening = true;
  console.log(`Express server listening on port ${PORT}`);
});

// Recover webhook deliveries that failed while the bot was unavailable.
const REDELIVERY_INTERVAL_MS = 5 * 60 * 1000;
if (isGitHubAppConfigured()) {
  const redelivery = createRedeliverySweeper({
    listDeliveries: listAppDeliveries,
    redeliver: redeliverAppDelivery,
    isReady: () => client.isReady(),
  });
  client.once(Events.ClientReady, () => redelivery.sweep());
  setInterval(() => redelivery.sweep(), REDELIVERY_INTERVAL_MS).unref();
}

let discordLoginWatch = null;
client.once(Events.ClientReady, (c) => {
  console.log("Takoyaki is online! 🐙");
  loginFailures.onReady();
  discordLoginWatch?.markReady();
  c.user.setPresence({
    activities: [{ name: "GitHub events", type: ActivityType.Watching }],
    status: "online",
  });
});

// Surface gateway connection problems that otherwise fail silently
// (no ready event, no login rejection) — see src/discord-login.js.
client.on(Events.ShardDisconnect, (event, shardId) => {
  console.error(
    `Discord shard ${shardId} disconnected (code=${event?.code ?? "?"}, reason=${event?.reason ?? ""})`,
  );
});
client.on(Events.ShardReconnecting, (shardId) => {
  console.warn(`Discord shard ${shardId} is reconnecting...`);
});
client.on(Events.ShardError, (error, shardId) => {
  console.error(`Discord shard ${shardId} error:`, error);
});
client.on(Events.ShardReady, (shardId) => {
  console.log(`Discord shard ${shardId} ready (gateway connected)`);
});

client.on(Events.InteractionCreate, handleInteraction);

// Login watchdog with in-process retry: if the gateway never
// becomes ready (observed hanging silently on Render) or login
// rejects, destroy the stuck session and log in afresh after a
// short delay — without exiting, so the HTTP/status server and
// webhook endpoint stay up continuously across retries.
function startDiscordLogin() {
  discordLoginWatch = watchDiscordLogin({
    loginPromise: client.login(process.env.DISCORD_BOT_TOKEN),
    isReady: () => client.isReady(),
    timeoutMs: 45000,
    onFailure: loginFailures.onFailure,
  });
}

const loginRetry = createLoginRetry({
  delayMs: 5000,
  destroyClient: () => client.destroy(),
  startLogin: () => startDiscordLogin(),
});

const loginFailures = createLoginFailureHandler({
  schedule: (delayMs) => loginRetry.schedule(delayMs),
});

startDiscordLogin();

// Hosts send SIGTERM before replacing the process. Post what is still queued:
// GitHub already got a 200 for it and will not send it again.
const SHUTDOWN_FLUSH_MS = 8000;
process.once("SIGTERM", async () => {
  console.log("SIGTERM received; posting queued events before exit");
  server.close();
  await Promise.race([
    getChannelQueue(client).flushAll().catch((error) => console.error("Final flush failed:", error)),
    new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_MS)),
  ]);
  process.exit(0);
});

process.on("unhandledRejection", (error) => {
  console.error("Unhandled promise rejection:", error);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});
