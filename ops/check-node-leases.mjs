// Disposable, connection-local PostgreSQL namespace, no real queues or VMs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store } from "../app/main/store.mjs";
import { validate, digest } from "../app/shared/spec.mjs";
import { projectCatalog } from "../app/main/job-queries.mjs";
import { routeJob } from "../app/main/router.mjs";

export async function checkNodeLeases() {
  const store = new Store();
  store.pool.options.max = 1;
  store.pool.options.options = "-c search_path=pg_temp";
  const workers = ["worker-1", "worker-2"];
  let eligible = workers;
  store.capacity = () => ({
    workers,
    slots: 16,
    nodeWorkers: eligible,
    nodeSlots: { "worker-1": 8, "worker-2": 8 },
  });
  const boot = randomUUID();
  try {
    await store.pool.query("CREATE TEMP TABLE aw_temp_guard(x int)");
    const scope = await store.pool.query(
      "SELECT current_schema() LIKE 'pg_temp_%' AND to_regclass('aw_jobs') IS NULL AS isolated",
    );
    assert.equal(scope.rows[0].isolated, true, "Refusing to use shared tables");
    await store.init();
    const cases = Array.from({ length: 10 }, (_, i) => ({
      input: "test/" + i + ".js",
      expected: 1,
    }));
    const spec = validate({
      kind: "verify",
      runtime: "node",
      filesPerVm: "auto",
      project: {
        repository: "https://github.com/example/fixture.git",
        commit: "0".repeat(40),
        testsAt: "1".repeat(40),
        files: [
          { path: "package.json", content: "{}" },
          { path: "index.js", content: "module.exports=1" },
          ...cases.map((c) => ({ path: c.input, content: "// fixture" })),
        ],
        editable: ["index.js"],
        regression: { path: cases[0].input, includes: "original failure" },
      },
      candidates: [
        {
          name: "fixed",
          files: [{ path: "index.js", content: "module.exports=2" }],
        },
      ],
      cases,
    });
    const route = await routeJob(spec, false),
      key = randomUUID();
    const first = await store.create(spec, key, route);
    assert.deepEqual(first.routing.batch, {
      filesPerVm: 5,
      policy: "split_idle",
    });
    const next = await store.create(spec, randomUUID(), route);
    assert.deepEqual(next.routing.batch, { filesPerVm: 10, policy: "whole" });
    assert.equal((await store.detail(next.id)).tasks.length, 2);
    await store.cancel(next.id);
    const small = { vmMiB: 128, budgetMiB: 2048, revision: 0 };
    const one = await store.setLimits("worker-1", small);
    await assert.rejects(
      store.setLimits("worker-2", small),
      (e) => e.status === 409,
    );
    await store.setLimits("worker-1", { ...one, vmMiB: 256 });
    eligible = [];
    await assert.rejects(
      store.create(spec, randomUUID(), route),
      (e) => e.status === 503,
    );
    const duplicate = await store.create(spec, key, route);
    assert.equal(duplicate.id, first.id);
    assert.deepEqual(duplicate.routing.batch, first.routing.batch);
    assert.equal((await store.receipt(key, digest(spec))).id, first.id);
    await assert.rejects(
      store.create({ ...spec, filesPerVm: 1 }, key, route),
      (e) => e.status === 409,
    );
    eligible = workers;
    for (const count of [4, 2]) {
      const ready = await store.ready();
      assert.equal(ready.length, count);
      const a = await store.claimMany(ready, boot, true, workers[0]);
      const b = await store.claimMany(ready, boot, true, workers[1]);
      assert.equal(a.length, count / 2);
      assert.equal(b.length, count / 2);
      for (const task of [...a, ...b]) {
        assert.equal(task.runtime, "node");
        assert.equal(task.inputs.length, 5);
        const rows = task.inputs.map((file) => {
          const bad = task.phase === "baseline" && file === cases[0].input;
          return {
            ok: true,
            log: bad ? "original failure" : "",
            value: {
              file,
              status: bad ? "failed" : "passed",
              tests: 1,
              failed: +bad,
              passed: +!bad,
              skipped: 0,
              todo: 0,
              cancelled: 0,
              identities: digest(file),
            },
          };
        });
        await store.finish(
          task.lease,
          {
            rows,
            metrics: {
              vm: randomUUID(),
              disk: randomUUID(),
              variantDigest: digest(task.node.variant),
              workspaceDigest: digest(task.node.workspace),
              projectKey: "fixture",
              memoryMiB: 256,
              reclaimed: true,
            },
          },
          null,
        );
      }
    }
    const done = await store.detail(first.id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.patchReady, true);
    assert.equal(done.tasks.length, 6);
    assert.equal(done.summary.verifiedBatches, 2);
    assert.deepEqual(
      done.tasks.map((t) => t.metrics.worker),
      ["worker-1", "worker-2", "worker-1", "worker-2", "worker-2", "worker-1"],
    );
    assert.equal((await store.nodeProjects())[0].id, first.id);
    assert.equal((await store.history("node", null)).jobs.length, 2);
    await catalogChecks(store, done);
    await checkFallback(store, spec, route, boot, workers);
    // A partial Redis publish must not hide the rest of a small wave.
    const { regression, ...project } = spec.project;
    const suite = validate({
      name: "Single project delivery",
      kind: "verify",
      runtime: "node",
      mode: "suite",
      project: { ...project, testsAt: project.commit, editable: [] },
      candidates: [],
      cases,
      filesPerVm: cases.length,
    });
    const group = [];
    for (let i = 0; i < 6; i++)
      group.push(await store.create(suite, randomUUID(), route));
    const delivery = await store.delivery();
    assert.equal(delivery.singles, 6);
    assert.equal(delivery.ids.length, 6);
    await store.mark(delivery.ids.slice(0, 3));
    const rest = await store.delivery();
    assert.equal(rest.ids.length, 3);
    assert.equal(rest.singles, 6);
    // A worker can lose eligibility after reading the stream. Its stale
    // read consumes no lease and clears the publication markers immediately.
    const published = delivery.ids.slice(0, 3);
    const current = store.capacity;
    store.capacity = () => ({ ...current(), workers: [workers[1]] });
    assert.deepEqual(
      await store.claimMany(published, boot, false, workers[0]),
      [],
    );
    store.capacity = current;
    const reopened = await store.delivery();
    assert.deepEqual(reopened, delivery);
    for (const job of group)
      assert.equal((await store.detail(job.id)).attempts.length, 0);
    const other = await store.create(spec, randomUUID(), route);
    assert.equal((await store.delivery()).singles, 0);
    await store.cancel(other.id);
    assert.equal((await store.delivery()).singles, 6);
    for (const j of group.slice(0, -1)) await store.cancel(j.id);
    const last = await store.delivery();
    assert.equal(last.singles, 1);
    assert.equal(last.ids.length, 1);
    await store.mark(last.ids);
    assert.deepEqual(await store.delivery(), {
      ids: [],
      singles: 1,
      demand: true,
    });
    await store.cancel(group.at(-1).id);
    assert.deepEqual(await store.delivery(), {
      ids: [],
      singles: 0,
      demand: false,
    });
    console.log(
      "Node admission, pinned retries, two-worker shards, replay and cleanup receipts passed.",
    );
  } finally {
    await store.pool.end();
  }
}

