// Independent checks for the supplied task description. The five upstream
// tests are loaded from their pinned commit and run in a separate process.
import test from "node:test";
import assert from "node:assert/strict";
import abbrev from "./lib/index.js";

test("multiple arguments keep later entries", () => {
  const result = abbrev(["cat"], "dog");
  assert.equal(result.c, "cat");
  assert.equal(result.d, "dog");
  assert.equal(result.dog, "dog");
  assert.deepEqual(result, abbrev("cat", "dog"));
});

test("a single array belongs to its caller", () => {
  const words = ["zebra", "ant"];
  const result = abbrev(words);
  assert.equal(result.z, "zebra");
  assert.equal(result.a, "ant");
  assert.deepEqual(words, ["zebra", "ant"]);
});
