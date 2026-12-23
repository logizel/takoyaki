// Minimal interaction double that records every response in order.
import { PermissionsBitField, PermissionFlagsBits } from "discord.js";

export function fakeInteraction(over = {}) {
  const log = [];
  const { admin = false, subcommand, targetUser = null, kind = "command", ...rest } = over;
  const respond = (name) => async (payload) => { log.push([name, payload]); ix.replied ||= name === "reply" || name === "update"; ix.deferred ||= name.startsWith("defer"); };
  const ix = {
    log,
    deferred: false,
    replied: false,
    guildId: "g1",
    channelId: "c1",
    user: { id: "900", username: "mallory" },
    member: { displayName: "Mallory" },
    token: "itoken",
    memberPermissions: new PermissionsBitField(admin ? PermissionFlagsBits.Administrator : 0n),
    guild: { members: { fetch: async (id) => (id ? { id } : []) } },
    options: { getSubcommand: () => subcommand ?? null, getUser: () => targetUser },
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "select",
    isUserSelectMenu: () => kind === "userselect",
    isModalSubmit: () => kind === "modal",
    isChatInputCommand: () => kind === "command",
    reply: respond("reply"), update: respond("update"), deferReply: respond("deferReply"),
    deferUpdate: respond("deferUpdate"), editReply: respond("editReply"), showModal: respond("showModal"),
    ...rest,
  };
  return ix;
}

export const names = (ix) => ix.log.map(([name]) => name);
export const lastPayload = (ix) => ix.log.at(-1)?.[1];
export const customIds = (payload) =>
  (payload?.components ?? []).flatMap((row) => row.toJSON().components.map((c) => c.custom_id)).filter(Boolean);
