// Evidence checks can run inside the standalone English archive without servers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { digest } from "../app/shared/input.mjs";
import { median, peak } from "../app/cli/matrix-receipts.mjs";
import { loadSpec, workers, windows } from "../bench/adaptive-work.mjs";
import { describe, summarize, orders } from "../bench/compare-admission.mjs";
import { rebuild, serialize } from "../bench/admission-report.mjs";

const path = (p) => new URL("../" + p, import.meta.url);
const load = (name) =>
  JSON.parse(readFileSync(path("results/" + name + ".json")));
const pins = load("node-matrix").inputs;
const studies = ["github", "mixed"].map((kind) => load("admission-" + kind));

test("planning, replay and invalid export paths never require worker access", () => {
  for (const [tool, args, size] of [
    ["adaptive-work", [], 240],
    ["compare-admission", [], 1152],
    ["compare-admission", ["--mixed"], 4320],
  ]) {
    const output = execFileSync(
      process.execPath,
      [fileURLToPath(path("bench/" + tool + ".mjs")), ...args],
      { encoding: "utf8" },
    );
    const plan = JSON.parse(output);
    assert.equal(plan.submitted, false);
    assert.equal(plan.vmCount ?? plan.inputs, size);
  }
  assert.throws(() => rebuild("../not-a-study"), /UUID/);
  assert.throws(() => serialize({ text: "/home/operator" }));
});

test("six balanced blocks per workload, 5,472 separate leases and writable disks", () => {
  assert.equal(new Set(orders.map((row) => row.join())).size, 6);
  for (const row of orders) assert.deepEqual([...row].sort(), [4, 8, "auto"]);
  const all = studies.flatMap((s) => s.runs.flatMap((r) => r.rows));
  assert.equal(all.length, 5472);
  for (const key of ["vm", "disk"])
    assert.equal(new Set(all.map((x) => x[key])).size, 5472);
  assert.equal(
    new Set(studies[0].runs.flatMap((r) => r.rows.map((x) => x.job))).size,
    1152,
  );
  for (const [k, s] of studies.entries()) {
    const real = k === 0;
    assert.equal(s.version, 1);
    assert.equal(s.kind, real ? "github" : "mixed");
    assert.equal(
      serialize(s),
      readFileSync(path("results/admission-" + s.kind + ".json"), "utf8"),
    );
    assert.deepEqual(summarize(s.runs), s.groups);
    for (const r of s.runs) {
      const limit = r.mode === "fixed8" ? 4 : 8;
      assert.ok(r.idle === true);
      assert.equal(r.input, digest(real ? pins : loadSpec()));
      assert.equal(r.rows.length, real ? 64 : 240);
      if (!real)
        assert.deepEqual(
          r.policy,
          workers.map(() => ({
            adaptive: r.mode === "adaptive",
            vmMiB: 256,
            budgetMiB: 256 * limit,
          })),
        );
      const problems = [];
      for (const [i, row] of r.rows.entries()) {
        assert.ok(
          Number.isSafeInteger(row.start) &&
            row.start >= (real ? row.created : 0),
        );
        assert.ok(
          row.start < row.end &&
            row.end <= r.elapsedMs &&
            row.reclaimed >= row.end,
        );
        if (real) {
          assert.match(row.job, /^[0-9a-f]{64}$/);
          assert.ok(row.ended >= row.end && row.ended <= r.elapsedMs);
          assert.ok(row.passed >= 0 && row.passed <= pins[i].tests);
          const misses = pins[i].tests - row.passed;
          if (misses)
            problems.push({
              repo: pins[i].repo,
              misses,
              performanceLabels: misses,
            });
          assert.ok(workers.includes(row.worker));
        } else {
          assert.equal(row.group, Math.floor(i / 80));
          assert.ok([1, 2].includes(row.host));
        }
      }
      if (real) {
        assert.equal(Math.max(...r.rows.map((row) => row.ended)), r.elapsedMs);
        assert.deepEqual(r.failures, problems);
        assert.ok(
          problems.some(
            (f) => f.repo === "wooorm/trim-lines" && f.misses === 1,
          ),
        );
      }
      const concurrency = (list) => peak(list.map((t) => [t.start, t.end]));
      assert.equal(concurrency(r.rows), r.peak);
      for (const [h, id] of workers.entries()) {
        const local = r.rows.filter((t) =>
          real ? t.worker === id : t.host === h + 1,
        );
        assert.ok(local.length && concurrency(local) <= limit);
      }
    }
  }
});

