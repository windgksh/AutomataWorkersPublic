import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WorkMeter,
  workerShape,
  describeWork,
  compatible,
  measureWork,
  forecast,
} from "../app/main/workload.mjs";
import {
  offer,
  WorkHistory,
  publicWork,
  rankStarts,
} from "../app/main/starts.mjs";
import { Admission } from "../app/main/admission.mjs";
import { validateLimits } from "../app/shared/limits.mjs";
import { digest } from "../app/shared/input.mjs";
import { syntaxShape } from "../app/main/router.mjs";

const map = (
  source = "def run(item):\n    total=item*2\n    return total",
) => ({
  name: "One run",
  kind: "map",
  source,
  items: [200, 201, 202],
  blockSize: 1,
  timeout: 6,
  parallel: "auto",
});
const host = () => ({
  id: "worker-1",
  active: 0,
  draining: 0,
  accepting: true,
  inventory: { rustReady: true, nodeReady: true },
  profile: { python: "3.12", rust: { abi: 1 }, node: { version: "22.1" } },
  limits: { vmMiB: 256, target: { learned: true } },
  scaling: {
    adaptive: true,
    ageMs: 200,
    target: 4,
    ceiling: 8,
    sample: {
      seq: 1,
      cpus: 4,
      busy: 12,
      wait: 3,
      steal: 0,
      memory: 0,
      spanUs: 500000,
      waitUs: 15000,
      freeMiB: 3000,
    },
  },
});
const shape = workerShape(host(), "python");
const hint = {
  shape,
  runtime: "python",
  reason: "history",
  target: 6,
  runs: 1,
};
const pending = {
  waiting: 50,
  active: 0,
  parallel: "auto",
  advice: { "worker-1": hint },
};
const stamp = (seq, patch = {}) => ({
  ...host().scaling.sample,
  seq,
  ...patch,
});
const sample = (slots, change = {}) => ({
  ...stamp(1),
  full: true,
  slots,
  ceiling: 8,
  vmMiB: 256,
  ...change,
});
const traces = (n, slots = 6, change = {}) =>
  Array.from({ length: n }, () => sample(slots, change));
const tasks = Array.from({ length: 20 }, (_, i) => ({
  started: new Date(i * 100),
  attempts: 1,
  metrics: { worker: "worker-1", runtime: "python" },
  rows: [{ durationMs: 50, cpuMs: 2 }],
}));
const run = (rows, t = tasks) => measureWork(rows, t, new Date(0), shape);

test("related variable names and new values match without borrowing execution identity", async () => {
  const a = map(),
    b = {
      ...map("def run(x):\n    price = x * 2 # variant\n    return price"),
      items: [310, 301, 312],
      name: "Different",
    };
  const first = await describeWork(a),
    next = await describeWork(b, { runtime: "python" });
  assert.equal(first.signature, next.signature);
  assert.ok(
    compatible(
      { ...first, family: first.signature, count: a.items.length },
      { ...next, family: next.signature, count: b.items.length },
    ),
  );
  assert.notEqual(digest(a), digest(b));
  assert.ok(!JSON.stringify(first).includes("item"));
  for (const other of [
    map(a.source.replace("*2", "*3")),
    map("def run(x):\n    return abs(x)"),
    { ...a, items: ["250"] },
    { ...a, timeout: 2 },
  ]) {
    assert.notEqual(first.signature, (await describeWork(other)).signature);
  }
  assert.equal(
    await syntaxShape("def broken"),
    "source:" + digest("def broken"),
  );
  assert.match(
    await syntaxShape("def run(x):\n    return sum(i for i in x)"),
    /^source:/,
  );
  const { signature } = await describeWork({ ...a, items: [{ y: 2, x: 1 }] });
  assert.equal(
    signature,
    (await describeWork({ ...a, items: [{ x: 4, y: 6 }] })).signature,
  );
  assert.notEqual(
    signature,
    (await describeWork({ ...a, items: [{ x: 4, y: "6" }] })).signature,
  );
  const same = { family: "a", count: 64, scales: [1, 2, 3] };
  assert.ok(compatible(same, { ...same, count: 128, scales: [0, 2, 4] }));
  for (const change of [
    { family: "b" },
    { count: 129 },
    { count: 31 },
    { scales: [1, 2] },
    { scales: [1, 2, 5] },
  ])
    assert.equal(compatible(same, { ...same, ...change }), false);
});

