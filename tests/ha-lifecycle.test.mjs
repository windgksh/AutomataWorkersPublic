import assert from "node:assert/strict";
import test from "node:test";
import { Member } from "../app/ha/member.mjs";
import { grantMs, monotonic, useMs } from "../app/ha/lease.mjs";
import { cluster } from "./ha-cluster.mjs";

// Drive the same supervisor used in the lab, with deterministic voter clocks.
// DB and service calls record the exact ordering around a change of authority.
function participant(c, id, initial = null) {
  const election = c.candidate(id),
    log = [];
  let running = false;
  const database = {
    online: false,
    positionValue: initial,
    hasData: () => !!initial,
    start() {
      this.online = true;
      log.push("db-start");
    },
    stop() {
      this.online = false;
      log.push("db-stop");
    },
    position() {
      return this.online ? this.positionValue : null;
    },
    promote(lease) {
      log.push("db-promote");
      return (this.positionValue = {
        term: lease.term,
        owner: id,
        lsn: "100",
        recovery: false,
      });
    },
    follow() {
      this.online = true;
      log.push("db-copy");
      return (this.positionValue = this.copy);
    },
    peer() {
      return this.standby;
    },
    synchronous(enabled) {
      // Read the actual persisted voter fence at the moment PG is switched.
      const fences = c.pool.slice(1).map((v) => v.inspect().fence);
      log.push([
        enabled ? "sync-on" : "sync-off",
        fences.map((f) => f.barrier),
      ]);
    },
  };
  const service = {
    start(e) {
      assert.ok(e.valid() && e.stamp && !running);
      assert.equal(e.stamp.term, database.position().term);
      log.push("app-start");
      running = true;
    },
    stop() {
      if (running) log.push("app-stop");
      running = false;
    },
    ready: () => running,
    running: () => running,
  };
  const member = new Member({
    id,
    call: election.call,
    database,
    service,
    event: (v) => log.push(v),
  });
  member.election = election;
  return { member, database, service, log };
}
const original = { term: 0, owner: 1, lsn: "0", recovery: false };
const replica = { term: 1, owner: 1, lsn: "150", recovery: true };
const aligned = { sync: "sync", inserted: "150", replay: "150" };

test("a new writer serves only after promotion and sealing, with copying allowed for a certified peer", async () => {
  const c = cluster(),
    a = participant(c, 1, original),
    b = participant(c, 2);
  b.member.watch();
  await b.member.tick();
  assert.equal(b.member.status().admitting, false);
  assert.deepEqual(b.log, []);
  await a.member.tick();
  assert.deepEqual(a.log, [
    "db-start",
    "elected",
    "db-promote",
    "primary",
    "app-start",
  ]);
  assert.equal(a.member.status().admitting, true);
  assert.equal(a.member.status().sync, false);
  b.database.copy = replica;
  await b.member.tick();
  await b.member.tick();
  assert.deepEqual(b.log, ["copy", "db-copy", "replica"]);
  assert.equal(b.member.status().admitting, false);
  // The first streaming position becomes a fixed boundary. New inserts
  // must not move the goalpost before the peer can reach it.
  a.database.standby = { ...aligned, replay: "149" };
  await a.member.tick();
  assert.deepEqual(a.log.at(-1), ["sync-on", [null, null, null]]);
  await a.member.tick();
  assert.equal(a.member.status().sync, false);
  a.database.standby = { ...aligned, inserted: "165" };
  await a.member.tick();
  assert.equal(a.member.status().barrier, "150");
  assert.equal(a.member.status().sync, true);
  c.advance(useMs);
  assert.equal(a.member.status().admitting, false);
  a.member.watch();
  await assert.rejects(a.member.tick(), /Lease no longer valid/);
  assert.deepEqual(a.log.slice(-3), ["app-stop", "fenced", "db-stop"]);
  await b.member.tick();
  assert.equal(b.member.status().primary, false);
  c.advance(grantMs - useMs);
  await b.member.tick();
  assert.equal(b.member.status().term, 2);
  assert.equal(b.member.status().admitting, true);
  assert.equal(a.member.status().admitting, false);
});

test("an unconfirmed promotion or a source change while copying never opens a writer", async () => {
  for (const fault of [{ recovery: true }, { owner: 2 }, { term: 2 }]) {
    const c = cluster(),
      a = participant(c, 1, original);
    a.database.promote = () => ({ ...replica, recovery: false, ...fault });
    await assert.rejects(a.member.tick(), /Unconfirmed generation/);
    assert.equal(a.member.status().admitting, false);
    assert.equal(a.member.election.lease, null);
    assert.equal(a.log.includes("app-start"), false);
  }
  const c = cluster(),
    a = participant(c, 1, original),
    b = participant(c, 2);
  await a.member.tick();
  b.database.copy = { ...replica, term: 2 };
  await assert.rejects(b.member.tick(), /Source changed/);
  assert.equal(b.member.status().phase, "waiting");
  assert.equal(b.member.status().primary, false);
  assert.equal(b.log.includes("app-start"), false);
});

test("quorum must forbid a stale promotion before PG can switch to local-only writes", async () => {
  for (const majority of [true, false]) {
    const c = cluster(),
      a = participant(c, 1, original);
    await a.member.tick();
    a.database.standby = aligned;
    await a.member.tick();
    await a.member.tick();
    assert.equal(a.member.status().sync, true);
    a.database.standby = null;
    await a.member.tick();
    assert.equal(a.member.status().sync, true);
    a.member.missing = monotonic() - 1800;
    if (!majority) {
      c.stopped.add(2);
      c.stopped.add(3);
      await assert.rejects(a.member.tick(), /Cannot seal/);
      assert.equal(
        a.log.some((row) => row[0] === "sync-off"),
        false,
      );
      assert.equal(a.member.status().admitting, false);
      continue;
    }
    await a.member.tick();
    assert.deepEqual(a.log.slice(-2), [
      ["sync-off", [null, null, null]],
      "single",
    ]);
    assert.equal(a.member.status().admitting, true);
    assert.equal(a.member.status().sync, false);
    c.advance(grantMs);
    assert.equal(await c.candidate(2).acquire(replica), false);
  }
});

test("a missed IPC extension stops the child until the next valid DB check", async () => {
  const c = cluster(),
    a = participant(c, 1, original);
  await a.member.tick();
  a.service.extend = () => {
    throw Error("Closed IPC");
  };
  c.advance(1350);
  a.member.watch();
  await new Promise(setImmediate);
  assert.equal(a.member.status().primary, true);
  assert.equal(a.member.status().admitting, false);
  assert.equal(a.log.at(-1), "app-stop");
  const old = a.member.election.stamp;
  a.member.lastBroadcast = monotonic() - 3300;
  await a.member.tick();
  assert.equal(a.member.election.stamp, old);
  assert.equal(a.member.status().admitting, true);
  assert.equal(a.log.at(-1), "app-start");
  a.database.positionValue = { ...replica, term: 2 };
  await assert.rejects(a.member.tick(), /Database changed generation/);
  assert.equal(a.member.status().admitting, false);
  assert.deepEqual(a.log.slice(-3), ["app-stop", "fenced", "db-stop"]);
});
