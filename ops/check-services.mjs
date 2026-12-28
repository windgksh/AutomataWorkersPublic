// The real controller, HTTP endpoints, PostgreSQL and Redis run on private
// sockets. A protocol fixture returns identity rows. No guest is started here.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { BufferQueue } from "../app/main/buffer.mjs";
import { Store } from "../app/main/store.mjs";
import { validate } from "../app/shared/spec.mjs";
import { frames, send } from "../app/shared/wire.mjs";

const dir = process.env.PGHOST;
assert.match(dir ?? "", /^\/tmp\/aw-concurrency\.[a-zA-Z0-9]+$/);
assert.equal(realpathSync(dir), dir);
assert.equal(statSync(dir).uid, process.getuid());
assert.equal(statSync(dir).mode & 0o077, 0);
const probe = new pg.Client();
await probe.connect();
try {
  const {
    rows: [scope],
  } = await probe.query(
    "SELECT current_setting('data_directory') AS root, current_setting('listen_addresses') AS tcp, to_regclass('aw_jobs') IS NULL AS empty",
  );
  assert.deepEqual(scope, { root: dir + "/data", tcp: "", empty: true });
  // The DB lives inside this test's disposable, socket-only cluster.
  await probe.query("CREATE DATABASE aw_partial_assignment");
} finally {
  await probe.end();
}
const bin = process.env.AW_PG_BIN;
const redisSocket = dir + "/redis.sock";
const boot = randomUUID();
const path = fileURLToPath(new URL("../app/main/server.mjs", import.meta.url));
let controller, redis, channel;
let calls = 0;
async function until(test, description, ms = 16000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await delay(80);
  }
  throw Error("Timed out: " + description);
}
async function terminate(proc, signal = "SIGTERM") {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const done = once(proc, "exit", { signal: AbortSignal.timeout(7000) });
  proc.kill(signal);
  await done;
}
async function startRedis() {
  redis = spawn(
    "redis-server",
    [
      "--port",
      "0",
      "--unixsocket",
      redisSocket,
      "--unixsocketperm",
      "700",
      "--save",
      "",
      "--appendonly",
      "no",
      "--dir",
      dir,
      "--databases",
      "1",
    ],
    { stdio: "ignore" },
  );
  await until(() => existsSync(redisSocket), "isolated Redis socket");
}
function pgControl(op) {
  const cmd = [op, "-D", dir + "/data", "-w"];
  if (op === "start")
    cmd.push(
      "-l",
      dir + "/log",
      "-o",
      "-k " +
        dir +
        " -h '' -p 5432 -c deadlock_timeout=100ms -c shared_buffers=16MB",
    );
  else cmd.push("-m", "fast");
  execFileSync(bin + "/pg_ctl", cmd, { stdio: "pipe", timeout: 15000 });
}
async function startController() {
  controller = spawn(process.execPath, [path], {
    env: {
      ...process.env,
      RUNTIME_DIRECTORY: dir,
      AW_LOCAL_QUEUE: "0",
      AW_REDIS: redisSocket,
      AW_MODEL_SOCKET: dir + "/unused-model.sock",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false;
  controller.stdout.on("data", (s) => {
    if (s.toString().includes("Main ready")) ready = true;
  });
  controller.stderr.resume();
  await until(() => {
    assert.equal(controller.exitCode, null, "Controller exited early");
    return ready;
  }, "test controller startup");
}
function api(route = "status", body, key) {
  return new Promise((resolve, reject) => {
    const headers = { Host: "localhost", "Content-Type": "application/json" };
    if (key) headers["Idempotency-Key"] = key;
    const req = http.request(
      {
        socketPath: dir + "/http.sock",
        agent: false,
        method: body ? "POST" : "GET",
        path: "/v1/" + route,
        headers,
        signal: AbortSignal.timeout(6500),
      },
      (res) => {
        let text = "";
        res.on("data", (b) => (text += b));
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve({
              status: res.statusCode,
              retryAfter: res.headers["retry-after"],
              data: JSON.parse(text),
            });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
async function connectWorker() {
  channel = net.connect(dir + "/queue.sock");
  channel.on("error", () => {});
  const lines = frames(channel);
  const exchange = async (body) => {
    send(channel, body);
    const answer = await lines.next();
    assert.ok(!answer.done, "worker connection closed");
    return answer.value;
  };
  const hello = await exchange({
    op: "hello",
    boot,
    slots: 4,
    profile: { point: "protocol-fixture", python: "identity", memoryMiB: 128 },
  });
  assert.ok(hello.ok);
  return async (leases = [], events = [], healthy = true) =>
    exchange({
      op: "poll",
      leases,
      events,
      inventory: {
        checkedAt: new Date().toISOString(),
        templateReady: true,
        rustReady: false,
        orphanedLeases: healthy ? 0 : 1,
        untrackedResources: 0,
        points: 1,
      },
      headroom: 4,
    });
}
function job(name, start) {
  return {
    name,
    items: Array.from({ length: 12 }, (_, i) => start + i),
    runtime: "python",
    source: "def run(item):\n    return item",
    parallel: "auto",
    blockSize: 1,
    reduce: "sum",
  };
}
function finish(task) {
  calls++;
  return {
    event: "done",
    lease: task.lease,
    reply: {
      rows: task.inputs.map((value) => ({ ok: true, value })),
      metrics: { reclaimed: true },
    },
  };
}
const online = async () => {
  const status = await api();
  return status.status === 200 && status.data.redis.online;
};
const firstKey = randomUUID(),
  secondKey = randomUUID(),
  thirdKey = randomUUID();
const a = job("First batch", 1),
  b = job("Submitted while Redis is offline", 101),
  c = job("Submitted after PostgreSQL recovers", 201);

// Start a stream with one obsolete ID and two fresh blocks. A worker
// requesting two slots gets one valid grant in its first Redis read.
async function partialAssignment() {
  const savedDb = process.env.PGDATABASE;
  const savedSocket = process.env.AW_REDIS;
  process.env.PGDATABASE = "aw_partial_assignment";
  process.env.AW_REDIS = redisSocket;
  const store = new Store();
  let queue;
  try {
    await store.init();
    queue = new BufferQueue(store, "check:partial-assignment");
    await until(() => queue.status().online && !queue.filling, "test stream");
    await queue.redis.xadd(queue.key, "*", "task", randomUUID());
    const { id } = await store.create(validate({ ...a, items: [17, 19] }));
    // Roll back only the second block. Exercise the real transaction
    // retry budget with a controlled PostgreSQL serialization failure.
    await store.pool.query(`
      CREATE FUNCTION reject_second() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.ordinal = 1 AND NEW.state = 'leased' THEN
          RAISE EXCEPTION 'test second assignment' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_second BEFORE UPDATE OF state ON aw_tasks
      FOR EACH ROW EXECUTE FUNCTION reject_second();
    `);
    const firstGrant = await queue.take(2, boot);
    assert.deepEqual(
      firstGrant.map((t) => t.inputs),
      [[17]],
    );
    await assert.rejects(queue.take(1, boot), (e) => e.code === "40001");
    assert.equal(store.conflicts.exhausted, 1);
    assert.equal(store.conflicts.serializationFailures, 3);
    const during = await store.detail(id);
    assert.deepEqual(
      during.tasks.map((t) => [t.state, t.attempts]),
      [
        ["leased", 1],
        ["queued", 0],
      ],
    );
    assert.equal(await queue.redis.xlen(queue.key), 1);
    await store.pool.query("DROP TRIGGER reject_second ON aw_tasks");
    await store.finish(firstGrant[0].lease, {
      rows: [{ ok: true, value: 17 }],
      metrics: { reclaimed: true },
    });
    queue.close();
    // The original stream holds the interrupted delivery in its pending
    // list. Reconnecting must recover the queued block from PostgreSQL.
    queue = new BufferQueue(store, "check:partial-assignment");
    await until(
      () => queue.status().online && !queue.filling,
      "test stream reconnect",
    );
    const secondGrant = await queue.take(2, boot);
    assert.deepEqual(
      secondGrant.map((t) => t.inputs),
      [[19]],
    );
    await store.finish(secondGrant[0].lease, {
      rows: [{ ok: true, value: 19 }],
      metrics: { reclaimed: true },
    });
    const done = await store.detail(id);
    assert.equal(done.status, "succeeded");
    assert.deepEqual(
      done.tasks.map((t) => t.attempts),
      [1, 1],
    );
    assert.ok(done.attempts.every((attempt) => attempt.reclaimed));
    console.info(
      "Partial assignment passed. Three controlled rollbacks, two ordered results, one committed attempt each.",
    );
  } finally {
    queue?.close();
    await store.pool.end();
    if (savedDb === undefined) delete process.env.PGDATABASE;
    else process.env.PGDATABASE = savedDb;
    if (savedSocket === undefined) delete process.env.AW_REDIS;
    else process.env.AW_REDIS = savedSocket;
  }
}
try {
  await startRedis();
  await partialAssignment();
  await startController();
  await until(online, "controller connected to Redis");
  let poll = await connectWorker();
  await poll();
  const one = await api("jobs", a, firstKey);
  assert.equal(one.status, 202);
  await until(
    async () => (await api()).data.redis.stream > 0,
    "queued blocks before Redis loss",
  );
  await terminate(redis);
  await until(async () => !(await online()), "detect queue loss");
  const two = await api("jobs", b, secondKey);
  assert.equal(two.status, 202);
  assert.equal((await poll()).tasks.length, 0);
  assert.equal((await api()).data.stats.waiting, 24);
  await startRedis();
  await until(online, "Redis reconnected without persisted messages");
  assert.equal(
    (await poll([], [], false)).tasks.length,
    0,
    "quarantined worker must not receive grants",
  );
  const active = await until(async () => {
    const r = await poll();
    return r.tasks.length === 4 && r.tasks;
  }, "republished queue");
  console.info(
    "Redis restarted empty. 24 blocks recovered from PostgreSQL. Quarantine respected.",
  );
  await terminate(controller, "SIGKILL");
  channel.destroy();
  await startController();
  await until(online, "controller restart");
  poll = await connectWorker();
  const leases = active.map((t) => t.lease);
  const held = await poll(leases);
  assert.deepEqual(held.cancel, []);
  assert.equal(held.tasks.length, 0);
  const existing = await api("jobs", a, firstKey);
  assert.equal(existing.status, 200);
  assert.equal(existing.data.id, one.data.id);
  const done = active.map(finish);
  const next = await poll([], done);
  const resent = await poll(
    next.tasks.map((t) => t.lease),
    done,
  );
  assert.deepEqual(resent.cancel, []);
  let pending = [...next.tasks, ...resent.tasks];
  assert.ok(pending.length <= 4);
  console.info(
    "Controller killed and restarted. Four active leases retained, duplicate delivery deduplicated.",
  );
  pgControl("stop");
  for (const response of [
    await api(),
    await api("jobs", c, thirdKey),
    await api("receipt", c, thirdKey),
  ]) {
    assert.equal(response.status, 503);
    assert.equal(response.retryAfter, "1");
  }
  pgControl("start");
  await until(online, "PostgreSQL recovery");
  assert.equal((await api("receipt", c, thirdKey)).status, 404);
  const three = await api("jobs", c, thirdKey);
  assert.equal(three.status, 202);
  const replay = await api("jobs", c, thirdKey);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, three.data.id);
  console.info(
    "PostgreSQL offline. Read and write returned 503. Same-key retry created one job after recovery.",
  );
  await until(async () => {
    const reply = await poll([], pending.map(finish));
    assert.deepEqual(reply.cancel, []);
    pending = reply.tasks;
    const h = (await api()).data;
    assert.equal(h.schedule.active, h.stats.active);
    return h.stats.active + h.stats.waiting === 0;
  }, "all post-restart results");
  for (const [ticket, spec] of [
    [one, a],
    [two, b],
    [three, c],
  ]) {
    const detail = (await api("jobs/" + ticket.data.id)).data;
    assert.equal(detail.status, "succeeded");
    assert.equal(
      detail.summary.value,
      spec.items.reduce((x, y) => x + y, 0),
    );
    assert.deepEqual(
      detail.tasks.map((t) => t.rows[0].value),
      spec.items,
    );
    assert.ok(detail.tasks.every((t) => t.attempts === 1));
    assert.equal(
      detail.events.filter((e) => e.event === "job_succeeded").length,
      1,
    );
  }
  assert.equal(calls, 36);
  const final = (await api()).data;
  assert.equal(final.stats.unresolved, 0);
  assert.equal(final.stats.reclaimed, 36);
  assert.equal(final.stats.jobs, 3);
  assert.equal(final.postgres.conflicts.deadlocks, 0);
  console.info(
    "Service recovery passed. 36/36 protocol rows, one settlement each, no reruns.",
  );

  // Hold admission open with no worker. A full queue must still recognize
  // prior requests. A busy response must leave its key available for retry.
  channel.destroy();
  await until(
    async () => (await api()).data.worker.readySlots === 0,
    "worker offline",
  );
  const batch = Array.from({ length: 96 }, (_, i) => ({
    spec: { ...a, name: "Backlog " + i, items: [1000 + i] },
    key: randomUUID(),
  }));
  const submit = ({ spec, key }) => api("jobs", spec, key);
  const all = await Promise.all(batch.map(submit));
  const admitted = batch.filter((_, i) => all[i].status === 202);
  const busy = batch.filter((_, i) => all[i].status === 429);
  assert.equal(admitted.length, 64);
  assert.equal(busy.length, 32);
  assert.ok(
    all.filter((r) => r.status === 429).every((r) => r.retryAfter === "1"),
  );
  const before = (await api()).data;
  assert.equal(before.stats.active, 0);
  assert.equal(before.stats.waiting, 64);
  assert.equal(before.schedule.order.length, 0);
  const again = await submit(admitted[0]);
  assert.equal(again.status, 200);
  assert.equal(again.data.id, all[batch.indexOf(admitted[0])].data.id);
  const accepted = admitted[0];
  for (const data of [undefined, accepted.spec]) {
    const r = await api("receipt", data, accepted.key);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, again.data);
  }
  assert.equal((await api("receipt", busy[0].spec, accepted.key)).status, 409);
  assert.equal((await api("receipt", busy[0].spec, busy[0].key)).status, 404);
  assert.equal((await api("receipt", accepted.spec)).status, 400);
  const current = (await api()).data;
  assert.deepEqual(current.stats, before.stats);
  console.info(
    "Receipts remained read-only at capacity. Matching, missing, conflicting and absent keys verified.",
  );
  assert.equal((await api("jobs", busy[0].spec, admitted[0].key)).status, 409);
  assert.equal(
    (await api("jobs/" + again.data.id + "/cancel", {})).status,
    200,
  );
  assert.equal((await submit(busy[0])).status, 202);
  assert.equal((await submit(busy[0])).status, 200);
  const demand = [...admitted.slice(1), busy[0]]
    .map((x) => x.spec.items[0])
    .sort();
  const delivered = [];
  poll = await connectWorker();
  pending = [];
  await until(
    async () => {
      const reply = await poll([], pending.map(finish));
      assert.deepEqual(reply.cancel, []);
      pending = reply.tasks;
      delivered.push(...pending.flatMap((t) => t.inputs));
      const state = (await api("overview?compact=1")).data.health;
      assert.equal(state.schedule.active, state.stats.active);
      assert.ok(state.stats.active <= 4);
      return state.stats.active + state.stats.waiting === 0;
    },
    "drain offline submissions after reconnect",
    30000,
  );
  assert.deepEqual(delivered.sort(), demand);
  assert.equal(calls, 100);
  const drained = (await api()).data;
  assert.equal(drained.stats.jobs, 68);
  assert.equal(drained.stats.reclaimed, 100);
  assert.equal(drained.stats.unresolved, 0);
  assert.equal(drained.postgres.conflicts.deadlocks, 0);
  assert.equal((await api("jobs/" + again.data.id)).data.status, "cancelled");
  console.info(
    "No workers online. 64 accepted, 32 busy with Retry-After. Duplicate, cancel and refill verified. 64/64 drained on reconnect.",
  );
  const page1 = (await api("history?q=BACKLOG")).data;
  assert.equal(page1.jobs.length, 50);
  assert.equal(page1.next, page1.jobs.at(-1).id);
  const page2 = (await api("history?q=backlog&before=" + page1.next)).data;
  assert.equal(page2.jobs.length, 15);
  assert.equal(page2.next, null);
  const records = [...page1.jobs, ...page2.jobs];
  assert.equal(new Set(records.map((j) => j.id)).size, 65);
  assert.ok(
    records.every(
      (j) => j.name.startsWith("Backlog ") && !Object.hasOwn(j, "spec"),
    ),
  );
  const lookup = await api("history?q=" + again.data.id);
  assert.equal(lookup.data.jobs[0].status, "cancelled");
  for (const suffix of ["before=invalid", "q=%00", "q=" + "x".repeat(161)])
    assert.equal((await api("history?" + suffix)).status, 400);
  for (const q of ["%25", "_", "%27", "no-results"])
    assert.deepEqual((await api("history?q=" + q)).data, {
      jobs: [],
      next: null,
    });
  console.info(
    "History found 65 matching jobs on two pages. Literal search, ID lookup and cursor validation passed.",
  );
} finally {
  channel?.destroy();
  await terminate(controller);
  await terminate(redis);
}
