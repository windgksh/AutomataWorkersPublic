// Read only. Compare the same 64 suites at three fleet limits. No test
// sources, host addresses, raw job IDs or diagnostics leave the journals.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { median, peak } from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/input.mjs";
import { read, readMatrix, uniqueResources } from "./matrix-reader.mjs";

const fleet = [8, 12, 16];
export function summary(runs) {
  assert.equal(runs.length, 18, "Expected six rounds of three runs");
  const orders = new Set();
  for (let i = 0; i < runs.length; i += 3) {
    const order = runs.slice(i, i + 3).map((r) => r.slots);
    orders.add(order.join(","));
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      fleet,
    );
  }
  assert.equal(orders.size, 6, "Every permutation must be represented once");
  return fleet.map((slots) => {
    const group = runs.filter((r) => r.slots === slots);
    const mid = (k) => median(group.map((r) => r[k]));
    const ms = mid("elapsedMs");
    const failures = new Map();
    for (const run of group)
      for (const { repo, misses } of run.failures) {
        const f = failures.get(repo) ?? { repo, waves: 0, misses: 0 };
        f.waves++;
        f.misses += misses;
        failures.set(repo, f);
      }
    return {
      slots,
      guestMiB: slots * 256,
      medianMs: ms,
      minMs: Math.min(...group.map((r) => r.elapsedMs)),
      maxMs: Math.max(...group.map((r) => r.elapsedMs)),
      medianLeaseMs: mid("leaseMs"),
      medianBootMs: mid("medianBootMs"),
      medianProjectP95Ms: mid("p95Ms"),
      medianReservedGiBS: mid("leaseMs") / 4000,
      failures: [...failures.values()],
    };
  });
}

export function measure({ jobs, report }, corpus, adaptive = false) {
  const { summary: s, before, after, projects } = report;
  const capacity = adaptive ? 8 : before.workers[0].slots;
  assert.ok(fleet.includes(2 * capacity));
  for (const mark of [before, after]) {
    assert.ok(mark.ok && mark.idle);
    assert.equal(mark.workers.length, 2);
    assert.ok(
      mark.workers.every(
        (w) =>
          (adaptive
            ? w.adaptive === true &&
              w.slotCeiling === 8 &&
              w.slots > 0 &&
              w.slots <= 8 &&
              w.cpuWait !== null
            : !w.adaptive && w.slots === capacity) &&
          w.vmMiB === 256 &&
          w.budgetMiB === capacity * 256,
      ),
    );
  }
  assert.equal(corpus.length, 64);
  assert.equal(s.tests, 9246);
  for (const field of [
    "complete",
    "repositories",
    "reclaimed",
    "taskVMs",
    "direct",
  ])
    assert.equal(s[field], corpus.length);
  assert.equal(s.files, 149);
  const failures = [];
  const rows = projects.map((p, i) => {
    const fixed = corpus[i];
    assert.equal(p.repo, fixed.repo);
    assert.equal(p.input, fixed.input);
    assert.equal(p.commit, fixed.commit);
    assert.equal(p.tests, fixed.tests);
    assert.equal(p.mode, "suite");
    assert.equal(p.attempts.length, 1);
    assert.deepEqual(
      p.files.map((f) => ({ path: f.file, tests: f.tests, identities: f.ids })),
      fixed.files,
    );
    if (p.status !== "succeeded") {
      assert.ok(p.passed < p.tests);
      const names = jobs[i].tasks.flatMap((t) =>
        t.rows.flatMap((r) => r.value.failedNames ?? []),
      );
      failures.push({
        repo: p.repo,
        misses: p.tests - p.passed,
        performanceLabels: names.filter((n) => /^performance\b/i.test(n))
          .length,
      });
    }
    const { worker, vm, disk, start, end, reclaimed, memoryMiB } =
      p.attempts[0];
    assert.ok(start >= p.created && end > start && reclaimed >= end);
    assert.equal(memoryMiB, 256);
    return {
      job: p.job,
      worker,
      created: p.created,
      ended: p.ended,
      start,
      end,
      reclaimed,
      bootMs: p.attempts[0].startMs,
      passed: p.passed,
      vm,
      disk,
    };
  });
  const peakLeases = peak(rows.map((r) => [r.start, r.end]));
  assert.equal(peakLeases, s.peakLeases);
  assert.ok(
    peakLeases <= capacity * 2 && s.workers.every((w) => w.peak <= capacity),
  );
  assert.equal(failures.length, corpus.length - s.succeeded);
  // Lease intervals cover provision, work and cleanup. Host CPU time,
  // resident memory and cloud charges were outside the experiment.
  const leaseMs = rows.reduce((sum, r) => sum + r.end - r.start, 0);
  return {
    ...(adaptive ? { adaptive: true } : {}),
    slots: 2 * capacity,
    elapsedMs: s.elapsedMs,
    leaseMs,
    peakLeases,
    medianBootMs: s.medianBootMs,
    p95Ms: s.p95Ms,
    passed: s.passed,
    failures,
    rows,
  };
}
export function report(ids, root) {
  const corpus = read(
    new URL("../results/node-matrix.json", import.meta.url),
  ).inputs;
  const projects = [];
  const runs = ids.map((id) => {
    const sample = readMatrix(id, root);
    projects.push(...sample.report.projects);
    return measure(sample, corpus);
  });
  const groups = summary(runs);
  const taskVMs = uniqueResources(projects);
  assert.equal(taskVMs, 1152);
  return { version: 1, inputs: digest(corpus), taskVMs, groups, runs };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { values: o } = parseArgs({
    options: { wave: { type: "string", multiple: true } },
  });
  if (o.wave?.length !== 18)
    throw Error("Supply 18 --wave UUIDs in execution order");
  console.log(JSON.stringify(report(o.wave), null, 2));
}
