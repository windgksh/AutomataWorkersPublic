import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BufferQueue } from "../app/main/buffer.mjs";

// Script just the Redis and PG replies. Real command and recovery behavior
// are covered by ops/check-services.mjs in disposable service instances.
function fixture(batches = []) {
  const calls = [];
  const store = {
    async delivery() {
      return { ids: [], singles: 0 };
    },
    async unmark() {
      calls.push("unmark");
    },
    async mark(ids) {
      calls.push(["mark", ...ids]);
    },
    async claimMany(ids, boot, rust, worker) {
      calls.push(["claim", ...ids]);
      return ids.map((id) => ({ id, boot, rust, worker }));
    },
  };
  const redis = {
    status: "ready",
    async xreadgroup(...args) {
      const count = args[args.indexOf("COUNT") + 1];
      calls.push(["read", count]);
      const rows = batches.shift();
      if (!rows) return null;
      assert.ok(rows.length <= count);
      return [["pending", rows]];
    },
    multi() {
      const commands = [];
      return {
        xack(k, g, ...ids) {
          commands.push(["ack", ...ids]);
          return this;
        },
        xdel(k, ...ids) {
          commands.push(["del", ...ids]);
          return this;
        },
        async exec() {
          calls.push(...commands);
          return commands.map((c) => [null, c.length - 1]);
        },
      };
    },
  };
  const queue = Object.assign(Object.create(BufferQueue.prototype), {
    key: "pending",
    group: "workers",
    ready: true,
    store,
    redis,
    lastSweep: Date.now(),
    length: batches.flat().length,
  });
  return { queue, store, redis, calls };
}
test("adaptive demand requires a recent PG backlog and a live delivery channel", async () => {
  const { queue, store } = fixture();
  assert.equal(queue.hasDemand(), false);
  store.delivery = async () => ({ ids: [], singles: 0, demand: true });
  await queue.publish();
  assert.equal(queue.hasDemand(), true);
  queue.ready = false;
  assert.equal(queue.hasDemand(), false);
  queue.ready = true;
  queue.demandUntil = performance.now() - 1;
  assert.equal(queue.hasDemand(), false);
  await queue.publish();
  assert.equal(queue.hasDemand(), true);
  store.delivery = async () => ({ ids: [], singles: 0, demand: false });
  await queue.publish();
  assert.equal(queue.hasDemand(), false);
});
const task = (seq, id) => [String(seq) + "-0", ["task", id]];

test("a committed partial batch reaches the worker before another claim can fail", async () => {
  const [boot, a, b, c] = Array.from({ length: 4 }, () => randomUUID());
  const { queue, store, calls } = fixture([
    [task(1, a), task(2, b)],
    [task(3, c)],
  ]);
  const conflict = Object.assign(new Error("second transaction rolled back"), {
    code: "40001",
  });
  store.claimMany = async (ids) => {
    calls.push(["claim", ...ids]);
    if (ids.includes(c)) throw conflict;
    // The second ID is already leased to a different worker.
    assert.deepEqual(ids, [a, b]);
    return [{ id: a }];
  };
  assert.deepEqual(await queue.take(2, boot), [{ id: a }]);
  assert.deepEqual(calls, [
    ["read", 2],
    ["claim", a, b],
    ["ack", "1-0", "2-0"],
    ["del", "1-0", "2-0"],
  ]);
  await assert.rejects(queue.take(1, boot), (e) => e === conflict);
  assert.deepEqual(calls.slice(-2), [
    ["read", 1],
    ["claim", c],
  ]);
  assert.equal(queue.status().stream, 1);
});

test("empty claims can skip stale stream entries without forwarding invalid IDs", async () => {
  const boot = randomUUID(),
    stale = randomUUID(),
    id = randomUUID();
  const { queue, store, calls } = fixture([
    [task(1, stale), task(2, "bad-id")],
    [task(3, id)],
  ]);
  const original = store.claimMany;
  store.claimMany = async (ids, ...rest) => {
    const claimed = await original(ids, ...rest);
    return claimed.filter((t) => t.id !== stale);
  };
  assert.deepEqual(await queue.take(2, boot, true, "worker-1"), [
    { id, boot, rust: true, worker: "worker-1" },
  ]);
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === "claim"),
    [
      ["claim", stale],
      ["claim", id],
    ],
  );
  assert.equal(queue.status().stream, 0);
});

test("a Redis acknowledgement failure preserves confirmed PG assignments", async () => {
  const boot = randomUUID(),
    id = randomUUID();
  const { queue, redis } = fixture([[task(1, id)]]);
  redis.multi = () => ({
    xack() {
      return this;
    },
    xdel() {
      return this;
    },
    async exec() {
      return [[Error("unavailable")], [null, 0]];
    },
  });
  assert.deepEqual(await queue.take(1, boot), [
    { id, boot, rust: false, worker: "worker-2" },
  ]);
  assert.deepEqual(queue.status(), { online: false, stream: null });
});

