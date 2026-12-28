import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  Voter,
  eligible,
  grantMs,
  initial,
  quorum,
  useMs,
} from "../app/ha/lease.mjs";
import { cluster } from "./ha-cluster.mjs";
import { journal } from "../app/ha/voter.mjs";

const fresh = { term: 0, owner: 1, lsn: "0", recovery: false };
const db = (lease, recovery, lsn = "206") => ({
  term: lease.term,
  owner: lease.node,
  lsn,
  recovery,
});
const seal = (lease, revision, barrier = null) => ({
  term: lease.term,
  owner: lease.node,
  revision,
  barrier,
});
test("bootstrap has exactly one candidate and a third voter cannot become main", async () => {
  const c = cluster();
  assert.throws(() => c.candidate(3));
  assert.equal(
    await c.candidate(2).acquire({ ...fresh, recovery: true }),
    false,
  );
  assert.equal(await c.candidate(1).acquire(fresh), true);
  assert.equal(await c.candidate(1).acquire(fresh), false);
  assert.equal(
    quorum(
      1,
      [
        [1, { id: 1 }],
        [1, { id: 1 }],
        [2, { id: 1 }],
      ],
      () => true,
    ),
    false,
  );
  assert.equal(
    quorum(
      1,
      [
        [2, { id: 2 }],
        [3, { id: 3 }],
      ],
      () => true,
    ),
    false,
  );
});

test("old owner stops before another voter can switch. One vote cannot take over", async () => {
  const c = cluster();
  const a = c.candidate(1),
    b = c.candidate(2);
  assert.ok(await a.acquire(fresh));
  const t = a.lease;
  assert.ok(await a.seal(seal(t, 0)));
  assert.ok(await a.seal(seal(t, 1, "205")));
  c.stopped.add(1);
  c.advance(useMs);
  assert.ok(!a.valid());
  assert.ok(!(await b.acquire(db(t, true))));
  c.advance(grantMs - useMs);
  c.stopped.add(3);
  assert.ok(!(await b.acquire(db(t, true))));
  c.stopped.delete(3);
  assert.ok(!(await b.acquire(db(t, true, "204"))));
  assert.ok(await b.acquire(db(t, true, "205")));
  assert.ok(b.lease.term > t.term && !a.valid());
  assert.ok(await b.seal(seal(b.lease, 0)));
  c.stopped.delete(1);
  c.stopped.add(2);
  c.advance(grantMs);
  assert.ok(!(await c.candidate(1).acquire(db(t, false))));
  assert.ok(!(await c.candidate(1).acquire(db(b.lease, true))));
});

test("a restarted voter waits out the entire old lease even if two voters restart", async () => {
  const c = cluster(),
    a = c.candidate(1);
  assert.ok(await a.acquire(fresh));
  const t = a.lease;
  await a.seal(seal(t, 1, "10"));
  c.reboot(2);
  c.reboot(3);
  c.advance(grantMs - 1);
  assert.ok(!(await c.candidate(2).acquire(db(t, true))));
  c.advance(1);
  assert.ok(await c.candidate(2).acquire(db(t, true)));
  assert.ok(!a.valid());
});

test("an old sync announcement cannot undo a newer single-writer fence", async () => {
  const c = cluster(),
    a = c.candidate(1);
  assert.ok(await a.acquire(fresh));
  const t = a.lease;
  assert.ok(await a.seal(seal(t, 1, "10")));
  assert.ok(await a.seal(seal(t, 2)));
  assert.ok(!(await a.seal(seal(t, 1, "10"))));
  assert.ok(!(await a.seal(seal(t, 2, "10"))));
  c.advance(grantMs + 1);
  assert.ok(!(await c.candidate(2).acquire(db(t, true))));
  assert.ok(await c.candidate(1).acquire(db(t, false)));
});

test("ignore late election replies and never revive an expired grant with a delayed renewal", async () => {
  const c = cluster(),
    a = c.candidate(1);
  const send = a.call;
  a.call = (id, req) => {
    const reply = send(id, req);
    if (id === 3 && req.op === "vote") c.advance(useMs + 1);
    return reply;
  };
  assert.ok(!(await a.acquire(fresh)));
  assert.ok(!a.valid());
  c.advance(grantMs);
  const b = c.candidate(1);
  assert.ok(await b.acquire(fresh));
  const call = b.call;
  b.call = (id, req) => {
    const result = call(id, req);
    if (id === 3) c.advance(1500);
    return result;
  };
  c.advance(useMs - 1200);
  assert.ok(!(await b.renew(fresh)));
  assert.ok(!b.valid());
});

