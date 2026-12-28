// Reproduce the three reviews from the film on a single Virtax host.
// Only the last review may supply a file to the proof exporter.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { digest, validate } from "../shared/spec.mjs";
import { reviewScope } from "../shared/node-review.mjs";
import { reviewerTest, withReviewerTest } from "./review-test.mjs";
import { review } from "./proof-run.mjs";

const local = (file) => new URL("../../" + file, import.meta.url);
const json = (file) => JSON.parse(readFileSync(local(file), "utf8"));
export function contractFixture() {
  const manifest = json("examples/node/abbrev/project.json");
  const check = reviewerTest({
    "review-test": fileURLToPath(
      local("examples/node/abbrev/contract.test.mjs"),
    ),
    "review-count": "2",
    "review-failure": "multiple arguments keep later entries",
  });
  return { manifest, check };
}

export function contractInputs(base, check) {
  assert.equal(base.candidates.length, 2);
  const draft = validate({ ...base, candidates: base.candidates.slice(0, 1) });
  const expanded = withReviewerTest(draft, check);
  const both = withReviewerTest(base, check);
  assert.notEqual(reviewScope(draft), reviewScope(expanded));
  assert.equal(reviewScope(expanded), reviewScope(both));
  return [draft, expanded, both];
}

export const contractPlan = [
  { checks: 5, passed: [4, 5, 5], winner: 1 },
  { checks: 7, passed: [4, 6], winner: null },
  { checks: 7, passed: [4, 6, 7, 7], winner: 2 },
];

function measurement(spec, { tasks, summary, patch }, check) {
  const phases = tasks.map(({ phase, offset, metrics, rows }) => {
    assert.ok(metrics.reclaimed && metrics.vm && metrics.disk);
    const failed = rows.flatMap((r) => r.value.failedNames ?? []);
    if (spec.project.reviewTest && offset === 1)
      assert.deepEqual(failed, [check.failure], "Wrong reviewer failure");
    return {
      phase,
      variant: offset,
      passed: rows.reduce((n, r) => n + r.value.passed, 0),
      tests: rows.reduce((n, r) => n + r.value.tests, 0),
      identities: rows.map((r) => r.value.identities),
      vm: digest(metrics.vm),
      disk: digest(metrics.disk),
    };
  });
  return {
    scope: reviewScope(spec),
    change: digest(spec.candidates[0].files),
    workspace: digest(spec.project.files),
    status: summary.status,
    reason: summary.reason ?? null,
    winner: summary.winner ?? null,
    patchHash:
      patch === null ? null : createHash("sha256").update(patch).digest("hex"),
    reclaimed: phases.length,
    phases,
  };
}

// Bind the new receipts to the pinned comparison. No HTTP download is
// attempted or claimed on a host without the distributed controller.
export function checkContractProof(rounds, recorded) {
  assert.equal(rounds.length, 3);
  assert.equal(recorded.rounds.length, 3);
  const [first, rejected, fixed] = rounds;
  assert.notEqual(first.scope, rejected.scope);
  assert.equal(rejected.scope, fixed.scope);
  assert.notEqual(first.patchHash, fixed.patchHash);
  for (const [i, r] of rounds.entries()) {
    const ref = recorded.rounds[i],
      plan = contractPlan[i];
    assert.match(r.scope, /^[0-9a-f]{64}$/);
    assert.equal(r.status, i === 1 ? "failed" : "succeeded");
    assert.equal(r.winner, plan.winner);
    assert.equal(r.reason, i === 1 ? "no_match" : null);
    assert.equal(r.patchHash, ref.patchHash ?? null);
    if (i === 1) assert.equal(r.patchHash, null);
    else assert.match(r.patchHash, /^[0-9a-f]{64}$/);
    assert.equal(r.change, ref.change);
    assert.equal(r.change, first.change);
    assert.equal(r.workspace, ref.workspace);
    assert.equal(r.reclaimed, plan.passed.length);
    assert.deepEqual(
      r.phases.map((p) => p.passed),
      plan.passed,
    );
    assert.equal(r.phases.length, ref.phases.length);
    for (const [k, p] of r.phases.entries()) {
      assert.equal(p.tests, plan.checks);
      for (const key of ["phase", "variant", "passed", "tests", "identities"])
        assert.deepEqual(
          p[key],
          ref.phases[k][key],
          "Changed test result or identity",
        );
    }
  }
  for (const key of ["vm", "disk"]) {
    const ids = rounds.flatMap((r) => r.phases.map((p) => p[key]));
    for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(new Set(ids).size, 9, "Contract reused a " + key);
  }
}

export async function compareContract(
  runtime,
  inputs,
  check,
  signal,
  onStep = () => {},
) {
  const ref = json("results/node-contract.json");
  assert.equal(digest(check.content), ref.check);
  const rounds = [];
  let output;
  for (const [i, spec] of inputs.entries()) {
    signal.throwIfAborted();
    assert.equal(spec.project.commit, ref.commit);
    assert.equal(spec.project.testsAt, ref.testsAt);
    output = await review(runtime, spec, signal, (row) => onStep(i + 1, row));
    rounds.push(measurement(spec, output, check));
  }
  checkContractProof(rounds, ref);
  return { output, contract: { taskVMs: 9, rounds } };
}
