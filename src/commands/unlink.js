import { EmbedBuilder, MessageFlags } from 'discord.js';
import { getUser, deleteUser } from '../database.js';

export async function unlinkCommand(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const user = await getUser(interaction.user.id);
  if (!user) {
    return interaction.editReply({ content: '❌ You don\'t have a GitHub account linked.' });
  }

  await deleteUser(interaction.user.id);

  const embed = new EmbedBuilder()
    .setColor(0x28a745)
    .setTitle('✅ GitHub Account Unlinked')
    .setDescription(`Your GitHub account (**@${user.githubLogin}**) has been unlinked from Takoyaki.`)
    .setTimestamp();

  await interaction.editReply({ embeds: [embed] });
}