test("a peer cannot renew another node's lease or open a second one under a higher term", async () => {
  const c = cluster(),
    leader = c.candidate(1);
  await leader.acquire(fresh);
  const request = { op: "vote", db: fresh, lease: leader.lease };
  assert.ok(!c.pool[3].handle(2, request).granted);
  request.lease = { term: 3, node: 1, boot: randomUUID() };
  assert.ok(!c.pool[3].handle(1, request).granted);
  assert.throws(() => c.pool[3].handle(3, request));
});

test("a newer proof can repair one missed voter, a lagging replica cannot win", async () => {
  const c = cluster();
  c.stopped.add(2);
  const a = c.candidate(1);
  await a.acquire(fresh);
  const t = a.lease;
  const limit = "9007199254740993";
  assert.ok(await a.seal(seal(t, 1, limit)));
  c.stopped.delete(2);
  c.stopped.add(1);
  c.advance(grantMs);
  assert.ok(!(await c.candidate(2).acquire(db(t, true, "9007199254740992"))));
  assert.ok(await c.candidate(2).acquire(db(t, true, limit)));
  assert.ok(!eligible(seal(t, 1, limit), 2, db(t, true, "1e20")));
});

test("failed persistent writes quarantine the voter", () => {
  let now = 0;
  const v = new Voter({
    id: 1,
    state: initial(),
    now: () => now,
    save() {
      throw Error("disk full");
    },
  });
  now = grantMs;
  assert.throws(
    () =>
      v.handle(1, {
        op: "vote",
        lease: { node: 1, term: 1, boot: randomUUID() },
        db: fresh,
      }),
    /disk full/,
  );
  assert.throws(() => v.handle(1, { op: "read" }), /unavailable/);
});

test("persisted votes survive reopening and corrupt or swapped files never bootstrap", (t) => {
  const path = mkdtempSync(tmpdir() + "/aw-test-");
  t.after(() => rmSync(path, { recursive: true }));
  const file = path + "/votes",
    cluster = "aabbcc112233";
  const vote = journal(file, 1, cluster, true);
  vote.persist({
    high: 8,
    fence: { term: 8, owner: 2, revision: 1, barrier: "123" },
  });
  assert.deepEqual(journal(file, 1, cluster).state, vote.state);
  assert.throws(() => journal(file, 1, cluster, true));
  assert.throws(() => journal(file, 2, cluster));
  assert.throws(() => journal(file, 1, "aabbcc112234"));
  writeFileSync(file, "{}");
  assert.throws(() => journal(file, 1, cluster));
});

test("a suspended controller cannot be revived by a late IPC message", async () => {
  const { guard } = await import("../app/ha/guard.mjs");
  let mono = 0,
    wall = 1000;
  const lease = { node: 1, boot: randomUUID(), term: 1 };
  const proof = () => ({
    lease,
    deadline: mono + useMs,
    wallEnd: wall + useMs,
  });
  const g = guard(
    proof(),
    () => mono,
    () => wall,
  );
  mono += 500;
  wall += 500;
  assert.ok(g.extend(proof()));
  assert.ok(!g.extend({ ...proof(), lease: { ...lease, term: 2 } }));
  assert.ok(g.open());
  wall += useMs;
  assert.ok(!g.extend(proof()));
  assert.ok(!g.open());
  const h = guard(
    proof(),
    () => mono,
    () => wall,
  );
  mono += useMs;
  wall -= 100;
  assert.ok(!h.open());
  assert.throws(() =>
    guard(
      { ...proof(), deadline: mono + 100000 },
      () => mono,
      () => wall,
    ),
  );
});

test("a lost peer response retries the same ballot without recycling old votes", async () => {
  const c = cluster(),
    a = c.candidate(1);
  c.stopped.add(3);
  const send = a.call;
  const terms = [];
  a.call = (id, msg) => {
    const result = send(id, msg);
    if (id === 2 && msg.op === "vote") {
      terms.push(msg.lease.term);
      if (terms.length === 1) throw Error("response lost");
    }
    return result;
  };
  assert.ok(await a.acquire(fresh));
  assert.deepEqual(terms, [1, 1]);
});

