import { test } from "node:test";
import assert from "node:assert/strict";
import { MessageFlags } from "discord.js";
import { db, resetDb } from "./helpers/fake-db.js";
import { stubGitHub } from "./helpers/fake-github.js";
import { fakeInteraction, names, lastPayload, customIds } from "./helpers/fake-discord.js";
import { setchannelCommand, handleSetchannelComponent, isSetchannelComponent } from "../src/commands/setchannel.js";

const click = (customId, over = {}) => fakeInteraction({ kind: "button", admin: true, customId, ...over });
const modal = (orgName, over = {}) => fakeInteraction({ kind: "modal", admin: true, customId: "org_modal", fields: { getTextInputValue: () => orgName }, ...over });
const orgRow = { guild_id: "g1", channel_id: "c1", mode: "org", org_name: "acme", verified_by: "5" };
const ALL_IDS = ["standard_mode", "org_mode", "confirm_std_override", "cancel_std_override", "org_modal", "setchannel_events", "setchannel_events_select", "setchannel_stop"];

test("the panel is private, and offers filters and stop only once a channel is tracked", async () => {
  resetDb();
  const fresh = fakeInteraction({ admin: true });
  await setchannelCommand(fresh);
  assert.deepEqual(fresh.log[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
  assert.deepEqual(customIds(lastPayload(fresh)), ["standard_mode", "org_mode"]);
  resetDb({ tracked: [orgRow] });
  const tracked = fakeInteraction({ admin: true });
  await setchannelCommand(tracked);
  assert.deepEqual(customIds(lastPayload(tracked)), ["standard_mode", "org_mode", "setchannel_events", "setchannel_stop"]);
});

test("non-admins cannot use the command or any of its buttons, menus or forms", async () => {
  resetDb({ tracked: [orgRow] });
  const before = structuredClone(db.tracked);
  for (const customId of ALL_IDS) {
    assert.ok(isSetchannelComponent(customId), customId);
    const ix = fakeInteraction({ customId, kind: "button", values: ["push"], fields: { getTextInputValue: () => "evil" } });
    await handleSetchannelComponent(ix);
    assert.deepEqual(names(ix), ["reply"], customId);
    assert.match(lastPayload(ix).content, /Administrator/);
  }
  const command = fakeInteraction();
  await setchannelCommand(command);
  assert.match(lastPayload(command).content, /Administrator/);
  assert.deepEqual(db.tracked, before);
});

test("the command outside a server is refused instead of crashing", async () => {
  const ix = fakeInteraction({ memberPermissions: null, guildId: null });
  await setchannelCommand(ix);
  assert.match(lastPayload(ix).content, /server/);
});

test("org mode without a linked GitHub account explains how to link and saves nothing", async () => {
  resetDb();
  const ix = modal("acme");
  await handleSetchannelComponent(ix);
  assert.equal(names(ix)[0], "deferUpdate");
  assert.match(lastPayload(ix).content, /\/github link/);
  assert.deepEqual(db.tracked, []);
});

test("org mode is refused for an org the admin does not own", async (t) => {
  resetDb({ users: [{ discord_id: "900", github_login: "mallory" }] });
  const gh = stubGitHub([["GET /user/installations", [200, { installations: [] }]]]); t.after(gh.restore);
  await handleSetchannelComponent(modal("victim"));
  assert.deepEqual(db.tracked, []);
});

test("org mode is saved as verified for an owner", async (t) => {
  resetDb({ users: [{ discord_id: "900", github_login: "mallory" }] });
  const gh = stubGitHub([
    ["GET /user/installations", [200, { installations: [{ id: 1, account: { login: "Acme", type: "Organization" } }] }]],
    ["GET /user/memberships/orgs/", [200, { state: "active", role: "admin" }]],
  ]); t.after(gh.restore);
  const ix = modal("acme");
  await handleSetchannelComponent(ix);
  assert.equal(db.tracked[0].org_name, "Acme");
  assert.equal(db.tracked[0].verified_by, "900");
  assert.match(lastPayload(ix).content, /✅/);
});

test("an invalid org name is refused without calling GitHub", async () => {
  resetDb({ users: [{ discord_id: "900", github_login: "mallory" }] });
  const ix = modal("../evil");
  await handleSetchannelComponent(ix);
  assert.match(lastPayload(ix).content, /valid GitHub/);
});

test("standard mode asks before replacing a different channel, but not the same one", async () => {
  resetDb({ tracked: [{ guild_id: "g1", channel_id: "other", mode: "standard" }] });
  const ask = click("standard_mode");
  await handleSetchannelComponent(ask);
  assert.deepEqual(customIds(lastPayload(ask)), ["confirm_std_override", "cancel_std_override"]);
  await handleSetchannelComponent(click("confirm_std_override"));
  assert.deepEqual(db.tracked.map((r) => r.channel_id), ["c1"]);
  const same = click("standard_mode");
  await handleSetchannelComponent(same);
  assert.deepEqual(customIds(lastPayload(same)), []);
});

test("an event selection is saved and shown as selected next time", async () => {
  resetDb({ tracked: [orgRow] });
  await handleSetchannelComponent(click("setchannel_events_select", { kind: "select", values: ["push", "ci_other"] }));
  assert.deepEqual(JSON.parse(db.tracked[0].events), ["push", "ci_other"]);
  const ix = click("setchannel_events");
  await handleSetchannelComponent(ix);
  const menu = lastPayload(ix).components[0].toJSON().components[0];
  assert.deepEqual(menu.options.filter((o) => o.default).map((o) => o.value), ["push", "ci_other"]);
});

test("stop tracking removes only this channel", async () => {
  resetDb({ tracked: [orgRow, { ...orgRow, channel_id: "c2" }] });
  await handleSetchannelComponent(click("setchannel_stop"));
  assert.deepEqual(db.tracked.map((r) => r.channel_id), ["c2"]);
});
