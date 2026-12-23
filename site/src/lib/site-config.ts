/** The bot itself serves its status, at `/status.json`. */
export const statusApiUrl =
  process.env.NEXT_PUBLIC_STATUS_API_URL ?? "https://takoyaki-rg8s.onrender.com";

export const discordInviteUrl =
  process.env.NEXT_PUBLIC_DISCORD_INVITE_URL ??
  "https://discord.com/oauth2/authorize?client_id=1524977981519564830&permissions=2147551232&integration_type=0&scope=bot+applications.commands";
