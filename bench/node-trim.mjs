// A follow-up outside the timed waves. The original test file is unchanged.
// Add reviewer-owned tests to the immutable base before looking at either edit.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { loadProject, verifiedPatch } from "../app/cli/node-source.mjs";
import { runProject, summarize } from "../app/cli/node-runs.mjs";
import { validate, digest } from "../app/shared/spec.mjs";

const { values } = parseArgs({ options: { run: { type: "boolean" } } });
const read = (path) =>
  readFileSync(
    new URL("../examples/node/trim-lines/" + path, import.meta.url),
    "utf8",
  );
const spec = loadProject(JSON.parse(read("project.json")), {
  patches: ["overtrim.patch", "trim-lines.patch"].map(read),
});
const path = "boundaries.mjs";
const content = read(path);
const input = validate({
  ...spec,
  name: "Review · trim-lines · extended",
  project: {
    ...spec.project,
    files: [...spec.project.files, { path, content }],
  },
  cases: [...spec.cases, { input: path, expected: 2 }],
  timeout: 10,
  filesPerVm: 2,
});
if (!values.run) {
  console.log(
    "No submission. Add --run for two-host verification.",
    digest(input),
  );
} else {
  const job = await runProject(input);
  const dir = ".aw/trim/" + job.id;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(dir + "/job.json", JSON.stringify(job), {
    flag: "wx",
    mode: 0o600,
  });
  const result = summarize(job);
  console.log(JSON.stringify(result));
  if (job.status === "succeeded") {
    assert.equal(job.summary.winner, 2);
    writeFileSync(dir + "/fix.patch", verifiedPatch(input, 2), {
      flag: "wx",
      mode: 0o600,
    });
  } else process.exitCode = 1;
}
