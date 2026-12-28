// Regenerate the comparison from operator receipts, or check an exported
// report without server access. Only relative times and digests leave .aw.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { median, peak, quantile } from "../app/cli/matrix-receipts.mjs";
import { validate, digest } from "../app/shared/spec.mjs";
import { forecast } from "../app/main/workload.mjs";
import {
  design,
  matchedDesign,
  reduceRun,
  workload,
} from "./learned-starts.mjs";
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const round = (v) => Math.round(v * 100) / 100;
export const firstLimit = (r) =>
  r.readings.reduce((n, v) => n + v.start.target, 0);
export function compare(runs, type) {
  const rows = runs.filter((r) => r.type === type && r.stage === "compare");
  const within = (learned) => {
    const a = rows.filter((r) => r.learned === learned);
    const mid = (fn) => median(a.map(fn));
    return {
      runs: a.length,
      first: mid(firstLimit),
      elapsedMs: mid((r) => r.elapsedMs),
      // Exploratory startup diagnostics. Eight leases fill both CPU baselines.
      ninthMs: mid((r) => r.rows.map((x) => x.start).sort((a, b) => a - b)[8]),
      firstSecond: mid((r) => r.rows.filter((x) => x.start <= 1000).length),
      queueP95Ms: mid((r) => r.queueP95Ms),
      cpuBusy: median(a.map((r) => Math.round(r.busy * 100))) / 100,
      cpuWait: median(a.map((r) => Math.round(r.wait * 100))) / 100,
      peak: Math.max(...a.map((r) => r.peak)),
      range: [
        Math.min(...a.map((r) => r.elapsedMs)),
        Math.max(...a.map((r) => r.elapsedMs)),
      ],
    };
  };
  const baseline = within(false),
    history = within(true);
  const deltas = [];
  for (const r of rows.filter((r) => r.learned)) {
    const match = rows.find((a) => a.pair === r.pair && !a.learned);
    assert.equal(r.input, match.input);
    deltas.push(match.elapsedMs - r.elapsedMs);
  }
  return {
    type,
    baseline,
    history,
    savedPct: round(100 * (1 - history.elapsedMs / baseline.elapsedMs)),
    pairedMedianMs: median(deltas),
    wins: deltas.filter((n) => n > 0).length,
    deltas,
  };
}
// Integrate the lease count over the job, counting concurrent attempts
// independently. This includes launch time but excludes later disposal.
// It is neither a CPU counter nor a billing interval.
export const leaseMs = (run) =>
  run.rows.reduce((total, r) => total + r.end - r.start, 0);
export function withOccupancy(report) {
  return report.comparisons.map((c) => {
    const runs = report.runs.filter(
      (r) => r.stage === "compare" && r.type === c.type,
    );
    const add = (learned, values) => {
      const trials = runs.filter((r) => r.learned === learned);
      assert.equal(trials.length, values.runs);
      return {
        ...values,
        leaseMs: median(trials.map(leaseMs)),
        meanLeases: round(median(trials.map((r) => leaseMs(r) / r.elapsedMs))),
      };
    };
    return {
      ...c,
      baseline: add(false, c.baseline),
      history: add(true, c.history),
    };
  });
}

