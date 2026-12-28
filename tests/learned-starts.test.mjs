import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  design,
  matchedDesign,
  workload,
  switchPolicy,
} from "../bench/learned-starts.mjs";
import {
  combine,
  compare,
  validateRuns,
  checkedStudies,
  withOccupancy,
  leaseMs,
} from "../bench/history-report.mjs";
import { rankStarts } from "../app/main/starts.mjs";
import { describeWork, compatible } from "../app/main/workload.mjs";
import { digest, validate } from "../app/shared/spec.mjs";
import { checkSuites } from "../bench/start-suites.mjs";

const url = (path) => new URL("../" + path, import.meta.url);
const load = () =>
  JSON.parse(readFileSync(url("results/learned-starts.json"), "utf8"));

test("workload study is read-only by default with balanced within-pair order", () => {
  const out = execFileSync(
    process.execPath,
    [fileURLToPath(url("bench/learned-starts.mjs"))],
    { encoding: "utf8" },
  );
  assert.match(out, /Plan only\. 29 runs, 2128 fresh Python VMs/);
  const runs = design();
  assert.equal(runs.length, 29);
  const signatures = new Set();
  for (const type of ["cpu", "wait"]) {
    const trials = runs.filter((r) => r.type === type && r.stage === "compare");
    assert.equal(trials.length, 12);
    assert.equal(trials.filter((r, i) => !(i % 2) && r.learned).length, 3);
    for (let pair = 1; pair <= 6; pair++) {
      const [a, b] = trials.filter((r) => r.pair === pair);
      assert.notEqual(a.learned, b.learned);
      const x = workload(a, 352);
      assert.deepEqual(x, workload(b, 352));
      assert.notDeepEqual(x, workload(b, 353));
      signatures.add(digest(x));
    }
  }
  assert.equal(signatures.size, 12);
  assert.throws(() => workload(runs[0], 0));
  assert.throws(() => workload({ ...runs[0], pair: 7 }, 100));
});

test("different inputs and local variable names match within a workload, including the shift", async () => {
  const families = new Set();
  for (const type of ["wait", "cpu", "drift"]) {
    const describe = async (pair) => {
      const spec = validate(workload({ type, pair }, 700));
      const s = await describeWork(spec, { runtime: "python" });
      return { ...s, family: s.signature, count: spec.items.length };
    };
    const first = await describe(0),
      a = await describe(1),
      b = await describe(type === "drift" ? 2 : 6);
    families.add(first.family);
    assert.ok(compatible(a, first) && compatible(b, first) && compatible(b, a));
  }
  assert.equal(families.size, 3);
});

test("policy switching records only owned revisions even with a partial change or lost reply", async () => {
  const defaultPolicy = {
    vmMiB: 256,
    budgetMiB: 2048,
    adaptive: true,
    learned: false,
    revision: 7,
  };
  const before = () => [{ ...defaultPolicy }, { ...defaultPolicy }];
  const after = { ...defaultPolicy, revision: 8, learned: true };
  const records = [];
  const owned = before();
  await assert.rejects(
    switchPolicy(
      owned,
      true,
      (r) => records.push(r),
      async (id, p) => {
        if (id === "worker-2")
          throw Object.assign(Error("stale revision"), { status: 409 });
        return { ...p, revision: 8 };
      },
    ),
    /stale revision/,
  );
  assert.deepEqual(owned, [after, defaultPolicy]);
  assert.deepEqual(
    records.map((r) => r.request.revision),
    [7, 7],
  );
  for (const status of [undefined, 408, 503]) {
    const a = before();
    await assert.rejects(
      switchPolicy(a, true, null, async () => {
        throw Object.assign(Error("reply lost"), { status });
      }),
      /reply lost/,
    );
    assert.deepEqual(a, [after, defaultPolicy]);
  }
  let changes = 0;
  await switchPolicy(owned, true, null, async (id, p) => {
    changes++;
    return { ...p, revision: p.revision + 1 };
  });
  assert.equal(changes, 1);
  assert.deepEqual(owned, [after, after]);
});

test("the exported comparison matches every paired input, prior decision and unique resource", () => {
  const study = load();
  const { marker, runs, comparisons } = study;
  assert.equal(validateRuns(runs, marker), 2128);
  assert.equal(study.total, 2128);
  assert.deepEqual(
    comparisons,
    ["wait", "cpu"].map((t) => compare(runs, t)),
  );
  for (const c of comparisons) {
    assert.equal(c.deltas.length, 6);
    assert.equal(c.wins, c.deltas.filter((d) => d > 0).length);
  }
  const shifts = runs.filter((r) => r.stage === "shift");
  assert.deepEqual(
    shifts.map((r) => r.readings.map((h) => h.start.runs)),
    [
      [1, 1],
      [2, 2],
    ],
  );
  assert.ok(shifts[0].readings.some((h) => h.start.target > 4));
  assert.ok(shifts[1].readings.every((h) => h.start.target <= 4));
});
test("missing trials, duplicates, fabricated inputs or unsupported starting limits fail validation", () => {
  const { runs, marker } = load(),
    leading = runs.slice(0, 7);
  assert.throws(() => validateRuns(leading, marker));
  const reject = (edit) => {
    const a = structuredClone(leading);
    edit(a);
    assert.throws(() => validateRuns(a, marker, { partial: true }));
  };
  reject((a) => (a[1].rows[0].disk = a[0].rows[0].disk));
  reject((a) => (a[1].rows[0].vm = a[0].rows[0].vm));
  reject((a) => a[0].queueP95Ms++);
  reject((a) => (a[0].rows[0].end = a[0].elapsedMs + 1));
  reject((a) => (a[0].readings[0].samples[1][0] = 0));
  reject((a) => a[3].readings[0].start.target++);
  reject((a) => a[3].readings[0].start.runs++);
  reject((a) => (a[4].input = a[2].input));
  reject((a) => a[4].busy++);
  reject((a) => a[5].wait++);
});

