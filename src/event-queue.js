import { groupItemsByRepo, buildEmbeds } from "./event-format.js";

// Long enough to group a push with the PR and CI events it triggers.
const DEFAULT_WINDOW_MS = 15_000;
const MAX_EMBEDS_PER_MESSAGE = 10;
// Discord rejects a message whose embeds total more than 6000 characters.
const MAX_EMBED_CHARS_PER_MESSAGE = 6000;
// Discord allows 100 users in allowedMentions and 2000 characters of content.
const MAX_MENTIONS = 80;

function embedLength(embed) {
  const { title, description, author, footer } = embed.data;
  return [title, description, author?.name, footer?.text].reduce((n, text) => n + (text?.length ?? 0), 0);
}

function chunkEmbeds(embeds) {
  const chunks = [];
  let chars = 0;
  for (const embed of embeds) {
    const length = embedLength(embed);
    const current = chunks.at(-1);
    if (!current || current.length >= MAX_EMBEDS_PER_MESSAGE || chars + length > MAX_EMBED_CHARS_PER_MESSAGE) {
      chunks.push([embed]);
      chars = length;
    } else {
      current.push(embed);
      chars += length;
    }
  }
  return chunks;
}

// Discord user ids are numeric snowflakes, so a mention looks like <@123>.
function parseMentionUserId(mention) {
  if (typeof mention !== "string") return null;
  const match = /^<@(\d+)>$/.exec(mention.trim());
  return match ? match[1] : null;
}

// Per-channel debounce queue.
//
// add(channelId, item, mention?) buffers items; a channel's first item
// starts a window (default 15 s). When the window elapses, that channel
// is flushed. flush and flushAll deliver the pending items immediately,
// regardless of the window.
//
// The mention is captured at add time: an explicit `mention` argument
// applies only to that queued item; items added without one fall back to
// the queue's default mention (createEventQueue({ mention }) or
// setMention). A flush mentions every distinct user among its entries, in
// the first message chunk only; every chunk of that flush carries
// allowedMentions for those users.
//
// Delivery groups the flushed items by repository (Task 2 outputs),
// builds embeds, and sends one message per chunk that fits Discord's
// embed count and size limits. `send(channelId, payload)` is called
// once per message chunk.
export function createEventQueue({ windowMs = DEFAULT_WINDOW_MS, send, mention } = {}) {
  if (typeof send !== "function") {
    throw new TypeError("createEventQueue requires a send function");
  }

  const channels = new Map();
  let defaultMention = typeof mention === "string" ? mention : null;

  function getState(channelId) {
    let state = channels.get(channelId);
    if (!state) {
      state = { items: [], timer: null };
      channels.set(channelId, state);
    }
    return state;
  }

  function armTimer(channelId, state) {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      // Catch and log delivery failures (for example a failing send)
      // instead of leaving an unhandled rejection.
      flushChannel(channelId).catch((error) => {
        console.error(`Failed to flush channel ${channelId}:`, error);
      });
    }, windowMs);
  }

  function add(channelId, item, mention) {
    const state = getState(channelId);
    // Capture the mention now, not at flush time: the queue is shared
    // per client, so a mutable default must not retroactively change
    // items queued earlier.
    const itemMention = mention !== undefined ? mention : defaultMention;
    state.items.push({
      item,
      mention: typeof itemMention === "string" && itemMention.trim() !== "" ? itemMention : null,
    });
    armTimer(channelId, state);
  }

  function drain(channelId) {
    const state = channels.get(channelId);
    if (!state) return [];
    const entries = state.items;
    state.items = [];
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    return entries;
  }

  async function deliver(channelId, entries) {
    if (entries.length === 0) return;

    // One flush timestamp is captured here and passed to every card's
    // embeds so all embeds in one flush share it.
    const flushTime = new Date();

    // Group by repository, then flatten the per-repo embeds in order.
    const items = entries.map((entry) => entry.item);
    const cards = groupItemsByRepo(items);
    const embeds = [];
    for (const card of cards.values()) {
      for (const embed of buildEmbeds(card, flushTime)) {
        embeds.push(embed);
      }
    }

    const mentions = [...new Set(entries.map((entry) => entry.mention).filter(Boolean))].slice(0, MAX_MENTIONS);
    const mentionUserIds = mentions.map(parseMentionUserId).filter(Boolean);

    for (const [index, chunk] of chunkEmbeds(embeds).entries()) {
      const payload = { embeds: chunk };
      if (mentions.length > 0 && index === 0) payload.content = mentions.join(" ");
      if (mentionUserIds.length > 0) payload.allowedMentions = { users: mentionUserIds };
      await send(channelId, payload);
    }
  }

  async function flushChannel(channelId) {
    const entries = drain(channelId);
    if (entries.length > 0) {
      await deliver(channelId, entries);
    }
    // Prune the channel state once the flush has delivered and nothing
    // is queued or pending for the channel anymore.
    const current = channels.get(channelId);
    if (current && current.items.length === 0 && !current.timer) {
      channels.delete(channelId);
    }
  }

  function flush(channelId) {
    if (channelId) return flushChannel(channelId);
    return flushAll();
  }

  function flushAll() {
    return Promise.all([...channels.keys()].map((channelId) => flushChannel(channelId)));
  }

  function pending(channelId) {
    if (channelId) {
      const state = channels.get(channelId);
      return state ? state.items.map((entry) => entry.item) : [];
    }
    const result = [];
    for (const state of channels.values()) {
      result.push(...state.items.map((entry) => entry.item));
    }
    return result;
  }

  // Set the default mention used for items added without an explicit
  // mention. The default is captured per item at add time, so a later
  // setMention does not affect items already queued.
  function setMention(next) {
    if (typeof next !== "string" || next.trim() === "") {
      defaultMention = null;
      return;
    }
    defaultMention = next;
  }

  return { add, flush, flushAll, pending, setMention };
}
