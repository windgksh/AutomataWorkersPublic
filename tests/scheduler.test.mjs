import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  schedule,
  publishable,
  acceptsNode,
  singleSuiteDemand,
  suiteReadLimit,
} from "../app/main/scheduler.mjs";
import { validate } from "../app/shared/spec.mjs";
import { scenario } from "../simulator/fair.mjs";
const job = (
  id,
  active = 0,
  waiting = 300,
  parallel = "auto",
  away = 0,
  last = 0,
) => ({ id, active, waiting, parallel, away, last });
const distribution = (p) => p.jobs.map((j) => j.target);
test("the 100-slot example drains from two jobs to five with no revocation or top-up", () => {
  const d = scenario();
  assert.deepEqual(
    d,
    JSON.parse(
      readFileSync(new URL("../results/fair-simulation.json", import.meta.url)),
    ),
  );
  assert.deepEqual(d.frames[0].active, [50, 50]);
  for (const [i, f] of d.frames.slice(1).entries()) {
    assert.deepEqual(f.target, [20, 20, 20, 20, 20]);
    assert.deepEqual(f.grants.slice(0, 2), [0, 0]);
    assert.deepEqual(f.active.slice(0, 2), [50 - 5 * i, 50 - 5 * i]);
    assert.equal(
      f.active.reduce((a, b) => a + b),
      100,
    );
  }
  assert.deepEqual(d.frames.at(-1).active, [20, 20, 20, 20, 20]);
});
test("bounds include small demand, job caps, unavailable leases and a zero-capacity fleet", () => {
  const jobs = "ABCDE".split("").map((id) => job(id));
  jobs[4].waiting = 4;
  assert.deepEqual(distribution(schedule(100, jobs)), [24, 24, 24, 24, 4]);
  assert.deepEqual(
    distribution(schedule(16, [job(1, 0, 12, 3), job(2)])),
    [3, 13],
  );
  assert.deepEqual(
    distribution(schedule(8, [job(1, 0, 30, 4, 3), job(2)])),
    [1, 7],
  );
  assert.deepEqual(distribution(schedule(0, jobs)), [0, 0, 0, 0, 0]);
  assert.equal(schedule(8, [job(1, 2, 0)]).unallocated, 6);
  assert.equal(
    validate({ source: "def run(x): return x", parallel: "auto", items: [1] })
      .parallel,
    "auto",
  );
});
test("cancelling blocks do not get new grants or free their slots prematurely", () => {
  const stopping = { ...job("a", 2, 0), cancelling: true };
  const alone = schedule(3, [stopping]);
  assert.equal(alone.unallocated, 1);
  assert.equal(alone.jobs[0].draining, 2);
  const p = schedule(3, [stopping, job("b")]);
  assert.deepEqual(distribution(p), [0, 3]);
  assert.equal(p.active, 2);
  assert.deepEqual(p.order, ["b"]);
  assert.equal(p.unallocated, 0);
  assert.deepEqual(schedule(3, [job("b")]).order, ["b", "b", "b"]);
});
test("new jobs share freed slots even when old queue IDs have already been published", () => {
  const jobs = [job("old", 6), job("other", 6), job("a"), job("b"), job("c")];
  const p = schedule(16, jobs);
  assert.equal(p.order.length, 4);
  assert.deepEqual(new Set(p.order), new Set(["a", "b", "c"]));
  assert.equal(p.jobs[0].grants, 0);
  assert.ok(p.jobs[0].draining >= 2);
  const rows = jobs.map((j) => ({
    ...j,
    ids: [j.id + ".0", j.id + ".1"],
    fresh: [j.id + ".1"],
  }));
  assert.deepEqual(publishable(p, rows), ["a.1"]);
});
test("the last indivisible slot rotates even when there are more jobs than slots", () => {
  const jobs = Array.from({ length: 33 }, (_, id) => job(id));
  const sequence = [];
  for (let i = 1; i <= 66; i++) {
    const p = schedule(1, jobs);
    sequence.push(...p.order);
    jobs[p.order[0]].last = i;
  }
  assert.deepEqual(
    sequence,
    Array.from({ length: 66 }, (_, i) => i % 33),
  );
});
test("grants remain bounded through randomly mixed arrivals, closures and resizes", () => {
  let seed = 923;
  function next(n) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  }
  for (let i = 0; i < 1500; i++) {
    const slots = next(129);
    const rows = Array.from({ length: next(65) }, (_, id) =>
      job(
        id,
        next(8),
        next(32),
        next(2) ? "auto" : next(16) + 1,
        next(3),
        next(600),
      ),
    );
    const p = schedule(slots, rows);
    const demand = p.jobs.reduce((s, j) => s + j.demand, 0);
    const targets = p.jobs.reduce((s, j) => s + j.target, 0);
    assert.equal(targets, Math.min(slots, demand));
    assert.equal(
      p.order.length,
      Math.min(
        Math.max(0, slots - p.active),
        p.jobs.reduce((s, j) => s + Math.max(0, j.target - j.active), 0),
      ),
    );
    const max = Math.max(0, ...distribution(p));
    for (const j of p.jobs) {
      assert.ok(j.target <= j.demand);
      assert.ok(j.target === j.demand || j.target >= max - 1);
      assert.ok(j.grants <= j.waiting);
      assert.ok(!j.grants || j.grants + j.active <= j.target);
      assert.ok(
        !j.grants ||
          j.parallel === "auto" ||
          j.grants + j.active + j.away <= j.parallel,
      );
    }
  }
});

