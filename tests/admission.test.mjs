import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Admission, reading } from "../app/main/admission.mjs";
import { LoadSampler, counters, difference } from "../app/worker/load.mjs";
import { WorkerFleet } from "../app/main/hub.mjs";
import { validateLimits, sameLimits } from "../app/shared/limits.mjs";

function proc(n) {
  const row = [25, 5, 20, 35, 5, 2, 3, 5, 25, 5].map((x) => n * x);
  return {
    stat: "cpu  " + row.join(" ") + "\ncpu0 1 2\ncpu1 2 3\nintr 0\n",
    "pressure/cpu":
      "some avg10=0.40 avg60=0.20 avg300=0.50 total=" +
      125000 * n +
      "\nfull avg10=0 total=0\n",
    "pressure/memory": "some avg10=0.00 total=" + 5000 * n + "\n",
    meminfo: "MemTotal:        8388608 kB\nMemAvailable:   7340032 kB\n",
  };
}
test("the default proc reader waits for a complete interval and tolerates unsupported hosts", () => {
  const local = new LoadSampler();
  assert.equal(local.poll(), null);
  assert.equal(local.seq, 0);
});
test("CPU accounting includes guest time once and PSI records actual wall time blocked", () => {
  let n = 0,
    at = 1,
    reads = 0,
    missing = false;
  const sampler = new LoadSampler(
    (path) => {
      reads++;
      if (missing) throw Error("unavailable");
      return proc(n)[path];
    },
    () => at,
  );
  assert.equal(sampler.poll(), null);
  n++;
  at += 499999;
  assert.equal(sampler.poll(), null);
  assert.equal(reads, 4);
  at++;
  const first = sampler.poll();
  assert.deepEqual(first, {
    seq: 1,
    cpus: 2,
    busy: 55,
    steal: 5,
    wait: 25,
    waitUs: 125000,
    memory: 1,
    spanUs: 500000,
    freeMiB: 5120,
  });
  assert.deepEqual(reading(first), first);
  assert.equal(sampler.poll(), first);
  n += 2;
  at += 1000000;
  assert.deepEqual(sampler.poll(), {
    ...first,
    seq: 2,
    waitUs: 250000,
    spanUs: 1000000,
  });
  at += 3000000;
  n++;
  assert.equal(sampler.poll(), null);
  missing = true;
  at += 500000;
  assert.equal(sampler.poll(), null);
  missing = false;
  at += 500000;
  n++;
  assert.equal(sampler.poll(), null);
  at += 500000;
  n++;
  assert.equal(sampler.poll().seq, 3);
});
test("rebase after counter rollbacks, hotplug, impossible deltas and broken procfs", () => {
  const a = counters((f) => proc(2)[f]),
    b = counters((f) => proc(3)[f]);
  for (const f of ["stat", "pressure/cpu", "pressure/memory", "meminfo"]) {
    assert.throws(() => counters((k) => (k === f ? "bad" : proc(2)[k])));
  }
  for (const bad of [
    a,
    { ...b, cpu: 1 },
    { ...b, cpus: 5 },
    { ...b, cpu: 870000 },
    { ...b, memory: 0 },
    { ...b, ticks: [...b.ticks.slice(0, 4), 0, ...b.ticks.slice(5)] },
  ])
    assert.equal(difference(a, bad, 500000), null);
  assert.equal(difference(a, { ...b, cpu: a.cpu + 501000 }, 500000).wait, 100);
  assert.equal(difference(a, b, 2000001), null);
  assert.equal(difference(a, b, 499999), null);
});

