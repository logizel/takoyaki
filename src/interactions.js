import { MessageFlags } from "discord.js";
import { linkCommand } from "./commands/link.js";
import { unlinkCommand } from "./commands/unlink.js";
import { statsCommand } from "./commands/stats.js";
import { handleSetchannelComponent, isSetchannelComponent, setchannelCommand } from "./commands/setchannel.js";
import { handleRequestReviewComponent, isRequestReviewComponent, requestReviewCommand } from "./commands/request-review.js";
import { commandKeyForInteraction, statusTracker } from "./status-tracker.js";

const GENERIC_ERROR = "❌ Something went wrong. Please try again in a moment.";

async function dispatch(interaction) {
  if (isRequestReviewComponent(interaction.customId)) return handleRequestReviewComponent(interaction);
  if (isSetchannelComponent(interaction.customId)) return handleSetchannelComponent(interaction);
  if (!interaction.isChatInputCommand()) return;

  switch (interaction.commandName) {
    case "github":
      return interaction.options.getSubcommand() === "link" ? linkCommand(interaction) : unlinkCommand(interaction);
    case "setchannel":
      return setchannelCommand(interaction);
    case "request-review":
      return requestReviewCommand(interaction);
    case "stats":
      return statsCommand(interaction);
  }
}

async function reportFailure(interaction) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: GENERIC_ERROR, embeds: [], components: [] });
    } else {
      await interaction.reply({ content: GENERIC_ERROR, flags: MessageFlags.Ephemeral });
    }
  } catch (error) {
    console.error("Could not report the failure to the user:", error.message);
  }
}

// Discord drops an interaction that is not acknowledged within 3 seconds, so
// every command must defer before it queries anything.
export async function handleInteraction(interaction) {
  console.log(
    `Interaction received: name=${interaction.commandName ?? interaction.customId ?? interaction.type} guild=${interaction.guildId ?? "dm"}`,
  );
  const key = commandKeyForInteraction({
    commandName: interaction.commandName ?? null,
    subcommand: interaction.options?.getSubcommand?.(false) ?? null,
    customId: interaction.customId ?? null,
  });
  const ctx = key ? statusTracker.beginCommand(key) : null;
  statusTracker.enterCommand(ctx);
  let failure = null;
  try {
    await dispatch(interaction);
  } catch (error) {
    failure = error;
    console.error(`Interaction failed (${key ?? "unknown"}):`, error);
    await reportFailure(interaction);
  } finally {
    if (ctx) statusTracker.endCommand(ctx, failure);
  }
}
