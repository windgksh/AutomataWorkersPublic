// Host samples and guest replies are simulated in a private PG namespace.
// No code is sent to a worker, no live limits or Redis stream are changed.
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { WorkHistory } from "../app/main/starts.mjs";
import { Store } from "../app/main/store.mjs";
import { validate } from "../app/shared/spec.mjs";

export async function checkWorkloads() {
  const store = new Store();
  store.pool.options.max = 1;
  store.pool.options.options = "-c search_path=pg_temp";
  const host = "worker-1",
    owner = { worker: host, boot: randomUUID() };
  const cpu = { cpus: 4, busy: 4, wait: 1, memory: 0, steal: 0, freeMiB: 5000 };
  const n = {
    id: host,
    active: 0,
    draining: 0,
    accepting: true,
    profile: { python: "3.12" },
    scaling: { target: 4, ceiling: 8, adaptive: true, ageMs: 300, sample: cpu },
    limits: { vmMiB: 256, target: { learned: true } },
  };
  const h = {
    status: () => n,
    desired: { learned: true },
    meter: { period: "initial", windows: [] },
  };
  store.capacity = () => ({ workers: [host], slots: 4 });
  const spec = (name, offset = 0, parallel = "auto") =>
    validate({
      name,
      parallel,
      runtime: "python",
      source: offset
        ? "def run(value):\n    return value"
        : "def run(item):\n    return item",
      items: Array.from({ length: 24 }, (_, i) => 64 + offset + i),
    });
  const route = { runtime: "python", reason: "pinned" };
  const create = async (...args) =>
    (await store.create(spec(...args), null, route)).id;
  try {
    await store.pool.query("CREATE TEMP TABLE aw_profile_guard(x int)");
    assert.equal(
      (
        await store.pool.query(
          "SELECT current_schema() LIKE 'pg_temp_%' AND to_regclass('aw_jobs') IS NULL AS ok",
        )
      ).rows[0].ok,
      true,
    );
    await store.init();
    await store.init();
    store.workloads = new WorkHistory([h]);
    const limits = await store.setLimits(host, {
      vmMiB: 256,
      budgetMiB: 2048,
      adaptive: true,
      learned: true,
      revision: 0,
    });
    assert.equal(limits.learned, true);
    const same = await store.setLimits(host, {
      vmMiB: 256,
      budgetMiB: 2048,
      revision: limits.revision,
    });
    assert.equal(same.learned, true);
    const off = await store.setLimits(host, { ...same, adaptive: false });
    assert.equal(off.learned, false);
    const first = await create("training");
    const queue = await store.delivery();
    assert.equal(queue.offers[host].reason, "unseen");
    assert.equal(queue.ids.length, 4);
    await store.pool.query(
      "UPDATE aw_jobs SET created=created-interval '5 seconds' WHERE id=$1",
      [first],
    );
    h.meter.windows = Array.from({ length: 8 }, () => ({
      ...cpu,
      owner: first,
      slots: 6,
      ceiling: 8,
      vmMiB: 256,
      full: true,
      busy: 52,
      waitUs: 25000,
      spanUs: 500000,
    }));
    for (let round = 0; round < 6; round++) {
      const work = await store.claimMany(
        await store.ready(),
        owner.boot,
        false,
        host,
        4,
      );
      assert.equal(work.length, 4);
      assert.equal(work.filter((t) => t.start).length, round ? 0 : 1);
      for (const t of work)
        await store.finish(
          t.lease,
          {
            rows: [
              { ok: true, value: t.inputs[0], durationMs: 500, cpuMs: 12 },
            ],
            metrics: { reclaimed: true },
          },
          null,
          owner,
        );
    }
    const result = await store.detail(first);
    assert.equal(result.status, "succeeded");
    assert.equal(result.workload.observed[host].target, 6);
    assert.equal(result.workload.observed[host].guestCpuMs, 288);
    assert.equal(result.workload.starts[host].runs, 0);
    assert.ok(!JSON.stringify(result.workload).includes('"shape"'));
    assert.ok(!("periods" in result.workload));
    store.workloads = new WorkHistory([
      { ...h, meter: { period: "reconnected", windows: [] } },
    ]);
    const second = await create("renamed input", 5);
    const warm = await store.delivery();
    assert.equal(warm.offers[host].target, 6);
    assert.equal(warm.ids.length, 6);
    const tasks = await store.claimMany(warm.ids, owner.boot, false, host, 4);
    assert.equal(tasks.length, 6);
    assert.equal(tasks[0].start.reason, "history");
    assert.equal(tasks[0].start.queueP95Ms >= 5000, true);
    assert.equal((await store.delivery()).offers[host], undefined);
    await store.cancel(second);
    for (const t of tasks)
      await store.finish(
        t.lease,
        { metrics: { reclaimed: true } },
        "cancelled",
        owner,
      );
    const cancelled = await store.detail(second);
    assert.deepEqual(cancelled.workload.observed, {});
    const third = await create("stale offer", 2);
    const ads = await store.delivery();
    assert.equal(ads.ids.length, 6);
    await store.mark(ads.ids);
    cpu.busy = 98;
    const fallback = await store.claimMany(ads.ids, owner.boot, false, host, 4);
    assert.equal(fallback.length, 4);
    assert.equal(fallback[0].start.reason, "busy");
    assert.equal(
      (
        await store.pool.query(
          "SELECT count(*)::int AS n FROM aw_tasks WHERE job=$1 AND state='queued' AND queued_at IS NOT NULL",
          [third],
        )
      ).rows[0].n,
      0,
    );
    await store.cancel(third);
    for (const t of fallback)
      await store.finish(
        t.lease,
        { metrics: { reclaimed: true } },
        "cancelled",
        owner,
      );
    cpu.busy = 1;
    const capped = await create("explicit cap", 1, 2);
    assert.equal((await store.ready()).length, 2);
    assert.equal((await store.delivery()).offers[host].reason, "bounded");
    const other = await create("concurrent", 3);
    assert.deepEqual((await store.delivery()).offers, {});
    await store.cancel(capped);
    await store.cancel(other);
    await store.pool.query(
      "UPDATE aw_attempts SET reclaimed=false WHERE task=(SELECT id FROM aw_tasks WHERE job=$1 LIMIT 1)",
      [first],
    );
    const missing = await create("missing receipt", 5);
    assert.equal((await store.delivery()).offers[host].reason, "unseen");
    await store.cancel(missing);
    await store.pool.query("UPDATE aw_attempts SET reclaimed=true");
    // An older controller could persist a vote after observing only
    // the first few seconds of a job later sharing CPU with another.
    await store.pool.query(
      "UPDATE aw_jobs SET created=ended-interval '25 seconds' WHERE id=$1",
      [first],
    );
    const partial = await create("partial legacy observation", 5);
    assert.equal((await store.delivery()).offers[host].reason, "unseen");
    await store.cancel(partial);
    await store.pool.query(
      "UPDATE aw_jobs SET ended=now()-interval '15 days',created=now()-interval '15 days 5 seconds' WHERE id=$1",
      [first],
    );
    const stale = await create("stale record", 4);
    assert.equal((await store.delivery()).offers[host].reason, "unseen");
    await store.cancel(stale);
    // Exercise first-lease capture through the real SQL path in pg_temp.
    // Vary telemetry and the simulated creation time, never the scheduler's
    // forecast, first lease or final observations.
    store.workloads = new WorkHistory([h]);
    const expected = [4, 6, 4, 4, 4, 4, 4, 6, 6];
    for (const [i, start] of expected.entries()) {
      const id = await create("training " + i, i);
      const queue = await store.delivery();
      assert.equal(queue.offers[host].target, start);
      assert.ok(!queue.offers[host].timing);
      await store.pool.query(
        "UPDATE aw_jobs SET created=created-$2*interval '1 second' WHERE id=$1",
        [id, start === 4 ? 12 : 16],
      );
      h.meter.windows = Array.from({ length: 20 }, () => ({
        ...cpu,
        owner: id,
        slots: i === 1 ? 4 : 6,
        ceiling: 8,
        vmMiB: 256,
        full: true,
        busy: 52,
        waitUs: 25000,
        spanUs: 500000,
      }));
      for (let remaining = 24; remaining;) {
        const work = await store.claimMany(
          await store.ready(),
          owner.boot,
          false,
          host,
          4,
        );
        assert.ok(work.length && work.length <= remaining);
        if (remaining === 24) assert.equal(work[0].start.target, start);
        remaining -= work.length;
        for (const t of work)
          await store.finish(
            t.lease,
            {
              rows: [
                { ok: true, value: t.inputs[0], durationMs: 500, cpuMs: 12 },
              ],
              metrics: { reclaimed: true },
            },
            null,
            owner,
          );
      }
      const persisted = (
        await store.pool.query("SELECT workload FROM aw_jobs WHERE id=$1", [id])
      ).rows[0].workload;
      assert.deepEqual(persisted.initial, { [host]: start });
      assert.equal(persisted.observed[host].target, i === 1 ? 4 : 6);
    }
    store.workloads = new WorkHistory([
      { ...h, meter: { period: "new", windows: [] } },
    ]);
    const selected = await create("faster with fewer", 6);
    const ranked = await store.delivery();
    const plan = ranked.offers[host];
    assert.equal(plan.target, 4);
    assert.equal(plan.timing.runs, 6);
    assert.equal(plan.timing.nextRuns, 3);
    assert.ok(plan.timing.medianMs < plan.timing.nextMedianMs);
    assert.equal(ranked.ids.length, 4);
    const claims = await store.claimMany(
      ranked.ids,
      owner.boot,
      false,
      host,
      4,
    );
    assert.deepEqual(claims[0].start, plan);
    const detail = await store.detail(selected);
    assert.deepEqual(detail.workload.starts[host].timing, plan.timing);
    assert.equal(detail.workload.cohort, undefined);
    await store.cancel(selected);
    for (const t of claims)
      await store.finish(
        t.lease,
        { metrics: { reclaimed: true } },
        "cancelled",
        owner,
      );
    const rejected = await create("stale timing", 1);
    const proposal = await store.delivery();
    assert.ok(proposal.offers[host].timing);
    cpu.busy = 94;
    const held = await store.claimMany(
      proposal.ids,
      owner.boot,
      false,
      host,
      4,
    );
    assert.equal(held[0].start.reason, "busy");
    assert.ok(!held[0].start.timing);
    assert.equal(
      (
        await store.pool.query(
          "SELECT workload ? 'timing' AS timed FROM aw_jobs WHERE id=$1",
          [rejected],
        )
      ).rows[0].timed,
      false,
    );
    await store.cancel(rejected);
    for (const t of held)
      await store.finish(
        t.lease,
        { metrics: { reclaimed: true } },
        "cancelled",
        owner,
      );
    console.log(
      "Verified actual first limits, median selection after restart and live veto in temporary PostgreSQL.",
    );
    console.log(
      "Verified learned first leases, restart, bounded grants, expiry, busy host and receipt filtering.",
    );
  } finally {
    await store.pool.end();
  }
}
