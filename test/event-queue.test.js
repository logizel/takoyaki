import { test } from "node:test";
import assert from "node:assert/strict";

import { createEventQueue } from "../src/event-queue.js";

// Small windows keep the burst/window tests fast.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeItem(repoKey, line, options = {}) {
  return {
    repoKey,
    repoDisplay: repoKey,
    isPrivate: Boolean(options.isPrivate),
    lines: [line],
    color: options.color || "#2da44e",
  };
}

function createRecordingQueue({ windowMs = 2500, mention } = {}) {
  const calls = [];
  const queue = createEventQueue({
    windowMs,
    mention,
    send: async (channelId, payload) => {
      calls.push({ channelId, payload: { ...payload } });
    },
  });
  return { queue, calls };
}

// Two items in the same repo collapse into one embed (one RepoCard, two rows).
test("two items added to the same channel within the window produce one flush and both items are delivered", async () => {
  const { queue, calls } = createRecordingQueue({ windowMs: 20 });
  queue.add("c1", makeItem("a/repo", "row a1"));
  queue.add("c1", makeItem("a/repo", "row a2"));
  await sleep(60);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channelId, "c1");
  // Both items share a repoKey, so they form one RepoCard -> one embed.
  assert.equal(calls[0].payload.embeds.length, 1);
  const description = calls[0].payload.embeds[0].toJSON().description;
  assert.ok(description.includes("row a1"));
  assert.ok(description.includes("row a2"));
  assert.deepEqual(queue.pending("c1"), []);
});

// An item added after the window starts a new burst.
test("an item added after the window produces a separate flush", async () => {
  const { queue, calls } = createRecordingQueue({ windowMs: 20 });
  queue.add("c1", makeItem("a/repo", "row a1"));
  await sleep(60);
  queue.add("c1", makeItem("a/repo", "row a2"));
  await sleep(60);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].channelId, "c1");
  assert.equal(calls[1].channelId, "c1");
  assert.equal(calls[0].payload.embeds[0].toJSON().description, "row a1");
  assert.equal(calls[1].payload.embeds[0].toJSON().description, "row a2");
});

test("flush(channelId) forces delivery of pending items for that channel only", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a1"));
  queue.add("c2", makeItem("b/repo", "row b1"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channelId, "c1");
  assert.equal(queue.pending("c2").length, 1);
  assert.equal(queue.pending("c1").length, 0);
});

test("flushAll() delivers all channels", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a1"));
  queue.add("c2", makeItem("b/repo", "row b1"));
  await queue.flushAll();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.channelId), ["c1", "c2"]);
});

test("items are grouped by repo before sending", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a1"));
  queue.add("c1", makeItem("b/repo", "row b1"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  // One message per repo: two embeds, in first-appearance order.
  assert.equal(calls[0].payload.embeds.length, 2);
  assert.equal(calls[0].payload.embeds[0].toJSON().author.name, "a/repo");
  assert.equal(calls[0].payload.embeds[1].toJSON().author.name, "b/repo");
});

test("more than 10 embeds are split into chunks of max 10", async () => {
  const { queue, calls } = createRecordingQueue();
  for (let i = 0; i < 12; i++) {
    queue.add("c1", makeItem(`r/${i}`, `row ${i}`));
  }
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.embeds.length, 10);
  assert.equal(calls[1].payload.embeds.length, 2);
});

test("the first chunk of each channel carries the mention and allowedMentions", async () => {
  const { queue, calls } = createRecordingQueue({ mention: "<@42>" });
  queue.add("c1", makeItem("a/repo", "row a1"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.content, "<@42>");
  assert.deepEqual(calls[0].payload.allowedMentions, { users: ["42"] });
});

test("only the first chunk per channel carries the mention", async () => {
  const { queue, calls } = createRecordingQueue({ mention: "<@42>" });
  for (let i = 0; i < 11; i++) {
    queue.add("c1", makeItem(`r/${i}`, `row ${i}`));
  }
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.content, "<@42>");
  assert.equal(calls[1].payload.content, undefined);
  for (const call of calls) {
    assert.deepEqual(call.payload.allowedMentions, { users: ["42"] });
  }
});

test("pending() returns queued items and clears after flush", async () => {
  const { queue } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a1"));
  queue.add("c1", makeItem("b/repo", "row b2"));
  assert.equal(queue.pending("c1").length, 2);
  assert.equal(queue.pending().length, 2);
  await queue.flush("c1");
  assert.equal(queue.pending("c1").length, 0);
  assert.equal(queue.pending().length, 0);
});

// --- setMention (queue mention can be set after creation) ---

test("setMention tags the first chunk per channel with the mention and allowedMentions", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.setMention("<@42>");
  queue.add("c1", makeItem("a/repo", "row a1"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.content, "<@42>");
  assert.deepEqual(calls[0].payload.allowedMentions, { users: ["42"] });
});

