import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { hostMemory, MemoryBudget } from "../app/worker/budget.mjs";
import { RustPool } from "../app/worker/pool.mjs";
import { validateLimits, countVMs, sameLimits } from "../app/shared/limits.mjs";
import { WorkerFleet } from "../app/main/hub.mjs";
import { RUST_ABI } from "../app/shared/native.mjs";

const policy = (budgetMiB = 512, vmMiB = 128) => ({
  budgetMiB,
  vmMiB,
  revision: 0,
});
const signal = new AbortController().signal;
function setup(n, clean = async () => {}, options = {}) {
  let time = 0;
  const budget = new MemoryBudget(policy(n * 128), 2048);
  const rt = {
    memory: 128,
    labels: { awapp: "aw-budget" },
    rustPoint: { id: "point" },
    budget,
    clean,
  };
  const pool = new RustPool(rt, {
    now: () => ++time,
    sleep: async () => {},
    ...options,
  });
  const idle = async (key) => {
    const e = pool.borrow({
      lease: randomUUID(),
      runtime: "rust",
      abi: RUST_ABI,
      kernel: "integer",
      program: ["v0"],
      reuseKey: key.repeat(64),
    });
    if (!e.vm) await budget.acquire(e.id, pool, signal);
    e.vm = { id: randomUUID() };
    e.disk = { id: randomUUID() };
    pool.release(e, e.lease);
    return e;
  };
  return { pool, budget, idle };
}

test("guest budgets floor the quotient, include draining and keep a CPU limit", async () => {
  const b = new MemoryBudget(policy(895, 256), 2048);
  assert.equal(countVMs(895, 256), 3);
  assert.equal(b.headroom(8, 0), 3);
  assert.equal(b.headroom(8, 1, 1), 1);
  assert.equal(b.headroom(2, 2), 0);
  await Promise.all([1, 2, 3].map((i) => b.acquire(i, null, signal)));
  assert.equal(b.report().reservedMiB, 768);
  await assert.rejects(b.acquire(4, null, signal), /exhausted/);
  await assert.rejects(b.acquire(1, null, signal), /reservation/);
  assert.equal(b.report().peak, 3);
  b.release(1);
  b.release(1);
  assert.equal(b.report().reservedMiB, 512);
  assert.equal(sameLimits(b, policy(895, 256)), true);
});
test("only valid, versioned settings within a host's local ceiling are accepted", () => {
  for (const v of [
    null,
    {},
    policy(127),
    policy(2049),
    policy(511.1),
    policy(512, 240),
    policy("768"),
    { ...policy(), slots: 9 },
    { ...policy(), revision: -1 },
  ])
    assert.throws(() => validateLimits(v, 2048));
  assert.deepEqual(validateLimits(policy(), 2048), policy());
  assert.throws(() => hostMemory("MemTotal: 1000 kB"));
  assert.deepEqual(
    hostMemory("MemTotal:       16777216 kB\nMemAvailable: 10485760 kB\n"),
    {
      hostMiB: 16384,
      availableMiB: 10240,
      reserveMiB: 4096,
      ceilingMiB: 12288,
    },
  );
});
test("a full pool can hit without deleting, and cannot replace before removal is confirmed", async () => {
  const gate = Promise.withResolvers(),
    removed = [];
  const {
    budget: b,
    pool: p,
    idle,
  } = setup(2, async (s) => {
    removed.push(s.awslot);
    await gate.promise;
  });
  const a = await idle("a"),
    second = await idle("b");
  assert.equal(await idle("a"), a);
  assert.equal(p.counters.hits, 1);
  const pending = b.acquire("new", p, signal);
  await tick();
  assert.deepEqual(removed, [second.id]);
  assert.equal(b.report().reserved, 2);
  assert.equal(b.report().waiting, 1);
  assert.ok(!b.ids.has("new"));
  gate.resolve();
  await pending;
  assert.deepEqual([...b.ids], [a.id, "new"]);
  b.release("new");
  await p.close();
  assert.equal(b.report().reserved, 0);
});
test("parallel replacements never oversubscribe or delete a busy VM", async () => {
  const { budget: b, pool: p, idle } = setup(4);
  for (const k of "abc") await idle(k);
  await b.acquire("running", p, signal);
  await Promise.all([1, 2, 3].map((x) => b.acquire(x, p, signal)));
  assert.deepEqual([...b.ids], ["running", 1, 2, 3]);
  assert.equal(b.peak, 4);
  assert.equal(p.reasons.budget, 3);
});
test("a failed or cancelled eviction never grants capacity to its waiter", async () => {
  const {
    budget: b,
    pool: p,
    idle,
  } = setup(1, async () => {
    throw Error("remove");
  });
  const a = await idle("a");
  await assert.rejects(b.acquire(1, p, signal), /cleanup_pending/);
  assert.deepEqual([...b.ids], [a.id]);
  assert.equal(p.failed, true);
  const gate = Promise.withResolvers();
  const f = setup(1, () => gate.promise),
    c = new AbortController();
  await f.idle("b");
  const waiting = f.budget.acquire("busy", f.pool, c.signal);
  await tick();
  c.abort();
  gate.resolve();
  await assert.rejects(waiting, /aborted/);
  assert.equal(f.budget.report().reserved, 0);
});
test("shrink keeps recent guests and a shape change empties the pool before recapture", async () => {
  const { budget: b, pool: p, idle } = setup(3);
  await idle("a");
  await idle("b");
  const last = await idle("c");
  assert.equal(b.resize(policy(185), p), "draining");
  assert.equal(b.budgetMiB, 384);
  while (p.deleting) await p.deleting;
  assert.equal(b.resize(policy(185), p), "applied");
  assert.equal(b.budgetMiB, 185);
  assert.deepEqual([...b.ids], [last.id]);
  assert.equal(b.resize(policy(512, 256), p), "draining");
  while (p.deleting) await p.deleting;
  assert.equal(b.resize(policy(512, 256), p), "recapture");
  assert.equal(b.report().reserved, 0);
});

