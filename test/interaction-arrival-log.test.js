import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("interaction handler logs every interaction arrival (diagnostic)", () => {
  const indexJs = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(indexJs, /Interaction received:/);
});
