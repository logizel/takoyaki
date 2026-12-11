import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  Events,
  ActivityType,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
} from "discord.js";
import express from "express";
import { oauthCallbackHandler, setupCallbackHandler } from "./oauth-handler.js";
import { webhookHandler } from "./webhook-handler.js";
import { linkCommand } from "./commands/link.js";
import { unlinkCommand } from "./commands/unlink.js";
import { statsCommand } from "./commands/stats.js";
import { setchannelCommand } from "./commands/setchannel.js";
import {
  handleRequestReviewComponent,
  isRequestReviewComponent,
  requestReviewCommand,
} from "./commands/request-review.js";
import {
  setTrackedChannel,
  getTrackedChannelsByMode,
  setChannel,
  deleteTrackedChannel,
  pingDatabase,
  getStatusSnapshots,
  saveStatusSnapshot,
  pruneStatusSnapshots,
} from "./database.js";
import { statusTracker, commandKeyForInteraction, mergeHistoryBuckets } from "./status-tracker.js";
import { createStatusProbes } from "./status-probes.js";
import { createSnapshotWriter } from "./status-snapshots.js";
import { createStatusHandler, setStatusCorsHeaders } from "./status-api.js";
import { watchDiscordLogin, createLoginRetry } from "./discord-login.js";

const app = express();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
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

app.listen(PORT, () => {
  serverListening = true;
  console.log(`Express server listening on port ${PORT}`);
});

