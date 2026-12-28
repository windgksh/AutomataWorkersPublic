// Validate public, redacted observations independently of the running pair.
// Reject drift between the control and any of the three interrupted jobs.
import assert from "node:assert/strict";
import { json, uniqueHashes } from "./evidence-helpers.mjs";
import { digest } from "../app/shared/input.mjs";

export function agentReport(runs) {
  const ref = json("results/node-contract.json");
  const [control] = runs;
  assert.deepEqual(
    runs.map((r) => r.scenario),
    ["control", "draft", "correction", "replay", "early", "exhausted"],
  );
  uniqueHashes(
    runs.map((r) => r.job),
    6,
  );
  const attempts = runs.flatMap((r) => r.attempts);
  for (const key of ["vm", "disk"])
    uniqueHashes(
      attempts.map((a) => a[key]),
      25,
    );
  const hosts = ["worker-1", "worker-2"];
  const logic = (r) =>
    r.stages.map(({ phase, variant, passed, change }) => ({
      phase,
      variant,
      passed,
      change,
    }));
  const correct = ref.rounds[2].patchHash;
  const expected = [
    ["baseline", 0, 4],
    ["candidate", 1, 6],
    ["candidate", 2, 7],
    ["replay", 2, 7],
  ];
  for (const [i, r] of runs.entries()) {
    const stopped = i > 0 && i < 4,
      ok = i !== 5;
    assert.equal(r.stop, stopped ? i : null);
    assert.equal(r.duplicateReturnedOriginal, true);
    assert.equal(r.changedRequest, 409);
    assert.deepEqual(r.beforeRelease, Array(i < 4 ? 6 : 0).fill(409));
    assert.equal(r.patch, ok ? 200 : 409);
    assert.equal(r.review, r.patch);
    assert.equal(r.action, ok ? "review_patch" : "revise");
    assert.equal(r.patchHash, ok ? correct : null);
    assert.match(r.scope, /^[a-f0-9]{64}$/);
    assert.equal(r.scope, i < 4 ? control.scope : runs[4].scope);
    const counts =
      i === 4
        ? [expected[0], ["candidate", 1, 7], ["replay", 1, 7]]
        : i === 5
          ? [...expected.slice(0, 2), ["candidate", 2, 6]]
          : expected;
    assert.deepEqual(
      r.stages.map((s) => [s.phase, s.variant, s.passed]),
      counts,
    );
    if (i < 4) assert.deepEqual(logic(r), logic(control));
    if (ok) {
      assert.equal(r.stages.at(-1).change, r.stages.at(-2).change);
      assert.equal(r.stages.at(-1).change, control.stages[2].change);
    }
    const events =
      i === 4
        ? ["replay_queued", "job_succeeded"]
        : i === 5
          ? ["fallback_queued", "job_failed"]
          : ["fallback_queued", "replay_queued", "job_succeeded"];
    if (stopped) events.splice(i - 1, 0, "retry");
    assert.deepEqual(r.events, events);
    assert.equal(r.rejected.length, i === 4 ? 0 : i === 5 ? 2 : 1);
    for (const [k, miss] of r.rejected.entries())
      assert.deepEqual(miss, {
        candidate: k + 1,
        passed: 6,
        tests: 7,
        failedFiles: ["contract.test.mjs"],
        next: k === 0 ? 2 : null,
      });
    assert.equal(r.attempts.length, r.stages.length + Number(stopped));
    assert.equal(r.retries.length, Number(stopped));
    assert.deepEqual(
      [...new Set(r.attempts.map((a) => a.worker))].sort(),
      hosts,
    );
    for (const [n, s] of r.stages.entries()) {
      assert.match(s.change, /^[a-f0-9]{64}$/);
      const leases = r.attempts.filter((a) => a.ordinal === n);
      assert.equal(leases.length, s.attempts);
      assert.equal(s.attempts, n === r.stop ? 2 : 1);
      const last = leases.at(-1);
      assert.equal(last.worker, s.worker);
      assert.equal(last.completed, 2);
      assert.equal(last.status, s.passed === 7 ? "succeeded" : "failed");
      if (n > 1)
        assert.ok(
          r.attempts
            .filter((a) => a.ordinal < n)
            .every((a) => a.endMs <= leases[0].startMs),
        );
      if (leases.length === 2) {
        const [loss] = leases;
        assert.ok(["guest_incomplete", "worker_error"].includes(loss.status));
        assert.equal(loss.completed, 1);
        assert.notEqual(loss.worker, s.worker);
        assert.ok(loss.endMs <= last.startMs);
        assert.deepEqual(r.retries[0], {
          ordinal: n,
          phase: s.phase,
          variant: s.variant,
          reason: loss.status,
          completedBeforeStop: 1,
          from: loss.worker,
          to: s.worker,
          recovered: true,
        });
      }
    }
    const [a, b] = r.attempts;
    assert.notEqual(a.worker, b.worker);
    assert.ok(a.startMs < b.endMs && b.startMs < a.endMs);
    for (const lease of r.attempts) {
      assert.equal(lease.reclaimed, true);
      assert.ok(
        lease.startMs >= 0 &&
          lease.startMs <= lease.endMs &&
          lease.endMs <= r.elapsedMs,
      );
    }
    const { workers, ...queue } = r.after;
    assert.deepEqual(queue, {
      active: 0,
      waiting: 0,
      unresolved: 0,
      stream: 0,
    });
    assert.deepEqual(workers.map((w) => w.id).sort(), hosts);
    for (const { id, checkedAfterMs, ...inventory } of workers) {
      assert.ok(checkedAfterMs > 0);
      assert.deepEqual(inventory, {
        machines: 0,
        writableDisks: 0,
        orphanedLeases: 0,
        untrackedResources: 0,
        reservedMiB: 0,
      });
    }
  }
  assert.notEqual(control.scope, runs[4].scope);
  return {
    version: 1,
    repo: ref.repo,
    commit: ref.commit,
    testsAt: ref.testsAt,
    reviewerCheck: ref.check,
    delayMsPerReviewerFile: 4500,
    tests: 7,
    workflow: "fallback",
    jobs: runs.length,
    stopped: 3,
    reclaimed: attempts.length,
    logicalBatches: runs.reduce((n, r) => n + r.stages.length, 0),
    resultsDigest: digest(runs),
    runs,
  };
}