// The same lease can be delivered twice after an acknowledgement is lost.
// Neither the next candidate nor the replay may be enqueued twice.
async function checkFallback(store, base, route, boot, workers) {
  const spec = validate({
    ...base,
    strategy: "fallback",
    filesPerVm: 10,
    candidates: [
      {
        name: "draft",
        files: [{ path: "index.js", content: "module.exports=3" }],
      },
      ...base.candidates,
    ],
  });
  const key = randomUUID();
  const { id } = await store.create(spec, key, route);
  const run = async (owner, bad) => {
    const [task] = await store.claimMany(
      await store.ready(),
      boot,
      true,
      workers[owner],
    );
    assert.ok(task);
    const rows = task.inputs.map((file, i) => {
      const miss = bad && i === 0;
      return {
        ok: true,
        log: miss ? "original failure" : "",
        value: {
          file,
          tests: 1,
          passed: +!miss,
          failed: +miss,
          cancelled: 0,
          todo: 0,
          skipped: 0,
          status: miss ? "failed" : "passed",
          identities: digest(file),
        },
      };
    });
    const reply = {
      rows,
      metrics: {
        vm: randomUUID(),
        disk: randomUUID(),
        projectKey: "example",
        workspaceDigest: digest(task.node.workspace),
        variantDigest: digest(task.node.variant),
        memoryMiB: 256,
        reclaimed: true,
      },
    };
    await store.finish(task.lease, reply, null);
    await store.finish(task.lease, reply, null);
  };
  await run(0, true);
  await run(1, true);
  const pending = await store.detail(id);
  assert.equal(pending.tasks.length, 3);
  assert.equal(pending.agent.action, "wait");
  assert.equal(pending.agent.rejected.length, 1);
  assert.equal(pending.patchReady, false);
  assert.equal((await store.create(spec, key, route)).id, id);
  await run(0, false);
  assert.equal((await store.detail(id)).patchReady, false);
  await run(1, false);
  const final = await store.detail(id);
  assert.equal(final.tasks.length, 4);
  assert.equal(final.agent.action, "review_patch");
  assert.equal(final.agent.winner, 2);
  assert.equal(
    final.events.filter((e) => e.event === "fallback_queued").length,
    1,
  );
  assert.equal(
    final.events.filter((e) => e.event === "replay_queued").length,
    1,
  );
  const cancel = await store.create(spec, randomUUID(), route);
  await run(0, true);
  await run(1, true);
  await store.cancel(cancel.id);
  const cancelled = await store.detail(cancel.id);
  assert.equal(cancelled.agent.action, "cancelled");
  assert.equal(cancelled.patchReady, false);
  assert.equal(cancelled.tasks.length, 3);
}

