// Run via check-concurrency.sh, which creates and removes a dedicated cluster.
// Keep both writers open long enough to overlap a progress + completion poll.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../app/main/store.mjs";
import { validate } from "../app/shared/spec.mjs";
import { checkWorkspaces } from "./check-workspaces.mjs";

const host = process.env.PGHOST;
assert.match(host ?? "", /^\/tmp\/aw-concurrency\.[a-zA-Z0-9]+$/);
class OverlapStore extends Store {
  async progressIn(c, ...args) {
    const row = await super.progressIn(c, ...args);
    if (row) await c.query("SELECT pg_sleep(0.025)");
    return row;
  }
}
const store = new OverlapStore();
const owners = ["worker-1", "worker-2"].map((worker) => ({
  worker,
  boot: randomUUID(),
}));
const spec = validate({
  source: "def run(item):\n    return item",
  items: [7, 11],
  parallel: "auto",
  blockSize: 1,
  reduce: "sum",
});
async function prepare() {
  const { id } = await store.create(spec);
  const { tasks } = await store.detail(id);
  const batch = await Promise.all(
    owners.map(async (owner, i) => {
      const { lease } = await store.claim(
        tasks[i].id,
        owner.boot,
        false,
        owner.worker,
      );
      return [
        { lease, event: "step", data: { completed: 1 } },
        {
          lease,
          event: "done",
          reply: {
            rows: [{ ok: true, value: spec.items[i] }],
            metrics: { reclaimed: true },
          },
        },
      ];
    }),
  );
  return { id, batch };
}
async function runTogether(jobs) {
  const writes = owners.map((owner, i) => {
    const order = i === 0 ? jobs : jobs.slice().reverse();
    return store.applyEvents(
      order.flatMap((j) => j.batch[i]),
      owner,
    );
  });
  const both = await Promise.allSettled(writes);
  for (const r of both) if (r.status === "rejected") throw r.reason;
  for (const { id, batch } of jobs) {
    // Duplicate worker replies must not write another outcome.
    await store.applyEvents(batch[0], owners[0]);
    const job = await store.detail(id);
    assert.equal(job.status, "succeeded");
    assert.equal(job.summary.value, 18);
    assert.equal(job.attempts.length, 2);
    assert.ok(job.attempts.every((a) => a.reclaimed));
    assert.deepEqual(
      job.tasks.map((t) => t.attempts),
      [1, 1],
    );
    assert.equal(job.events.filter((e) => e.event === "step").length, 2);
    assert.equal(
      job.events.filter((e) => e.event === "job_succeeded").length,
      1,
    );
  }
}