test("only successful stream writes are marked and concurrent fills share one publisher", async () => {
  const [a, b] = [randomUUID(), randomUUID()];
  const { queue, redis, store, calls } = fixture();
  store.delivery = async () => ({ ids: [a, b], singles: 0 });
  redis.pipeline = () => ({
    xadd(...args) {
      calls.push(["add", ...args.slice(-2)]);
    },
    async exec() {
      return [[null, "1-0"], [Error("not published")]];
    },
  });
  assert.deepEqual(await Promise.all([queue.fill(), queue.fill()]), [
    false,
    false,
  ]);
  assert.deepEqual(calls, [
    ["add", "task", a],
    ["add", "task", b],
    ["mark", a],
  ]);
  assert.equal(queue.ready, false);
  assert.equal(queue.filling, null);
});

test("a fresh Redis stream is reloaded from PG and abandoned records are only acknowledged", async () => {
  const { queue, redis, calls } = fixture();
  queue.ready = false;
  redis.xgroup = async () => {
    throw Error("BUSYGROUP existing group");
  };
  redis.xautoclaim = async () => ["0-0", ["15-0"]];
  redis.xlen = async () => 0;
  assert.ok(await queue.fill());
  assert.deepEqual(calls, ["unmark", ["ack", "15-0"], ["del", "15-0"]]);
  assert.deepEqual(queue.status(), { online: true, stream: 0 });
  redis.xreadgroup = async () => {
    throw Error("disconnected");
  };
  assert.deepEqual(await queue.take(1, randomUUID()), []);
  assert.equal(queue.ready, false);
  redis.status = "close";
  assert.equal(await queue.fill(), false);
});

test("a busy poll leaves work for a peer only for a bounded time", async () => {
  const ids = Array.from({ length: 6 }, () => randomUUID());
  const triples = [ids.slice(0, 3), ids.slice(3)].map((group) =>
    group.map((id) => task(ids.indexOf(id) + 1, id)),
  );
  const { queue, store, calls } = fixture(triples);
  const boot = randomUUID();
  const capacity = {
    nodeWorkers: ["worker-1", "worker-2"],
    nodeSlots: { "worker-1": 8, "worker-2": 8 },
    nodeBusy: { "worker-1": 0, "worker-2": 0 },
  };
  let pending = 6;
  store.capacity = () => capacity;
  store.delivery = async () => ({ ids: [], singles: pending });
  assert.equal((await queue.take(8, boot, false, "worker-1")).length, 3);
  pending = 3;
  capacity.nodeBusy["worker-1"] = 3;
  assert.deepEqual(await queue.take(5, boot, false, "worker-1"), []);
  assert.deepEqual(
    calls.filter((c) => c[0] === "read"),
    [["read", 3]],
  );
  queue.deferred.set("worker-1", performance.now() - 361);
  assert.equal((await queue.take(5, boot, false, "worker-1")).length, 3);
  assert.equal(queue.deferred.size, 0);
  assert.deepEqual(
    calls.filter((c) => c[0] === "read"),
    [
      ["read", 3],
      ["read", 5],
    ],
  );
});

test("a second poll from the first host leaves the last suite for its idle peer", async () => {
  for (const start of [1, 2]) {
    for (const first of ["worker-1", "worker-2"]) {
      const other = first === "worker-1" ? "worker-2" : "worker-1";
      const [a, b, boot] = Array.from({ length: 3 }, () => randomUUID());
      const { queue, store, calls } = fixture([[task(1, a)], [task(2, b)]]);
      const busy = { [first]: 0, [other]: 0 };
      store.capacity = () => ({
        nodeWorkers: [first, other],
        nodeSlots: { [first]: 8, [other]: 8 },
        nodeBusy: busy,
      });
      let pending = start;
      store.delivery = async () => ({ ids: [], singles: pending });
      assert.equal((await queue.take(8, boot, false, first))[0].id, a);
      busy[first] = 1;
      pending = 1;
      assert.deepEqual(await queue.take(7, boot, false, first), []);
      assert.equal((await queue.take(8, boot, false, other))[0].id, b);
      assert.deepEqual(
        calls.filter((c) => c[0] === "read"),
        [
          ["read", 1],
          ["read", 1],
        ],
      );
      assert.deepEqual(
        calls.filter((c) => c[0] === "claim"),
        [
          ["claim", a],
          ["claim", b],
        ],
      );
    }
  }
});

test("a lone remaining suite can still run if the idle worker stops polling", async () => {
  for (const offline of [true, false]) {
    const id = randomUUID(),
      boot = randomUUID();
    const { queue, store, calls } = fixture([[task(1, id)]]);
    const c = {
      nodeWorkers: ["worker-1", "worker-2"],
      nodeSlots: { "worker-1": 8, "worker-2": 2 },
      nodeBusy: { "worker-1": 1, "worker-2": 0 },
    };
    store.capacity = () => c;
    store.delivery = async () => ({ ids: [], singles: 1 });
    assert.deepEqual(await queue.take(7, boot, false, "worker-1"), []);
    assert.equal(calls.length, 0);
    if (offline) c.nodeWorkers.pop();
    else queue.deferred.set("worker-1", performance.now() - 361);
    assert.equal((await queue.take(7, boot, false, "worker-1"))[0].id, id);
    assert.equal(queue.deferred.size, 0);
  }
});