test("a returning voter can rejoin a live term only for the original process after quarantine", async () => {
  const c = cluster();
  const a = c.candidate(1);
  assert.ok(await a.acquire(fresh));
  const t = a.lease;
  const primary = db(t, false);
  assert.ok(await a.seal(seal(t, 1, "200")));
  c.reboot(3);
  const message = { op: "renew", lease: t, db: primary };
  for (let round = 0; round < 3; round++) {
    assert.ok(!c.pool[3].handle(1, message).granted);
    c.advance(grantMs / 3);
    assert.ok(await a.renew(primary));
  }
  c.reboot(3);
  for (let round = 0; round < 3; round++) {
    assert.ok(await a.renew(primary));
    c.advance(grantMs / 3);
  }
  for (const request of [
    { ...message, op: "vote", db: fresh },
    { ...message, lease: { ...t, boot: randomUUID() } },
    { ...message, db: db(t, true) },
    { ...message, db: fresh },
    { ...message, db: { ...primary, term: t.term + 1 } },
  ])
    assert.ok(!c.pool[3].handle(1, request).granted);
  c.stopped.add(2);
  assert.ok(await a.renew(primary));
  assert.ok(await a.seal(seal(t, 2, "205")));
  assert.equal(c.pool[3].inspect().fence.barrier, "205");
  assert.ok(a.valid(t));
});

test("a voter missing an election catches up with the current writer and its latest single-copy fence", async () => {
  const c = cluster();
  const a = c.candidate(1);
  c.stopped.add(3);
  assert.ok(await a.acquire(fresh));
  const t = a.lease;
  assert.ok(await a.seal(seal(t, 1, "204")));
  assert.ok(await a.seal(seal(t, 2)));
  c.stopped.delete(3);
  c.stopped.add(2);
  assert.ok(await a.renew(db(t, false)));
  assert.ok(await a.seal(a.stamp));
  assert.deepEqual(c.pool[3].inspect().fence, seal(t, 2));
  c.stopped.delete(2);
  c.stopped.add(1);
  c.advance(grantMs);
  assert.ok(!(await c.candidate(2).acquire(db(t, true))));
});

test("a new copy requires two matching sealed voters including the candidate", async () => {
  const { certifiedLeader } = await import("../app/ha/member.mjs");
  const c = cluster(),
    a = c.candidate(1);
  await a.acquire(fresh);
  assert.equal(certifiedLeader(await a.ask({ op: "read" })), null);
  await a.seal(seal(a.lease, 1));
  const [local, other, witness] = await a.ask({ op: "read" });
  assert.deepEqual(certifiedLeader([local, other]), a.lease);
  assert.deepEqual(certifiedLeader([local, witness]), a.lease);
  assert.equal(certifiedLeader([other, witness]), null);
  assert.equal(certifiedLeader([local, local]), null);
  assert.equal(certifiedLeader([local, [5, { ...other[1], id: 5 }]]), null);
  assert.equal(
    certifiedLeader([local, [2, { ...other[1], held: false }]]),
    null,
  );
  assert.equal(
    certifiedLeader([
      local,
      [2, { ...other[1], holder: { ...a.lease, boot: randomUUID() } }],
    ]),
    null,
  );
  c.advance(grantMs);
  assert.equal(certifiedLeader(await a.ask({ op: "read" })), null);
});

test("interleaved contenders cannot both own a valid majority", async () => {
  // Across every possible per-voter ordering, including conflicting
  // partial replies, neither candidate may count another node's vote.
  for (let order = 0; order < 8; order++) {
    const c = cluster(),
      old = c.candidate(1);
    await old.acquire(fresh);
    const t = old.lease;
    await old.seal(seal(t, 1, "205"));
    c.advance(grantMs);
    const a = c.candidate(1),
      b = c.candidate(2);
    const state = await a.ask({ op: "read" });
    const pending = new Map();
    for (const e of [a, b]) {
      const send = e.call;
      e.call = (id, msg) => {
        if (msg.op !== "vote" || pending.get(id)?.done) return send(id, msg);
        return new Promise((resolve) => {
          let ballots = pending.get(id);
          if (!ballots) pending.set(id, (ballots = {}));
          ballots[e.node] = () => resolve(send(id, msg));
          if (ballots[1] && ballots[2]) {
            ballots.done = true;
            const first = order & (1 << (id - 1)) ? 2 : 1;
            ballots[first]();
            ballots[3 - first]();
          }
        });
      };
    }
    const winners = await Promise.all([
      a.acquire(db(t, false), state),
      b.acquire(db(t, true), state),
    ]);
    assert.ok(winners.filter(Boolean).length <= 1);
    assert.ok(!(a.valid() && b.valid()));
    c.advance(grantMs);
    assert.ok(!a.valid() && !b.valid());
  }
});

