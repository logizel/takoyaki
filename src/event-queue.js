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
// add(channelId, item, mention?) buffers items; a channel's first item
// starts a window (default 2500 ms). When the window elapses, that channel
// is flushed. flush and flushAll deliver the pending items immediately,
// regardless of the window.
//
// The mention is captured at add time: an explicit `mention` argument
// applies only to that queued item; items added without one fall back to
// the queue's default mention (createEventQueue({ mention }) or
// setMention). A flush applies the mention of the first queued entry
// for that channel that has one, to the first message chunk only;
// every chunk of that flush carries allowedMentions for that mention's
// user.
//
// Delivery groups the flushed items by repository (Task 2 outputs),
// builds embeds, and sends one message per chunk of at most
// MAX_EMBEDS_PER_MESSAGE embeds. `send(channelId, payload)` is called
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

    // The mention of the first queued entry that has one applies to
    // this flush (first message chunk only).
    let mention = null;
    for (const entry of entries) {
      if (entry.mention != null) {
        mention = entry.mention;
        break;
      }
    }
    const mentionUserId = mention != null ? parseMentionUserId(mention) : null;

    for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
      const chunk = embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE);
      const payload = { embeds: chunk };
      if (mention != null && i === 0) {
        payload.content = mention;
      }
      if (mention != null && mentionUserId) {
        payload.allowedMentions = { users: [mentionUserId] };
      }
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
