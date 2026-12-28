// Transactional checks run in a connection-private temporary schema. There is
// no channel to either real worker and no change to the active deployment.
import assert from "node:assert/strict";
import { Store } from "../app/main/store.mjs";
import { Services } from "../app/main/services.mjs";

export async function checkServices() {
  const store = new Store();
  store.pool.options.max = 1;
  store.pool.options.options = "-c search_path=pg_temp";
  const nodes = ["worker-1", "worker-2"].map((worker) => ({
    worker,
    status: () => ({
      id: worker,
      online: true,
      accepting: true,
      limits: { ceilingMiB: 1280, budgetMiB: 512, target: { budgetMiB: 512 } },
    }),
  }));
  async function start() {
    const services = new Services(store, { nodes });
    await services.init();
    for (const n of nodes)
      await services.observe(n.worker, {
        revision: services.state.revision,
        machines: 0,
        instances: [],
        writableDisks: 0,
        checkedAt: new Date().toISOString(),
        templates: { points: 0, pending: 0 },
      });
    return services;
  }
  try {
    await store.pool.query("CREATE TEMP TABLE aw_temp_guard(x int)");
    const check = await store.pool.query(
      "SELECT current_schema() LIKE 'pg_temp_%' AND to_regclass('aw_service_state') IS NULL AS isolated",
    );
    assert.equal(
      check.rows[0].isolated,
      true,
      "Expected private service tables",
    );
    await store.init();
    const services = await start();
    const create = {
      op: "create",
      name: "orders",
      profile: "orders",
      lifetime: "persistent",
      count: 2,
      vmMiB: 256,
    };
    const changes = [
      create,
      {
        ...create,
        name: "checks",
        profile: "checks",
        lifetime: "temporary",
        ttlSeconds: 60,
      },
    ];
    const alternate = [{ ...create, name: "alt" }];
    const stale = services.plan({ changes: alternate });
    const { plan } = services.plan({ changes });
    assert.ok(plan);
    const input = { plan, changes };
    const results = await Promise.all([
      services.apply(input),
      services.apply(input),
    ]);
    assert.deepEqual(results.map((r) => r.duplicate).sort(), [false, true]);
    assert.equal(services.state.revision, 1);
    const conflict = (e) => e.status === 409;
    await assert.rejects(
      services.apply({ plan, changes: alternate }),
      conflict,
    );
    await assert.rejects(
      services.apply({ plan: stale.plan, changes: alternate }),
      conflict,
    );
    await assert.rejects(
      store.setLimits("worker-1", { revision: 0, budgetMiB: 1024, vmMiB: 256 }),
      conflict,
    );
    const restarted = await start();
    assert.deepEqual(restarted.state, services.state);
    assert.ok(!restarted.status().settled);
    assert.equal(restarted.target("worker-1").instances.length, 2);
    const {
      rows: [expired],
    } = await store.pool.query(
      "UPDATE aw_service_state SET services=jsonb_set(services,'{1,expiresAt}','1'::jsonb) RETURNING revision,services",
    );
    restarted.state = expired;
    await restarted.expire();
    assert.equal(restarted.state.revision, 2);
    assert.equal(restarted.state.services.length, 1);
    assert.equal(
      restarted.state.services[0].uid,
      services.state.services[0].uid,
    );
    assert.deepEqual(await restarted.apply(input), {
      duplicate: true,
      revision: 1,
    });
    assert.equal(restarted.state.revision, 2);
    const scale = [{ op: "scale", name: "orders", count: 6, vmMiB: 256 }];
    const pending = restarted.plan({ changes: scale });
    assert.ok(pending.approved);
    await store.setLimits("worker-1", {
      revision: 0,
      budgetMiB: 1024,
      vmMiB: 256,
    });
    await assert.rejects(
      restarted.apply({ plan: pending.plan, changes: scale }),
      conflict,
    );
    assert.equal(restarted.state.revision, 2);
    const logs = await restarted.logs();
    assert.equal(logs.events.filter((e) => e.event === "applied").length, 1);
    assert.equal(logs.events.filter((e) => e.event === "expired").length, 1);
  } finally {
    await store.pool.end();
  }
}
