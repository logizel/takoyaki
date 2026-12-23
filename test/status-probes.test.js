import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  OFFICIAL_STATUS_FEEDS,
  parseOfficialSummary,
  checkEnvPresence,
  createStatusProbes,
} from "../src/status-probes.js";
import { checkGitHubAppConfig } from "../src/github.js";

const NOW = 1760000000000;

const ALL_ENV = {
  DISCORD_BOT_TOKEN: "x",
  GITHUB_WEBHOOK_SECRET: "x",
  DATABASE_URL: "x",
  DISCORD_CHANNEL_ID: "x",
  GITHUB_CLIENT_ID: "x",
  GITHUB_CLIENT_SECRET: "x",
  BASE_URL: "x",
  GITHUB_APP_NAME: "x",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: "x",
  STATUS_TOKEN: "x",
};

test("parseOfficialSummary extracts indicator, components, incidents", () => {
  const json = {
    status: { indicator: "major", description: "Partial System Outage" },
    components: [
      { name: "Webhooks", status: "major_outage" },
      { name: "Issues", status: "operational" },
      { name: "API Requests", status: "operational" },
    ],
    incidents: [{ name: "Elevated webhook errors" }, { name: "" }],
  };
  const parsed = parseOfficialSummary("github", json, NOW);
  assert.equal(parsed.indicator, "major");
  assert.equal(parsed.description, "Partial System Outage");
  assert.deepEqual(parsed.components, [
    { name: "Webhooks", status: "major_outage" },
    { name: "API Requests", status: "operational" },
  ]);
  assert.deepEqual(parsed.incidents, ["Elevated webhook errors"]);
  assert.equal(parsed.pageUrl, "https://www.githubstatus.com");
  assert.equal(parsed.fetchedAtMs, NOW);
});

test("parseOfficialSummary tolerates malformed payloads as unknown", () => {
  for (const bad of [{}, null, undefined, { status: {} }]) {
    const parsed = parseOfficialSummary("discord", bad, NOW);
    assert.equal(parsed.indicator, "unknown");
    assert.deepEqual(parsed.components, []);
    assert.deepEqual(parsed.incidents, []);
  }
});

test("checkEnvPresence reports exactly the specified names and criticality", () => {
  const presence = checkEnvPresence({ DISCORD_BOT_TOKEN: "x", DATABASE_URL: "" });
  assert.deepEqual(
    presence.map((p) => p.name),
    [
      "DISCORD_BOT_TOKEN",
      "GITHUB_WEBHOOK_SECRET",
      "DATABASE_URL",
      "DISCORD_CHANNEL_ID",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "BASE_URL",
      "GITHUB_APP_NAME",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY",
      "STATUS_TOKEN",
    ],
  );
  const byName = Object.fromEntries(presence.map((p) => [p.name, p]));
  assert.equal(byName.DISCORD_BOT_TOKEN.present, true);
  assert.equal(byName.DISCORD_BOT_TOKEN.critical, true);
  assert.equal(byName.DATABASE_URL.present, false); // empty string counts missing
  assert.equal(byName.DATABASE_URL.critical, true);
  assert.equal(byName.STATUS_TOKEN.critical, false);
});

function makeProbes(overrides = {}) {
  return createStatusProbes({
    fetchImpl: async () => ({ ok: true, status: 200 }),
    now: () => NOW,
    timeoutMs: 3000,
    pingDatabase: async () => ({ latencyMs: 7 }),
    getDiscordClient: () => ({
      isReady: () => true,
      ws: { ping: 42 },
    }),
    env: { ...ALL_ENV },
    checkGitHubAppConfig: () => ({ configured: true, keyValid: true, reason: "ok" }),
    isListening: () => true,
    ...overrides,
  });
}

test("runProbes reports all healthy services", async () => {
  const services = await makeProbes().runProbes();
  assert.equal(services.bot.status, "up");
  assert.equal(services.express.status, "up");
  assert.equal(services.database.status, "up");
  assert.equal(services.database.latencyMs, 7);
  assert.equal(services.discord.status, "up");
  assert.equal(services.discord.latencyMs, 42);
  assert.equal(services.github_api.status, "up");
  assert.equal(services.github_app.status, "up");
  assert.equal(services.config.status, "up");
  assert.equal(services.database.checkedAt, NOW);
});

test("runProbes: database rejection is down, never throws", async () => {
  const probes = makeProbes({
    pingDatabase: async () => {
      throw new Error("connection timeout");
    },
  });
  const services = await probes.runProbes();
  assert.equal(services.database.status, "down");
  assert.match(services.database.reason, /connection timeout/);
});

