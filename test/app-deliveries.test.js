import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { stubGitHub } from "./helpers/fake-github.js";
import { listAppDeliveries, redeliverAppDelivery } from "../src/github.js";

process.env.GITHUB_APP_ID = "1";
process.env.GITHUB_APP_PRIVATE_KEY = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const at = (ms) => new Date(ms).toISOString();
const next = (cursor) => ({ link: `<https://api.github.com/app/hook/deliveries?per_page=100&cursor=${cursor}>; rel="next"` });

test("listAppDeliveries follows cursors and stops at the first delivery outside the window", async (t) => {
  const gh = stubGitHub([
    ["GET /app/hook/deliveries?per_page=100&cursor=v1_b", [200, [{ id: 2, delivered_at: at(6000) }, { id: 1, delivered_at: at(1000) }], next("v1_c")]],
    ["GET /app/hook/deliveries?per_page=100", [200, [{ id: 3, delivered_at: at(9000) }], next("v1_b")]],
  ]); t.after(gh.restore);
  assert.deepEqual((await listAppDeliveries(5000)).map((d) => d.id), [3, 2]);
  assert.equal(gh.calls.length, 2);
});

test("redeliverAppDelivery accepts GitHub's empty 202 response", async (t) => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let seen;
  globalThis.fetch = async (url, init) => { seen = [init.method, String(url)]; return new Response("", { status: 202 }); };
  await redeliverAppDelivery(42);
  assert.deepEqual(seen, ["POST", "https://api.github.com/app/hook/deliveries/42/attempts"]);
});
