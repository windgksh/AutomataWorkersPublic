import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../app/main/store.mjs";

const failure = (code) => Object.assign(Error(code), { code });
function fixture({ commit, rollback } = {}) {
  const store = new Store();
  const log = [];
  let active = 0;
  store.pool.connect = async () => {
    assert.equal(active, 0, "Release a failed connection before retrying");
    active++;
    return {
      query: async (statement) => {
        log.push(statement);
        if (statement === "COMMIT" && commit) throw failure(commit);
        if (statement === "ROLLBACK" && rollback) throw failure(rollback);
      },
      release(discard) {
        active--;
        log.push(discard ? "discard" : "release");
      },
    };
  };
  return { store, log };
}
test("database aborts retry the transaction after a successful rollback", async () => {
  const { store, log } = fixture();
  let writes = 0;
  const saved = await store.transaction(async (c) => {
    await c.query("write");
    if (++writes === 1) throw failure("40P01");
    if (writes === 2) throw failure("40001");
    return 42;
  });
  assert.equal(saved, 42);
  assert.deepEqual(log, [
    "BEGIN",
    "write",
    "ROLLBACK",
    "release",
    "BEGIN",
    "write",
    "ROLLBACK",
    "release",
    "BEGIN",
    "write",
    "COMMIT",
    "release",
  ]);
  assert.deepEqual(store.conflicts, {
    deadlocks: 1,
    serializationFailures: 1,
    retries: 2,
    exhausted: 0,
  });
});
test("repeated conflicts stop at three attempts and report exhaustion", async () => {
  const { store, log } = fixture();
  await assert.rejects(
    store.transaction(async () => {
      throw failure("40P01");
    }),
    { code: "40P01" },
  );
  assert.equal(log.filter((x) => x === "ROLLBACK").length, 3);
  assert.equal(store.conflicts.retries, 2);
  assert.equal(store.conflicts.exhausted, 1);
});
test("a lost COMMIT response, validation error or failed rollback cannot replay work", async () => {
  const cases = [
    { opts: { commit: "ECONNRESET" }, code: "ECONNRESET", last: "release" },
    { opts: {}, code: "23505", last: "release" },
    { opts: { rollback: "08006" }, code: "40001", last: "discard" },
  ];
  for (const { opts, code, last } of cases) {
    const { store, log } = fixture(opts);
    let calls = 0;
    await assert.rejects(
      store.transaction(async () => {
        calls++;
        if (!opts.commit) throw failure(code);
      }),
      { code },
    );
    assert.equal(calls, 1);
    assert.equal(store.conflicts.retries, 0);
    assert.equal(log.at(-1), last);
  }
});