async function rejoiningWriter() {
  const { Member } = await import("../app/ha/member.mjs");
  const c = cluster(),
    e = c.candidate(1),
    events = [];
  assert.ok(await e.acquire(fresh));
  const lease = e.lease;
  assert.ok(await e.seal(seal(lease, 1)));
  const proof = db(lease, false);
  const member = new Member({
    id: 1,
    call: e.call,
    event: (name) => events.push(name),
    service: {
      running: () => true,
      stop: () => events.push("application-stopped"),
    },
    database: {
      position: async () => proof,
      peer: async () => ({ sync: "sync", inserted: "203", replay: "206" }),
      stop: async () => events.push("db-stopped"),
      synchronous: async () => assert.fail("Unexpected replication change"),
    },
  });
  Object.assign(member, {
    election: e,
    phase: "primary",
    proof,
    revision: 1,
    syncConfigured: true,
  });
  return { member, c, events, lease, e };
}

test("a lost seal reply during rejoin can recover with the identical stamp and the same lease", async () => {
  const { c, member, e, events, lease } = await rejoiningWriter();
  c.stopped.add(2);
  const call = e.call,
    sent = [],
    limit = e.deadline;
  e.call = (peer, request) => {
    const response = call(peer, request);
    if (peer === 3 && request.op === "seal") {
      sent.push(structuredClone(request));
      if (sent.length === 1) throw Error("reply lost after vote persisted");
    }
    return response;
  };
  await member.tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(e.deadline, limit);
  assert.equal(member.phase, "primary");
  assert.deepEqual(events, ["seal-retry", "synchronous"]);
  assert.deepEqual(e.stamp, seal(lease, 2, "203"));
  assert.deepEqual(c.pool[3].inspect().fence, e.stamp);
  assert.equal(e.lease, lease);
});

test("a missed seal never combines minorities, extends authority or permits a stale writer", async () => {
  for (const mode of ["split", "expire", "revoke"]) {
    const { member, e, c, events, lease } = await rejoiningWriter();
    const call = e.call;
    let attempts = 0;
    e.call = (peer, request) => {
      if (peer === 1) attempts++;
      const allowed = attempts % 2 ? [1] : [2, 3];
      if (!allowed.includes(peer)) throw Error("no response");
      const reply = call(peer, request);
      if (mode === "expire") c.advance(useMs);
      if (mode === "revoke") e.revoke();
      return reply;
    };
    await assert.rejects(member.tick(), /Cannot seal|Lease no longer valid/);
    assert.equal(attempts, mode === "split" ? 3 : 1);
    assert.equal(
      events.filter((s) => s === "seal-retry").length,
      mode === "split" ? 2 : 0,
    );
    assert.ok(events.includes("application-stopped"));
    assert.ok(!events.includes("synchronous"));
    assert.equal(e.valid(lease), false);
    assert.equal(e.stamp, null);
    assert.equal(member.phase, "waiting");
  }
});

test("the optional lab discards only the first remote sync acknowledgements after persistence", async () => {
  const { loseFirstSyncReplies } = await import("../ops/ha/seal-drill.mjs");
  const { member, e, events, lease, c } = await rejoiningWriter();
  const ignored = [];
  e.call = loseFirstSyncReplies(1, e.call, (event, term) =>
    ignored.push([event, term]),
  );
  assert.ok(await e.renew(db(lease, false)));
  assert.ok(await e.seal(e.stamp));
  assert.deepEqual(ignored, []);
  await member.tick();
  assert.deepEqual(ignored, [
    ["ignored-seal-ack", 1],
    ["ignored-seal-ack", 1],
  ]);
  assert.deepEqual(events, ["seal-retry", "synchronous"]);
  assert.deepEqual(e.stamp, seal(lease, 2, "203"));
  for (const voter of c.pool.slice(1))
    assert.deepEqual(voter.inspect().fence, e.stamp);
  await member.commitMode(lease, null);
  await member.commitMode(lease, "204");
  assert.equal(ignored.length, 2);
  assert.equal(e.stamp.revision, 4);
  assert.deepEqual(e.stamp, seal(lease, 4, "204"));
});

