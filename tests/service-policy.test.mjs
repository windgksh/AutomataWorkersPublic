import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  changes,
  planServices,
  assignments,
  validTarget,
  serviceRoom,
  inventory,
} from "../app/shared/service-policy.mjs";
import { consult } from "../app/main/service-advice.mjs";
import { ServiceCalls } from "../app/main/service-calls.mjs";
import { ServiceFleet } from "../app/worker/service-fleet.mjs";
import { Services } from "../app/main/services.mjs";
const empty = { revision: 0, services: [] };
const nodes = ["worker-1", "worker-2"].map((id) => ({
  id,
  ready: true,
  limitMiB: 768,
}));
const orders = {
  op: "create",
  name: "orders",
  profile: "orders",
  lifetime: "persistent",
  count: 2,
  vmMiB: 256,
};
const checks = {
  ...orders,
  name: "checks",
  profile: "checks",
  lifetime: "temporary",
  count: 4,
  vmMiB: 128,
  ttlSeconds: 60,
};
function state() {
  const { entries } = planServices(empty, [orders, checks], nodes);
  return {
    revision: 1,
    services: entries.map((s) => ({
      ...s,
      uid: randomUUID(),
      expiresAt: s.lifetime === "temporary" ? 2000 : null,
    })),
  };
}
const bad = (e) => [400, 409].includes(e.status);
test("service capabilities have no arbitrary execution, host, storage, deletion scope or unbounded lifetime", () => {
  for (const edit of [
    { op: "exec" },
    { op: "delete", target: "all" },
    { profile: "shell" },
    { image: "user" },
    { name: "../work" },
    { name: "all machines" },
    { count: 0 },
    { count: 9 },
    { count: 2.5 },
    { vmMiB: 255 },
    { ttlSeconds: 30 },
    { lifetime: "temporary" },
    { lifetime: "temporary", ttlSeconds: 0 },
    { lifetime: "temporary", ttlSeconds: 86401 },
  ]) {
    assert.throws(() => changes([{ ...orders, ...edit }]), bad);
  }
  for (const input of [null, [], [orders, orders], Array(9).fill(orders)])
    assert.throws(() => changes(input), bad);
  assert.throws(
    () => planServices(empty, [{ op: "delete", name: "unknown" }], nodes),
    bad,
  );
  assert.equal(serviceRoom(2048, 2200), 152);
  assert.equal(serviceRoom(2048, 2048), 0);
  assert.equal(serviceRoom(2048, 12000), 768);
});
test("placement spreads siblings, respects reservations, rejects a partial plan and preserves slots on scale", () => {
  const current = state(),
    prior = structuredClone(current);
  for (const h of nodes) {
    const a = assignments(current, h.id, 1999);
    assert.ok(validTarget(a));
    assert.equal(a.instances.length, 3);
    assert.deepEqual(
      assignments(current, h.id, 2000).instances.map((s) => s.profile),
      ["orders"],
    );
    assert.ok(
      !validTarget({ ...a, instances: [...a.instances, a.instances[0]] }),
    );
    assert.ok(!validTarget({ ...a, revision: -1 }));
  }
  const scale = { op: "scale", name: "orders", count: 3, vmMiB: 256 };
  const { entries, preview } = planServices(current, [scale], nodes);
  assert.ok(preview.approved);
  assert.deepEqual(entries[0].hosts.slice(0, 2), prior.services[0].hosts);
  assert.deepEqual(current, prior);
  assert.equal(
    preview.plan,
    planServices(current, [scale], nodes.toReversed()).preview.plan,
  );
  assert.notEqual(
    preview.plan,
    planServices({ ...current, revision: 2 }, [scale], nodes).preview.plan,
  );
  const denied = planServices(empty, [{ ...orders, count: 8 }], nodes).preview;
  assert.equal(denied.plan, null);
  assert.equal(denied.review[1].placed, 6);
  assert.equal(denied.review.at(-1).decision, "hold");
  const offline = [nodes[0], { ...nodes[1], ready: false }];
  assert.equal(
    planServices(empty, [{ ...checks, count: 6 }], offline).preview.approved,
    false,
  );
  const stop = planServices(
    current,
    [
      { op: "stop", name: "orders" },
      { op: "stop", name: "checks" },
    ],
    offline,
  );
  assert.ok(stop.entries.every((s) => !s.hosts.length));
  assert.throws(
    () =>
      planServices(
        { revision: 2, services: stop.entries },
        [{ op: "resume", name: "checks" }],
        nodes,
      ),
    bad,
  );
});
test("consultation leaves all authority with a new preview, accepts only agreement and rejects drift", async () => {
  let revision = 1;
  const service = {
    plan: ({ changes }) =>
      planServices({ ...empty, revision }, changes, nodes).preview,
  };
  const change = { ...orders, count: 8 },
    objective = "Preserve memory";
  for (const [votes, reason, count] of [
    [["MEMORY", "MEMORY"], "review_required", 6],
    [["REPLICAS", "REPLICAS"], "review_required", 8],
    [["MEMORY", "REPLICAS"], "disagreement"],
    [["HOLD"], "abstained"],
    [["unexpected"], "abstained"],
  ]) {
    const result = await consult(
      service,
      {
        vote: async (messages) => {
          assert.equal(messages[1].content, objective);
          return { choice: votes.shift() };
        },
      },
      { change, objective },
    );
    assert.equal(result.reason, reason);
    assert.equal(result.recommendation?.count, count);
    assert.equal(result.approved, false);
    assert.ok(!result.plan);
  }
  const stale = await consult(
    service,
    {
      vote: async () => {
        revision++;
        return { choice: "MEMORY" };
      },
    },
    { change, objective },
  );
  assert.equal(stale.reason, "stale");
  assert.equal(stale.recommendation, null);
  const fit = await consult(service, {}, { change: orders, objective });
  assert.equal(fit.reason, "already_fits");
  await assert.rejects(
    consult(
      service,
      {},
      { change: { op: "delete", name: "orders" }, objective },
    ),
    bad,
  );
});
function sample(worker = 0) {
  const service = {
    ...assignments(state(), nodes[worker].id, 1).instances[0],
    vm: "a".repeat(16),
    disk: "b".repeat(16),
    point: "c".repeat(16),
    build: "d".repeat(16),
    ready: true,
    probe: 69,
    requests: 1,
    started: 1,
    system: {
      os: "Alpine Linux",
      arch: "x86_64",
      kernel: "6.18",
      python: "3.12",
      packages: ["pip==25.0.1"],
    },
  };
  return {
    revision: 1,
    machines: 1,
    writableDisks: 1,
    instances: [service],
    checkedAt: new Date().toISOString(),
    templates: { points: 1, pending: 0 },
  };
}
test("only typed inventory reaches the operator, fresh reports and exact ownership determine readiness", async () => {
  const r = sample(),
    s = r.instances[0];
  const service = new Services(
    { pool: { query: async () => ({}) } },
    { nodes: [{ worker: "worker-1", status: () => ({ online: true }) }] },
  );
  service.state = {
    revision: 1,
    services: [
      {
        ...orders,
        state: "running",
        count: 1,
        hosts: ["worker-1"],
        uid: s.uid,
        expiresAt: null,
      },
    ],
  };
  s.system.raw = "unexpected";
  s.log = "unexpected";
  r.stderr = "unexpected";
  await service.observe("worker-1", r);
  assert.ok(service.status().settled);
  assert.ok(!JSON.stringify(service.status()).includes("unexpected"));
  for (const alt of [
    { checkedAt: new Date(0).toISOString() },
    { writableDisks: 2 },
    { templates: { points: 1, pending: 1 } },
    { instances: [{ ...s, uid: randomUUID() }] },
    { error: "reconciliation_pending" },
  ]) {
    await service.observe("worker-1", { ...r, ...alt });
    assert.ok(!service.status().settled);
  }
  for (const alt of [
    { vm: "bad" },
    { probe: 0 },
    { expiresAt: "never" },
    { system: { ...s.system, packages: ["xx\ntrick"] } },
  ])
    assert.throws(
      () => inventory({ ...r, instances: [{ ...s, ...alt }] }),
      bad,
    );
  assert.throws(
    () => inventory({ ...r, instances: [s, { ...s, slot: 1 }] }),
    bad,
  );
});
test("bounded reads bind the worker, VM, revision and expected result with no implicit retries", async () => {
  const workers = nodes.map((h, i) => ({
    worker: h.id,
    settled: true,
    inventory: sample(i),
  }));
  const backend = {
    status: () => ({ workers, revision: 1 }),
    target: (id) => workers.find((w) => w.worker === id).inventory,
  };
  const calls = new ServiceCalls(backend);
  const input = { name: "orders", priceMinor: 120, quantity: 3 };
  assert.throws(() => calls.invoke({ ...input, command: "list" }), bad);
  assert.throws(() => calls.invoke({ ...input, priceMinor: 100001 }), bad);
  const a = calls.invoke(input),
    b = calls.invoke(input);
  const [one] = calls.take("worker-1"),
    [two] = calls.take("worker-2");
  assert.equal(calls.take("worker-1").length, 0);
  calls.receive("worker-2", [{ ...one, result: 360 }]);
  assert.equal(calls.pending.size, 2);
  calls.receive("worker-1", [{ ...one, result: 360 }]);
  assert.equal((await a).result, 360);
  calls.receive("worker-2", [{ ...two, result: 365 }]);
  await assert.rejects(b, bad);
  const burst = Array.from({ length: 8 }, () => calls.invoke(input));
  assert.throws(
    () => calls.invoke(input),
    (e) => e.status === 429,
  );
  calls.invalidate();
  assert.ok(
    (await Promise.allSettled(burst)).every((r) => r.status === "rejected"),
  );
  assert.equal(calls.pending.size, 0);
});
test("a worker ignores stale target revisions and never sweeps resources with incomplete ownership", async () => {
  let removed = 0;
  const r = {
    labels: { awapp: "aw-managed-1" },
    c: { close: async () => {} },
    owned: async (k) =>
      k === "machine"
        ? [{ labels: { awapp: "aw-managed-1", awrole: "task" } }]
        : [],
    clean: async () => {
      removed++;
    },
  };
  const fleet = new ServiceFleet(true, () => ({}), r);
  const target = { revision: 5, instances: [] };
  fleet.wanted = target;
  fleet.accept({ revision: 4, instances: [] });
  assert.equal(fleet.wanted, target);
  await assert.rejects(fleet.sync(target), /unowned/);
  assert.equal(removed, 0);
  await fleet.close();
});
