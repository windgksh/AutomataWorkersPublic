// A staged release must pass on real VMs before it can become the active worker.
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Runtime } from "../app/worker/virtax.mjs";
import { ResourceMonitor } from "../app/worker/reclamation.mjs";
import { RUST_ABI } from "../app/shared/native.mjs";
import { RustPool } from "../app/worker/pool.mjs";
import { MemoryBudget } from "../app/worker/budget.mjs";

import { NODE_ABI } from "../app/shared/node-project.mjs";
const r = new Runtime("aw-release-probe", 192);
try {
  const profile = await r.prepare({ rust: true, node: true });
  assert.equal(profile.node?.abi, NODE_ABI);
  assert.equal(profile.rust?.abi, RUST_ABI);
  assert.equal((await r.c.point.get(profile.point)).labels.awruntime, "python");
  assert.equal(
    (await r.c.point.get(profile.rust.point)).labels.awruntime,
    "rust",
  );
  const run = (task) =>
    r.run(
      { ...task, lease: randomUUID(), timeout: 3 },
      AbortSignal.timeout(45000),
      () => {},
    );
  const results = await Promise.allSettled([
    run({
      runtime: "rust",
      abi: RUST_ABI,
      kernel: "integer",
      program: ["v0", "sq"],
      inputs: [[-7], [12]],
    }),
    run({
      runtime: "python",
      source: "def run(item):\n    return item ** 2",
      inputs: [-7, 12],
    }),
    run({
      runtime: "rust",
      abi: RUST_ABI,
      kernel: "sum",
      program: [],
      inputs: [[], [-5, 7]],
    }),
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  const [native, py, empty] = results.map((r) => r.value);
  assert.deepEqual(
    native.rows.map((x) => x.value),
    [49, 144],
  );
  assert.deepEqual(
    py.rows.map((x) => x.value),
    [49, 144],
  );
  assert.deepEqual(
    empty.rows.map((x) => x.value),
    [0, 2],
  );
  assert.equal(native.metrics.point, profile.rust.point);
  assert.equal(py.metrics.point, profile.point);
  assert.notEqual(native.metrics.point, py.metrics.point);
  assert.equal(new Set([native, py, empty].map((x) => x.metrics.disk)).size, 3);
  assert.ok(results.every((x) => x.value.metrics.reclaimed));
  for (const {
    value: { metrics: m },
  } of results) {
    const phases = Object.values(m.startup);
    assert.equal(phases.length, 5);
    assert.ok(phases.every((n) => Number.isInteger(n) && n >= 0));
    assert.equal(m.startup.reserveMs + m.startup.diskMs, m.copyMs);
    assert.equal(
      phases.reduce((s, n) => s + n, 0),
      m.startMs,
    );
  }
  const inv = await new ResourceMonitor(r, new Set()).inspect();
  assert.equal(inv.orphanedLeases + inv.untrackedResources, 0);
  assert.ok(
    inv.rustReady && inv.templateReady && !inv.machines && !inv.writableDisks,
  );
  console.log("Two live templates, concurrent languages and cleanup passed.");
  const disposed = [];
  const scanner = new ResourceMonitor(r, new Set());
  r.budget = new MemoryBudget(
    { budgetMiB: 384, vmMiB: 192, revision: 0 },
    1024,
  );
  r.pool = new RustPool(r, {
    limit: 2,
    onDispose: (lease, data) => disposed.push(data),
  });
  await scanner.inspect();
  assert.equal(
    r.pool.blocked,
    null,
    "Preflight needs enough local memory and storage",
  );
  const config = {
    runtime: "rust",
    kernel: "integer",
    program: ["v0", "sq"],
    abi: RUST_ABI,
    reuseKey: "b".repeat(64),
  };
  const first = await run({ ...config, inputs: [[9]] });
  const second = await run({ ...config, inputs: [[-5]] });
  assert.ok(!first.metrics.poolHit && second.metrics.poolHit);
  assert.ok(first.metrics.startup);
  assert.equal(second.metrics.startup, undefined);
  assert.equal(first.metrics.vm, second.metrics.vm);
  assert.equal(first.metrics.disk, second.metrics.disk);
  assert.notEqual(first.rows[0].pid, second.rows[0].pid);
  assert.deepEqual([first.rows[0].value, second.rows[0].value], [81, 25]);
  const other = await run({
    ...config,
    inputs: [[3]],
    reuseKey: "c".repeat(64),
  });
  assert.notEqual(first.metrics.vm, other.metrics.vm);
  const live = await scanner.inspect();
  assert.equal(live.orphanedLeases + live.untrackedResources, 0);
  assert.equal(live.poolMachines, 2);
  assert.equal(live.poolDisks, 2);
  assert.equal(live.guestMiB, 384);
  assert.equal(r.budget.report().reservedMiB, 384);
  const replacement = await run({
    ...config,
    inputs: [[6]],
    reuseKey: "d".repeat(64),
  });
  assert.equal(replacement.rows[0].value, 36);
  assert.equal(r.budget.report().peak, 2);
  assert.equal((await scanner.inspect()).guestMiB, 384);
  r.pool.reconcile([], [], [], "memory");
  await r.pool.close();
  assert.equal(r.budget.report().reservedMiB, 0);
  assert.deepEqual(
    disposed.map((row) => row.reason),
    ["budget", "memory", "memory"],
  );
  const workspace = {
    editable: ["index.js"],
    tests: ["a.test.js", "b.test.js"],
    files: [
      { path: "package.json", content: "{}" },
      {
        path: "a.test.js",
        content:
          "require('node:test')('pinned input',t=>t.assert.equal(require('./index'),2))",
      },
      {
        path: "b.test.js",
        content:
          "require('node:test')('locked',t=>{t.assert.equal(process.getuid(),65534);t.assert.throws(()=>require('node:fs').accessSync('/work/index.js',2))})",
      },
    ],
  };
  const check = (content) =>
    run({
      runtime: "node",
      phase: "candidate",
      inputs: workspace.tests,
      node: {
        workspace,
        abi: NODE_ABI,
        variant: [{ path: "index.js", content }],
      },
    });
  const original = await check("module.exports=1");
  const fixed = await check("module.exports=2");
  assert.deepEqual(
    original.rows.map((x) => x.value.status),
    ["failed", "passed"],
  );
  assert.deepEqual(
    fixed.rows.map((x) => x.value.status),
    ["passed", "passed"],
  );
  assert.ok(original.metrics.reclaimed && fixed.metrics.reclaimed);
  assert.equal(original.metrics.point, fixed.metrics.point);
  assert.notEqual(original.metrics.point, profile.node.point);
  assert.equal(fixed.metrics.projectCache, "hit");
  for (const id of ["vm", "disk"])
    assert.notEqual(original.metrics[id], fixed.metrics[id]);
  assert.equal(r.budget.report().reservedMiB, 0);
  await r.projects.sweep("memory", new Set(), []);
  console.log(
    "Preloaded Node runtime, shared project and isolated changes passed.",
  );
  const end = await r.inventory();
  assert.ok(end.nodeReady && end.points === 3 && end.frozenDisks === 3);
  assert.equal(end.machines + end.writableDisks, 0);
  console.log(
    "Reused native VM, distinct child, isolation by function and pressure drain passed.",
  );
} finally {
  await r.close();
}