function holdReplies(election, op, ids) {
  const send = election.call;
  const waiting = [];
  election.call = (id, request) => {
    const reply = send(id, request);
    if (request.op !== op || !ids.includes(id)) return reply;
    return new Promise((resolve) => waiting.push(() => resolve(reply)));
  };
  return () => {
    election.call = send;
    for (const grant of waiting) grant();
  };
}

test("two data votes renew before a slow witness times out without extending the clock from its late reply", async () => {
  const c = cluster(),
    e = c.candidate(1);
  assert.ok(await e.acquire(fresh));
  const lease = e.lease;
  c.advance(useMs - 1000);
  const start = c.now();
  const release = holdReplies(e, "renew", [3]);
  const renewal = e.renew(db(lease, false));
  await new Promise(setImmediate);
  const beforeWitness = e.deadline;
  c.advance(1450);
  release();
  assert.ok(await renewal);
  assert.equal(beforeWitness, start + useMs);
  assert.equal(e.deadline, beforeWitness);
  assert.ok(e.valid(lease));
});

test("an early decision still needs the local vote and cannot mix responses between rounds", async () => {
  for (const op of ["vote", "renew", "seal"]) {
    for (const delayed of [[1], [2, 3], [2], [3]]) {
      const c = cluster(),
        e = c.candidate(1);
      if (op !== "vote") assert.ok(await e.acquire(fresh));
      const release = holdReplies(e, op, delayed);
      const action =
        op === "vote"
          ? e.acquire(fresh)
          : op === "seal"
            ? e.seal(seal(e.lease, 1, "10"))
            : e.renew(db(e.lease, false));
      let finished = false;
      action.then(() => {
        finished = true;
      });
      await new Promise(setImmediate);
      const early = finished;
      release();
      assert.ok(await action);
      assert.equal(
        early,
        delayed.length === 1 && delayed[0] !== 1,
        op + " with delays on " + delayed,
      );
    }
  }
});

test("votes received after a lost local lease cannot revive it even if both remote peers agreed", async () => {
  const c = cluster(),
    e = c.candidate(1);
  assert.ok(await e.acquire(fresh));
  const lease = e.lease;
  const release = holdReplies(e, "renew", [1]);
  const pending = e.renew(db(lease, false));
  await new Promise(setImmediate);
  c.advance(useMs);
  release();
  assert.equal(await pending, false);
  assert.equal(e.valid(), false);
});

test("revocation cancels an acquisition even while it waits for its local ballot", async () => {
  const c = cluster(),
    e = c.candidate(1);
  const release = holdReplies(e, "vote", [1]);
  const acquiring = e.acquire(fresh);
  await new Promise(setImmediate);
  e.revoke();
  release();
  assert.equal(await acquiring, false);
  assert.equal(e.lease, null);
  assert.equal(e.valid(), false);
});

test("an older delayed grant cannot replace a newer deadline or data fence", async () => {
  for (const op of ["renew", "seal"]) {
    const c = cluster(),
      e = c.candidate(1);
    assert.ok(await e.acquire(fresh));
    const releaseLocal = holdReplies(e, op, [1]);
    const prior =
      op === "renew"
        ? e.renew(db(e.lease, false))
        : e.seal(seal(e.lease, 1, "211"));
    await new Promise(setImmediate);
    e.call = (id, request) => c.pool[id].handle(1, request);
    c.advance(600);
    if (op === "renew") assert.ok(await e.renew(db(e.lease, false)));
    else assert.ok(await e.seal(seal(e.lease, 2)));
    const stamp = e.stamp,
      limit = e.deadline;
    releaseLocal();
    assert.equal(await prior, false);
    assert.equal(e.stamp, stamp);
    assert.equal(e.deadline, limit);
  }
});

test("the interrupted drill is never counted as a completed failover or an empty inventory", async () => {
  const { readFileSync } = await import("node:fs");
  const f = new URL(
    "../results/controller-failover-interrupted.json",
    import.meta.url,
  );
  const r = JSON.parse(readFileSync(f, "utf8"));
  assert.equal(r.complete, false);
  assert.equal(r.history.length, 2);
  assert.equal(r.rejoins.length, 3);
  assert.deepEqual(r.lastVerified, { jobs: 6, inputs: 21, unresolved: 0 });
  assert.ok(r.staleReplica.observedMs > grantMs && r.staleReplica.refused);
  assert.equal(r.rejoins[2].observation.unavailableSamples, 15);
  assert.deepEqual(r.rejoins[2].observation.transitions, [
    { ms: 700, term: null },
    { ms: 14341, term: 4 },
  ]);
  assert.equal(r.failedCheck.expectedWriter, 1);
  assert.equal(r.failedCheck.durationMs, null);
  assert.equal(r.failedCheck.cause, null);
  for (const k of ["final", "machinePointDiskCounts", "controllerEvents"])
    assert.equal(r[k], null);
});