// Exercise the catalog projection against private temporary rows only. This
// test changes neither a real review nor the application's default schema.
async function catalogChecks(store, done) {
  await store.transaction(async (c) => {
    const scope = await c.query(
      "SELECT pg_my_temp_schema()=relnamespace AS private FROM pg_class WHERE oid='aw_jobs'::regclass",
    );
    assert.equal(scope.rows[0].private, true);
    await c.query("SAVEPOINT catalog_checks");
    const insert = async (spec, status = "succeeded") => {
      const id = randomUUID();
      await c.query(
        `INSERT INTO aw_jobs(id,name,kind,spec,fingerprint,status,routing,ended)
        SELECT $1,'catalog fixture',kind,$2,fingerprint,$3,routing,clock_timestamp()
        FROM aw_jobs WHERE id=$4`,
        [id, JSON.stringify(spec), status, done.id],
      );
      return id;
    };
    // Names, candidates and scheduling have no effect on frozen inputs.
    const copy = structuredClone(done.spec);
    copy.name = "Another candidate";
    copy.candidates[0].name = "Updated";
    copy.filesPerVm = 1;
    const next = await insert(copy);
    const baseline = await projectCatalog(c);
    assert.equal(baseline.length, 1);
    assert.equal(baseline[0].id, next);
    assert.equal(baseline[0].tests, 10);
    assert.equal(baseline[0].packages, 0);
    assert.equal(baseline[0].scope, done.reviewScope);
    assert.equal(
      baseline[0].scope,
      digest([copy.project, copy.cases, copy.timeout]),
    );
    const revised = structuredClone(copy);
    revised.project.reviewTest = "test/bounds.js";
    revised.project.files.push({
      path: revised.project.reviewTest,
      content: "// extra",
    });
    revised.cases.push({ input: revised.project.reviewTest, expected: 2 });
    const extra = await insert(revised);
    revised.project.files.at(-1).content = "// changed";
    await insert(revised);
    revised.timeout = revised.timeout === 1 ? 2 : 1;
    await insert(revised);
    revised.project.packages = [
      {
        name: "fixture",
        version: "1.0.0",
        files: [{ path: "index.js", content: "// selected npm bytes" }],
      },
    ];
    const version = await insert(revised);
    revised.project.packages[0].files[0].content = "// different npm bytes";
    const changed = await insert(revised);
    await insert({ ...revised, mode: "suite" });
    await insert({ ...revised, timeout: 6 }, "failed");
    const catalog = await projectCatalog(c);
    assert.equal(catalog.length, 6);
    assert.equal(catalog[0].id, changed);
    assert.equal(new Set(catalog.map((p) => p.scope)).size, 6);
    assert.equal(catalog.find((p) => p.id === version).packages, 1);
    const review = catalog.find((p) => p.id === extra);
    assert.deepEqual(
      [review.reviewTest, review.files, review.tests],
      ["test/bounds.js", 11, 12],
    );
    assert.ok(catalog.every((p) => /^[a-f0-9]{64}$/.test(p.scope)));
    assert.ok(!JSON.stringify(catalog).includes("npm bytes"));
    await c.query("ROLLBACK TO SAVEPOINT catalog_checks");
    assert.deepEqual(
      (await projectCatalog(c)).map((p) => p.id),
      [done.id],
    );
  });
}
