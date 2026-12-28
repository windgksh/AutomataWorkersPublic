import test from "node:test";
import assert from "node:assert/strict";
import { diagnose } from "../app/cli/doctor.mjs";
function fixture() {
  return {
    postgres: { online: true },
    redis: { online: true, stream: 0 },
    planner: { online: true },
    stats: { unresolved: 0, active: 0, waiting: 0, retained: 0, draining: 0 },
    schedule: { jobs: [] },
    worker: {
      accepting: true,
      readySlots: 16,
      retiring: 0,
      idle: 0,
      nodes: ["worker-1", "worker-2"].map((id) => ({
        id,
        online: true,
        accepting: true,
        slots: 8,
        active: 0,
        draining: 0,
        limits: { reservedMiB: 0, reserved: 0, budgetMiB: 2048, vmMiB: 128 },
        inventory: {
          templateReady: true,
          rustReady: true,
          orphanedLeases: 0,
          untrackedResources: 0,
          machines: 0,
          writableDisks: 0,
        },
      })),
    },
  };
}
function withServices() {
  const s = fixture();
  s.managed = {
    revision: 7,
    services: [{ name: "private-service", state: "stopped" }],
    settled: true,
    workers: s.worker.nodes.map(({ id }) => ({
      worker: id,
      connected: true,
      settled: true,
      desired: 0,
      inventory: {
        revision: 7,
        machines: 0,
        writableDisks: 0,
        instances: [],
        templates: { pending: 0, points: 0 },
      },
    })),
  };
  return s;
}
test("managed health includes service VMs, disks and Points in the idle check without exposing guest data", () => {
  const s = withServices();
  const options = { idle: true, managed: true, dual: true };
  assert.equal(diagnose(s, options).ok, true);
  assert.equal(diagnose(s, options).managed.definitions, 1);
  s.managed.services[0].state = "running";
  const item = s.managed.workers[0];
  item.desired = 1;
  Object.assign(item.inventory, {
    machines: 1,
    writableDisks: 1,
    instances: [{ name: "private-service", ready: true, vm: "private-vm" }],
    templates: { pending: 0, points: 1 },
  });
  assert.equal(diagnose(s, { idle: true }).ok, true);
  assert.equal(diagnose(s, { managed: true }).ok, true);
  const result = diagnose(s, options);
  assert.equal(result.ok, false);
  assert.equal(result.idle, false);
  assert.equal(result.managed.workers[0].points, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});
test("an empty job queue cannot hide stale, missing or inconsistent service inventory", () => {
  for (const mutate of [
    (s) => delete s.managed,
    (s) => s.managed.workers.pop(),
    (s) => s.managed.revision++,
    (s) => (s.managed.settled = false),
    (s, w) => (w.connected = false),
    (s, w) => (w.settled = false),
    (s, w) => (w.inventory = null),
    (s, w) => (w.inventory.writableDisks = 1),
    (s, w) => (w.inventory.templates.pending = 1),
    (s, w) => (w.inventory.templates.points = 1),
    (s, w) => (w.inventory.machines = 1),
  ]) {
    const s = withServices();
    mutate(s, s.managed.workers[0]);
    const result = diagnose(s, { managed: true, idle: true });
    assert.equal(result.ok, false);
    assert.equal(result.idle, false);
  }
});
test("diagnostics distinguish a safe drain from an invalid admission limit", () => {
  const s = fixture();
  const n = s.worker.nodes[0];
  Object.assign(n.limits, { cpuSlots: 8, maxVMs: 16 });
  n.scaling = {
    adaptive: true,
    sample: null,
    target: 1,
    ceiling: 8,
    excess: 7,
  };
  n.active = s.stats.active = 8;
  s.schedule.jobs.push({ active: 8, away: 0, waiting: 0 });
  const pending = diagnose(s);
  assert.ok(pending.ok);
  assert.equal(pending.workers[0].targetSlots, 1);
  assert.equal(pending.workers[0].cpuWait, null);
  assert.match(pending.warnings.join(" "), /CPU sample missing/);
  Object.assign(n.scaling, {
    target: 4,
    excess: 4,
    sample: { wait: 26, busy: 81 },
  });
  const draining = diagnose(s);
  assert.ok(draining.ok);
  assert.equal(draining.workers[0].cpuWait, 26);
  assert.equal(draining.warnings.length, 0);
  n.scaling.excess = 0;
  assert.ok(!diagnose(s).ok);
  n.scaling.excess = 4;
  n.scaling.adaptive = false;
  assert.ok(!diagnose(s).ok);
});
test("a working fleet can be busy without being fully drained", () => {
  const s = fixture();
  assert.equal(diagnose(s, { idle: true, dual: true }).ok, true);
  s.stats.active = 1;
  s.schedule.jobs.push({
    active: 1,
    away: 0,
    waiting: 0,
    name: "private task name",
  });
  assert.equal(diagnose(s).ok, true);
  assert.equal(diagnose(s, { idle: true }).ok, false);
  assert.ok(!JSON.stringify(diagnose(s)).includes("private task name"));
  s.stats.active = 0;
  assert.ok(!diagnose(s).ok);
});
test("even one unverified receipt or disk fails the idle check", () => {
  for (const change of [
    (s) => s.stats.unresolved++,
    (s) => s.stats.retained++,
    (s) => s.worker.idle++,
    (s) => s.worker.retiring++,
    (s) => s.worker.nodes[0].inventory.writableDisks++,
    (s) => s.worker.nodes[0].inventory.orphanedLeases++,
    (s) => (s.worker.nodes[0].inventory = null),
    (s) => (s.worker.nodes[0].limits.reservedMiB = 4096),
    (s) => (s.redis.online = false),
    (s) => (s.postgres.online = false),
  ]) {
    const s = fixture();
    change(s);
    assert.equal(diagnose(s, { dual: true, idle: true }).ok, false);
  }
});
test("a single deployment is distinguished from a missing second worker", () => {
  const s = fixture();
  s.worker.nodes.pop();
  s.worker.readySlots = 8;
  s.planner.online = false;
  s.worker.nodes[0].inventory.rustReady = false;
  assert.equal(diagnose(s).ok, true);
  assert.equal(diagnose(s).warnings.length, 2);
  assert.equal(diagnose(s, { dual: true }).ok, false);
});

test("Node readiness requires a live Point with a supported guest shape on each requested worker", () => {
  const s = fixture();
  assert.equal(diagnose(s, { node: true }).ok, false);
  const [a, b] = s.worker.nodes;
  for (const n of [a, b]) {
    n.inventory.nodeReady = true;
    n.profile = {
      memoryMiB: 256,
      node: { point: "private", abi: "node-test-v4" },
    };
    n.limits.vmMiB = 256;
    assert.ok(diagnose(s, { node: true }).ok);
    assert.equal(diagnose(s, { node: true, dual: true }).ok, n === b);
  }
  a.profile.memoryMiB = 128;
  assert.equal(diagnose(s, { node: true, dual: true }).ok, false);
  assert.ok(!JSON.stringify(diagnose(s, { node: true })).includes("private"));
});

test("waiting for a warm pool to drain keeps the full idle check and fails promptly on unsafe inventory", async () => {
  const { checkFleet } = await import("../app/cli/doctor.mjs");
  let ms = 0,
    calls = 0;
  const clock = {
    now: () => ms,
    sleep: async (n) => {
      ms += n;
    },
  };
  const retained = fixture();
  retained.worker.idle = 2;
  retained.stats.retained = 2;
  const n = retained.worker.nodes[0];
  Object.assign(n.limits, { reserved: 2, reservedMiB: 256 });
  Object.assign(n.inventory, { machines: 2, writableDisks: 2 });
  const opts = { dual: true, idle: true, wait: "4" };
  const check = await checkFleet(
    async () => (++calls === 3 ? fixture() : retained),
    opts,
    clock,
  );
  assert.equal(check.ok, true);
  assert.equal(check.idleGuests, 0);
  assert.equal(ms, 3000);
  ms = 0;
  const strict = await checkFleet(async () => retained, opts, clock);
  assert.equal(strict.ok, false);
  assert.equal(strict.idleGuests, 2);
  assert.equal(strict.retainedAttempts, 2);
  assert.equal(ms, 4000);
  ms = 0;
  n.inventory.orphanedLeases = 1;
  assert.equal((await checkFleet(async () => retained, opts, clock)).ok, false);
  assert.equal(ms, 0);
  for (const arg of [
    { wait: "1" },
    { idle: true, wait: "0" },
    { idle: true, wait: "601" },
    { idle: true, wait: "1s" },
  ])
    await assert.rejects(
      checkFleet(async () => fixture(), arg, clock),
      /SECONDS/,
    );
});