test("two missing renewal rounds still leave time for one fresh majority before expiry", async () => {
  const { member, c, e, events, lease } = await rejoiningWriter();
  const send = e.call,
    missing = [],
    ready = [];
  const original = e.deadline;
  let round = 0;
  member.service.extend = () => events.push("extended");
  e.call = (id, request) => {
    assert.equal(request.op, "renew");
    const response = send(id, request);
    if (id === 1) {
      round++;
      return response;
    }
    if (round <= 2)
      return new Promise((resolve) => missing.push(() => resolve(null)));
    return new Promise((resolve) => ready.push(() => resolve(response)));
  };
  c.advance(1200);
  member.watch();
  c.advance(1450);
  missing.splice(0).forEach((f) => f());
  await new Promise(setImmediate);
  member.watch();
  c.advance(750);
  member.watch();
  const at = c.now();
  c.advance(700);
  missing.splice(0).forEach((f) => f());
  await new Promise(setImmediate);
  assert.equal(e.deadline, original);
  c.advance(600);
  ready.splice(0).forEach((f) => f());
  await new Promise(setImmediate);
  assert.equal(round, 3);
  assert.equal(e.deadline, at + useMs);
  assert.equal(events.filter((s) => s === "extended").length, 1);
  assert.ok(!events.includes("application-stopped"));
  assert.ok(e.valid(lease));
});

test("a stalled majority has bounded renewal traffic and cannot extend authority after expiry", async () => {
  const { member, c, e, events } = await rejoiningWriter();
  const send = e.call,
    missing = [];
  const limit = e.deadline;
  member.service.extend = () => events.push("extended");
  let rounds = 0;
  e.call = (id, request) => {
    const response = send(id, request);
    if (id === 1) {
      rounds++;
      return response;
    }
    return new Promise((resolve) => missing.push(() => resolve(response)));
  };
  for (let i = 0; i < 52; i++) {
    c.advance(100);
    member.watch();
    await new Promise(setImmediate);
    assert.ok(rounds <= 2);
  }
  assert.equal(rounds, 2);
  assert.equal(e.deadline, limit);
  assert.ok(events.includes("application-stopped"));
  missing.forEach((f) => f());
  await new Promise(setImmediate);
  assert.equal(e.valid(), false);
  assert.equal(e.deadline, limit);
  assert.ok(!events.includes("extended"));
});

test("the temporary renewal drill never changes a ballot, masks a local vote or crosses terms", async () => {
  const { loseTwoRenewals } = await import("../ops/ha/seal-drill.mjs");
  const { e, c, lease } = await rejoiningWriter();
  let armed = false;
  const events = [],
    waits = [];
  const probe = loseTwoRenewals(
    1,
    e.call,
    (event, term) => events.push([event, term]),
    () => armed,
    async (ms) => {
      waits.push(ms);
    },
  );
  e.call = probe.call;
  assert.ok(await e.renew(db(lease, false)));
  assert.deepEqual(events, []);
  armed = true;
  assert.ok(await e.seal(seal(lease, 2, "205")));
  assert.equal(events.length, 0);
  for (let r = 0; r < 2; r++) {
    assert.equal(await e.renew(db(lease, false)), false);
    assert.deepEqual(
      c.pool.slice(1).map((v) => v.inspect().holder),
      [lease, lease, lease],
    );
    probe.extended({ ...lease, term: 2 });
    assert.ok(!events.some(([s]) => s === "renew-recovered"));
  }
  assert.deepEqual(waits, [1450, 1450, 1450, 1450]);
  assert.ok(await e.renew(db(lease, false)));
  probe.extended(e.lease);
  probe.extended(e.lease);
  assert.deepEqual(
    events.map(([s]) => s),
    [
      "masked-renewal",
      "ignored-renew-ack",
      "ignored-renew-ack",
      "masked-renewal",
      "ignored-renew-ack",
      "ignored-renew-ack",
      "renew-recovered",
    ],
  );
  assert.ok(events.every(([, t]) => t === lease.term));
});
