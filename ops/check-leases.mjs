// PostgreSQL integration checks. One private pg_temp namespace per connection.
// This never enters Redis and never assigns work to the daemon.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../app/main/store.mjs";
import { validate } from "../app/shared/spec.mjs";
import { checkMemory } from "./check-memory.mjs";
import { routeJob } from "../app/main/router.mjs";
import { checkNodeLeases } from "./check-node-leases.mjs";
import { checkWorkloads } from "./check-workloads.mjs";
import { checkServices } from "./check-managed-services.mjs";
await checkServices();
await checkNodeLeases();
await checkWorkloads();
const store = new Store();
store.pool.options.max = 1;
store.pool.options.options = "-c search_path=pg_temp";
const boot = randomUUID();
const result = (value) => ({
  rows: [{ ok: true, value }],
  metrics: { reclaimed: true },
});
const expire = (lease) =>
  store.pool.query(
    "UPDATE aw_tasks SET expires=clock_timestamp()-interval '1 second' WHERE lease=$1",
    [lease],
  );
const submit = async () => {
  const { id } = await store.create(
    validate({
      name: "Test deadline",
      source: "def run(item):\n    return item",
      items: [7],
    }),
  );
  const task = (await store.detail(id)).tasks[0].id;
  assert.ok((await store.ready()).includes(task));
  const attempt = await store.claim(task, boot);
  return { id, task, attempt };
};
try {
  await store.pool.query("CREATE TEMP TABLE aw_temp_guard(x int)");
  const scope = await store.pool.query(
    "SELECT current_schema() LIKE 'pg_temp_%' AND to_regclass('aw_jobs') IS NULL AS isolated",
  );
  assert.equal(scope.rows[0].isolated, true, "Refusing to use shared tables");
  await store.init();
  const check = await store.pool.query(
    "SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relpersistence='t' AND relname IN ('aw_jobs','aw_tasks','aw_events','aw_attempts','aw_memory')",
  );
  assert.equal(check.rows[0].n, 5);
  const small = { vmMiB: 128, budgetMiB: 512, revision: 0 };
  assert.deepEqual(await store.workerLimits(), []);
  const firstLimits = await store.setLimits("worker-1", small);
  await assert.rejects(
    store.setLimits("worker-1", small),
    (e) => e.status === 409,
  );
  const changedLimits = await store.setLimits("worker-1", {
    ...firstLimits,
    vmMiB: 256,
  });
  assert.equal(changedLimits.revision, 2);
  assert.equal(changedLimits.adaptive, false);
  await assert.rejects(
    store.setLimits("worker-1", firstLimits),
    (e) => e.status === 409,
  );
  assert.deepEqual(await store.workerLimits(), [
    { worker: "worker-1", ...changedLimits },
  ]);
  const adaptive = await store.setLimits("worker-1", {
    ...changedLimits,
    adaptive: true,
  });
  assert.equal(adaptive.adaptive, true);
  const memoryOnly = await store.setLimits("worker-1", {
    ...small,
    revision: adaptive.revision,
  });
  assert.equal(memoryOnly.adaptive, true);
  await assert.rejects(
    store.setLimits("worker-1", adaptive),
    (e) => e.status === 409,
  );
  const restored = await store.setLimits("worker-1", {
    ...changedLimits,
    revision: memoryOnly.revision,
  });
  assert.equal(restored.adaptive, false);
  const { id, task, attempt } = await submit();
  await store.snapshot(async (c) => {
    const settings = await c.query(
      "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS readonly",
    );
    assert.deepEqual(settings.rows[0], {
      isolation: "repeatable read",
      readonly: "on",
    });
    const schedule = await store.allocation(c);
    const stats = await store.stats(c);
    const [first] = await store.list(c);
    assert.equal(first.id, id);
    assert.equal(first.active, 1);
    assert.equal(schedule.active, stats.active);
    assert.equal(schedule.jobs[0].waiting, stats.waiting);
    assert.equal((await store.detail(id, c)).tasks[0].id, task);
  });
  const key = attempt.lease;
  assert.deepEqual(await store.heartbeat([key]), []);
  await store.finish(key, null, "lease_expired");
  assert.equal((await store.detail(id)).tasks[0].state, "leased");
  await expire(key);
  assert.deepEqual(
    await store.heartbeat([key]),
    [key],
    "Late polls cannot revive an expired lease",
  );
  await store.progress(key, "running", {});
  assert.equal((await store.detail(id)).tasks[0].state, "leased");
  await store.finish(key, result(999));
  const after = await store.detail(id);
  assert.equal(after.tasks[0].state, "queued");
  assert.equal(after.tasks[0].rows, null);
  assert.equal(after.attempts[0].status, "lease_expired");
  const second = await store.claim(task, boot);
  assert.notEqual(second.lease, key);
  await expire(second.lease);
  await store.recover();
  assert.equal((await store.stats()).unresolved, 1);
  const third = await store.claim(task, boot);
  await store.finish(second.lease, result(888));
  assert.equal((await store.stats()).unresolved, 0);
  assert.deepEqual(await store.heartbeat([third.lease]), []);
  assert.equal((await store.detail(id)).tasks[0].rows, null);
  await store.finish(third.lease, result(7));
  await store.finish(key, result(666));
  const final = await store.detail(id);
  assert.equal(final.status, "succeeded");
  assert.equal(final.tasks[0].rows[0].value, 7);
  assert.deepEqual(
    final.attempts.map((a) => a.status),
    ["lease_expired", "lease_expired", "succeeded"],
  );
  assert.equal((await store.stats()).reclaimed, 3);

  const crash = await submit();
  await store.recover(randomUUID());
  const reissued = await store.claim(crash.task, randomUUID());
  await store.finish(crash.attempt.lease, result(777));
  await store.finish(reissued.lease, result(7));
  const recovered = await store.detail(crash.id);
  assert.equal(recovered.tasks[0].rows[0].value, 7);
  assert.deepEqual(
    recovered.attempts.map((a) => a.status),
    ["worker_restarted", "succeeded"],
  );
  const stop = await submit();
  await store.cancel(stop.id);
  const stopping = await store.allocation();
  assert.equal(stopping.active, 1);
  assert.equal(stopping.jobs[0].target, 0);
  assert.equal(stopping.jobs[0].cancelling, true);
  assert.equal(stopping.jobs[0].grants, 0);
  assert.equal(stopping.active, (await store.stats()).active);
  assert.equal(stopping.unallocated, stopping.slots - 1);
  assert.deepEqual(await store.heartbeat([stop.attempt.lease]), [
    stop.attempt.lease,
  ]);
  await store.finish(stop.attempt.lease, result(123));
  const cancelled = await store.detail(stop.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await store.allocation()).jobs.length, 0);
  assert.equal(cancelled.tasks[0].rows, null);
  console.info(
    "PostgreSQL temporary tables passed expiry, reclaim, restart, stale result and cancellation checks.",
  );
  await checkMemory(store);
  // Store the original source, send only integers to the Rust guest and
  // verify that a failed Rust lease gets a fresh Python assignment.
  const spec = validate({
    source: "def run(item):\n    return item['units'] * 3",
    items: [{ units: 7, note: "unused" }],
  });
  const route = await routeJob(spec, true);
  assert.equal(route.runtime, "rust");
  const routingKey = randomUUID();
  const job = await store.create(spec, routingKey, route);
  assert.ok(!("plan" in job.routing));
  const duplicate = await store.create(
    spec,
    routingKey,
    await routeJob(spec, false),
  );
  assert.equal(duplicate.id, job.id);
  assert.equal(duplicate.routing.runtime, "rust");
  const [queued] = await store.ready();
  const native = await store.claim(queued, boot, true);
  assert.equal(native.runtime, "rust");
  assert.equal(native.phase, "map");
  assert.deepEqual(native.inputs, [[7]]);
  assert.ok(!("source" in native));
  assert.deepEqual((await store.list()).find((t) => t.id === job.id).runtimes, [
    "rust",
  ]);
  await store.finish(
    native.lease,
    { metrics: { runtime: "rust", reclaimed: true } },
    "worker_error",
  );
  const fallback = await store.claim(queued, boot, true);
  assert.equal(fallback.runtime, "python");
  assert.equal(fallback.routeReason, "rust_retry");
  assert.equal(fallback.source, spec.source);
  assert.deepEqual(fallback.inputs, spec.items);
  await store.finish(fallback.lease, result(21));
  const afterFallback = await store.detail(job.id);
  assert.deepEqual(
    afterFallback.attempts.map((a) => a.metrics.runtime),
    ["rust", "python"],
  );
  assert.equal(afterFallback.status, "succeeded");
  assert.deepEqual(afterFallback.routing, job.routing);
  assert.ok(afterFallback.attempts.every((a) => a.reclaimed));
  console.info("Runtime choice, duplicate routing and fallback passed.");
  const interrupted = await submit();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease =
      attempt === 1
        ? interrupted.attempt
        : await store.claim(interrupted.task, boot);
    await store.finish(
      lease.lease,
      { metrics: { reclaimed: true } },
      "worker_error",
    );
    const detail = await store.detail(interrupted.id);
    assert.equal(detail.attempts.length, attempt);
    assert.equal(detail.tasks[0].state, attempt === 3 ? "failed" : "queued");
  }
  assert.equal((await store.detail(interrupted.id)).status, "failed");
  assert.equal(await store.claim(interrupted.task, boot), null);
  const expired = await submit();
  await expire(expired.attempt.lease);
  await store.recover();
  assert.equal((await store.stats()).unresolved, 1);
  await store.recover(boot);
  assert.equal(
    (await store.stats()).unresolved,
    1,
    "Same-boot reconnect cannot confirm cleanup",
  );
  await store.recover(randomUUID());
  assert.equal((await store.stats()).unresolved, 0);
  assert.ok((await store.detail(expired.id)).attempts[0].metrics.reclaimed);
  await store.cancel(expired.id);
  console.info(
    "Three-attempt limit and previous-boot cleanup verification passed.",
  );
  const host1 = { worker: "worker-1", boot: randomUUID() };
  const host2 = { worker: "worker-2", boot: randomUUID() };
  const pair = await store.create(
    validate({
      source: "def run(item):\n    return item",
      items: [7, 11],
      parallel: 16,
      reduce: "sum",
    }),
  );
  const [left, right] = (await store.detail(pair.id)).tasks.map((t) => t.id);
  const a = await store.claim(left, host1.boot, false, host1.worker);
  const b = await store.claim(right, host2.boot, false, host2.worker);
  assert.deepEqual(await store.heartbeat([a.lease, b.lease], host2), [a.lease]);
  await store.progress(a.lease, "running", { worker: host2.worker }, host2);
  await store.finish(a.lease, result(999), null, host2);
  assert.equal((await store.detail(pair.id)).tasks[0].state, "leased");
  await store.recover(randomUUID(), host1.worker);
  assert.deepEqual(
    (await store.detail(pair.id)).tasks.map((t) => t.state),
    ["queued", "leased"],
  );
  assert.deepEqual(await store.heartbeat([b.lease], host2), []);
  const retry = await store.claim(left, host2.boot, false, host2.worker);
  await store.finish(a.lease, result(999), null, host1);
  await store.finish(retry.lease, result(7), null, host2);
  await store.finish(b.lease, result(11), null, host2);
  const completed = await store.detail(pair.id);
  assert.equal(completed.summary.value, 18);
  assert.deepEqual(
    completed.attempts.map((a) => a.worker),
    ["worker-1", "worker-2", "worker-2"],
  );
  assert.deepEqual(
    completed.tasks.map((t) => t.attempts),
    [2, 1],
  );
  const lost = await submit();
  await expire(lost.attempt.lease);
  await store.recover();
  await store.recover(randomUUID(), host1.worker);
  await store.finish(lost.attempt.lease, result(999), null, host1);
  assert.equal(
    (await store.stats()).unresolved,
    1,
    "A peer cannot confirm foreign cleanup",
  );
  await store.recover(randomUUID(), host2.worker);
  assert.equal((await store.stats()).unresolved, 0);
  await store.cancel(lost.id);
  console.info(
    "Independent boots, scoped heartbeats and cross-host retry passed.",
  );
  const deferred = async (poolId) => {
    const j = await submit();
    const metrics = {
      reclaimed: false,
      vm: poolId ? "poolVm" : "freshVm",
      disposition: poolId ? "pooled" : "deleting",
      ...(poolId ? { poolId } : {}),
    };
    await store.finish(
      j.attempt.lease,
      { rows: [{ ok: true, value: 7 }], metrics },
      null,
      { boot, worker: "worker-2" },
    );
    const snapshot = await store.detail(j.id);
    assert.equal(snapshot.status, "succeeded");
    assert.equal(snapshot.tasks[0].rows[0].value, 7);
    assert.equal(snapshot.attempts[0].reclaimed, false);
    return j;
  };
  const slot = randomUUID();
  const cold = await deferred(null),
    warm = await deferred(slot),
    hot = await deferred(slot);
  const foreign = await deferred(randomUUID());
  const exact = { boot, worker: "worker-2" };
  const receipt = { poolId: slot, reason: "idle", cleanupMs: 123 };
  assert.equal((await store.stats()).retained, 3);
  assert.equal((await store.stats()).draining, 1);
  for (const invalid of [host1, host2, { boot, worker: "worker-1" }]) {
    assert.equal(
      await store.confirmCleanup(hot.attempt.lease, receipt, invalid),
      0,
    );
  }
  assert.equal(
    await store.confirmCleanup(hot.attempt.lease, receipt, exact),
    2,
  );
  assert.equal(
    await store.confirmCleanup(hot.attempt.lease, receipt, exact),
    0,
  );
  for (const j of [warm, hot]) {
    const full = await store.detail(j.id);
    assert.ok(full.attempts[0].reclaimedAt && full.attempts[0].reclaimed);
    assert.equal(full.tasks[0].metrics.disposalMs, 123);
    assert.equal(full.tasks[0].rows[0].value, 7);
  }
  assert.equal((await store.stats()).retained, 1);
  assert.equal(
    (await store.detail(foreign.id)).tasks[0].metrics.reclaimed,
    false,
  );
  assert.equal(
    await store.confirmCleanup(
      cold.attempt.lease,
      { reason: "fresh", cleanupMs: 11, totalMs: 32 },
      exact,
    ),
    1,
  );
  assert.equal((await store.stats()).draining, 0);
  await store.recover(randomUUID(), exact.worker);
  assert.equal(
    (await store.detail(foreign.id)).tasks[0].metrics.disposalReason,
    "restart",
  );
  assert.equal((await store.stats()).retained, 0);
  console.info(
    "Deferred disposal, repeated leases and restart sweep verified.",
  );
  const batchJob = await store.create(
    validate({
      source: "def run(item):\n    return item",
      items: [1, 2, 3],
      parallel: 2,
      blockSize: 1,
      reduce: "sum",
    }),
  );
  const taskIds = (await store.detail(batchJob.id)).tasks.map((t) => t.id);
  const leased = await store.claimMany(
    [taskIds[0], ...taskIds],
    boot,
    false,
    exact.worker,
  );
  assert.equal(leased.length, 2);
  const rows = leased.flatMap(({ lease }, index) => [
    { event: "running", lease, data: {} },
    { event: "done", lease, reply: result(index + 1) },
  ]);
  const malformed = structuredClone(rows);
  malformed.at(-1).reply.rows = [];
  await assert.rejects(
    store.applyEvents(malformed, exact),
    /Incomplete results/,
  );
  assert.deepEqual(
    (await store.detail(batchJob.id)).tasks.map((t) => t.state),
    ["leased", "leased", "queued"],
  );
  assert.equal(await store.applyEvents(rows, host1), 0);
  assert.equal(await store.applyEvents(rows, exact), 4);
  assert.equal(await store.applyEvents(rows, exact), 0);
  const [finalTask] = await store.claimMany(taskIds, boot, false, exact.worker);
  await store.finish(finalTask.lease, result(3), null, exact);
  assert.equal((await store.detail(batchJob.id)).summary.value, 6);
  console.info(
    "Batch rollback, owner fencing, replay and parallelism verified.",
  );
  // A stream entry for the old job must be denied after a newcomer arrives.
  for (const j of await store.list()) if (!j.ended) await store.cancel(j.id);
  store.capacity = () => ({ slots: 4, workers: [exact.worker] });
  const newJob = async () =>
    store.create(
      validate({
        source: "def run(x):\n    return x",
        items: [1, 2, 3, 4, 5, 6],
        parallel: "auto",
        blockSize: 1,
      }),
    );
  const old = await newJob();
  const published = await store.ready();
  assert.equal(published.length, 4);
  await store.mark(published);
  const running = await store.claimMany(
    published.slice(0, 3),
    boot,
    false,
    exact.worker,
  );
  assert.equal(running.length, 3);
  const newcomer = await newJob();
  assert.equal(
    await store.claim(published[3], boot, false, exact.worker),
    null,
  );
  const shares = await store.allocation();
  assert.deepEqual(
    shares.jobs.map((j) => [j.active, j.target, j.grants]),
    [
      [3, 2, 0],
      [0, 2, 1],
    ],
  );
  const incoming = await store.claimMany(
    await store.ready(),
    boot,
    false,
    exact.worker,
  );
  assert.equal(incoming[0].job, newcomer.id);
  assert.equal(incoming.length, 1);
  await store.finish(running[0].lease, result(1), null, exact);
  assert.equal(
    await store.claim(published[3], boot, false, exact.worker),
    null,
  );
  await store.cancel(newcomer.id);
  await store.finish(incoming[0].lease, result(1), null, exact);
  assert.equal(
    (await store.claim(published[3], boot, false, exact.worker)).job,
    old.id,
  );
  console.info(
    "Fair shares, stale Redis IDs and non-preemptive draining verified.",
  );
} finally {
  await store.pool.end();
}