test("the CPU percentages and dispatch percentiles follow from the host samples and DB timestamps", () => {
  for (const { groups, runs } of studies) {
    for (const r of runs) {
      const summary = describe(r);
      const waits = r.rows
        .map((t) => t.start - (t.created ?? 0))
        .sort((a, b) => a - b);
      assert.equal(
        summary.queueP95Ms,
        waits[Math.ceil(waits.length * 0.95) - 1],
      );
      const limit = r.mode === "fixed8" ? 4 : 8;
      let span = 0,
        wait = 0,
        busy = 0;
      for (const series of r.windows) {
        assert.ok(
          series[0].ms >= 0 &&
            series[0].ms < 1800 &&
            r.elapsedMs - series.at(-1).ms < 1800,
        );
        for (const [i, w] of series.entries()) {
          assert.ok(
            w.ms <= r.elapsedMs &&
              (!i ||
                (w.ms > series[i - 1].ms && w.ms - series[i - 1].ms < 2100)),
          );
          assert.ok(w.spanUs >= 500000 && w.spanUs <= 2000000);
          assert.ok(w.waitUs >= 0 && w.waitUs <= w.spanUs);
          assert.ok(Math.abs((100 * w.waitUs) / w.spanUs - w.wait) < 0.006);
          assert.ok(
            [w.busy, w.wait, w.steal, w.memory].every(
              (p) => p >= 0 && p <= 100,
            ),
          );
          assert.equal(typeof w.queued, "boolean");
          assert.ok(
            Number.isInteger(w.target) && w.target > 0 && w.target <= limit,
          );
          if (i && w.target !== series[i - 1].target) {
            assert.equal(r.mode, "adaptive");
            if (w.target > series[i - 1].target) {
              assert.equal(w.target, series[i - 1].target + 1);
              assert.equal(w.reason, "demand");
              assert.equal(w.queued, true);
            } else assert.ok(["cpu", "memory", "steal"].includes(w.reason));
          }
          if (w.ms * 1000 - w.spanUs >= 1e6 && w.ms <= r.elapsedMs - 1000) {
            span += w.spanUs;
            wait += w.waitUs;
            busy += w.spanUs * w.busy;
          }
        }
      }
      assert.ok(Math.abs(summary.cpuWait - (100 * wait) / span) < 0.0051);
      assert.ok(Math.abs(summary.cpuBusy - busy / span) < 0.0051);
    }
    for (const group of groups) {
      const reps = runs.filter((x) => x.mode === group.mode);
      assert.equal(group.medianMs, median(reps.map((x) => x.elapsedMs)));
      assert.equal(
        group.medianCpuWait,
        median(reps.map((x) => describe(x).cpuWait)),
      );
    }
  }
});

// The trace omits polls that reuse a sample, including some short peaks of
// occupancy. Check observable prerequisites without assuming those peaks.
function checkChanges(series) {
  const high = (s) =>
    s.wait >= 65 ||
    (s.busy >= 92 && s.wait >= 42) ||
    s.memory >= 2 ||
    s.steal >= 10;
  const spare = (rows) => {
    if (!rows.every((r) => r.queued && !high(r) && r.memory < 1 && r.steal < 4))
      return false;
    const span = rows.reduce((n, r) => n + r.spanUs, 0);
    return (
      rows.reduce((n, r) => n + r.waitUs, 0) < 0.25 * span &&
      rows.reduce((n, r) => n + r.busy * r.spanUs, 0) < 78 * span
    );
  };
  let previous = -Infinity;
  assert.equal(series[0].target, 4);
  for (const [i, r] of series.entries()) {
    if (!i || r.target === series[i - 1].target) continue;
    // The trace is stamped with wall time to the millisecond. The controller
    // uses a monotonic clock just after that stamp.
    assert.ok(r.ms - previous >= 1998);
    if (r.target > series[i - 1].target) {
      assert.ok(r.busy < 92 && r.wait < 42);
      assert.ok(
        [3, 4].some((n) => i >= n - 1 && spare(series.slice(i + 1 - n, i + 1))),
      );
    } else {
      const old = series[i - 1];
      assert.ok(high(old) && high(r));
      const remove =
        r.wait >= 65 || r.memory >= 5 ? Math.ceil(old.target / 4) : 1;
      assert.equal(r.target, Math.max(1, old.target - remove));
    }
    previous = r.ms;
  }
}
test("every recorded adaptive step has corresponding pressure or contiguous spare capacity", () => {
  for (const s of studies)
    for (const r of s.runs.filter((r) => r.mode === "adaptive"))
      for (const series of r.windows) checkChanges(series);
});