test("Rust plan, reuse mode and Node suite boundaries survive workload grouping", async () => {
  const a = {
    ...map(),
    items: [
      [21, 22],
      [34, 11],
    ],
  };
  const route = {
    runtime: "rust",
    kernel: "sum",
    plan: { kernel: "sum" },
    abi: 1,
  };
  const key = async (spec, r = route) =>
    (await describeWork(spec, r)).signature;
  assert.notEqual(await key(a), await key({ ...a, reuse: true }));
  assert.notEqual(await key(a), await key(a, { ...route, abi: 2 }));
  assert.notEqual(await key(a), await key(a, { ...route, kernel: "max" }));
  const node = {
    kind: "verify",
    project: {
      repository: "one",
      commit: "abc",
      files: [{ path: "f", content: "123" }],
    },
    cases: [{ input: "a.js", expected: 1 }],
    timeout: 10,
  };
  const na = { runtime: "node", abi: "v4" };
  assert.equal(
    await key(node, na),
    await key({ ...node, project: { ...node.project, commit: "def" } }, na),
  );
  assert.notEqual(
    await key(node, na),
    await key(
      { ...node, project: { ...node.project, repository: "other" } },
      na,
    ),
  );
  assert.notEqual(
    await key(node, na),
    await key({ ...node, mode: "suite", provision: "snapshot" }, na),
  );
  const state = host();
  assert.notEqual(workerShape(state, "node"), workerShape(state, "rust"));
  state.inventory.rustReady = state.inventory.nodeReady = false;
  assert.equal(workerShape(state, "rust"), null);
  assert.equal(workerShape(state, "node"), null);
  state.profile.python = null;
  assert.equal(workerShape(state, "python"), null);
});

test("only complete, contiguous single-job windows can train a host", () => {
  const meter = new WorkMeter();
  const tick = (seq, patch = {}, s = stamp(seq)) =>
    meter.poll(s, {
      target: 4,
      used: 4,
      enabled: true,
      vmMiB: 256,
      ceiling: 8,
      ...patch,
    });
  tick(1);
  meter.assigned([{ job: "a" }]);
  tick(2);
  tick(2);
  tick(3);
  assert.deepEqual(
    meter.windows.map((x) => x.seq),
    [3],
  );
  meter.assigned([{ job: "b" }]);
  tick(4);
  tick(5);
  tick(6, { used: 0 });
  meter.assigned([{ job: "a" }, { job: "a" }]);
  tick(7);
  tick(9);
  tick(10, { enabled: false });
  tick(11);
  tick(12, {}, null);
  tick(13);
  tick(14, { vmMiB: 128 });
  tick(15, { ceiling: 6 });
  tick(16);
  tick(17, {}, stamp(17, { cpus: 8 }));
  tick(18);
  tick(19, { used: 3 });
  tick(20);
  assert.deepEqual(
    meter.windows.map((x) => [x.seq, x.owner, x.full]),
    [
      [3, "a", true],
      [19, "a", true],
      [20, "a", false],
    ],
  );
  for (let i = 21; i <= 520; i++) tick(i);
  assert.equal(meter.windows.length, 480);
  tick(521, { used: 0 });
  meter.assigned([{ job: "c" }]);
  tick(522);
  tick(523);
  assert.equal(meter.windows.at(-1).owner, "c");
});
test("measure queue p95, guest CPU and weighted host PSI separately", () => {
  const slow = run([
    sample(4, { spanUs: 1000000, waitUs: 300000, busy: 60 }),
    sample(4, { busy: 30, waitUs: 0 }),
  ]);
  assert.equal(slow.wait, 20);
  assert.equal(slow.busy, 50);
  assert.equal(slow.observedMs, 1500);
  assert.equal(slow.queueP95Ms, 1800);
  assert.equal(slow.guestCpuMs, 40);
  assert.equal(slow.guestElapsedMs, 1000);
  assert.equal(slow.basis, "short");
  assert.equal(run([]).busy, null);
  assert.equal(
    run(traces(6), [{ ...tasks[0], rows: null }]).guestCpuMs,
    undefined,
  );
  assert.equal(
    run(traces(6), [{ ...tasks[0], rows: [{ durationMs: 10, cpuMs: -1 }] }])
      .guestCpuMs,
    undefined,
  );
  for (const runtime of ["node", "rust"])
    assert.equal(
      run(
        traces(8),
        tasks.map((t) => ({ ...t, metrics: { runtime } })),
      ).guestCpuMs,
      undefined,
    );
});
test("require measured occupancy and demand, ignoring memory, steal and volatile phases", () => {
  const compute = { busy: 95, wait: 35, waitUs: 175000 };
  assert.equal(run(traces(8)).target, 6);
  assert.equal(run(traces(8, 4, compute)).target, 4);
  assert.equal(
    run(
      traces(8),
      tasks.map((t) => ({ ...t, started: new Date(50) })),
    ).target,
    4,
  );
  for (const patch of [
    { memory: 2 },
    { steal: 5 },
    { freeMiB: 100 },
    { full: false },
  ]) {
    assert.equal(run(traces(12, 6, patch)).target, null);
  }
  const overload = traces(6, 4, { busy: 98, wait: 68, waitUs: 340000 });
  assert.equal(run([...overload, ...traces(4, 3, { busy: 85 })]).target, 3);
  assert.equal(run([...overload, ...traces(6)]).basis, "mixed");
  assert.equal(run([...overload, ...traces(2, 3, { busy: 85 })]).target, 4);
  assert.equal(run(traces(5, 8), tasks.slice(0, 6)).target, null);
});

