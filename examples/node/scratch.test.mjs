// Controlled reviewer probe. Each file runs in its own Node process.
// The marker lives only inside the guest and is never added to a Point.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";

function guest() {
  assert.equal(process.cwd(), "/work");
  assert.equal(process.getuid(), 65534);
}

test("the pinned test helper is read-only", () => {
  guest();
  const entry = createRequire(import.meta.url).resolve("@matteo.collina/tspl");
  assert.equal(statSync(entry).mode & 0o777, 0o444);
});

test("the shared temporary name starts unused", () => {
  guest();
  writeFileSync("/tmp/aw-review-scratch", "created by a test\n", {
    flag: "wx",
    mode: 0o600,
  });
});