const sample = (seq, { busy = 45, wait = 3, ...rest } = {}) => ({
  seq,
  cpus: 4,
  spanUs: 500000,
  waitUs: 5000 * wait,
  busy,
  wait,
  steal: 0,
  memory: 0,
  freeMiB: 8192,
  ...rest,
});
const high = { busy: 98, wait: 55 };
const mild = { busy: 95, wait: 23 };
function model(overrides = {}) {
  let now = 0,
    seq = 0;
  const controller = new Admission(() => now);
  function step(measure = {}, params = {}, dt = 500) {
    now += dt;
    const data =
      measure === null ? null : sample(measure.seq ?? ++seq, measure);
    const config = {
      adaptive: true,
      max: 8,
      used: 4,
      vmMiB: 256,
      queued: true,
      ...overrides,
      ...params,
    };
    controller.update(data, config);
    return controller.status(config.used);
  }
  return { step, controller, advance: (delta) => (now += delta) };
}
test("count independent samples, keep a loaded but productive CPU, and require eligible demand", () => {
  const a = model();
  for (let i = 0; i < 8; i++) assert.equal(a.step(mild).target, 4);
  for (let i = 0; i < 10; i++)
    assert.equal(a.step({}, { queued: false }).target, 4);
  for (let i = 0; i < 10; i++) assert.equal(a.step({}, { used: 2 }).target, 4);
  for (let i = 0; i < 15; i++)
    assert.equal(a.step({}, { available: false }).target, 4);
  const good = a.step();
  for (let i = 0; i < 100; i++)
    assert.equal(a.step({ seq: good.sample.seq }, {}, 1).target, 4);
  assert.equal(a.step().target, 4);
  assert.equal(a.step().target, 5);
  assert.equal(a.step({}, { used: 5 }).target, 5);
  assert.equal(a.step({}, { used: 5 }).target, 5);
  assert.equal(a.step({}, { used: 5 }).target, 5);
  assert.equal(a.step({}, { used: 5 }).target, 6);
  assert.equal(a.controller.status(5).changes.at(-1).reason, "demand");
});
test("short provisioning spikes allow growth only across a contiguous low-pressure period", () => {
  const a = model(),
    b = model(),
    c = model();
  // A single peak between quiet intervals: 53.3% average utilization, 18% PSI.
  const burst = { busy: 86, wait: 46 };
  assert.equal(a.step({ busy: 17, wait: 2 }).target, 4);
  assert.equal(a.step(burst).target, 4);
  assert.equal(a.step({ busy: 57, wait: 6 }).target, 5);
  b.step();
  b.step();
  assert.equal(b.step({}, {}, 3000).target, 4);
  assert.equal(b.step().target, 4);
  assert.equal(b.step().target, 5);
  c.step();
  c.step();
  assert.equal(c.step({ seq: 9 }).target, 4);
  const d = model();
  // Long blocked interval has more influence than two short idle intervals.
  d.step({ busy: 85, wait: 40, waitUs: 800000, spanUs: 2000000 }, {}, 2000);
  d.step();
  assert.equal(d.step().target, 4);
});
test("back off on sustained CPU, guest steal and memory pressure, without cancelling leases", () => {
  for (const [reason, load] of [
    ["cpu", high],
    ["memory", { memory: 3 }],
    ["steal", { steal: 13 }],
  ]) {
    const a = model();
    assert.equal(a.step(load).target, 4);
    assert.equal(a.step(mild).target, 4);
    assert.equal(a.step(load).target, 4);
    const result = a.step(load);
    assert.equal(result.target, 3);
    assert.equal(result.reason, reason);
    assert.equal(result.excess, 1);
    for (let i = 0; i < 3; i++) assert.equal(a.step(load).target, 3);
    assert.equal(a.step(load).target, 2);
    for (let i = 0; i < 15; i++) assert.ok(a.step(load).target >= 1);
    assert.equal(a.step(load).target, 1);
    for (let i = 0; i < 4; i++)
      assert.equal(a.step({}, { used: 1 }).target, i >= 2 ? 2 : 1);
  }
});
test("a low-memory host pauses leases and a disabled worker remains bounded by the configured ceiling", () => {
  const a = model({ used: 0 });
  assert.equal(a.step({ freeMiB: 550 }).target, 2);
  const hold = a.step({ freeMiB: 150 });
  assert.equal(hold.memoryHold, true);
  assert.equal(hold.target, 1);
  for (let i = 0; i < 20; i++)
    assert.equal(a.step({}, { adaptive: false, max: 3 }).target, 3);
  assert.equal(a.step(null, { adaptive: false, max: 2 }).target, 2);
  assert.equal(a.step({}, { max: 2 }).target, 2);
  assert.equal(a.step({}, { max: 1 }).target, 1);
  const small = model({ max: 1, used: 1 });
  for (let i = 0; i < 50; i++) assert.equal(small.step().target, 1);
});
test("missing, stale, replayed or out-of-range samples fail safe and are never interpreted as headroom", () => {
  const a = model();
  assert.equal(a.step(null).target, 1);
  const valid = a.step();
  assert.equal(valid.target, 4);
  a.advance(2501);
  assert.equal(a.controller.status(3).target, 1);
  assert.equal(a.step({ seq: valid.sample.seq }).sample, null);
  assert.equal(a.step({ seq: 0 }).target, 1);
  for (const v of [
    { cpus: 0 },
    { seq: 2.2 },
    { busy: -5 },
    { spanUs: 3 },
    { waitUs: 20 },
    { memory: 101 },
    { steal: 95 },
    { freeMiB: -1 },
    { busy: null },
    { busy: Infinity },
  ]) {
    assert.equal(reading(sample(2, v)), null);
    assert.equal(a.step(v).target, 1);
  }
  const restored = a.step();
  assert.equal(restored.target, 4);
  assert.equal(restored.reason, "baseline");
  assert.ok(!Object.hasOwn(reading(sample(3, { secret: "x" })), "secret"));
  assert.equal(a.step({ seq: restored.sample.seq - 1 }).target, 1);
});
test("an idle worker forgets old pressure without increasing slots above the CPU baseline", () => {
  const a = model();
  a.step(high);
  a.step(high);
  for (let i = 0; i < 10; i++)
    assert.equal(a.step({}, { used: 0, queued: false }).target, 3);
  const reset = a.step({}, { used: 0, queued: false });
  assert.equal(reset.target, 4);
  assert.equal(reset.reason, "idle");
  for (let i = 0; i < 25; i++)
    assert.equal(a.step({}, { used: 0, queued: false }).target, 4);
});
test("strictly typed adaptive edits are independent from guest shape recapture", () => {
  const old = { budgetMiB: 2048, vmMiB: 256, revision: 7 };
  for (const v of ["true", 0, null, [], undefined])
    assert.throws(() => validateLimits({ ...old, adaptive: v }, 4096));
  for (const adaptive of [true, false]) {
    const next = { ...old, adaptive };
    assert.deepEqual(validateLimits(next, 4096), next);
    assert.ok(sameLimits(old, next));
  }
});

