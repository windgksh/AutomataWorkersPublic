import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const read = (path) =>
  readFileSync(new URL("../" + path, import.meta.url), "utf8");
export const json = (path) => JSON.parse(read(path));
export const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export function uniqueHashes(hashes, expected) {
  assert.equal(hashes.length, expected);
  assert.equal(new Set(hashes).size, expected);
  for (const value of hashes) assert.match(value, /^[a-f0-9]{64}$/);
}