test("setMention applies the mention only to the first chunk per channel", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.setMention("<@42>");
  for (let i = 0; i < 11; i++) {
    queue.add("c1", makeItem(`r/${i}`, `row ${i}`));
  }
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.content, "<@42>");
  assert.equal(calls[1].payload.content, undefined);
  for (const call of calls) {
    assert.deepEqual(call.payload.allowedMentions, { users: ["42"] });
  }
});

// --- webhook-handler: queue singleton per client, eager channel resolution, fallback rule ---

let webhookHandlerModule = null;
async function loadWebhookHandler() {
  if (!webhookHandlerModule) {
    webhookHandlerModule = await import("../src/webhook-handler.js");
  }
  return webhookHandlerModule;
}

function makeFakeClient() {
  const channels = new Map();
  return {
    channels: {
      cache: channels,
      fetch: async (channelId) => {
        if (!channels.has(channelId)) throw new Error(`Unknown Channel ${channelId}`);
        return channels.get(channelId);
      },
    },
  };
}

function makeFakeChannel() {
  const sends = [];
  return {
    isTextBased: () => true,
    send: async (payload) => {
      sends.push(payload);
    },
    sends,
  };
}

test("getChannelQueue returns the same queue instance for the same client", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const q1 = wh.getChannelQueue(client, { windowMs: 2500 });
  const q2 = wh.getChannelQueue(client, { windowMs: 2500 });
  assert.equal(q1, q2);
});

test("getChannelQueue returns a different queue for a different client", async () => {
  const wh = await loadWebhookHandler();
  const q1 = wh.getChannelQueue(makeFakeClient(), { windowMs: 2500 });
  const q2 = wh.getChannelQueue(makeFakeClient(), { windowMs: 2500 });
  assert.notEqual(q1, q2);
});

test("items added via two getChannelQueue calls for the same client coalesce into one flush", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const channel = makeFakeChannel();
  client.channels.cache.set("c1", channel);
  const q1 = wh.getChannelQueue(client, { windowMs: 20 });
  const q2 = wh.getChannelQueue(client, { windowMs: 20 });
  assert.equal(q1, q2);
  q1.add("c1", makeItem("a/repo", "row a1"));
  q2.add("c1", makeItem("a/repo", "row a2"));
  await sleep(60);
  assert.equal(channel.sends.length, 1);
  assert.equal(channel.sends[0].embeds.length, 1);
  const description = channel.sends[0].embeds[0].toJSON().description;
  assert.ok(description.includes("row a1"));
  assert.ok(description.includes("row a2"));
});

test("selectTargetChannelIds skips missing channels and keeps resolved ones", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const channel = makeFakeChannel();
  client.channels.cache.set("c1", channel);
  const target = await wh.selectTargetChannelIds(client, ["c1", "missing"], "Standard channel");
  assert.deepEqual(target, ["c1"]);
});

test("selectTargetChannelIds uses the fallback only when no relevant standard channel resolved", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const channel = makeFakeChannel();
  client.channels.cache.set("f1", channel);
  process.env.DISCORD_CHANNEL_ID = "f1";
  const target = await wh.selectTargetChannelIds(client, ["missing"], "Standard channel");
  assert.deepEqual(target, ["f1"]);
});

test("selectTargetChannelIds returns no target when nothing resolves and no fallback is configured", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  delete process.env.DISCORD_CHANNEL_ID;
  const target = await wh.selectTargetChannelIds(client, ["missing"], "Standard channel");
  assert.deepEqual(target, []);
});

test("the shared queue does not add a mention unless setMention is called", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const channel = makeFakeChannel();
  client.channels.cache.set("c1", channel);
  const queue = wh.getChannelQueue(client, { windowMs: 2500 });
  queue.add("c1", makeItem("a/repo", "row a1"));
  await queue.flush("c1");
  assert.equal(channel.sends.length, 1);
  assert.equal(channel.sends[0].content, undefined);
  assert.equal("allowedMentions" in channel.sends[0], false);
});

test("setMention on the shared queue tags the first chunk per channel with the mention", async () => {
  const wh = await loadWebhookHandler();
  const client = makeFakeClient();
  const channel = makeFakeChannel();
  client.channels.cache.set("c1", channel);
  const queue = wh.getChannelQueue(client, { windowMs: 2500 });
  queue.setMention("<@42>");
  queue.add("c1", makeItem("a/repo", "row a1"));
  await queue.flush("c1");
  assert.equal(channel.sends.length, 1);
  assert.equal(channel.sends[0].content, "<@42>");
  assert.deepEqual(channel.sends[0].allowedMentions, { users: ["42"] });
});