test("only the edited worker blocks new work until it acknowledges the setting", async () => {
  const f = new WorkerFleet(
    { setLimits: async (id, v) => ({ ...v, revision: v.revision + 1 }) },
    null,
    true,
  );
  for (const n of f.nodes)
    Object.assign(n, {
      socket: { destroy() {} },
      last: Date.now(),
      observed: Date.now(),
      slots: 8,
      limits: new MemoryBudget(policy(1024), 2048).report(),
      inventory: { templateReady: true },
    });
  assert.equal(f.status().readySlots, 16);
  await assert.rejects(
    f.configure("worker-3", policy()),
    (e) => e.status === 404,
  );
  await assert.rejects(
    f.configure("worker-1", policy(3000)),
    (e) => e.status === 400,
  );
  assert.equal((await f.configure("worker-1", policy())).maxVMs, 4);
  assert.equal(f.status().readySlots, 8);
  assert.ok(f.status().nodes[0].limits.pending);
  f.nodes[0].limits = new MemoryBudget(policy(), 2048).report();
  assert.equal(f.status().readySlots, 12);
  assert.ok(!f.status().nodes[0].limits.pending);
  f.nodes[0].inventory.pressure = "memory";
  assert.equal(f.status().readySlots, 8);
  f.close();
});

test("a poll never double-counts the same VM as running and draining during DB I/O", async () => {
  const limits = new MemoryBudget(policy(256), 2048).report();
  const messages = [
    { op: "hello", boot: randomUUID(), profile: { memoryMiB: 128 }, slots: 8 },
    ...[0, 1, 2].map((draining) => ({
      op: "poll",
      draining,
      limits,
      leases: Array.from({ length: 2 - draining }, () => randomUUID()),
      events: [],
      inventory: { checkedAt: new Date().toISOString(), templateReady: true },
    })),
  ];
  const socket = {
    write() {},
    destroy() {},
    async *[Symbol.asyncIterator]() {
      for (const m of messages) yield Buffer.from(JSON.stringify(m) + "\n");
    },
  };
  const observed = [];
  const fleet = new WorkerFleet(
    {
      recover: async () => {},
      heartbeat: async () => {
        const { active, draining } = fleet.status().nodes[0];
        observed.push([active, draining]);
        return [];
      },
    },
    { take: async () => [] },
    false,
  );
  await fleet.nodes[0].serve(socket);
  assert.deepEqual(observed, [
    [2, 0],
    [1, 1],
    [0, 2],
  ]);
  fleet.close();
});

