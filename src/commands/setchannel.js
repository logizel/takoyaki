import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  deleteTrackedChannel,
  getTrackedChannel,
  getTrackedChannelsByMode,
  getUser,
  setTrackedChannel,
  setTrackedEvents,
} from '../database.js';
import { EVENT_CATEGORIES, enabledCategories } from '../event-filter.js';
import { RelinkRequiredError } from '../github-token.js';
import { verifyOrgOwner } from '../org-access.js';
import { statusTracker } from '../status-tracker.js';

const GITHUB_LOGIN_RE = /^[a-z\d](?:[a-z\d-]{0,38})$/i;

const button = (customId, label, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
const row = (...components) => new ActionRowBuilder().addComponents(...components);
const message = (content, components = []) => ({ content, embeds: [], components });

// Every entry point checks this itself: buttons can be clicked by anyone who
// can see the message they are on.
async function refuseNonAdmin(interaction) {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return false;
  await interaction.reply({
    content: interaction.guildId
      ? '❌ You need Administrator permission to do this.'
      : '❌ This command can only be used in a server.',
    flags: MessageFlags.Ephemeral,
  });
  return true;
}

function describeTracking(tracked) {
  if (!tracked) return 'This channel is not tracking anything yet.';
  if (tracked.mode !== 'org') return 'Currently: **Standard Mode**.';
  const warning = tracked.verified_by
    ? ''
    : '\n⚠️ Ownership has not been verified, so private activity and `/request-review` are off. Choose **Org Mode** again to verify.';
  return `Currently: **Org Mode** for **${tracked.org_name}**.${warning}`;
}

export async function setchannelCommand(interaction) {
  if (await refuseNonAdmin(interaction)) return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const tracked = await getTrackedChannel(interaction.guildId, interaction.channelId);
  const embed = new EmbedBuilder()
    .setColor(0x28a745)
    .setTitle('📢 Configure Channel')
    .setDescription(`Set up how <#${interaction.channelId}> behaves.\n\n${describeTracking(tracked)}`)
    .setTimestamp();

  const buttons = [
    button('standard_mode', '📋 Standard Mode', ButtonStyle.Primary),
    button('org_mode', '🏢 Org Mode'),
  ];
  if (tracked) {
    buttons.push(
      button('setchannel_events', '🔔 Choose Events'),
      button('setchannel_stop', 'Stop Tracking', ButtonStyle.Danger),
    );
  }
  await interaction.editReply({ embeds: [embed], components: [row(...buttons)] });
}

async function chooseStandard(interaction) {
  await interaction.deferUpdate();
  const { guildId, channelId } = interaction;
  const others = (await getTrackedChannelsByMode(guildId, 'standard')).filter((tc) => tc.channel_id !== channelId);
  if (others.length > 0) {
    await interaction.editReply(message(
      `⚠️ <#${others[0].channel_id}> is already set as the standard channel. Replace it with <#${channelId}>?`,
      [row(button('confirm_std_override', '✅ Yes, Replace', ButtonStyle.Danger), button('cancel_std_override', '❌ Cancel'))],
    ));
    return;
  }
  await setTrackedChannel(guildId, channelId, 'standard');
  await interaction.editReply(message('✅ Standard mode activated. Users can link their personal GitHub accounts.'));
}

async function confirmStandard(interaction) {
  await interaction.deferUpdate();
  const { guildId, channelId } = interaction;
  for (const tc of await getTrackedChannelsByMode(guildId, 'standard')) {
    if (tc.channel_id !== channelId) await deleteTrackedChannel(guildId, tc.channel_id);
  }
  await setTrackedChannel(guildId, channelId, 'standard');
  await interaction.editReply(message(`✅ Standard channel updated to <#${channelId}>.`));
}

async function cancelStandard(interaction) {
  await interaction.update(message('❌ No changes made.'));
}

async function askOrgName(interaction) {
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId('org_modal')
      .setTitle('Enable Org Mode')
      .addComponents(
        row(
          new TextInputBuilder()
            .setCustomId('org_name')
            .setLabel('GitHub Organization Name')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('e.g. takoyaki')
            .setRequired(true),
        ),
      ),
  );
}