test("cap a single prior, do not mix incompatible runs, and respect live host limits", () => {
  const light = run(traces(12, 8)),
    base = run(traces(12, 4)),
    mixed = { ...base, basis: "mixed", target: null };
  assert.equal(forecast([], 4, 8).reason, "unseen");
  assert.equal(forecast([light], 4, 8).target, 6);
  assert.equal(forecast(Array(10).fill(light), 4, 8).runs, 5);
  assert.equal(forecast([light, light], 4, 8).target, 7);
  assert.equal(forecast([light, light], 4, 5).target, 5);
  assert.equal(forecast([base], 4, 8).reason, "baseline");
  for (const rows of [
    [mixed],
    [base, mixed],
    [mixed, base],
    [light, base],
    [base, light],
  ])
    assert.equal(forecast(rows, 4, 8).reason, "conflict");
  const n = host();
  assert.equal(offer(pending, n, hint).target, 6);
  for (const state of [
    { active: 1 },
    { draining: 1 },
    { accepting: false },
    { scaling: {} },
  ])
    assert.equal(offer(pending, { ...host(), ...state }, hint), null);
  for (const row of [
    { owners: ["worker-1"] },
    { waiting: 0 },
    { cancelling: true },
    { away: 1 },
    { retrying: true },
  ])
    assert.equal(offer({ ...pending, ...row }, n, hint), null);
  for (const sample of [
    { wait: 12 },
    { steal: 4 },
    { memory: 1 },
    { busy: 55 },
  ]) {
    const state = host();
    Object.assign(state.scaling.sample, sample);
    assert.equal(offer(pending, state, hint).reason, "busy");
  }
  for (const patch of [{ ageMs: 1300 }, { memoryHold: true }, { target: 3 }]) {
    const state = host();
    Object.assign(state.scaling, patch);
    assert.equal(offer(pending, state, hint).reason, "busy");
  }
  for (const row of [
    { waiting: 11 },
    { parallel: 3 },
    { parallel: "7", active: 4 },
  ]) {
    assert.equal(offer({ ...pending, ...row }, n, hint).reason, "bounded");
  }
  for (const target of [0, 4.1, 12, null]) {
    assert.equal(offer(pending, n, { ...hint, target }).reason, "bounded");
  }
  n.scaling.sample.freeMiB = 1400;
  assert.equal(offer(pending, n, hint).reason, "bounded");
  n.scaling.target = 7;
  assert.equal(offer(pending, n, { ...hint, reason: "unseen" }).target, 4);
  n.scaling.sample.cpus = 6;
  assert.equal(offer(pending, n, hint), null);
  n.limits.target.learned = false;
  assert.equal(workerShape(n, "python"), null);
});
test("worker history is independent, disabled policies preserve legacy results", async () => {
  const state = host(),
    real = {
      desired: { learned: true },
      status: () => state,
      meter: {
        period: "period-a",
        windows: traces(8).map((s) => ({ ...s, owner: "a" })),
      },
    };
  const history = new WorkHistory([real]);
  const obj = map();
  const c = {
    async query() {
      return { rows: [] };
    },
  };
  const signature = await history.identify(obj);
  const w = await history.prepare(c, signature, obj, 20);
  const job = { id: "a", workload: w, created: new Date(0) };
  assert.equal(history.offers([pending])["worker-1"].target, 6);
  assert.deepEqual(history.offers([pending, pending]), {});
  assert.equal(history.observed(job, tasks, "cancelled"), null);
  assert.equal(
    history.observed(job, [{ ...tasks[0], attempts: 2 }], "succeeded"),
    null,
  );
  assert.equal(
    history.observed(job, [{ ...tasks[0], error: "retry" }], "succeeded"),
    null,
  );
  assert.equal(
    history.observed(
      job,
      [{ ...tasks[0], metrics: { runtime: "rust" } }],
      "succeeded",
    ),
    null,
  );
  const observed = history.observed(job, tasks, "succeeded", 5500);
  assert.equal(observed["worker-1"].target, 6);
  w.observed = observed;
  const records = {
    query: async () => ({ rows: [{ workload: w, elapsedMs: 4900 }] }),
  };
  assert.equal(
    (await history.prepare(records, signature, obj, 25)).advice["worker-1"]
      .target,
    6,
  );
  state.limits.vmMiB = 192;
  assert.equal(
    (await history.prepare(records, signature, obj, 25)).advice["worker-1"]
      .reason,
    "unseen",
  );
  assert.deepEqual(history.observed(job, tasks, "succeeded"), {});
  state.accepting = false;
  assert.deepEqual(
    (await history.prepare(records, signature, obj, 22)).advice,
    {},
  );
  real.desired.learned = false;
  assert.equal(history.identify(obj), null);
  assert.equal(await history.prepare(c, null, obj, 5), null);
  publicWork({});
  job.events = [
    { event: "leased", data: { worker: "worker-1", start: { target: 4 } } },
    { event: "leased", data: { worker: "worker-1", start: { target: 7 } } },
  ];
  publicWork(job);
  assert.deepEqual(job.workload.starts["worker-1"], { target: 4 });
  assert.ok(!("shape" in job.workload.observed["worker-1"]));
  assert.ok(!("family" in job.workload));
});
test("learned starts never bypass adaptive mode, and subsequent live pressure still drains", () => {
  const limits = { vmMiB: 256, budgetMiB: 2048, revision: 0 };
  for (const extra of [
    { learned: true },
    { adaptive: false, learned: true },
    { adaptive: true, learned: 1 },
  ]) {
    assert.throws(() => validateLimits({ ...limits, ...extra }, 4096));
  }
  assert.ok(
    validateLimits({ ...limits, adaptive: true, learned: true }, 4096).learned,
  );
  assert.equal(
    validateLimits({ ...limits, learned: false }, 4096).learned,
    false,
  );
  let now = 0;
  const a = new Admission(() => now);
  const step = (seq, patch, settings = {}) => {
    now += 500;
    a.update(stamp(seq, patch), {
      adaptive: true,
      max: 8,
      used: 0,
      vmMiB: 256,
      queued: true,
      ...settings,
    });
  };
  step(1, {}, { adaptive: false });
  a.start(hint);
  assert.equal(a.limit, 8);
  step(2);
  a.start();
  a.start({ ...hint, target: 9 });
  assert.equal(a.limit, 4);
  a.start(hint);
  assert.equal(a.limit, 6);
  for (const i of [3, 4])
    step(i, { busy: 96, wait: 70, waitUs: 350000 }, { used: 6 });
  assert.equal(a.limit, 4);
  assert.equal(a.status(6).excess, 2);
  a.start({ ...hint, reason: "unseen", target: 7 });
  assert.equal(a.limit, 4);
  a.start(hint);
  a.start({ reason: "unseen", target: 4 });
  assert.equal(a.limit, 4);
  now += 2600;
  assert.equal(a.status(6).target, 1);
});

