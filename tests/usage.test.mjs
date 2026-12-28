import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { meterJob, meterRanges } from "../app/shared/usage.mjs";
import { digest } from "../app/shared/input.mjs";
import {
  changeHold,
  remainingHold,
  takeTracked,
} from "../app/main/lease-hold.mjs";
import { controllerPath } from "../app/shared/workspace.mjs";
import { NODE_ABI } from "../app/shared/node-project.mjs";

test("a database Date and its JSON receipt agree down to each millisecond", () => {
  const job = create();
  const pg = JSON.parse(JSON.stringify(job), (key, value) =>
    ["created", "ended", "started", "reclaimedAt"].includes(key)
      ? new Date(value)
      : value,
  );
  assert.equal(meterJob(pg).firstLeaseMs, 10);
  assert.deepEqual(meterJob(pg), meterJob(job));
});
const at = (n) => new Date(1_000_000 + n).toISOString();
const make = (task, from, to) => ({
  task,
  worker: "worker-1",
  status: "succeeded",
  started: at(from),
  ended: at(to),
  reclaimedAt: at(to),
  reclaimed: true,
  metrics: {
    vm: "vm-" + from,
    disk: "disk-" + from,
    memoryMiB: 128,
    cleanupMs: 7,
    totalMs: to - from,
    startMs: 8,
  },
});
const create = () => ({
  id: randomUUID(),
  status: "succeeded",
  created: at(0),
  ended: at(170),
  tasks: [
    { id: "a", attempts: 1 },
    { id: "b", attempts: 2 },
  ],
  attempts: [
    make("a", 10, 70),
    {
      ...make("b", 30, 75),
      status: "lost",
      metrics: null,
      reclaimedAt: at(200),
    },
    make("b", 95, 140),
  ],
});
test("usage keeps failed leases and late cleanup without inventing memory for a lost worker", () => {
  const job = create();
  const { checksum, ...usage } = meterJob(job);
  assert.equal(checksum, digest(usage));
  assert.equal(usage.firstLeaseMs, 10);
  assert.equal(usage.durationMs, 170);
  assert.equal(usage.leaseMs, 150);
  assert.equal(usage.busyMs, 110);
  assert.equal(usage.withoutLeaseMs, 60);
  assert.equal(usage.reconciledMs, 200);
  assert.equal(usage.peak, 2);
  assert.equal(usage.missingSizes, 1);
  assert.equal(usage.assignedMiBMs, null);
  assert.equal(usage.rows[1].vm, null);
  assert.equal(usage.rows[0].vm, digest("vm-10"));
  assert.ok(!JSON.stringify(usage).includes("disk-10"));
  job.attempts[1].metrics = { memoryMiB: 256 };
  assert.equal(meterJob(job).assignedMiBMs, 128 * 105 + 256 * 45);
});
test("adjacent windows use half-open intervals, zero and cancelled work do not inflate peaks", () => {
  const rows = [
    [0, 10],
    [10, 20],
    [15, 15],
  ].map(([from, to]) => ({ from, to, memoryMiB: 256 }));
  assert.equal(meterRanges(20, rows).peak, 1);
  const cancelled = {
    ...create(),
    status: "cancelled",
    tasks: [{ id: "x", attempts: 0 }],
    attempts: [],
  };
  assert.equal(meterJob(cancelled).firstLeaseMs, null);
  assert.equal(meterJob(cancelled).assignedMiBMs, 0);
  for (const mutate of [
    (j) => j.attempts.shift(),
    (j) => j.attempts.push(j.attempts[0]),
    (j) => (j.tasks[1].id = "a"),
    (j) => (j.ended = null),
    (j) => (j.attempts[0].reclaimed = false),
    (j) => (j.attempts[0].reclaimedAt = null),
    (j) => (j.attempts[0].started = at(-1)),
    (j) => (j.attempts[1].ended = at(23)),
    (j) => (j.attempts[0].metrics.memoryMiB = -1),
  ]) {
    const job = create();
    mutate(job);
    assert.throws(() => meterJob(job), { status: 409 });
  }
});
const nodesFor = (now) =>
  [1, 2].map((i) => ({
    worker: "worker-" + i,
    ready: true,
    status() {
      return {
        accepting: this.ready && !remainingHold(this, now()),
        profile: { memoryMiB: 256, node: { abi: NODE_ABI, point: "node" } },
        inventory: { nodeReady: this.nodeReady !== false },
      };
    },
  }));
test("operator lease holds wait for outstanding claims, cover retries, then expire without intervention", async () => {
  let time = 1;
  const now = () => time;
  const nodes = nodesFor(now);
  let resolve;
  nodes[1].queue = { take: () => new Promise((r) => (resolve = r)) };
  const request = takeTracked(nodes[1]);
  const token = randomUUID();
  const change = (seconds = 60, key = token, i = 2) =>
    changeHold(nodes, "worker-" + i, { seconds, token: key }, now);
  let done = false;
  const block = change().then((x) => {
    done = true;
    return x;
  });
  assert.equal(nodes[1].status().accepting, false);
  await assert.rejects(change(60, randomUUID(), 1), { status: 409 });
  await assert.rejects(change(0, randomUUID()), { status: 409 });
  await assert.rejects(change(61), { status: 409 });
  assert.equal(done, false);
  resolve([1]);
  assert.deepEqual(await request, [1]);
  assert.equal((await block).remainingMs, 60000);
  time += 1500;
  assert.equal((await change()).remainingMs, 58500);
  assert.equal(nodes[1].pendingTakes.size, 0);
  time += 58500;
  assert.ok(nodes.every((n) => n.status().accepting));
  await change();
  assert.equal((await change(0)).remainingMs, 0);
  assert.ok(nodes.every((n) => n.status().accepting));
  nodes[0].nodeReady = false;
  await assert.rejects(change(), { status: 409 });
  await assert.rejects(change(901), { status: 400 });
  await assert.rejects(change(33, "bad"), { status: 400 });
});
test("workspace readers can see a scoped usage receipt and cannot change worker holds", () => {
  for (const role of ["builder", "reviewer"]) {
    const user = { role, workspace: "group", member: "one" };
    const path = "/v1/jobs/" + randomUUID() + "/usage";
    assert.ok(controllerPath(user, "GET", path).endsWith("/usage"));
    assert.throws(
      () => controllerPath(user, "POST", "/v1/workers/worker-2/hold"),
      { status: 404 },
    );
  }
});