test("single-use suites start on either Node worker while siblings stay spread", () => {
  const hosts = ["worker-1", "worker-2"];
  const j = {
    attempts: 0,
    ordinal: 0,
    first_item: 0,
    now_ms: "1000.5",
    phase: "baseline",
    spec: { mode: "suite", cases: [{}, {}], filesPerVm: 2 },
  };
  const allowed = (v) =>
    hosts.filter((worker) => acceptsNode(v, worker, hosts));
  assert.deepEqual(allowed(j), hosts);
  assert.equal(acceptsNode(j, "other", hosts), false);
  assert.equal(acceptsNode(j, hosts[1], []), false);
  const split = { ...j, spec: { ...j.spec, filesPerVm: 1 } };
  assert.deepEqual(allowed(split), [hosts[0]]);
  assert.deepEqual(allowed({ ...split, ordinal: 1 }), [hosts[1]]);
  const patch = { ...j, spec: { ...j.spec, mode: undefined } };
  assert.deepEqual(allowed(patch), [hosts[0]]);
  assert.deepEqual(allowed({ ...patch, phase: "candidate", ordinal: 1 }), [
    hosts[1],
  ]);
  assert.deepEqual(
    allowed({ ...patch, phase: "replay", ordinal: 2, first_item: 1 }),
    [hosts[0]],
  );
  for (const previous_worker of hosts) {
    const retry = { ...j, previous_worker, attempts: 1 };
    assert.deepEqual(
      allowed(retry),
      hosts.filter((w) => w !== previous_worker),
    );
    assert.equal(acceptsNode(retry, previous_worker, [previous_worker]), true);
    assert.deepEqual(allowed({ ...retry, prefer_since: "150.5" }), hosts);
    assert.equal(
      acceptsNode({ ...retry, prefer_since: "150.6" }, previous_worker, hosts),
      false,
    );
    assert.equal(
      acceptsNode({ ...retry, prefer_since: "100" }, "unready", hosts),
      false,
    );
  }
});

test("only initial independent Node suites share a Redis pull, including the last pending grant", () => {
  const jobs = [
    { id: "one", single_suite: true },
    { id: "two", single_suite: true },
    { id: "retry", single_suite: false },
  ];
  for (const [order, limit] of [
    [[], 0],
    [["one"], 1],
    [["one", "two"], 2],
    [["one", "retry"], 0],
    [["two", "unknown"], 0],
  ])
    assert.equal(singleSuiteDemand({ order }, jobs), limit);
  const c = {
    nodeWorkers: ["a", "b"],
    nodeSlots: { a: 8, b: 8 },
    nodeBusy: { a: 0, b: 0 },
  };
  assert.equal(suiteReadLimit(8, "a", 6, c), 3);
  assert.equal(suiteReadLimit(8, "b", 6, c), 3);
  assert.equal(suiteReadLimit(8, "b", 5, c), 3);
  assert.equal(suiteReadLimit(8, "a", 16, c), 8);
  assert.equal(suiteReadLimit(8, "b", 1, c), 1);
  assert.equal(suiteReadLimit(8, "b", 0, c), 8);
  assert.equal(suiteReadLimit(8, "c", 6, c), 8);
  assert.equal(suiteReadLimit(2, "a", 6, c), 2);
  assert.equal(suiteReadLimit(8, "a", 6), 8);
  assert.equal(suiteReadLimit(8, "a", 6, { ...c, nodeWorkers: ["a"] }), 8);
  for (const invalid of [
    { nodeSlots: undefined },
    { nodeBusy: undefined },
    { nodeBusy: { a: 9, b: 0 } },
    { nodeBusy: { a: 0, b: -1 } },
  ])
    assert.equal(suiteReadLimit(8, "a", 6, { ...c, ...invalid }), 8);
  c.nodeBusy.a = 3;
  assert.equal(suiteReadLimit(5, "a", 3, c), 0);
  assert.equal(suiteReadLimit(8, "b", 3, c), 3);
  c.nodeBusy.a = 0;
  c.nodeSlots.a = 4;
  assert.equal(suiteReadLimit(4, "a", 6, c), 2);
  assert.equal(suiteReadLimit(8, "b", 6, c), 4);
});

test("proportional grants cover every load split without exceeding either host", () => {
  for (const a of [1, 2, 3, 4, 8]) {
    for (const b of [1, 2, 3, 4, 8]) {
      for (let x = 0; x <= a; x++)
        for (let y = 0; y <= b; y++) {
          const capacity = {
            nodeWorkers: ["a", "b"],
            nodeSlots: { a, b },
            nodeBusy: { a: x, b: y },
          };
          for (let pending = 1; pending <= a + b - x - y; pending++) {
            const u = suiteReadLimit(a - x, "a", pending, capacity);
            const v = suiteReadLimit(b - y, "b", pending, capacity);
            assert.ok(u <= a - x && u >= 0 && v <= b - y && v >= 0);
            assert.ok(u + v >= pending);
          }
        }
    }
  }
});
