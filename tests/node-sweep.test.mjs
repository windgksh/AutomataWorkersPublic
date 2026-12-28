import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { rounds, sweep } from "../bench/node-sweep.mjs";

function sandbox() {
  const initial = { vmMiB: 256, budgetMiB: 2048, revision: 1 };
  const targets = {
    "worker-1": { ...initial },
    "worker-2": { ...initial, revision: 7 },
  };
  const history = [],
    runs = [],
    writes = [];
  const services = {
    inspect: async () => ({ ready: true, targets: structuredClone(targets) }),
    change: async (id, value) => {
      assert.equal(value.revision, targets[id].revision);
      writes.push([id, value.budgetMiB]);
      targets[id] = { ...value, revision: value.revision + 1 };
      return { ...targets[id], maxVMs: value.budgetMiB / 256 };
    },
    record: (r) => history.push(structuredClone(r)),
    pause: async () => {},
    run: async (n) => {
      assert.ok(
        Object.values(targets).every(
          (t) => t.vmMiB === 256 && t.budgetMiB === 256 * n,
        ),
      );
      runs.push(n);
      return "test-" + runs.length;
    },
  };
  const restored = () =>
    assert.ok(
      Object.values(targets).every(
        (t) => t.vmMiB === 256 && t.budgetMiB === 2048,
      ),
    );
  return { services, targets, runs, writes, history, restored };
}
test("the dry run prints all six orders and makes no requests", () => {
  const data = JSON.parse(
    execFileSync(process.execPath, ["bench/node-sweep.mjs"], {
      encoding: "utf8",
      env: { ...process.env, AW_PORT: "0" },
    }),
  );
  assert.equal(data.submitted, false);
  assert.equal(data.taskVMs, 1152);
  assert.deepEqual(data.slotsPerHost, rounds);
  assert.equal(new Set(rounds.map((order) => order.join())).size, 6);
  for (const order of rounds) assert.deepEqual([...order].sort(), [4, 6, 8]);
});
test("a complete study restores both workers after the final small allocation", async () => {
  const { services, history, restored, runs } = sandbox();
  const ids = await sweep(services);
  assert.equal(ids.length, 18);
  assert.deepEqual(runs, rounds.flat());
  assert.ok(history.at(-1).restored);
  restored();
});
test("a busy fleet or a different initial budget cannot start a study", async () => {
  for (const ready of [true, false]) {
    const { services, targets, writes } = sandbox();
    if (ready) targets["worker-2"].budgetMiB = 1024;
    await assert.rejects(
      sweep({ ...services, inspect: async () => ({ targets, ready }) }),
      /idle/,
    );
    assert.deepEqual(writes, []);
  }
});
test("cancellation and workload errors restore both budgets", async () => {
  for (const cancel of [true, false]) {
    const { services, runs, restored } = sandbox();
    const run = async (n) => {
      if (n === 6 && !cancel) throw Error("failed trial");
      return services.run(n);
    };
    await assert.rejects(
      sweep({ ...services, run, stopping: () => runs.length === 2 }),
      cancel ? /Stopped/ : /failed trial/,
    );
    restored();
  }
});
test("a lost reply on the second host or during restoration is resolved by reading the revision", async () => {
  const { services, restored } = sandbox();
  const change = async (id, desired) => {
    const result = await services.change(id, desired);
    if (id === "worker-2" || desired.budgetMiB === 2048)
      throw Error("lost acknowledgement");
    return result;
  };
  await assert.rejects(sweep({ ...services, change }), /lost acknowledgement/);
  restored();
});
test("newer limits and rejected writes are never rolled back, even at the same budget", async () => {
  for (const conflict of [false, true]) {
    const { services, targets, writes } = sandbox();
    const change = async (id, desired) => {
      const value = await services.change(id, desired);
      if (id === "worker-2") {
        if (conflict)
          throw Object.assign(Error("second operator won"), { status: 409 });
        targets[id].revision++;
      }
      return value;
    };
    await assert.rejects(
      sweep({ ...services, change }),
      /Check the current budget on worker-2/,
    );
    assert.equal(targets["worker-1"].budgetMiB, 2048);
    assert.equal(targets["worker-2"].budgetMiB, 1536);
    assert.deepEqual(
      writes.filter(([id]) => id === "worker-2"),
      [["worker-2", 1536]],
    );
  }
});

test("policy-only changes at the same memory budget restore adaptive mode, including a lost reply", async () => {
  for (const fail of [false, true]) {
    const { services, targets, restored } = sandbox();
    for (const t of Object.values(targets)) t.adaptive = true;
    const seen = [];
    const job = sweep({
      ...services,
      initial: "auto",
      orders: [[4, "auto", 8]],
      run: async (n, owned) => {
        assert.deepEqual(owned, targets);
        for (const t of Object.values(targets)) {
          assert.equal(t.adaptive, n === "auto");
          assert.equal(t.budgetMiB, n === 4 ? 1024 : 2048);
        }
        seen.push(n);
        return "ok";
      },
      change: async (id, request) => {
        const applied = await services.change(id, request);
        if (
          fail &&
          id === "worker-2" &&
          request.budgetMiB === 2048 &&
          !request.adaptive
        )
          throw Error("Mode reply lost");
        return applied;
      },
    });
    if (fail) await assert.rejects(job, /Mode reply lost/);
    else await job;
    restored();
    for (const t of Object.values(targets)) assert.equal(t.adaptive, true);
    assert.deepEqual(seen, fail ? [4, "auto"] : [4, "auto", 8]);
  }
});

test("historical fixed-capacity measurements cannot silently run with adaptive admission", async () => {
  const { services, targets, writes } = sandbox();
  targets["worker-1"].adaptive = true;
  await assert.rejects(sweep(services), /fixed mode/);
  assert.deepEqual(writes, []);
  await assert.rejects(
    sweep({ ...services, initial: "auto" }),
    /adaptive mode/,
  );
  assert.deepEqual(writes, []);
});

test("the historical comparison explicitly bypasses learned starts, then restores each policy", async () => {
  const { services, targets } = sandbox();
  for (const [key, value] of Object.entries(targets)) {
    value.adaptive = true;
    value.learned = key === "worker-2";
  }
  const visited = [];
  await sweep({
    ...services,
    initial: "auto",
    orders: [["auto", 8, 4, "auto"]],
    run: async (n) => {
      for (const target of Object.values(targets)) {
        assert.equal(target.learned, false);
        assert.equal(target.adaptive, n === "auto");
      }
      visited.push(n);
      return "test";
    },
  });
  assert.deepEqual(visited, ["auto", 8, 4, "auto"]);
  assert.ok(targets["worker-2"].learned);
  assert.ok(!targets["worker-1"].learned);
});
