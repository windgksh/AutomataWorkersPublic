// Summarize completed independent waves without retaining test source or logs.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { digest } from "../app/shared/input.mjs";
import { median } from "../app/cli/matrix-receipts.mjs";
import {
  compareFailure,
  read,
  readMatrix,
  uniqueResources,
} from "./matrix-reader.mjs";

const { values: o } = parseArgs({
  options: {
    wave: { type: "string", multiple: true },
    triage: { type: "string" },
  },
});
if (o.wave?.length !== 3 || !o.wave.includes(o.triage))
  throw Error("Supply three --wave UUIDs and one matching --triage UUID");
const corpus = read("results/node-matrix.json").inputs;
const projects = [];
const checks = [];
const runs = o.wave.map((id) => {
  const {
    report: { summary: s, projects: rows, before },
  } = readMatrix(id);
  assert.deepEqual(
    before.workers.map((n) => [n.slots, n.vmMiB, n.budgetMiB]),
    [
      [8, 256, 2048],
      [8, 256, 2048],
    ],
  );
  assert.equal(s.repositories, corpus.length);
  assert.equal(s.reclaimed, s.taskVMs);
  assert.equal(s.direct, 64);
  const summarize = (p) => {
    assert.equal(p.attempts.length, 1);
    const { worker, vm, disk } = p.attempts[0];
    const index = corpus.findIndex((c) => c.repo === p.repo);
    const original = corpus[index];
    assert.equal(p.input, original.input);
    assert.equal(p.commit, original.commit);
    assert.equal(p.tests, original.tests);
    assert.deepEqual(
      p.files.map((f) => ({ path: f.file, tests: f.tests, identities: f.ids })),
      original.files,
    );
    return { index, passed: p.passed, worker, vm, disk };
  };
  projects.push(...rows);
  if (id === o.triage) {
    const comparisons = read(".aw/triage/" + id + "/report.json");
    const failed = rows.filter((p) => p.status === "failed");
    assert.deepEqual(
      comparisons.map((c) => c.repo),
      failed.map((p) => p.repo),
    );
    for (const [i, comparison] of comparisons.entries()) {
      const { repeats, finding, repo } = comparison;
      assert.equal(repeats.length, 3);
      assert.equal(compareFailure(failed[i], repeats), finding);
      projects.push(...repeats);
      checks.push({ repo, finding, repeats: repeats.map(summarize) });
    }
  }
  return {
    elapsedMs: s.elapsedMs,
    workers: s.workers.map((w) => w.leases),
    peak: s.peakLeases,
    tests: s.tests,
    passed: s.passed,
    succeeded: s.succeeded,
    reclaimed: s.reclaimed,
    rows: rows.map(summarize),
  };
});
const taskVMs = uniqueResources(projects);
console.log(
  JSON.stringify(
    {
      version: 1,
      inputs: digest(corpus),
      medianMs: median(runs.map((r) => r.elapsedMs)),
      runs,
      checkedRun: o.wave.indexOf(o.triage) + 1,
      checks,
      taskVMs,
    },
    null,
    2,
  ),
);