// --- per-item mention capture (fix round 2) ---

test("a standard item added with a mention followed by an org item without a mention: the org flush has no mention, the standard flush keeps the mention", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a"), "<@111>");
  queue.add("c2", makeItem("b/repo", "row b"));
  await queue.flushAll();
  assert.equal(calls.length, 2);
  const orgCall = calls.find((c) => c.channelId === "c2");
  assert.equal(orgCall.payload.content, undefined);
  assert.equal("allowedMentions" in orgCall.payload, false);
  const stdCall = calls.find((c) => c.channelId === "c1");
  assert.equal(stdCall.payload.content, "<@111>");
  assert.deepEqual(stdCall.payload.allowedMentions, { users: ["111"] });
});

test("every distinct user in a flush is mentioned once; a later setMention cannot retroactively change it", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a"), "<@1>");
  queue.add("c1", makeItem("b/repo", "row b"), "<@2>");
  queue.add("c1", makeItem("b/repo", "row c"), "<@1>");
  queue.setMention("<@3>");
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.content, "<@1> <@2>");
  assert.deepEqual(calls[0].payload.allowedMentions, { users: ["1", "2"] });
});

test("a second burst on the same channel with a mention mentions again", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a"), "<@1>");
  await queue.flush("c1");
  queue.add("c1", makeItem("b/repo", "row b"), "<@2>");
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.content, "<@1>");
  assert.deepEqual(calls[0].payload.allowedMentions, { users: ["1"] });
  assert.equal(calls[1].payload.content, "<@2>");
  assert.deepEqual(calls[1].payload.allowedMentions, { users: ["2"] });
});

test("with per-item mentions, the mention applies to the first chunk only and allowedMentions stays on every chunk of the flush", async () => {
  const { queue, calls } = createRecordingQueue();
  for (let i = 0; i < 11; i++) queue.add("c1", makeItem(`r/${i}`, `row ${i}`), "<@7>");
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.content, "<@7>");
  assert.equal(calls[1].payload.content, undefined);
  for (const call of calls) {
    assert.deepEqual(call.payload.allowedMentions, { users: ["7"] });
  }
});

test("setMention is a default for items added without an explicit mention; a later burst with an explicit mention uses that mention", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.setMention("<@5>");
  queue.add("c1", makeItem("a/repo", "row a"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.content, "<@5>");
  queue.add("c1", makeItem("b/repo", "row b"), "<@9>");
  await queue.flush("c1");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.content, "<@9>");
  assert.deepEqual(calls[1].payload.allowedMentions, { users: ["9"] });
});

// ---------------------------------------------------------------------------
// Final-review fix wave tests
// ---------------------------------------------------------------------------

test("all embeds in one flush share the same timestamp", async () => {
  const { queue, calls } = createRecordingQueue();
  queue.add("c1", makeItem("a/repo", "row a"));
  queue.add("c1", makeItem("b/repo", "row b"));
  await queue.flush("c1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.embeds.length, 2);
  const timestamps = calls[0].payload.embeds.map((e) => e.toJSON().timestamp);
  assert.equal(timestamps[0], timestamps[1]);
});

test("a send failure during a window flush is caught and logged", async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    const queue = createEventQueue({
      windowMs: 20,
      send: async () => {
        throw new Error("boom");
      },
    });
    queue.add("c1", makeItem("a/repo", "row a"));
    await sleep(60);
    assert.ok(errors.length > 0);
  } finally {
    console.error = originalError;
  }
});

test("channel state is not pruned when an item is added during delivery", async () => {
  let added = false;
  const queue = createEventQueue({
    send: async (channelId, payload) => {
      if (!added) {
        added = true;
        // A webhook arrives while the flush is delivering.
        queue.add(channelId, makeItem(`${channelId}/during`, "row during"));
      }
    },
  });
  queue.add("c1", makeItem("c1/a", "row a"));
  await queue.flush("c1");
  assert.equal(queue.pending("c1").length, 1);
  assert.equal(queue.pending("c1")[0].lines[0], "row during");
});

test("messages stay within Discord's 6000-character embed total and lose no rows", async () => {
  const { queue, calls } = createRecordingQueue();
  for (let i = 0; i < 12; i++) queue.add("c1", makeItem(`org/repo${i}`, `${i}:`.padEnd(900, "x")));
  await queue.flush("c1");
  const size = (e) => { const d = e.toJSON(); return (d.description ?? "").length + (d.author?.name ?? "").length + (d.footer?.text ?? "").length; };
  for (const call of calls) assert.ok(call.payload.embeds.reduce((n, e) => n + size(e), 0) <= 6000);
  assert.equal(calls.reduce((n, c) => n + c.payload.embeds.length, 0), 12);
});
