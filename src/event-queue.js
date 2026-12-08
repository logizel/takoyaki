import { groupItemsByRepo, buildEmbeds } from "./event-format.js";

const DEFAULT_WINDOW_MS = 2500;
const MAX_EMBEDS_PER_MESSAGE = 10;

// Discord user ids are numeric snowflakes, so a mention looks like <@123>.
function parseMentionUserId(mention) {
  if (typeof mention !== "string") return null;
  const match = /^<@(\d+)>$/.exec(mention.trim());
  return match ? match[1] : null;
}

// Per-channel debounce queue.
//
// add(channelId, item) buffers items; a channel's first item starts a window
// (default 2500 ms). When the window elapses, that channel is flushed. flush
// and flushAll deliver the pending items immediately, regardless of the
// window.
//
// Delivery groups the flushed items by repository (Task 2 outputs), builds
// embeds, and sends one message per chunk of at most MAX_EMBEDS_PER_MESSAGE
// embeds. `send(channelId, payload)` is called once per message chunk.
export function createEventQueue({ windowMs = DEFAULT_WINDOW_MS, send, mention } = {}) {
  if (typeof send !== "function") {
    throw new TypeError("createEventQueue requires a send function");
  }

  const channels = new Map();
  const mentionedChannels = new Set();
  let mentionState = typeof mention === "string" ? mention : null;
  let mentionUserId = parseMentionUserId(mentionState);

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
      void flushChannel(channelId);
    }, windowMs);
  }

  function add(channelId, item) {
    const state = getState(channelId);
    state.items.push(item);
    armTimer(channelId, state);
  }

  function drain(channelId) {
    const state = channels.get(channelId);
    if (!state) return [];
    const items = state.items;
    state.items = [];
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    return items;
  }

  async function deliver(channelId, items) {
    if (items.length === 0) return;

    // Group by repository, then flatten the per-repo embeds in order.
    const cards = groupItemsByRepo(items);
    const embeds = [];
    for (const card of cards.values()) {
      for (const embed of buildEmbeds(card)) {
        embeds.push(embed);
      }
    }

    for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
      const chunk = embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE);
      const payload = { embeds: chunk };
      if (mentionState && !payload.content && !mentionedChannels.has(channelId)) {
        payload.content = mentionState;
        mentionedChannels.add(channelId);
      }
      if (mentionState && mentionUserId) {
        payload.allowedMentions = { users: [mentionUserId] };
      }
      await send(channelId, payload);
    }
  }

  async function flushChannel(channelId) {
    const items = drain(channelId);
    if (items.length > 0) {
      await deliver(channelId, items);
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
      return state ? state.items.slice() : [];
    }
    const result = [];
    for (const state of channels.values()) {
      result.push(...state.items);
    }
    return result;
  }

  // Re-target the mention on a shared queue (e.g. standard mode sets the
  // mention of the current user before queueing items). The first chunk
  // sent for each channel carries the mention; every payload carries
  // allowedMentions limited to the mention's user.
  function setMention(next) {
    if (typeof next !== "string" || next.trim() === "") {
      mentionState = null;
      mentionUserId = null;
      return;
    }
    mentionState = next;
    mentionUserId = parseMentionUserId(next);
  }

  return { add, flush, flushAll, pending, setMention };
}