function checkHost(run, node, index, past) {
  const own = run.rows.filter((r) => r.worker === index + 1);
  const { start, samples, stats } = node;
  assert.ok(own.length >= 1 && samples.length >= 5);
  assert.ok(peak(own.map((r) => [r.start, r.end])) <= 8);
  // A half-second sample can precede the first claim. The recorded
  // decision lives on the first committed lease, not the first chart tick.
  assert.equal(start.before, 4);
  assert.ok(
    Number.isInteger(start.target) && start.target >= 1 && start.target <= 8,
  );
  if (run.learned) {
    const priors = past
      .filter((x) => x.type === run.type && x.learned)
      .map((x) => x.readings[index].stats)
      .filter((h) => h.target !== null || h.basis === "mixed")
      .reverse();
    const predicted = forecast(priors, 4, 8);
    assert.equal(start.runs, predicted.runs);
    if (!["busy", "bounded"].includes(start.reason)) {
      assert.equal(start.reason, predicted.reason);
      assert.equal(start.target, predicted.target);
    } else assert.equal(start.target, 4);
    for (const k of ["busy", "wait", "queueP95Ms"])
      assert.equal(start[k], predicted[k]);
    assert.equal(stats.leases, own.length);
    assert.ok(
      stats.observedMs * 2 >= run.elapsedMs,
      "Observation covers less than half the run",
    );
    assert.equal(stats.guestCpuMs, round(own.reduce((n, r) => n + r.cpu, 0)));
    assert.equal(
      stats.guestElapsedMs,
      round(own.reduce((n, r) => n + r.wall, 0)),
    );
    assert.equal(
      stats.guestCpuPct,
      round((100 * stats.guestCpuMs) / stats.guestElapsedMs),
    );
    // The task clock is sampled just before creating its attempt.
    assert.ok(
      Math.abs(
        stats.queueP95Ms -
          quantile(
            own.map((x) => x.start),
            0.95,
          ),
      ) <= 100,
    );
    assert.ok(
      stats.levels.every(
        (l) =>
          l.samples >= 1 &&
          l.pressured <= l.samples &&
          l.slots >= 1 &&
          l.slots <= 8,
      ),
    );
  } else {
    assert.ok(!stats);
    assert.deepEqual(start, {
      before: 4,
      target: 4,
      runs: 0,
      reason: "reactive",
    });
  }
  let t = -1;
  for (const [ms, span, busy, wait, target, active, draining] of samples) {
    assert.ok(
      ms > t && ms <= run.elapsedMs && span >= 500000 && span <= 2000000,
    );
    assert.ok(busy >= 0 && busy <= 100 && wait >= 0 && wait <= span);
    assert.ok(
      target >= 1 &&
        target <= 8 &&
        active >= 0 &&
        draining >= 0 &&
        active + draining <= 8,
    );
    t = ms;
  }
}
export function validateRuns(runs, marker, { partial = false } = {}) {
  const expected = runs[0]?.matched
      ? matchedDesign()
      : design(runs[0]?.type === "long"),
    vm = new Set(),
    disk = new Set();
  assert.ok(runs.length > 0 && runs.length <= expected.length);
  if (!partial) assert.equal(runs.length, expected.length);
  for (const [i, run] of runs.entries()) {
    const c = expected[i];
    assert.equal(run.matched, c.matched);
    for (const name of Object.keys(c)) assert.equal(run[name], c[name]);
    const input = workload(c, marker);
    assert.equal(run.input, digest(input));
    assert.equal(run.rows.length, input.items.length);
    assert.equal(run.readings.length, 2);
    assert.equal(run.peak, peak(run.rows.map((r) => [r.start, r.end])));
    assert.equal(
      run.queueP95Ms,
      quantile(
        run.rows.map((r) => r.start),
        0.95,
      ),
    );
    for (const r of run.rows) {
      assert.ok(
        [1, 2].includes(r.worker) &&
          r.start >= 0 &&
          r.end > r.start &&
          r.end <= run.elapsedMs,
      );
      assert.ok(r.wall > 0 && r.cpu >= 0);
      assert.match(r.vm, /^[0-9a-f]{64}$/);
      assert.match(r.disk, /^[0-9a-f]{64}$/);
      assert.ok(!vm.has(r.vm) && !disk.has(r.disk));
      vm.add(r.vm);
      disk.add(r.disk);
    }
    run.readings.forEach((h, n) => checkHost(run, h, n, runs.slice(0, i)));
    const core = run.readings
      .flatMap((h) => h.samples)
      .filter(
        ([ms, span]) => ms - span / 1000 >= 1000 && ms <= run.elapsedMs - 1000,
      );
    const sum = (fn) => core.reduce((s, r) => s + fn(r), 0),
      span = sum((r) => r[1]);
    assert.equal(run.busy, round(sum((r) => r[1] * r[2]) / span));
    assert.equal(run.wait, round((100 * sum((r) => r[3])) / span));
  }
  return vm.size;
}
export function exportStudy(directory, partial = false) {
  const plan = read(join(directory, "plan.json"));
  const matched = plan.cases[0].matched === true;
  const long = plan.cases[0].type === "long";
  assert.deepEqual(plan.cases, matched ? matchedDesign() : design(long));
  const runs = [];
  const expected = structuredClone(plan.baseline),
    edits = [];
  assert.equal(expected.length, 2);
  for (const [i, run] of plan.cases.entries()) {
    const dir = join(directory, String(i).padStart(2, "0"));
    const file = (name) => read(join(dir, name + ".json"));
    let previous;
    try {
      previous = file("report");
    } catch (e) {
      if (partial && e.code === "ENOENT") break;
      throw e;
    }
    const receipt = file("receipt"),
      request = file("request"),
      job = file("job");
    assert.equal(job.id, receipt.id);
    assert.equal(receipt.duplicate, false);
    assert.deepEqual(request.run, run);
    assert.equal(request.marker, plan.marker);
    for (const [index, target] of expected.entries()) {
      if (target.learned === run.learned) continue;
      target.learned = run.learned;
      edits.push({ id: "worker-" + (index + 1), request: { ...target } });
      target.revision++;
    }
    assert.deepEqual(request.owned, expected);
    assert.ok(
      request.owned.every(
        (p) =>
          p.vmMiB === 256 &&
          p.budgetMiB === 2048 &&
          p.adaptive &&
          p.learned === run.learned,
      ),
    );
    assert.deepEqual(job.spec, validate(workload(run, plan.marker)));
    const r = reduceRun(run, plan.marker, job, file("history"));
    assert.deepEqual(JSON.parse(JSON.stringify(r)), previous);
    runs.push(r);
  }
  if (!partial) {
    const log = readFileSync(join(directory, "policies.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    const { restored } = log.pop();
    assert.deepEqual(log, edits);
    assert.deepEqual(
      restored,
      plan.baseline.map((before, i) => ({
        ...before,
        revision:
          expected[i].revision + Number(before.learned !== expected[i].learned),
      })),
    );
  }
  const total = validateRuns(runs, plan.marker, { partial });
  const comparisons = partial
    ? []
    : (matched ? ["wait", "long"] : long ? ["long"] : ["wait", "cpu"]).map(
        (k) => compare(runs, k),
      );
  return { marker: plan.marker, total, comparisons, runs };
}
export function combine(study, followup) {
  const runs = [],
    comparisons = [];
  const vm = new Set(),
    disk = new Set();
  for (const [evidence, types] of [
    [study, ["wait", "cpu"]],
    [followup, ["long"]],
  ]) {
    assert.equal(evidence.runs[0].matched, undefined);
    assert.equal(evidence.runs[0].type, types[0]);
    assert.equal(validateRuns(evidence.runs, evidence.marker), evidence.total);
    assert.deepEqual(
      evidence.comparisons,
      types.map((type) => compare(evidence.runs, type)),
    );
    for (const r of evidence.runs) {
      for (const t of r.rows) {
        assert.ok(!vm.has(t.vm) && !disk.has(t.disk));
        vm.add(t.vm);
        disk.add(t.disk);
      }
    }
    runs.push(...evidence.runs);
    comparisons.push(...evidence.comparisons);
  }
  return { total: vm.size, comparisons, runs };
}
// Keep the equal-size replication separate. Its training runs use new
// programs, and the original trials must not count toward its medians.
export function checkedStudies(study, followup, matched) {
  const original = combine(study, followup);
  assert.equal(matched.runs[0].matched, true);
  assert.equal(validateRuns(matched.runs, matched.marker), matched.total);
  assert.deepEqual(
    matched.comparisons,
    ["wait", "long"].map((type) => compare(matched.runs, type)),
  );
  assert.ok(![study.marker, followup.marker].includes(matched.marker));
  const all = [...original.runs, ...matched.runs];
  for (const field of ["vm", "disk"]) {
    const ids = new Set(all.flatMap((r) => r.rows.map((x) => x[field])));
    assert.equal(ids.size, original.total + matched.total, "Repeated " + field);
  }
  return {
    original,
    matched: {
      runs: matched.runs,
      comparisons: matched.comparisons,
      total: matched.total,
    },
  };
}
export function recordedStudies() {
  return checkedStudies(
    ...["starts", "long", "matched"].map((k) =>
      read(new URL("../results/learned-" + k + ".json", import.meta.url)),
    ),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [dir, flag] = process.argv.slice(2);
  if (dir === "--summary") {
    const { original, matched } = recordedStudies();
    console.log(
      JSON.stringify(
        { original: withOccupancy(original), matched: withOccupancy(matched) },
        null,
        2,
      ),
    );
  } else if (!dir) {
    const { original, matched } = recordedStudies();
    for (const [label, r] of [
      ["Original", original],
      ["Equal batch sizes", matched],
    ]) {
      console.log(
        label,
        r.runs.length,
        "trials",
        r.total,
        "distinct VMs and disks checked",
      );
    }
  } else {
    const report = exportStudy(dir, flag === "--partial");
    if (flag === "--partial")
      console.log(
        report.runs.length,
        "trials",
        report.total,
        "distinct VMs and disks checked",
      );
    else process.stdout.write(JSON.stringify(report) + "\n");
  }
}
