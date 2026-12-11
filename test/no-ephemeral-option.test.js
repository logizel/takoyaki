import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

test("no source file uses the deprecated ephemeral interaction option", () => {
  const srcDir = new URL("../src", import.meta.url).pathname;
  const files = readdirSync(srcDir, { recursive: true })
    .filter((f) => String(f).endsWith(".js"))
    .map((f) => join(srcDir, String(f)));
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (/ephemeral\s*:/.test(text)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});