test("the measured mixed trials show real per-host expansion, backoff and draining", () => {
  const runs = studies[1].runs.filter((x) => x.mode === "adaptive");
  for (let h = 0; h < 2; h++) {
    const series = runs.map((r) => r.windows[h]);
    assert.ok(
      series.some((a) => a.some((w) => w.target > 4 && w.reason === "demand")),
    );
    assert.ok(
      series.some((a) =>
        a.some((w, i) => i && a[i - 1].target > w.target && w.reason === "cpu"),
      ),
    );
    assert.ok(series.some((a) => a.some((w) => w.excess > 0)));
  }
});

test("the six mixed adaptive trials increase and reduce independent targets with the workload", () => {
  const runs = studies[1].runs.filter((r) => r.mode === "adaptive");
  const changes = runs.flatMap((r) =>
    r.windows.flatMap((rows) =>
      rows.filter((w, i) => i && w.target !== rows[i - 1].target),
    ),
  );
  assert.equal(changes.filter((w) => w.reason === "demand").length, 64);
  assert.equal(changes.filter((w) => w.reason === "cpu").length, 29);
  const targets = runs.flatMap((r) => {
    const marks = [1, 2].map((j) =>
      Math.min(...r.rows.filter((t) => t.group === j).map((t) => t.start)),
    );
    return r.windows.map((rows) =>
      [...marks, r.elapsedMs + 1].map(
        (end) => rows.findLast((w) => w.ms < end).target,
      ),
    );
  });
  assert.equal(targets.length, 12);
  assert.equal(targets.filter(([, n]) => n === 4).length, 11);
  assert.ok(
    targets.every(
      ([early, compute, late]) =>
        early >= 6 &&
        early <= 7 &&
        compute >= 3 &&
        compute <= 4 &&
        late >= 6 &&
        late <= 7,
    ),
  );
});

test("an ended lease can still occupy a worker during cleanup at the documented change", () => {
  const r = studies[1].runs.slice(0, 3).find((t) => t.mode === "adaptive");
  const at = Math.min(
    ...r.windows.flatMap((a) =>
      a
        .filter((w, i) => i && w.excess > 0 && w.target < a[i - 1].target)
        .map((r) => r.ms),
    ),
  );
  assert.equal(at, 15860);
  const count = (f) => r.rows.filter(f).length;
  assert.equal(
    count((t) => t.start > at),
    151,
  );
  assert.equal(
    count((t) => t.start <= at && t.end > at),
    9,
  );
  assert.equal(
    count((t) => t.end <= at),
    80,
  );
  assert.equal(
    count((t) => t.host === 2 && t.end <= at && t.reclaimed > at),
    2,
  );
  const hosts = r.windows.map((a) => a.findLast((w) => w.ms <= at));
  assert.deepEqual(
    hosts.map((w) => [w.target, w.active, w.draining]),
    [
      [5, 5, 0],
      [5, 4, 2],
    ],
  );
});

test("broken placement, duplicate resources and host sample gaps invalidate a capture", () => {
  const runs = studies[0].runs;
  for (const edit of [
    (r) => {
      r[0].rows[1].disk = r[0].rows[0].disk;
    },
    (r) => {
      r[1].rows[1].vm = r[0].rows[0].vm;
    },
    (r) => {
      r[1].windows[0][0].target = 9;
    },
    (r) => {
      r[1].idle = false;
    },
    (r) => {
      r[1].input = "changed";
    },
    (r) => {
      r.reverse();
    },
  ]) {
    const copy = structuredClone(runs);
    edit(copy);
    assert.throws(() => summarize(copy));
  }
  const r = runs[0];
  const policy = workers.map(() => ({
    adaptive: false,
    revision: 1,
    vmMiB: 256,
    budgetMiB: 2048,
  }));
  const streams = r.windows.map((rows, h) => ({
    id: workers[h],
    online: true,
    history: rows.map((s, i) => ({
      ...s,
      at: s.ms,
      adaptive: false,
      revision: 1,
      seq: i + 1,
      ceiling: 8,
    })),
  }));
  assert.deepEqual(windows(streams, 0, r.elapsedMs, policy), r.windows);
  streams[0].history.splice(1, 1);
  assert.throws(() => windows(streams, 0, r.elapsedMs, policy), /Gap/);
});
