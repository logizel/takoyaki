import { test } from "node:test";
import assert from "node:assert/strict";
import { createRedeliverySweeper } from "../src/webhook-redelivery.js";

const NOW = 1_800_000_000_000;
let nextId = 1;
const d = (guid, status_code, { event = "push", ageMin = 10 } = {}) =>
  ({ id: nextId++, guid, status_code, event, delivered_at: new Date(NOW - ageMin * 60_000).toISOString() });

async function sweep(deliveries, { isReady = () => true, redeliver } = {}) {
  const sent = [];
  const errors = [];
  const sweeper = createRedeliverySweeper({
    listDeliveries: async () => deliveries, isReady, now: () => NOW,
    redeliver: redeliver ?? (async (id) => { sent.push(id); }), log: { log() {}, error: (m) => errors.push(m) },
  });
  await sweeper.sweep();
  return { sent: sent.map((id) => deliveries.find((x) => x.id === id).guid), errors };
}

test("deliveries lost to downtime are redelivered, oldest first", async () => {
  const { sent } = await sweep([d("new", 502, { ageMin: 5 }), d("old", 503, { ageMin: 50 }), d("timeout", 0, { ageMin: 20 })]);
  assert.deepEqual(sent, ["old", "timeout", "new"]);
});

test("a delivery that later succeeded is left alone", async () => {
  assert.deepEqual((await sweep([d("a", 200, { ageMin: 5 }), d("a", 503)])).sent, []);
});

test("rejections that would fail again, and events Takoyaki ignores, are left alone", async () => {
  assert.deepEqual((await sweep([d("sig", 401), d("json", 400), d("big", 413), d("star", 503, { event: "star" })])).sent, []);
});

test("it gives up after three redeliveries", async () => {
  assert.deepEqual((await sweep([d("a", 503), d("a", 503), d("a", 503)])).sent, ["a"]);
  assert.deepEqual((await sweep([d("a", 503), d("a", 503), d("a", 503), d("a", 503)])).sent, []);
});

test("very recent failures wait for the next sweep", async () => {
  assert.deepEqual((await sweep([d("a", 503, { ageMin: 0.2 })])).sent, []);
});

test("nothing is redelivered while Discord is not ready", async () => {
  assert.deepEqual((await sweep([d("a", 503)], { isReady: () => false })).sent, []);
});

test("one failed redelivery is logged and does not stop the rest", async () => {
  const tried = [];
  const { errors } = await sweep([d("a", 503, { ageMin: 9 }), d("b", 503, { ageMin: 8 })], {
    redeliver: async (id) => { tried.push(id); if (tried.length === 1) throw new Error("boom"); },
  });
  assert.equal(tried.length, 2);
  assert.equal(errors.length, 1);
});