test("Python duty distinguishes a changing job from overhead at an oversized VM count", () => {
  const usage = (value) =>
    tasks.map((task, index) => ({
      ...task,
      rows: [{ durationMs: 1000, cpuMs: value(index) }],
    }));
  const low = usage(() => 35),
    math = usage(() => 955),
    mixed = usage((i) => (i % 2 ? 35 : 955));
  const overhead = [
    ...traces(7, 5),
    ...traces(6, 7, { busy: 97, wait: 52, waitUs: 260000 }),
  ];
  const measured = run(overhead, low);
  assert.equal(measured.guestPattern, "waiting");
  assert.equal(measured.guestCpuPct, 3.5);
  assert.equal(measured.target, 5);
  assert.equal(run(overhead, mixed).basis, "mixed");
  assert.equal(run(traces(8, 7), math).target, 4);
  assert.equal(run(overhead, math).guestPattern, "compute");
  assert.equal(
    run(
      overhead,
      usage(() => 430),
    ).guestPattern,
    undefined,
  );
  assert.equal(
    run(
      overhead,
      usage(() => 430),
    ).basis,
    "mixed",
  );
  assert.equal(
    run(traces(8, 6), [
      ...low,
      { ...low[0], phase: "replay", started: new Date(100000) },
    ]).queueP95Ms,
    1800,
  );
  assert.equal(
    run(
      traces(6),
      low.map((t) => ({ ...t, phase: "replay" })),
    ).queueP95Ms,
    null,
  );
  assert.equal(
    run(
      traces(6),
      low.map((t) => ({ ...t, rows: [{ durationMs: 0, cpuMs: 0 }] })),
    ).guestCpuPct,
    undefined,
  );
});