test("runProbes: a never-resolving database ping times out as down (final-review fix)", async () => {
  const probes = makeProbes({
    timeoutMs: 50,
    pingDatabase: () => new Promise(() => {}),
  });
  const raced = await Promise.race([
    probes.runProbes().then((s) => ({ done: true, services: s })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false }), 1500)),
  ]);
  assert.equal(raced.done, true);
  assert.equal(raced.services.database.status, "down");
  assert.match(raced.services.database.reason, /timed out/);
});

test("runProbes: discord not ready or absent is down with reason", async () => {
  const notReady = await makeProbes({
    getDiscordClient: () => ({ isReady: () => false, ws: { ping: -1 } }),
  }).runProbes();
  assert.equal(notReady.discord.status, "down");
  assert.match(notReady.discord.reason, /not ready/);

  const absent = await makeProbes({ getDiscordClient: () => null }).runProbes();
  assert.equal(absent.discord.status, "down");
});

test("runProbes: any GitHub HTTP response proves reachability, a throw is down", async () => {
  const unauthorized = await makeProbes({
    fetchImpl: async () => ({ ok: false, status: 401 }),
  }).runProbes();
  assert.equal(unauthorized.github_api.status, "up");

  const timedOut = await makeProbes({
    fetchImpl: async () => {
      throw new Error("TimeoutError");
    },
  }).runProbes();
  assert.equal(timedOut.github_api.status, "down");
});

test("runProbes: github_app maps config check outcomes", async () => {
  const unconfigured = await makeProbes({
    checkGitHubAppConfig: () => ({
      configured: false,
      keyValid: null,
      reason: "GITHUB_APP_ID is not set.",
    }),
  }).runProbes();
  assert.equal(unconfigured.github_app.status, "down");

  const invalidKey = await makeProbes({
    checkGitHubAppConfig: () => ({
      configured: true,
      keyValid: false,
      reason: "not a valid PEM",
    }),
  }).runProbes();
  assert.equal(invalidKey.github_app.status, "down");
  assert.match(invalidKey.github_app.reason, /PEM/);
});

test("runProbes: config is down on missing critical, degraded on missing optional", async () => {
  const envNoDb = { ...ALL_ENV };
  delete envNoDb.DATABASE_URL;
  const down = await makeProbes({ env: envNoDb }).runProbes();
  assert.equal(down.config.status, "down");

  const envNoBaseUrl = { ...ALL_ENV };
  delete envNoBaseUrl.BASE_URL;
  const degraded = await makeProbes({ env: envNoBaseUrl }).runProbes();
  assert.equal(degraded.config.status, "degraded");
});

test("fetchOfficialStatuses parses feeds and degrades failures to unknown", async () => {
  const sample = {
    status: { indicator: "none", description: "All Systems Operational" },
    components: [{ name: "API", status: "operational" }],
    incidents: [],
  };
  const probes = makeProbes({
    fetchImpl: async (url) => {
      if (String(url).includes("supabase")) throw new Error("network down");
      return { ok: true, status: 200, json: async () => sample };
    },
  });
  const official = await probes.fetchOfficialStatuses();
  assert.equal(official.github.indicator, "none");
  assert.equal(official.discord.indicator, "none");
  assert.equal(official.supabase.indicator, "unknown");
  assert.deepEqual(Object.keys(unusedFeeds()).sort(), ["discord", "github", "supabase"]);
});

function unusedFeeds() {
  return OFFICIAL_STATUS_FEEDS;
}

test("checkGitHubAppConfig distinguishes unset, invalid key, and valid key", () => {
  const saved = {
    id: process.env.GITHUB_APP_ID,
    key: process.env.GITHUB_APP_PRIVATE_KEY,
  };
  try {
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    let result = checkGitHubAppConfig();
    assert.equal(result.configured, false);
    assert.equal(result.keyValid, null);

    process.env.GITHUB_APP_ID = "123456";
    process.env.GITHUB_APP_PRIVATE_KEY = "not-a-key";
    result = checkGitHubAppConfig();
    assert.equal(result.configured, true);
    assert.equal(result.keyValid, false);

    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    process.env.GITHUB_APP_PRIVATE_KEY = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    result = checkGitHubAppConfig();
    assert.equal(result.configured, true);
    assert.equal(result.keyValid, true);
  } finally {
    if (saved.id === undefined) delete process.env.GITHUB_APP_ID;
    else process.env.GITHUB_APP_ID = saved.id;
    if (saved.key === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
    else process.env.GITHUB_APP_PRIVATE_KEY = saved.key;
  }
});

test("runProbes: leaving STATUS_TOKEN unset is a supported setup, not a problem", async () => {
  const env = { ...ALL_ENV };
  delete env.STATUS_TOKEN;
  assert.equal((await makeProbes({ env }).runProbes()).config.status, "up");
});
