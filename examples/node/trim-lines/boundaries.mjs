// Reviewer-owned oracle. Run only inside the same sandbox as the imported code.
import assert from "node:assert/strict";
import test from "node:test";
import { trimLines } from "./index.js";

// Split on each line boundary and independently walk the two ends of the
// intervening text. The first and last outer edges must remain untouched.
function oracle(value) {
  const pieces = value.split(/(\r\n|\r|\n)/);
  for (let i = 0; i < pieces.length; i += 2) {
    const s = pieces[i];
    let first = 0,
      last = s.length;
    if (i > 0) while (s[first] === " " || s[first] === "\t") first++;
    if (i + 1 < pieces.length)
      while (s[last - 1] === " " || s[last - 1] === "\t") last--;
    pieces[i] = s.slice(first, last);
  }
  return pieces.join("");
}

test("137257 inputs across whitespace, Unicode and line endings", () => {
  let count = 0;
  function visit(s) {
    assert.equal(trimLines(s), oracle(s));
    count++;
    if (s.length < 6)
      for (const next of ["x", " ", "\t", "\n", "\r", "\u2600", "\u00a0"])
        visit(s + next);
  }
  visit("");
  assert.equal(count, 137257);
});
test("long runs, mixed newlines and non-ASCII edges", () => {
  for (const pad of [
    "\t ".repeat(36000),
    "\u00a0",
    "\u2028",
    "\ufeff",
    "\u{1f340}",
  ])
    for (const line of ["\n", "\r", "\r\n", "\n\r\n", "\r \n"]) {
      const s = pad + "x" + pad + line + pad + "x" + pad;
      assert.equal(trimLines(s), oracle(s));
    }
});