test("profile families keep input structure and VM grouping separate", async () => {
  const basic = map();
  const inputs = (v) => describeWork({ ...basic, items: [v] });
  const shapes = await Promise.all(
    [null, [], [null], { v: null }, { v: [] }, { v: 1 }].map(inputs),
  );
  assert.equal(new Set(shapes.map((s) => s.signature)).size, shapes.length);
  const h = new WorkHistory([{ desired: { learned: true }, status: host }]);
  const spec = {
    kind: "suite",
    timeout: 30,
    project: {
      repository: "org/project",
      files: [{ path: "suite.js", text: "" }],
      packages: [{}],
    },
    cases: [1, 2, 3].map((k) => ({ input: "test" + k, expected: true })),
  };
  const sig = await h.identify(spec, { runtime: "node" });
  const query = async () => ({ rows: [] });
  const grouped = await h.prepare({ query }, sig, spec, 1);
  assert.equal(
    grouped.family,
    (await h.prepare({ query }, sig, { ...spec, filesPerVm: 3 }, 1)).family,
  );
  assert.notEqual(
    grouped.family,
    (await h.prepare({ query }, sig, { ...spec, filesPerVm: 1 }, 3)).family,
  );
  const missing = {
    query: async () => ({ rows: [{ workload: { ...grouped, observed: {} } }] }),
  };
  const attempt = await h.prepare(missing, sig, spec, 1);
  assert.equal(attempt.advice["worker-1"].reason, "unseen");
  const job = { workload: attempt, events: [] };
  publicWork(job);
  assert.deepEqual(job.workload, { starts: {}, observed: {} });
});

test("mixed host evidence vetoes a prior positive even if another worker is quiet", async () => {
  const node = host();
  const h = new WorkHistory([
    { desired: { learned: true }, status: () => node },
  ]);
  const sig = await h.identify(map());
  const profile = await h.prepare(
    { query: async () => ({ rows: [] }) },
    sig,
    map(),
    20,
  );
  const rows = ["headroom", "mixed"].map((basis) => ({
    elapsedMs: 3000,
    workload: {
      ...profile,
      observed: {
        "worker-1": {
          shape,
          basis,
          target: basis === "mixed" ? null : 6,
          busy: 55,
          wait: 13,
          queueP95Ms: 4200,
          observedMs: 3000,
        },
      },
    },
  }));
  const next = await h.prepare(
    { query: async () => ({ rows }) },
    sig,
    map(),
    20,
  );
  assert.equal(next.advice["worker-1"].reason, "conflict");
  assert.equal(next.advice["worker-1"].target, 4);
});

