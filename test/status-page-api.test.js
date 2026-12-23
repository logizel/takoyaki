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

// Runs the page's own lines that choose the API, for a page opened at `url`.
function apiBaseFor(url) {
  const start = html.indexOf("const STATUS_API_BASE");
  const line = html.indexOf("const API_BASE =");
  const source = html.slice(start, html.indexOf(";", line) + 1);
  return new Function("location", "URLSearchParams", `${source}\nreturn API_BASE;`)(new URL(url), URLSearchParams);
}

test("a link cannot redirect the status token to another server", () => {
  const production = "https://takoyaki-rg8s.onrender.com";
  assert.equal(apiBaseFor("https://takoyaki.example/status"), production);
  assert.equal(apiBaseFor("https://takoyaki.example/status?api=https://evil.example"), production);
  assert.equal(apiBaseFor("https://localhost.evil.example/status?api=https://evil.example"), production);
});

test("?api= still works on a locally served page", () => {
  assert.equal(apiBaseFor("http://localhost:8000/status.html?api=http://localhost:3000/"), "http://localhost:3000");
  assert.equal(apiBaseFor("http://127.0.0.1:8000/status.html?api=http://localhost:3000"), "http://localhost:3000");
});
