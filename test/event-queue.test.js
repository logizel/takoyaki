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