test("overlap, reconnection and low coverage keep visible diagnostics out of the next forecast", async () => {
  const n = host(),
    meter = new WorkMeter();
  const h = { desired: { learned: true }, status: () => n, meter };
  const history = new WorkHistory([h]);
  const blank = { query: async () => ({ rows: [] }) };
  const spec = map(),
    sig = await history.identify(spec);
  const start = () => history.prepare(blank, sig, spec, 20);
  const w = await start(),
    job = { id: "a", workload: w, created: new Date(0) };
  meter.assigned([{ job: "a" }]);
  meter.windows = traces(8).map((r) => ({ ...r, owner: "a" }));
  const sample = (duration) =>
    history.observed(job, tasks, "succeeded", duration)[n.id];
  assert.equal(sample(8000).target, 6);
  const partial = sample(8001);
  assert.equal(partial.target, null);
  assert.equal(partial.basis, "partial");
  assert.equal(partial.observedMs, 4000);
  const full = sample(5000);
  const predict = async (observation, elapsedMs) => {
    const cur = { ...w, observed: { [n.id]: observation } };
    const c = { query: async () => ({ rows: [{ workload: cur, elapsedMs }] }) };
    return (await history.prepare(c, sig, spec, 20)).advice[n.id];
  };
  assert.equal((await predict(full, 8000)).target, 6);
  assert.equal((await predict(full, 8001)).reason, "unseen");
  meter.assigned([{ job: "b" }]);
  assert.equal(meter.period, null);
  const during = await start();
  assert.equal(during.periods[n.id], null);
  const shared = sample(5000);
  assert.equal(shared.target, null);
  assert.equal(shared.basis, "shared");
  assert.equal(shared.queueP95Ms, full.queueP95Ms);
  assert.equal(shared.busy, full.busy);
  assert.equal((await predict(shared, 5000)).reason, "unseen");
  meter.poll(null, { used: 0, enabled: false });
  assert.ok(meter.period);
  assert.notEqual(meter.period, w.periods[n.id]);
  assert.equal(sample(5000).basis, "shared");
  assert.equal(
    history.observed({ ...job, workload: during }, tasks, "succeeded", 5000)[
      n.id
    ].target,
    null,
  );
  const later = await start();
  job.workload = later;
  assert.equal(sample(5000).target, 6);
  h.meter = new WorkMeter();
  assert.equal(sample(5000).basis, "shared");
  job.events = [];
  publicWork(job);
  assert.deepEqual(job.workload, { starts: {}, observed: {} });
});

test("100,000 seeded combinations cannot use history to exceed live admission constraints", () => {
  // A repeatable exercise of the scheduling functions, with no host or VM.
  // Use only independent upper bounds as the oracle, never an expected start.
  let seed = 281226;
  function draw(limit) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  }
  let raised = 0,
    reduced = 0;
  for (let i = 0; i < 100000; i++) {
    const cpus = 1 + draw(8),
      ceiling = 1 + draw(16),
      base = Math.min(ceiling, cpus),
      vmMiB = [128, 256, 512, 1024][draw(4)];
    const s = {
      cpus,
      busy: draw(68),
      wait: draw(15),
      memory: 0.1 * draw(12),
      steal: draw(5),
      freeMiB: draw(24) * vmMiB,
    };
    const scaling = {
      ceiling,
      sample: s,
      adaptive: true,
      ageMs: draw(1550),
      target: draw(8) ? base : Math.max(1, base - 1),
      memoryHold: !draw(12),
    };
    const n = {
      ...host(),
      active: !draw(15) ? 1 : 0,
      draining: !draw(15) ? 1 : 0,
      scaling,
    };
    n.limits.vmMiB = vmMiB;
    const row = {
      owners: draw(15) ? [] : [n.id],
      cancelling: !draw(15),
      away: !draw(15),
      waiting: draw(52),
      retrying: !draw(15),
      parallel: draw(2) ? "auto" : 1 + draw(24),
      active: draw(6),
    };
    const evidence = Array.from({ length: 1 + draw(9) }, () => ({
      target: Math.max(1, base + (i % 2 ? 1 + draw(8) : -1)),
      busy: draw(100),
      wait: draw(100),
      queueP95Ms: 750 + draw(5000),
    }));
    const prior = {
      ...forecast(evidence, base, ceiling),
      shape: workerShape(n, "python"),
      runtime: "python",
    };
    assert.ok(
      prior.target <= Math.min(ceiling, base + (evidence.length === 1 ? 2 : 3)),
    );
    assert.equal(prior.runs, Math.min(evidence.length, 5));
    const result = offer(row, n, prior);
    if (!result) continue;
    assert.ok(
      !n.active &&
        !n.draining &&
        !row.owners.length &&
        !row.cancelling &&
        !row.away &&
        row.waiting &&
        !row.retrying,
    );
    assert.ok(result.target >= 1 && result.target <= ceiling);
    if (result.target < base) reduced++;
    if (result.target <= base) continue;
    raised++;
    assert.equal(result.reason, "history");
    assert.ok(
      !scaling.memoryHold && scaling.target >= base && scaling.ageMs <= 1250,
    );
    assert.ok(s.busy < 55 && s.wait < 12 && s.memory < 1 && s.steal < 4);
    assert.ok(
      s.freeMiB >= vmMiB * result.target && row.waiting >= result.target * 2,
    );
    assert.ok(
      row.parallel === "auto" || row.parallel >= row.active + result.target,
    );
    assert.ok(
      result.target <= Math.max(...evidence.slice(0, 5).map((o) => o.target)),
    );
  }
  assert.ok(
    raised > 500 && reduced > 500,
    "Exercise both changes to the baseline",
  );
});