function orgRefusal(error, orgName) {
  if (error instanceof RelinkRequiredError) {
    return '❌ Your GitHub link has expired. Run `/github link`, then try again.';
  }
  switch (error?.code) {
    case 'NOT_INSTALLED':
      return `❌ I can't see the Takoyaki GitHub App on **${orgName}** from your GitHub account. Install it, then try again:\nhttps://github.com/apps/${process.env.GITHUB_APP_NAME}/installations/new`;
    case 'NOT_OWNER':
      return `❌ Only an owner of **${orgName}** can enable Org Mode for it, and your linked GitHub account isn't one.`;
    case 'ROLE_UNKNOWN':
      return `❌ GitHub wouldn't confirm your role in **${orgName}**. The Takoyaki GitHub App needs the **Organization → Members: Read-only** permission, approved by the organization.`;
    default:
      return null;
  }
}

async function submitOrgName(interaction) {
  await interaction.deferUpdate();
  const requested = interaction.fields.getTextInputValue('org_name').trim();
  if (!GITHUB_LOGIN_RE.test(requested)) {
    await interaction.editReply(message('❌ That is not a valid GitHub organization or user name.'));
    return;
  }

  const user = await getUser(interaction.user.id);
  if (!user) {
    await interaction.editReply(message(
      `🔗 To track **${requested}**, first prove that you own it: run \`/github link\`, then choose Org Mode again.`,
    ));
    return;
  }

  let orgName;
  try {
    orgName = await verifyOrgOwner(user, requested);
  } catch (error) {
    const refusal = orgRefusal(error, requested);
    if (!refusal) throw error;
    statusTracker.failCurrentCommand('config', error.message);
    await interaction.editReply(message(refusal));
    return;
  }

  await setTrackedChannel(interaction.guildId, interaction.channelId, 'org', orgName, interaction.user.id);
  await interaction.editReply(message(
    `✅ **Org Mode** activated for **${orgName}**.\n\nEvents from its repositories will appear in this channel. Members here can also see the names and open pull requests of its private repositories through \`/request-review\`.`,
  ));
}

async function showEvents(interaction) {
  await interaction.deferUpdate();
  const tracked = await getTrackedChannel(interaction.guildId, interaction.channelId);
  const enabled = new Set(enabledCategories(tracked));
  const menu = new StringSelectMenuBuilder()
    .setCustomId('setchannel_events_select')
    .setMinValues(1)
    .setMaxValues(EVENT_CATEGORIES.length)
    .addOptions(EVENT_CATEGORIES.map(({ key, label }) => ({ label, value: key, default: enabled.has(key) })));
  await interaction.editReply(message('Choose which events are posted in this channel:', [row(menu)]));
}

async function saveEvents(interaction) {
  await interaction.deferUpdate();
  const saved = await setTrackedEvents(interaction.guildId, interaction.channelId, interaction.values);
  const labels = EVENT_CATEGORIES.filter((c) => interaction.values.includes(c.key)).map((c) => c.label);
  await interaction.editReply(message(
    saved ? `✅ This channel now receives: ${labels.join(', ')}.` : '❌ This channel is not tracking anything.',
  ));
}

async function stopTracking(interaction) {
  await interaction.deferUpdate();
  await deleteTrackedChannel(interaction.guildId, interaction.channelId);
  await interaction.editReply(message('✅ Stopped tracking GitHub activity in this channel.'));
}

const COMPONENTS = {
  standard_mode: chooseStandard,
  confirm_std_override: confirmStandard,
  cancel_std_override: cancelStandard,
  org_mode: askOrgName,
  org_modal: submitOrgName,
  setchannel_events: showEvents,
  setchannel_events_select: saveEvents,
  setchannel_stop: stopTracking,
};

export function isSetchannelComponent(customId) {
  return Object.hasOwn(COMPONENTS, customId ?? '');
}

export async function handleSetchannelComponent(interaction) {
  if (await refuseNonAdmin(interaction)) return;
  await COMPONENTS[interaction.customId](interaction);
}