test("the follow-up keeps a smaller batch and longer waits distinct from the original study", async () => {
  const plan = design(true);
  const out = execFileSync(
    process.execPath,
    [fileURLToPath(url("bench/learned-starts.mjs")), "--long"],
    { encoding: "utf8" },
  );
  assert.match(out, /Plan only\. 13 runs, 672 fresh Python VMs/);
  assert.equal(plan.length, 13);
  const choices = plan.slice(1);
  assert.equal(choices.filter((r, i) => !(i % 2) && r.learned).length, 3);
  const follow = JSON.parse(
    readFileSync(url("results/learned-long.json"), "utf8"),
  );
  const first = workload(plan[0], follow.marker);
  const like = async (spec) => {
    const x = await describeWork(validate(spec), { runtime: "python" });
    return { ...x, family: x.signature, count: spec.items.length };
  };
  const fit = await like(first);
  assert.equal(first.items.length, 96);
  for (let i = 0; i < choices.length; i += 2) {
    const input = workload(choices[i], follow.marker);
    assert.equal(input.items.length, 48);
    assert.deepEqual(input, workload(choices[i + 1], follow.marker));
    assert.match(input.source, /sleep\(4\.60 /);
    assert.ok(compatible(fit, await like(input)));
  }
  assert.equal(follow.total, 672);
  const study = load();
  const { runs, total, comparisons } = combine(study, follow);
  assert.equal(total, 2800);
  assert.equal(runs.length, 42);
  assert.deepEqual(
    comparisons.map((c) => c.type),
    ["wait", "cpu", "long"],
  );
  assert.throws(() => combine(follow, study));
  follow.runs[0].rows[0].vm = study.runs[0].rows[0].vm;
  assert.throws(() => combine(study, follow));
});

test("both pinned Node suites match their own prior measurements and use fresh disks", () => {
  const rows = JSON.parse(
    readFileSync(url("results/learned-node.json"), "utf8"),
  );
  assert.deepEqual(checkSuites(rows), {
    tests: 1318,
    taskVMs: 118,
    disks: 118,
  });
  for (const [i, r] of rows.entries()) {
    assert.ok(
      r.workers.every(
        (h) => h.start.runs === (i < 2 ? 0 : 1) && h.start.target === 4,
      ),
    );
    if (i >= 2) assert.ok(r.attempts.every((a) => a.cache === "hit"));
  }
  const wrong = structuredClone(rows);
  wrong[3].workers[0].start.busy = wrong[2].workers[0].start.busy;
  assert.throws(() => checkSuites(wrong));
  const duplicate = structuredClone(rows);
  duplicate[3].attempts[0].disk = rows[0].attempts[0].disk;
  assert.throws(() => checkSuites(duplicate));
  rows[2].files[0][1]++;
  assert.throws(() => checkSuites(rows));
});

test("same-size study balances duration and policy order without changing paired input", async () => {
  const driver = fileURLToPath(url("bench/learned-starts.mjs"));
  const out = execFileSync(process.execPath, [driver, "--matched"], {
    encoding: "utf8",
  });
  assert.match(out, /Plan only\. 34 runs, 1728 fresh Python VMs/);
  assert.throws(
    () =>
      execFileSync(process.execPath, [driver, "--long", "--matched"], {
        stdio: "pipe",
      }),
    /Choose either/,
  );
  const plan = matchedDesign();
  const [short, long] = plan;
  assert.equal(plan.length, 34);
  const family = async (r) => {
    const spec = validate(workload(r, 42));
    const x = await describeWork(spec, { runtime: "python" });
    return { ...x, family: x.signature, count: spec.items.length };
  };
  const refs = { wait: await family(short), long: await family(long) };
  assert.equal(refs.wait.count, 96);
  assert.equal(refs.long.count, 96);
  assert.ok(!compatible(refs.wait, refs.long));
  const orders = new Map();
  const inputs = new Set();
  for (let i = 2; i < plan.length; i += 4) {
    const block = plan.slice(i, i + 4);
    assert.deepEqual(block.map((r) => r.type).sort(), [
      "long",
      "long",
      "wait",
      "wait",
    ]);
    for (const k of [0, 2]) {
      const a = block[k],
        b = block[k + 1];
      assert.equal(a.stage, "compare");
      assert.equal(a.pair, (i - 2) / 4 + 1);
      assert.deepEqual(b, { ...a, learned: !a.learned });
      const spec = workload(a, 42);
      assert.equal(spec.items.length, 48);
      assert.deepEqual(spec, workload(b, 42));
      assert.deepEqual(spec.items, workload(block[0], 42).items);
      assert.ok(compatible(refs[a.type], await family(a)));
      const order = [a.type, k, a.learned].join("/");
      orders.set(order, (orders.get(order) ?? 0) + 1);
      inputs.add(digest(spec.items));
    }
  }
  assert.equal(inputs.size, 8);
  assert.equal(orders.size, 8);
  assert.ok([...orders.values()].every((x) => x === 2));
  assert.throws(() => workload({ ...short, pair: 9 }, 42));
  assert.throws(() => workload({ ...short, type: "cpu" }, 42));
});

test("equal-size observations remain independent and cannot reuse a resource or alter a win", () => {
  const readStudy = (key) =>
    JSON.parse(readFileSync(url("results/learned-" + key + ".json"), "utf8"));
  const initial = load(),
    follow = readStudy("long"),
    control = readStudy("matched");
  const check = () => checkedStudies(initial, follow, control);
  const { original, matched } = check();
  assert.equal(original.total, 2800);
  assert.equal(matched.runs.length, 34);
  assert.equal(matched.total, 1728);
  assert.equal(matched.comparisons.length, 2);
  for (const c of matched.comparisons) {
    assert.equal(c.baseline.runs, 8);
    assert.equal(c.history.runs, 8);
    assert.equal(c.deltas.length, 8);
  }
  assert.throws(() => combine(control, follow));
  const row = control.runs.at(-1);
  const move = (obj, field, value) => {
    const before = obj[field];
    obj[field] = value;
    try {
      assert.throws(check);
    } finally {
      obj[field] = before;
    }
  };
  move(row, "matched", false);
  move(row.rows[0], "vm", follow.runs[0].rows[0].vm);
  move(row.rows[0], "disk", initial.runs[0].rows[0].disk);
  move(control.comparisons[0], "wins", 99);
  move(control, "total", 1727);
  move(control.runs[0].readings[0].stats, "observedMs", 0);
});

test("lease totals count overlap and exclude training, queue time and disposal", () => {
  const report = JSON.parse(
    readFileSync(url("results/learned-long.json"), "utf8"),
  );
  for (const run of report.runs) {
    // Independent integration of the staircase shown by the replay.
    const events = run.rows
      .flatMap((t) => [
        [t.start, 1],
        [t.end, -1],
      ])
      .sort((x, y) => x[0] - y[0]);
    let n = 0,
      at = 0,
      total = 0;
    for (const [time, delta] of events) {
      total += (time - at) * n;
      n += delta;
      at = time;
    }
    assert.equal(n, 0);
    assert.equal(total, leaseMs(run));
    assert.ok(total <= run.peak * run.elapsedMs);
  }
  const [row] = withOccupancy(report);
  assert.equal(row.baseline.leaseMs, 265378.5);
  assert.equal(row.history.leaseMs, 271901.5);
  assert.equal(row.baseline.meanLeases, 11.31);
  assert.equal(row.history.meanLeases, 11.85);
  assert.ok(row.history.elapsedMs < row.baseline.elapsedMs);
  assert.equal(Object.hasOwn(report.comparisons[0].history, "leaseMs"), false);
});

test("offline ranking on 48-input Virtax runs separates repeated wins from one-offs", () => {
  const ids = ["worker-1", "worker-2"];
  function replay(file, type) {
    const source = JSON.parse(
      readFileSync(url("results/learned-" + file + ".json"), "utf8"),
    );
    // The study explicitly records the reactive controls, which do not
    // train live history. Never write these offline trials to the database.
    const trials = source.runs
      .filter(
        (r) => r.type === type && r.stage === "compare" && r.rows.length === 48,
      )
      .map((r) => ({
        elapsedMs: r.elapsedMs,
        initial: Object.fromEntries(
          ids.map((id, i) => [id, r.readings[i].start.target]),
        ),
      }));
    assert.ok(trials.length >= 12);
    return rankStarts(trials, ids);
  }
  const best = { "worker-1": 4, "worker-2": 7 };
  const next = { "worker-1": 4, "worker-2": 4 };
  assert.deepEqual(replay("matched", "wait"), {
    limits: best,
    runs: 6,
    medianMs: 13183,
    nextLimits: next,
    nextRuns: 8,
    nextMedianMs: 13654,
  });
  assert.deepEqual(replay("matched", "long"), {
    limits: best,
    runs: 5,
    medianMs: 22747,
    nextLimits: next,
    nextRuns: 8,
    nextMedianMs: 23307,
  });
  assert.equal(replay("long", "long"), null);
});