test("two waiting reservations remove surplus copies before the last idle copy of a different program", async () => {
  const gate = Promise.withResolvers();
  const removed = [];
  const { budget, pool, idle } = setup(4, async (scope) => {
    removed.push(scope.awslot);
    await gate.promise;
  });
  const singleton = await idle("a");
  const copies = [];
  for (let i = 0; i < 3; i++) {
    const entry = pool.borrow({
      lease: randomUUID(),
      runtime: "rust",
      abi: RUST_ABI,
      kernel: "integer",
      program: ["v0"],
      reuseKey: "b".repeat(64),
    });
    await budget.acquire(entry.id, pool, signal);
    entry.vm = { id: randomUUID() };
    entry.disk = { id: randomUUID() };
    copies.push(entry);
  }
  for (const entry of copies) pool.release(entry, entry.lease);
  const waiting = ["fresh-1", "fresh-2"].map((id) =>
    budget.acquire(id, pool, signal),
  );
  await tick();
  assert.deepEqual(
    removed,
    copies.slice(0, 2).map((e) => e.id),
  );
  assert.equal(budget.waiting, 2);
  assert.equal(budget.ids.size, 4);
  assert.equal(pool.status().keys, 2);
  assert.equal(await idle("a"), singleton);
  assert.equal(await idle("b"), copies[2]);
  gate.resolve();
  await Promise.all(waiting);
  assert.equal(budget.peak, 4);
  assert.equal(budget.waiters.size, 0);
  await pool.close();
  assert.deepEqual([...budget.ids], ["fresh-1", "fresh-2"]);
});

test("a fresh deletion can satisfy a full budget before an unrelated idle guest finishes retiring", async () => {
  const gate = Promise.withResolvers();
  const { budget, pool, idle } = setup(2, () => gate.promise);
  const entry = await idle("a");
  await budget.acquire("fresh", pool, signal);
  const pending = budget.acquire("next", pool, signal);
  await tick();
  assert.equal(pool.retiring, 1);
  assert.equal(budget.waiters.size, 1);
  budget.release("not-owned");
  await tick();
  assert.equal(budget.waiting, 1);
  budget.release("fresh");
  await tick();
  assert.deepEqual([...budget.ids], [entry.id, "next"]);
  assert.equal(budget.waiters.size, 0);
  assert.equal(budget.peak, 2);
  assert.equal(pool.retiring, 1);
  gate.resolve();
  await pending;
  await pool.close();
  assert.deepEqual([...budget.ids], ["next"]);
});

test("waiters take independent releases out of order under a bounded disposal limit", async () => {
  const gates = [];
  const { budget, pool, idle } = setup(
    4,
    async () => {
      const gate = Promise.withResolvers();
      gates.push(gate);
      await gate.promise;
    },
    { maxDisposals: 2 },
  );
  for (const k of "abcd") await idle(k);
  const requests = [1, 2, 3].map((x) => budget.acquire(x, pool, signal));
  await tick();
  assert.equal(pool.retiring, 3);
  assert.equal(pool.idle().length, 1);
  assert.equal(pool.status().removing, pool.maxDisposals);
  assert.equal(gates.length, 2);
  gates[1].resolve();
  await tick();
  assert.equal(gates.length, 3);
  assert.equal(pool.removing.size, 2);
  assert.equal(budget.waiting, 2);
  assert.equal(budget.ids.size, 4);
  assert.equal(budget.replacements, 3);
  gates[0].resolve();
  gates[2].resolve();
  await Promise.all(requests);
  assert.equal(budget.waiters.size, 0);
  assert.equal(budget.peak, 4);
  assert.equal(budget.replacements, 3);
  assert.equal(pool.idle().length, 1);
  assert.equal(pool.reasons.budget, 3);
  const closing = pool.close();
  gates[3].resolve();
  await closing;
  assert.deepEqual([...budget.ids].sort(), [1, 2, 3]);
});

test("an aborted waiter leaves immediately even when the only eviction is still outstanding", async () => {
  const gate = Promise.withResolvers();
  const { budget, pool, idle } = setup(1, () => gate.promise);
  const controller = new AbortController();
  const old = await idle("a");
  const pending = budget.acquire("cancelled", pool, controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(budget.waiters.size, 0);
  assert.deepEqual([...budget.ids], [old.id]);
  gate.resolve();
  await pool.close();
  assert.equal(budget.ids.size, 0);
});
