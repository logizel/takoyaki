import { test } from "node:test";
import assert from "node:assert/strict";

import { getChannelQueue, maskedRepoKey } from "../src/webhook-handler.js";
import { statusTracker } from "../src/status-tracker.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeItem() {
  return {
    repoKey: "octocat/hello",
    repoDisplay: "octocat/hello",
    isPrivate: false,
    lines: ["pushed 1 commit"],
    color: "#2da44e",
  };
}

function fakeClient(channel) {
  return {
    channels: {
      cache: new Map([["c1", channel]]),
      fetch: async () => channel,
    },
  };
}

test("a Discord send failure is recorded in the tracker send log", async () => {
  statusTracker.reset();
  const channel = {
    isTextBased: () => true,
    send: async () => {
      throw new Error("Missing Access");
    },
  };
  const queue = getChannelQueue(fakeClient(channel), { windowMs: 20 });
  queue.add("c1", makeItem());
  await sleep(80);

  const sends = statusTracker.getState().discordSends;
  assert.equal(sends.length, 1);
  assert.equal(sends[0].ok, false);
  assert.equal(sends[0].channelId, "c1");
  assert.match(sends[0].errorMessage, /Missing Access/);
  assert.equal(statusTracker.getState().counters.discordSends.failed, 1);
});

test("a successful Discord send is recorded as ok", async () => {
  statusTracker.reset();
  const sent = [];
  const channel = {
    isTextBased: () => true,
    send: async (payload) => {
      sent.push(payload);
    },
  };
  const queue = getChannelQueue(fakeClient(channel), { windowMs: 20 });
  queue.add("c1", makeItem());
  await sleep(80);

  assert.equal(sent.length, 1);
  const sends = statusTracker.getState().discordSends;
  assert.equal(sends.length, 1);
  assert.equal(sends[0].ok, true);
  assert.equal(statusTracker.getState().counters.discordSends.ok, 1);
});

test("a missing channel at flush time is recorded as a failed send", async () => {
  statusTracker.reset();
  const client = {
    channels: {
      cache: new Map(),
      fetch: async () => {
        throw new Error("Unknown Channel");
      },
    },
  };
  const queue = getChannelQueue(client, { windowMs: 20 });
  queue.add("c404", makeItem());
  await sleep(80);

  const sends = statusTracker.getState().discordSends;
  assert.equal(sends.length, 1);
  assert.equal(sends[0].ok, false);
  assert.match(sends[0].errorMessage, /not found or not text-based/);
});

test("maskedRepoKey never exposes a private repo (incl. workflow_run)", () => {
  assert.equal(
    maskedRepoKey({
      workflow_run: {
        repository: { id: 99, private: true, name: "secret", owner: { login: "me" } },
      },
    }),
    "private-99",
  );
  assert.equal(
    maskedRepoKey({
      repository: { private: true, name: "secret", owner: { login: "me" } },
    }),
    "private",
  );
  assert.equal(
    maskedRepoKey({
      repository: {
        private: false,
        full_name: "octocat/hello",
        name: "hello",
        owner: { login: "octocat" },
      },
    }),
    "octocat/hello",
  );
  assert.equal(maskedRepoKey({}), "unknown");
});
