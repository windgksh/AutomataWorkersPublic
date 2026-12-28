// The public report can be audited offline without the operator's source,
// queue or VM credentials. Check the arithmetic, the pins and all joins.
import assert from "node:assert/strict";
import {
  distinct,
  median,
  peak,
  quantile,
  sum,
} from "../../app/cli/matrix-receipts.mjs";
import { at, lanes } from "./layout.mjs";
export function verifyMatrix(data, suites, patches, agents) {
  assert.equal(data.version, 1);
  const { inputs, waves, summary } = data;
  const jobs = new Set(),
    vms = new Set(),
    disks = new Set();
  function remember(set, d) {
    assert.match(d, /^[0-9a-f]{64}$/);
    assert.ok(!set.has(d), "Duplicate receipt");
    set.add(d);
  }
  function vm(r) {
    assert.ok(["worker-1", "worker-2"].includes(r.worker));
    remember(vms, r.vm);
    remember(disks, r.disk);
  }
  distinct(suites);
  distinct(patches);
  assert.equal(inputs.length, suites.length);
  assert.equal(inputs.length, 64);
  for (const [i, p] of inputs.entries()) {
    const m = suites[i];
    assert.equal(m.repository, "https://github.com/" + p.repo + ".git");
    assert.equal(p.commit, m.commit);
    assert.deepEqual(
      p.files.map((f) => [f.path, f.tests]),
      Object.entries(m.tests),
    );
    assert.equal(
      p.tests,
      sum(p.files, (f) => f.tests),
    );
    for (const f of p.files) assert.match(f.identities, /^[0-9a-f]{64}$/);
    assert.match(p.input, /^[0-9a-f]{64}$/);
  }
  assert.equal(
    summary.tests,
    sum(inputs, (p) => p.tests),
  );
  assert.equal(
    summary.sourceFiles,
    sum(inputs, (p) => p.files.length),
  );
  assert.equal(
    summary.alwaysPassed,
    inputs.filter((_, i) => waves.every((w) => !w.rows[i].misses.length))
      .length,
  );
  const seen = new Set();
  for (const w of waves) {
    assert.ok(!seen.has(w.cohort + w.round));
    seen.add(w.cohort + w.round);
    const { rows, summary: s } = w;
    const cap = w.cohort === "limited" ? 4 : 8;
    const snapshot = w.cohort === "snapshot";
    assert.equal(s.elapsedMs, Math.max(...rows.map((r) => r.ended)));
    assert.equal(0, Math.min(...rows.map((r) => r.created)));
    assert.equal(
      s.passed,
      sum(rows, (r) => r.passed),
    );
    assert.equal(s.tests, summary.tests);
    assert.equal(s.expected, s.tests);
    assert.equal(s.files, summary.sourceFiles);
    assert.equal(s.plannedFiles, s.files);
    assert.equal(s.succeeded, rows.filter((r) => !r.misses.length).length);
    assert.equal(s.admittedMs, Math.max(...rows.map((r) => r.created)));
    assert.equal(s.firstMs, Math.min(...rows.map((r) => r.ended)));
    const durations = rows.map((r) => r.ended - r.created);
    assert.equal(s.p50Ms, median(durations));
    assert.equal(s.p95Ms, quantile(durations, 0.95));
    assert.equal(s.peakJobs, peak(rows.map((r) => [r.created, r.ended])));
    assert.equal(s.peakLeases, peak(rows.map((r) => [r.start, r.end])));
    assert.equal(s.peakLeases, cap * 2);
    assert.equal(rows.length, inputs.length);
    for (const n of [
      "repositories",
      "complete",
      "leases",
      "taskVMs",
      "disks",
      "reclaimed",
    ])
      assert.equal(s[n], rows.length);
    assert.equal(s.direct, snapshot ? 0 : rows.length);
    assert.equal(s.builds, snapshot ? rows.length : 0);
    for (const [i, r] of rows.entries()) {
      remember(jobs, r.job);
      vm(r);
      assert.ok(
        [r.start, r.end, r.reclaimed, r.created, r.ended].every(
          Number.isSafeInteger,
        ),
      );
      assert.ok(
        0 <= r.created &&
          r.created <= r.start &&
          r.start < r.end &&
          r.end <= r.reclaimed &&
          r.reclaimed <= r.ended,
      );
      assert.equal(r.memoryMiB, data.profile.vmMiB);
      assert.equal(r.cache, snapshot ? "built" : "direct");
      const files = inputs[i].files;
      assert.equal(new Set(r.misses.map((m) => m.path)).size, r.misses.length);
      const missing = sum(r.misses, (m) => {
        const f = files.find((f) => f.path === m.path);
        assert.ok(
          f &&
            m.passed >= 0 &&
            m.passed < f.tests &&
            Number.isSafeInteger(m.passed),
        );
        return f.tests - m.passed;
      });
      assert.equal(r.passed, inputs[i].tests - missing);
    }
    for (const entry of s.workers) {
      const local = lanes(rows, entry.worker, cap);
      assert.equal(local.length, entry.leases);
      assert.equal(peak(local.map((r) => [r.start, r.end])), entry.peak);
    }
    assert.deepEqual(at(w, s.elapsedMs), {
      active: [0, 0],
      finished: rows.length,
      reclaimed: rows.length,
      waiting: 0,
    });
  }
  for (const name of ["direct", "snapshot", "ready", "limited"]) {
    const group = waves.filter((w) => w.cohort === name);
    assert.deepEqual(
      group.map((w) => w.round),
      group.map((_, i) => i + 1),
    );
    const ms = group.map((w) => w.summary.elapsedMs);
    const both = group.map((w) =>
      Math.max(
        ...[1, 2].map((n) =>
          Math.min(
            ...w.rows
              .filter((a) => a.worker === "worker-" + n)
              .map((a) => a.start),
          ),
        ),
      ),
    );
    assert.deepEqual(summary.series[name], {
      runs: group.length,
      medianMs: median(ms),
      bothAssignedMs: median(both),
      minMs: Math.min(...ms),
      maxMs: Math.max(...ms),
    });
  }
  assert.equal(summary.matrixVMs, vms.size);
  assert.equal(
    summary.pairedVMs,
    sum(
      waves.filter((w) => w.cohort === "direct" || w.cohort === "snapshot"),
      (w) => w.summary.taskVMs,
    ),
  );
  const historical = data.patches.fixes;
  assert.equal(historical.length, patches.length);
  for (const [i, p] of historical.entries()) {
    assert.equal(p.commit, patches[i].commit);
    assert.equal(p.testsAt, patches[i].testsAt);
    assert.equal(p.fix, patches[i].changes[0].commit);
    assert.equal(
      "https://github.com/" + p.repo + ".git",
      patches[i].repository,
    );
    assert.deepEqual(p.files, Object.keys(patches[i].tests));
    assert.deepEqual(
      p.versions.map((v) => v.phase),
      ["baseline", "candidate", "replay"],
    );
    assert.equal(
      p.tests,
      Object.values(patches[i].tests).reduce((a, b) => a + b, 0),
    );
  }
  for (const p of [...historical, ...data.trim]) {
    remember(jobs, p.job);
    assert.equal(p.reclaimed, p.versions.length);
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
    p.versions.forEach(vm);
    assert.ok(p.versions[0].passed < p.tests);
    assert.ok(
      p.versions
        .slice(-2)
        .every((v) => v.passed === p.tests && v.tests === p.tests),
    );
  }
  assert.equal(
    data.patches.summary.taskVMs,
    sum(historical, (p) => p.versions.length),
  );
  assert.equal(data.patches.summary.succeeded, patches.length);
  assert.equal(
    data.patches.summary.tests,
    sum(historical, (p) => p.tests * 3),
  );
  assert.equal(
    data.patches.summary.passed,
    sum(historical, (p) => sum(p.versions, (v) => v.passed)),
  );
  assert.equal(data.trim[0].sha256, data.trim[1].sha256);
  for (const t of data.triage) {
    assert.equal(t.runs.length, 3);
    for (const r of t.runs) {
      vm(r);
      remember(jobs, r.job);
    }
    if (t.finding === "not_reproduced")
      assert.ok(t.runs.every((r) => r.passed === r.tests));
    if (t.finding === "same_counts")
      assert.ok(
        t.runs.every(
          (r) => r.passed === t.runs[0].passed && r.passed < r.tests,
        ),
      );
  }
  assert.equal(summary.distinctTaskVMs, vms.size);
  assert.equal(summary.allReclaimed, disks.size);
  return { jobs: jobs.size, vms: vms.size };
}