let discordLoginWatch = null;
let consecutiveLoginFailures = 0;
client.once(Events.ClientReady, (c) => {
  console.log("Takoyaki is online! 🐙");
  consecutiveLoginFailures = 0;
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

client.on(Events.InteractionCreate, async (interaction) => {
  console.log(
    `Interaction received: name=${interaction.commandName ?? interaction.customId ?? interaction.type} guild=${interaction.guildId ?? "dm"}`,
  );
  let statusSubcommand = null;
  try {
    statusSubcommand = interaction.options?.getSubcommand?.(false) ?? null;
  } catch {
    statusSubcommand = null;
  }
  const statusKey = commandKeyForInteraction({
    commandName: interaction.commandName ?? null,
    subcommand: statusSubcommand,
    customId: interaction.customId ?? null,
  });
  const statusCtx = statusKey ? statusTracker.beginCommand(statusKey) : null;
  if (statusCtx) statusTracker.enterCommand(statusCtx);
  let statusError = null;
  try {
  if (
    (interaction.isButton() ||
      interaction.isStringSelectMenu() ||
      interaction.isUserSelectMenu()) &&
    isRequestReviewComponent(interaction.customId)
  ) {
    await handleRequestReviewComponent(interaction);
    return;
  }

  if (interaction.isButton()) {
    if (interaction.customId === "org_mode") {
      const modal = new ModalBuilder()
        .setCustomId("org_modal")
        .setTitle("Enable Org Mode")
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("org_name")
              .setLabel("GitHub Organization Name")
              .setStyle(TextInputStyle.Short)
              .setPlaceholder("e.g. takoyaki")
              .setRequired(true),
          ),
        );
      await interaction.showModal(modal);
    } else if (interaction.customId === "standard_mode") {
      const existing = await getTrackedChannelsByMode(interaction.guildId, 'standard');
      if (existing.length > 0) {
        const oldChannelId = existing[0].channel_id;
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('confirm_std_override')
            .setLabel('✅ Yes, Replace')
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId('cancel_std_override')
            .setLabel('❌ Cancel')
            .setStyle(ButtonStyle.Secondary),
        );
        await interaction.update({
          content: `⚠️ <#${oldChannelId}> is already set as the standard channel. Replace it with <#${interaction.channelId}>?`,
          embeds: [],
          components: [row],
        });
      } else {
        await setTrackedChannel(interaction.guildId, interaction.channelId, 'standard');
        await interaction.update({
          content: "✅ Standard mode activated. Users can link their personal GitHub accounts.",
          embeds: [],
          components: [],
        });
      }
    } else if (interaction.customId === "confirm_std_override") {
      const existing = await getTrackedChannelsByMode(interaction.guildId, 'standard');
      if (existing.length > 0) {
        await deleteTrackedChannel(interaction.guildId, existing[0].channel_id);
      }
      await setTrackedChannel(interaction.guildId, interaction.channelId, 'standard');
      await interaction.update({
        content: `✅ Standard channel updated to <#${interaction.channelId}>.`,
        embeds: [],
        components: [],
      });
    } else if (interaction.customId === "cancel_std_override") {
      await interaction.update({
        content: "❌ No changes made.",
        embeds: [],
        components: [],
      });
    }
    return;
  }

  if (interaction.isModalSubmit()) {
    if (interaction.customId === "org_modal") {
      const orgName = interaction.fields.getTextInputValue("org_name").trim();
      if (!orgName) {
        return interaction.reply({ content: "❌ Organization name is required.", flags: MessageFlags.Ephemeral });
      }
      await setTrackedChannel(interaction.guildId, interaction.channelId, 'org', orgName);
      const appName = process.env.GITHUB_APP_NAME;
      const installUrl = `https://github.com/apps/${appName}/installations/new`;
      await interaction.update({
        content: `✅ **Org Mode** activated for **${orgName}**.\n\nInstall the GitHub App on your org:\n${installUrl}\n\nNo Discord account linking is needed in org mode — events are routed by repository owner.\n\nAfter installing, push/PR/issue events from any **${orgName}** repo will appear in this channel.`,
        embeds: [],
        components: [],
      });
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;
  const guildId = interaction.guildId;

  if (commandName === "github") {
    const subcommand = interaction.options.getSubcommand();

    const orgChannels = await getTrackedChannelsByMode(guildId, 'org');
    if (orgChannels.length > 0) {
      if (statusCtx) statusTracker.failCommand(statusCtx, "config", "org mode active");
      return interaction.reply({
        content: "❌ Org mode is active in this server. Personal GitHub linking is disabled.",
        flags: MessageFlags.Ephemeral,
      });
    }

    if (subcommand === "link") {
      await linkCommand(interaction);
    } else if (subcommand === "unlink") {
      await unlinkCommand(interaction);
    }
  } else if (commandName === "setchannel") {
    await setchannelCommand(interaction);
  } else if (commandName === "request-review") {
    await requestReviewCommand(interaction);
  } else if (commandName === "stats") {
    const orgChannels = await getTrackedChannelsByMode(guildId, 'org');
    if (orgChannels.length > 0) {
      if (statusCtx) statusTracker.failCommand(statusCtx, "config", "org mode active");
      return interaction.reply({
        content: "❌ Stats are disabled in org mode.",
        flags: MessageFlags.Ephemeral,
      });
    }
    await statsCommand(interaction);
  }
  } catch (error) {
    statusError = error;
    console.error(`Interaction failed (${statusKey ?? "unknown"}):`, error);
  } finally {
    if (statusCtx) statusTracker.endCommand(statusCtx, statusError);
  }
});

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
    onFailure: (error) => {
      consecutiveLoginFailures += 1;
      if (consecutiveLoginFailures >= 3) {
        console.error(
          `Discord login failed ${consecutiveLoginFailures} times in-process; exiting so the host restarts the bot with a completely fresh process:`,
          error?.message ?? error,
        );
        process.exit(1);
      }
      console.error(
        `Discord connection not ready (attempt ${consecutiveLoginFailures}); will destroy the session and retry login in-process:`,
        error?.message ?? error,
      );
      loginRetry.schedule();
    },
  });
}

const loginRetry = createLoginRetry({
  delayMs: 5000,
  destroyClient: () => client.destroy(),
  startLogin: () => startDiscordLogin(),
});

startDiscordLogin();

process.on("unhandledRejection", (error) => {
  console.error("Unhandled promise rejection:", error);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});
