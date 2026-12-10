import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { getChannelQueue, maskedRepoKey, webhookHandler } from "../src/webhook-handler.js";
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

// --- webhookHandler early exits (final-review coverage) ---

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; this.headersSent = true; return this; },
  };
}

function signedReq(rawBody, { event = "push", secret = "testsecret", good = true } = {}) {
  const body = Buffer.from(rawBody, "utf-8");
  const sum = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return {
    headers: {
      "x-hub-signature-256": good ? `sha256=${sum}` : "sha256=deadbeef",
      "x-github-event": event,
      "x-github-delivery": "test-delivery",
    },
    body,
  };
}

async function runHandler(req) {
  const prevSecret = process.env.GITHUB_WEBHOOK_SECRET;
  const prevClient = global.discordClient;
  process.env.GITHUB_WEBHOOK_SECRET = "testsecret";
  statusTracker.reset();
  const res = fakeRes();
  try {
    await webhookHandler(req, res);
  } finally {
    if (prevSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = prevSecret;
    global.discordClient = prevClient;
  }
  return res;
}

test("missing signature is 401 and recorded", async () => {
  const res = await runHandler({ headers: {}, body: Buffer.from("{}", "utf-8") });
  assert.equal(res.statusCode, 401);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "missing_signature");
});

test("invalid signature is 401 and recorded", async () => {
  const res = await runHandler(signedReq(JSON.stringify({ sender: { login: "x" } }), { good: false }));
  assert.equal(res.statusCode, 401);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "invalid_signature");
});

test("star events are 200 ignored and recorded", async () => {
  const res = await runHandler(signedReq(JSON.stringify({ sender: { login: "x" } }), { event: "star" }));
  assert.equal(res.statusCode, 200);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "received_ignored_event");
});

test("invalid JSON is 400 and recorded", async () => {
  const res = await runHandler(signedReq("not-json"));
  assert.equal(res.statusCode, 400);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "invalid_json");
});

test("payload without sender is 200 no_sender and recorded", async () => {
  const res = await runHandler(signedReq(JSON.stringify({ foo: 1 })));
  assert.equal(res.statusCode, 200);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "no_sender");
});

test("missing Discord client is 503 discord_unavailable and recorded", async () => {
  global.discordClient = undefined;
  const res = await runHandler(signedReq(JSON.stringify({ sender: { login: "x" } })));
  assert.equal(res.statusCode, 503);
  assert.equal(statusTracker.getState().deliveries[0].outcome, "discord_unavailable");
});