test("a burst of distinct Python functions may skip profiling without poisoning later matches", async () => {
  const program = (i) =>
    "def run(profile" + i + "):\n    return profile" + i + " + 82913";
  const sources = Array.from({ length: 32 }, (_, i) => program(i));
  const burst = await Promise.all(sources.map((s) => syntaxShape(s)));
  const parsed = burst.filter((s) => s.startsWith("ast:"));
  assert.equal(parsed.length, 3);
  assert.equal(new Set(parsed).size, 1);
  for (const [i, key] of burst.entries()) {
    if (!key.startsWith("ast:"))
      assert.equal(key, "source:" + digest(sources[i]));
  }
  // The first deferred source is now eligible for analysis. A repeated
  // burst of this single program shares the new in-flight parse.
  const source = sources[burst.findIndex((s) => s.startsWith("source:"))];
  const again = await Promise.all(
    Array.from({ length: 32 }, () => syntaxShape(source)),
  );
  assert.ok(again.every((value) => value === parsed[0]));
});

test("rank whole starting plans by repeated completion time, ignoring accidental records", () => {
  const ids = ["worker-1", "worker-2"];
  const series = (a, b, ...times) =>
    times.map((elapsedMs) => ({
      elapsedMs,
      initial: { "worker-2": b, "worker-1": a },
    }));
  const base = series(4, 4, 1000, 1110, 1020, 1040);
  const fast = series(4, 7, 800, 820, 860, 3000);
  const luck = series(7, 4, 31, 34);
  const best = rankStarts([...base, ...fast, ...luck], ids);
  assert.deepEqual(best, {
    limits: { "worker-1": 4, "worker-2": 7 },
    runs: 4,
    medianMs: 840,
    nextLimits: { "worker-1": 4, "worker-2": 4 },
    nextMedianMs: 1030,
    nextRuns: 4,
  });
  assert.deepEqual(
    rankStarts([...fast, ...base].reverse(), ids.slice().reverse()),
    best,
  );
  assert.equal(rankStarts([...base, ...luck], ids), null);
  assert.equal(
    rankStarts([...base, ...series(4, 7, 1010, 1020, 1030)], ids),
    null,
  );
  assert.equal(
    rankStarts([...base, ...series(4, 7, 100, 700, 1300)], ids),
    null,
  );
  assert.equal(
    rankStarts([...base, ...fast, { initial: {}, elapsedMs: 0 }], []),
    null,
  );
  for (const initial of [
    null,
    {},
    { "worker-1": 7 },
    { "worker-1": 4, "worker-2": 7, other: 2 },
    { "worker-1": 0, "worker-2": 4 },
    { "worker-1": 1.5, "worker-2": 4 },
  ]) {
    assert.equal(
      rankStarts([...base, ...fast.map((x) => ({ ...x, initial }))], ids),
      null,
    );
  }
  assert.equal(
    rankStarts([...base, ...series(4, 7, 5, 10, NaN, -20, 0, Infinity)], ids),
    null,
  );
});

