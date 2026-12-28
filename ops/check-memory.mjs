// Runs in the single private pg_temp namespace created by check-leases.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { validate } from "../app/shared/spec.mjs";

export async function checkMemory(store) {
  const boot = randomUUID();
  const memory = {
    project: "store",
    version: "base.1",
    target: "pricing.py:run",
  };
  const source = "def run(item):\n    return item.get('n') or 1";
  const cases = [
    { input: { n: 0 }, expected: 0 },
    { input: {}, expected: 1 },
    { input: { n: 2 }, expected: 2 },
  ];
  const bad = "def run(item):\n    return item.get('n', 0)";
  const good = "def run(item):\n    return item.get('n', 1)";
  const query = { source, cases, memory };
  const run = async (add = {}, overrides = {}, delayed = null) => {
    const input = { kind: "verify", ...query, candidates: [bad], ...add };
    if (input.memory === undefined) delete input.memory;
    const spec = validate(input);
    const key = randomUUID();
    const { id } = await store.create(spec, key);
    assert.equal((await store.create(spec, key)).duplicate, true);
    for (let i = 0; i < 5; i++) {
      const detail = await store.detail(id);
      if (detail.ended) return detail;
      const next = detail.tasks.find((t) => t.state === "queued");
      const attempt = await store.claim(next.id, boot);
      assert.deepEqual(Object.keys(attempt).sort(), [
        "inputs",
        "job",
        "lease",
        "phase",
        "routeReason",
        "runtime",
        "source",
        "timeout",
      ]);
      assert.equal(attempt.runtime, "python");
      assert.equal(attempt.phase, next.phase);
      const outputs =
        overrides[next.phase] ??
        (next.phase === "baseline"
          ? [1, 1, 2]
          : attempt.source === bad
            ? [0, 0, 2]
            : [0, 1, 2]);
      const reply = {
        rows: outputs.map((value) => ({
          ok: true,
          value,
          log: "untrusted guest prompt",
        })),
        metrics: delayed
          ? { vm: randomUUID(), reclaimed: false, disposition: "deleting" }
          : { reclaimed: true },
      };
      delayed?.push(attempt.lease);
      await store.finish(attempt.lease, reply);
    }
    throw Error("Verification did not settle");
  };
  const search = async (overrides = {}) =>
    (await store.recall({ ...query, ...overrides })).matches;
  assert.deepEqual(await search(), []);
  const fail = await run();
  assert.equal(fail.memory.outcome, "no_match");
  assert.equal(JSON.stringify(fail.memory).includes("untrusted"), false);
  const connection = { ...memory, parent: fail.id, refs: [fail.id] };
  const hit = await store.recall({ ...query, memory: connection });
  assert.deepEqual(hit.focus, [2, 1]);
  assert.equal(hit.matches[0].parent, true);
  assert.equal(hit.matches[0].reusable, false);
  const fixed = await run({ memory: connection, candidates: [good] });
  assert.equal(fixed.memory.context.matches[0].id, fail.id);
  assert.equal(fixed.memory.winner, 1);
  assert.equal((await search())[0].id, fixed.id);
  assert.equal((await store.review(query, fixed.id)).source, good);
  await assert.rejects(store.review(query, fail.id), /No reusable/);
  for (const field of ["project", "version", "target"]) {
    const other = { ...memory, [field]: "other", parent: fixed.id };
    assert.deepEqual(await search({ memory: other }), []);
    await assert.rejects(
      store.review({ ...query, memory: other }, fixed.id),
      /Memory changed/,
    );
    await assert.rejects(run({ memory: other }), /Memory changed/);
  }
  const reversed = await search({ cases: cases.toReversed() });
  assert.equal(reversed[0].reusable, true);
  assert.deepEqual(reversed[0].failed, [3]);
  const changed = await search({ source: source + " " });
  assert.ok(
    changed.length > 0 && changed.every((m) => !m.reusable && !m.sameSource),
  );
  assert.deepEqual(
    await search({ cases: [cases[0], { ...cases[1], expected: 42 }] }),
    [],
  );
  assert.deepEqual(await search({ cases: [cases[2]] }), []);
  const partial = await search({ cases: [cases[1]] });
  assert.equal(partial.length, 1);
  assert.equal(partial[0].reusable, false);
  await store.setMemory(fail.id, false);
  await store.setMemory(fail.id, false);
  assert.equal((await store.detail(fail.id)).memory.enabled, false);
  assert.equal((await search()).length, 1);
  await assert.rejects(run({ memory: connection }), /Memory changed/);
  assert.equal(
    (await store.detail(fixed.id)).memory.context.matches[0].id,
    fail.id,
  );
  await store.setMemory(fail.id, true);
  assert.equal((await search()).length, 2);
  const unstable = await run({ candidates: [good] }, { replay: [0, 0, 2] });
  assert.equal(unstable.memory.outcome, "replay_mismatch");
  assert.equal((await search()).find((m) => m.id === fixed.id).reusable, false);
  await assert.rejects(store.review(query, fixed.id), /No reusable/);
  const recent = await run({ candidates: [good] });
  assert.equal((await search())[0].id, recent.id);
  assert.equal((await search())[0].reusable, true);
  assert.equal((await search()).length, 3);
  assert.equal((await search({ memory: connection }))[0].id, fail.id);
  // The exact-match index must still admit a directly chosen partial parent,
  // even if there are already three or more exact observations.
  const previousSource = await run({ source: source + "\n" });
  const direct = await search({
    memory: { ...memory, parent: previousSource.id },
  });
  assert.equal(direct[0].id, previousSource.id);
  assert.equal(direct[0].exact, false);
  assert.equal(direct[1].id, recent.id);
  assert.ok(direct.every((m) => m.overlap === cases.length));
  const prior = new Map();
  await store.recall(query, prior);
  assert.ok([...prior.values()].includes(fail.id));
  assert.ok([...prior.values()].includes(null));
  await store.pool.query(
    "UPDATE aw_memory SET remembered=now()-interval '31 days'",
  );
  assert.deepEqual(await search(), []);
  const stop = await store.create(
    validate({ kind: "verify", ...query, candidates: [good] }),
  );
  await store.cancel(stop.id);
  assert.equal((await store.detail(stop.id)).memory.saved, false);
  const normal = await run({ memory: undefined });
  assert.equal(normal.memory, undefined);
  assert.deepEqual(await search(), []);
  // The final receipt can arrive after job completion, in reverse order,
  // or only via the next boot's authoritative inventory sweep.
  const delayed = [];
  const pending = await run({ candidates: [good] }, {}, delayed);
  const owner = { worker: "worker-2", boot };
  const proof = { reason: "fresh", cleanupMs: 2, totalMs: 10 };
  assert.equal(pending.status, "succeeded");
  assert.equal(pending.memory.saved, false);
  assert.equal(delayed.length, 3);
  for (const lease of delayed.slice(1).reverse()) {
    assert.equal(await store.confirmCleanup(lease, proof, owner), 1);
    assert.equal((await store.detail(pending.id)).memory.saved, false);
  }
  assert.equal(
    await store.confirmCleanup(delayed[0], proof, {
      ...owner,
      boot: randomUUID(),
    }),
    0,
  );
  assert.deepEqual(await search(), []);
  assert.equal(await store.confirmCleanup(delayed[0], proof, owner), 1);
  const saved = (await store.detail(pending.id)).memory;
  assert.equal(saved.winner, 1);
  assert.deepEqual(saved.remembered, pending.ended);
  await store.setMemory(pending.id, false);
  assert.equal(await store.confirmCleanup(delayed[0], proof, owner), 0);
  assert.equal((await store.detail(pending.id)).memory.enabled, false);
  const swept = await run({}, {}, []);
  assert.equal(swept.memory.saved, false);
  await store.recover(boot);
  assert.equal((await store.detail(swept.id)).memory.saved, false);
  await store.recover(randomUUID());
  assert.equal((await store.detail(swept.id)).memory.outcome, "no_match");
  // Missing historical rows may be backfilled only in this private pg_temp schema.
  await store.pool.query("DELETE FROM aw_memory WHERE job=$1", [swept.id]);
  await store.init();
  assert.equal((await store.detail(swept.id)).memory.outcome, "no_match");
  assert.equal((await store.detail(pending.id)).memory.enabled, false);
  assert.deepEqual(
    (await search()).map((m) => m.id),
    [swept.id],
  );
  console.info(
    "Temporary PostgreSQL memory passed scope, verification, expiry, provenance and conflict checks.",
  );
}
