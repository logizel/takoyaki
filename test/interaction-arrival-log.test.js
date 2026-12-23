import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("interaction handler logs every interaction arrival (diagnostic)", () => {
  const source = readFileSync(new URL("../src/interactions.js", import.meta.url), "utf8");
  assert.match(source, /Interaction received:/);
});