try {
  const {
    rows: [scope],
  } = await store.pool.query(
    "SELECT current_setting('data_directory') AS root, current_setting('listen_addresses') AS tcp, to_regclass('aw_jobs') IS NULL AS empty",
  );
  assert.deepEqual(scope, { root: host + "/data", tcp: "", empty: true });
  await store.init();
  await Promise.all([
    store.pool.query("SELECT 1"),
    store.pool.query("SELECT 1"),
  ]);
  for (let i = 0; i < 16; i++) await runTogether([await prepare()]);
  for (let i = 0; i < 4; i++)
    await runTogether([await prepare(), await prepare()]);
  const stats = await store.stats();
  assert.equal(stats.active + stats.waiting + stats.unresolved, 0);
  assert.equal(stats.reclaimed, 48);
  const {
    rows: [db],
  } = await store.pool.query(
    "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname=current_database()",
  );
  assert.equal(db.deadlocks, 0);
  assert.equal(store.conflicts.retries, 0);
  console.info(
    "Two-writer check passed. 24 jobs, 48 leases settled once, 0 deadlocks.",
  );
  // Roll back a real write twice. PostgreSQL raises the same codes as the
  // aborts under test. These are injected failures, separate from the race.
  await store.pool.query("CREATE TABLE saved_once (id int PRIMARY KEY)");
  let calls = 0;
  await store.transaction(async (c) => {
    await c.query("INSERT INTO saved_once VALUES (1)");
    calls++;
    if (calls === 1)
      await c.query("DO $$ BEGIN RAISE SQLSTATE '40P01'; END $$");
    if (calls === 2)
      await c.query("DO $$ BEGIN RAISE SQLSTATE '40001'; END $$");
  });
  assert.equal(calls, 3);
  assert.equal(
    (await store.pool.query("SELECT * FROM saved_once")).rowCount,
    1,
  );
  assert.deepEqual(store.conflicts, {
    deadlocks: 1,
    serializationFailures: 1,
    retries: 2,
    exhausted: 0,
  });
  console.info(
    "Two injected transaction aborts rolled back. One durable write.",
  );
  // Close only our own connection to the disposable cluster, before
  // ROLLBACK can complete. The original failure must escape exactly once.
  const lost = Object.assign(new Error("closed test connection"), {
    code: "40001",
  });
  let entered = 0;
  await assert.rejects(
    store.transaction(async (c) => {
      entered++;
      await c.query("INSERT INTO saved_once VALUES (2)");
      await c.end();
      throw lost;
    }),
    (e) => e === lost,
  );
  assert.equal(entered, 1);
  assert.equal(store.conflicts.exhausted, 1);
  assert.equal(store.conflicts.retries, 2);
  assert.deepEqual(
    (await store.pool.query("SELECT id FROM saved_once ORDER BY id")).rows,
    [{ id: 1 }],
  );
  console.info(
    "Lost rollback connection discarded. The failed write was not replayed.",
  );
  const key = randomUUID();
  const duplicates = await Promise.all(
    Array.from({ length: 24 }, () => store.create(spec, key)),
  );
  assert.equal(new Set(duplicates.map((j) => j.id)).size, 1);
  assert.equal(duplicates.filter((j) => !j.duplicate).length, 1);
  await assert.rejects(
    store.create({ ...spec, items: [11, 12] }, key),
    (e) => e.status === 409,
  );
  await store.cancel(duplicates[0].id);
  console.info(
    "24 concurrent submissions with one key created one job. Conflict rejected.",
  );
  const burst = await Promise.allSettled(
    Array.from({ length: 96 }, () => store.create(spec)),
  );
  const accepted = burst.filter((r) => r.status === "fulfilled");
  const rejected = burst.filter(
    (r) => r.status === "rejected" && r.reason.status === 429,
  );
  console.info(
    "Concurrent capacity probe.",
    accepted.length,
    "accepted,",
    rejected.length,
    "busy",
  );
  assert.equal(accepted.length, 64);
  assert.equal(rejected.length, 32);
  assert.equal((await store.create(spec, key)).id, duplicates[0].id);
  assert.equal((await store.allocation()).jobs.length, 64);
  const firstId = accepted.shift().value.id;
  await store.cancel(firstId);
  const last = await store.create(spec);
  await Promise.all(
    [...accepted.map((r) => r.value.id), last.id].map((id) => store.cancel(id)),
  );
  assert.equal((await store.stats()).waiting, 0);
  // Several jobs can share the same database timestamp. Force a complete
  // tie inside this disposable cluster and add a newer job between pages.
  await store.pool.query(
    "UPDATE aw_jobs SET created = '2026-01-01T00:00:00.123456Z'",
  );
  const original = (await store.list()).map((j) => j.id);
  const first = await store.history("", null);
  const later = await store.create({ ...spec, name: "Payroll 50%_done" });
  const second = await store.history("", first.next);
  assert.equal(first.jobs.length, 50);
  assert.deepEqual(
    [...first.jobs, ...second.jobs].map((j) => j.id),
    original,
  );
  assert.equal(second.next, null);
  assert.equal((await store.history("50%_", null)).jobs[0].id, later.id);
  assert.equal((await store.history("Payroll", null)).jobs.length, 1);
  await store.cancel(later.id);
  await checkWorkspaces(store);
  console.info(
    "History pages stayed consistent across equal timestamps and a concurrent arrival.",
  );
} finally {
  await store.pool.end();
}