test("recorded first leases can beat a higher CPU forecast only under matching conditions", async () => {
  const states = [host(), { ...host(), id: "worker-2" }];
  const fleet = new WorkHistory(
    states.map((n) => ({
      status: () => n,
      desired: { learned: true },
      meter: { period: "one" },
    })),
  );
  const obj = {
    ...map(),
    items: Array.from({ length: 48 }, (_, i) => 200 + i),
  };
  const signature = await fleet.identify(obj);
  const history = [];
  const db = { query: async () => ({ rows: history }) };
  const prepare = (spec = obj, count = 48, sole = true) =>
    fleet.prepare(db, signature, spec, count, sole);
  const original = await prepare();
  assert.ok(original.cohort);
  const observation = Object.fromEntries(
    states.map((n) => [
      n.id,
      {
        ...run(traces(28, 7)),
        shape: workerShape(n, "python"),
      },
    ]),
  );
  const add = (a, b, elapsedMs) =>
    history.push({
      elapsedMs,
      workload: structuredClone({
        ...original,
        initial: { "worker-1": a, "worker-2": b },
        observed: observation,
      }),
    });
  for (const ms of [12050, 12000, 11900]) add(4, 7, ms);
  for (const ms of [14000, 14020, 13970]) add(7, 7, ms);
  add(6, 6, 11150);
  const picked = await prepare();
  assert.equal(picked.advice["worker-1"].target, 7);
  assert.equal(picked.timing.medianMs, 12000);
  const queue = { ...pending, advice: picked.advice, timing: picked.timing };
  const accepted = fleet.offers([queue]);
  assert.deepEqual(
    Object.values(accepted).map((a) => a.target),
    [4, 7],
  );
  assert.equal(accepted["worker-1"].timing.runs, 3);
  const partial = fleet.offers([
    { ...queue, owners: ["worker-1"], active: 4, waiting: 44 },
  ]);
  assert.deepEqual(Object.keys(partial), ["worker-2"]);
  assert.equal(partial["worker-2"].target, 7);
  assert.deepEqual(fleet.offers([queue, queue]), {});
  for (const change of [
    { waiting: 8 },
    { parallel: "5" },
    { parallel: "8" },
    { retrying: true },
    { away: 1 },
  ]) {
    assert.ok(
      Object.values(fleet.offers([{ ...queue, ...change }])).every(
        (a) => !a.timing,
      ),
    );
  }
  const busy = states[1].scaling.sample;
  busy.wait = 42;
  const fallback = fleet.offers([queue]);
  assert.equal(fallback["worker-2"].reason, "busy");
  assert.ok(!fallback["worker-1"].timing);
  busy.wait = 3;
  states[1].limits.vmMiB = 192;
  assert.equal((await prepare()).timing, undefined);
  assert.ok(!fleet.offers([queue])["worker-1"].timing);
  states[1].limits.vmMiB = 256;
  assert.equal((await prepare({ ...obj, parallel: 12 })).timing, undefined);
  assert.equal(
    (await prepare({ ...obj, items: obj.items.slice(1) })).timing,
    undefined,
  );
  assert.equal((await prepare(obj, 47)).timing, undefined);
  assert.equal((await prepare(obj, 48, false)).cohort, undefined);
  assert.equal((await prepare({ ...obj, reuse: true })).cohort, undefined);
  assert.equal((await prepare({ ...obj, kind: "verify" })).cohort, undefined);
  states[1].draining = 1;
  assert.equal((await prepare()).cohort, undefined);
  states[1].draining = 0;
  const trial = history[0].workload;
  const replace = trial.observed["worker-2"];
  for (const change of [
    { target: null, basis: "mixed" },
    { target: 4, basis: "baseline" },
    { observedMs: 1 },
    { shape: "changed" },
    { leases: 3 },
  ]) {
    trial.observed["worker-2"] = { ...replace, ...change };
    assert.equal((await prepare()).timing, undefined);
  }
  trial.observed["worker-2"] = replace;
  assert.ok((await prepare()).timing);
  trial.observed["worker-1"].guestPattern = "waiting";
  history[3].workload.observed["worker-2"].guestPattern = "compute";
  assert.equal((await prepare()).timing, undefined);
  delete history[3].workload.observed["worker-2"].guestPattern;
  assert.ok((await prepare()).timing);
  delete trial.initial["worker-1"];
  assert.equal((await prepare()).timing, undefined);
});
