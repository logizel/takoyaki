import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../docs/status.html", import.meta.url), "utf8");

test("status page has no editable API URL field or persisted override (final-review fix)", () => {
  assert.ok(!html.includes('id="apiForm"'), "API URL form must be gone (GitHub-status style: zero visitor config)");
  assert.ok(!html.includes("takoyakiStatusApiBase"), "must not read a persisted API base from localStorage");
  assert.ok(!html.includes("localStorage.getItem(API_BASE_KEY)"));
});

test("overall badge is updated in place, not via outerHTML replacement (regression)", () => {
  assert.ok(!html.includes(".outerHTML"), "outerHTML badge swap drops the id and crashes render midway");
  assert.match(html, /overallBadge\.className =/);
});

test("status page bakes in the production bot API base", () => {
  assert.match(html, /const STATUS_API_BASE = "https:\/\/takoyaki-rg8s\.onrender\.com";/);
});
