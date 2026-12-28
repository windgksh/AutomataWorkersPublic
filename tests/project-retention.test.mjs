import test from "node:test";
import assert from "node:assert/strict";
import { ProjectPoints } from "../app/worker/node-projects.mjs";
import { NODE_ABI } from "../app/shared/node-project.mjs";

function example(capacity = 8, editable = ["index.js"]) {
  let clock = 0,
    builds = 0;
  const freed = [];
  const runtime = {
    memory: 256,
    labels: { awapp: "test" },
    budget: { capacity },
    clean: async (labels) => freed.push(labels.awslot),
  };
  const pool = new ProjectPoints(runtime, {
    capture: async () => ({ id: "p" + ++builds }),
    now: () => clock,
  });
  const tree = {
    abi: NODE_ABI,
    workspace: { files: [], tests: [], editable },
  };
  const get = (n, phase = "baseline", scope = "one", replayWindowMs) => {
    clock += 1;
    return pool.acquire(
      {
        ...tree,
        replayWindowMs,
        workspace: { ...tree.workspace, commit: String(n) },
      },
      { scope, job: "job-" + n, phase },
    );
  };
  const sweep = (pressure = false) => pool.sweep(pressure, new Set(), []);
  return { pool, get, sweep, freed, set: (t) => (clock = t) };
}
test("identical inputs retain a reproducible content key and use separate owner caches", async () => {
  const { get, pool, freed, sweep } = example();
  const a = await get(1, "baseline", "one");
  const b = await get(1, "baseline", "two");
  const c = await get(1, "candidate", "one");
  assert.equal(a.key, b.key);
  assert.notEqual(a.point.id, b.point.id);
  assert.equal(a.point.id, c.point.id);
  assert.equal(c.cache, "hit");
  for (const p of [a, b, c]) p.release();
  assert.equal(pool.report().length, 2);
  assert.equal(await sweep("memory"), true);
  assert.equal(new Set(freed).size, 2);
});
test("short replay retention respects worker capacity and contracts to the two-entry cache", async () => {
  for (const [capacity, expected] of [
    [3, 3],
    [8, 8],
    [32, 8],
  ]) {
    const { get, pool, set, sweep } = example(capacity);
    for (let n = 0; n < 10; n++) (await get(n)).release();
    assert.ok(await sweep());
    assert.equal(pool.report().length, expected);
    const replay = await get(7, "replay");
    assert.equal(replay.cache, "hit");
    replay.release();
    assert.equal(
      pool.report().find((p) => p.point === replay.point.id).replayWindowMs,
      0,
    );
    set(15020);
    assert.ok(await sweep());
    assert.equal(pool.report().length, 2);
    set(91000);
    assert.ok(await sweep());
    assert.equal(pool.report().length, 0);
  }
});
test("replay hints cannot delay pressure eviction or release a Point in use", async () => {
  const { get, pool, sweep } = example();
  const replay = await get(1, "replay");
  for (let n = 2; n <= 8; n++) (await get(n)).release();
  await sweep("storage");
  assert.equal(pool.report().length, 1);
  assert.equal(pool.report()[0].point, replay.point.id);
  replay.release();
  await sweep("storage");
  assert.equal(pool.report().length, 0);
});
test("ordinary suites never expand their idle cache", async () => {
  const { get, pool, sweep } = example(8, []);
  for (let n = 1; n <= 6; n++) (await get(n, "baseline")).release();
  await sweep();
  assert.equal(pool.report().length, 2);
});

test("an explicit zero disables extra retention without clearing the normal cache", async () => {
  const { get, pool, sweep, set } = example();
  for (let n = 1; n <= 6; n++) (await get(n, "candidate", "one", 0)).release();
  await sweep();
  assert.equal(pool.report().length, 2);
  assert.ok(pool.report().every((p) => p.replayWindowMs === 0));
  const kept = await get(6, "replay", "one", 0);
  assert.equal(kept.cache, "hit");
  kept.release();
  set(91000);
  await sweep();
  assert.equal(pool.report().length, 0);
});