test("over-target leases keep heartbeats while only a peer with headroom can take new work", async () => {
  const reads = [],
    watch = [],
    replies = [];
  const queue = {
    hasDemand: () => true,
    take: async (n, boot, canRust, who) => {
      reads.push([who, n]);
      return [];
    },
  };
  const store = {
    recover: async () => {},
    heartbeat: async (ids, { worker }) => {
      const workerState = fleet.status().nodes.find((n) => n.id === worker);
      watch.push([
        worker,
        ids.length,
        workerState.draining,
        workerState.slots,
        workerState.scaling.target,
        workerState.scaling.excess,
        workerState.accepting,
      ]);
      return [];
    },
  };
  const fleet = new WorkerFleet(store, queue, true);
  const ids = Array.from({ length: 8 }, () => randomUUID());
  async function play(index, frames) {
    const w = fleet.nodes[index];
    w.desired = { vmMiB: 256, budgetMiB: 2048, revision: 1, adaptive: true };
    await w.serve({
      destroy() {},
      write(line) {
        replies.push(JSON.parse(line));
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(
          JSON.stringify({
            op: "hello",
            boot: randomUUID(),
            slots: 8,
            profile: { memoryMiB: 256 },
          }) + "\n",
        );
        for (const [
          seq,
          used,
          measurement,
          draining = 0,
          headroom = 8,
        ] of frames) {
          const msg = {
            op: "poll",
            leases: ids.slice(0, used - draining),
            draining,
            headroom,
            load: sample(seq, measurement),
            limits: {
              vmMiB: 256,
              ceilingMiB: 4096,
              budgetMiB: 2048,
              maxVMs: 8,
              reserved: used,
              reservedMiB: 256 * used,
            },
            inventory: {
              checkedAt: new Date().toISOString(),
              templateReady: true,
            },
            events: [],
          };
          yield Buffer.from(JSON.stringify(msg) + "\n");
        }
      },
    });
  }
  try {
    await play(0, [
      [1, 4, high],
      [2, 4, high],
      [2, 4, high, 1],
      [3, 3, mild, 1],
      [4, 2, mild],
    ]);
    assert.deepEqual(reads, [["worker-1", 1]]);
    assert.deepEqual(watch[2], ["worker-1", 3, 1, 4, 3, 1, true]);
    await play(1, [
      [1, 4, {}],
      [2, 4, {}],
      [3, 4, {}],
      [4, 2, {}, 0, 1],
    ]);
    assert.deepEqual(reads.slice(1), [
      ["worker-2", 1],
      ["worker-2", 1],
    ]);
    const state = fleet.status();
    assert.equal(state.targetSlots, 8);
    assert.equal(state.readySlots, 8);
    assert.deepEqual(
      state.nodes.map((n) => n.scaling.target),
      [3, 5],
    );
    assert.ok(replies.every((r) => !r.cancel?.length));
    const trace = fleet.history("worker-1");
    assert.deepEqual(
      trace.history.map((r) => r.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      trace.history.map((r) => r.excess),
      [0, 1, 0, 0],
    );
    assert.ok(ids.every((id) => !JSON.stringify(trace).includes(id)));
    assert.throws(
      () => fleet.history("worker-0"),
      (e) => e.status === 404,
    );
    await play(0, [[1, 0, { freeMiB: 127 }]]);
    assert.equal(fleet.status().readySlots, 5);
    assert.equal(fleet.status().nodes[0].accepting, false);
    assert.equal(reads.length, 3);
    assert.equal(fleet.history("worker-1").history.length, 1);
    await play(
      0,
      Array.from({ length: 265 }, (_, i) => [i + 1, 0, {}]),
    );
    const tail = fleet.history("worker-1").history;
    assert.equal(tail.length, 240);
    assert.equal(tail[0].seq, 26);
  } finally {
    fleet.close();
  }
});

test("changing ceilings and worker pressure never break reservations or create an unbounded log", () => {
  const sim = model();
  let seed = 4033;
  const rand = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i < 10000; i++) {
    const max = 1 + rand(8),
      used = rand(max + 1),
      adaptive = rand(9) > 0;
    const a = sim.step(
      rand(50) === 0
        ? null
        : {
            cpus: 1 + rand(20),
            busy: rand(101),
            wait: rand(101),
            freeMiB: rand(4000),
          },
      { used, max, adaptive, queued: !!rand(2) },
    );
    assert.ok(a.target >= 1 && a.target <= max);
    assert.equal(a.excess, Math.max(0, used - a.target));
    assert.ok(a.changes.length <= 12);
    if (!adaptive) assert.equal(a.target, max);
  }
  const both = model({ used: 8 });
  for (let i = 0; i < 100; i++) {
    for (let j = 0; j < 10; j++) both.step({ busy: 99, wait: 78 });
    for (let j = 0; j < 10; j++) both.step();
  }
  const last = both.controller.status(8);
  assert.equal(last.changes.length, 12);
  assert.ok(last.moves > 12);
  assert.equal(last.changes.at(-1).index, last.moves);
});
