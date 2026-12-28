// One writer, two fixed data members and one non-candidate voter.
// The holder starts its clock BEFORE sending requests and uses only part of
// the grant. No timestamp from another machine is used to make a decision.
import { randomUUID } from "node:crypto";
import { uuid } from "../shared/wire.mjs";

export const voters = Object.freeze([1, 2, 3]);
export const grantMs = 9000;
export const useMs = 5200;
export const monotonic = () => Number(process.hrtime.bigint() / 1000000n);
const dataNode = (id) => id === 1 || id === 2;
const integer = (x) => Number.isSafeInteger(x) && x >= 0;
const position = (x) => typeof x === "string" && /^(0|[1-9]\d{0,19})$/.test(x);
const ticket = (x) =>
  dataNode(x?.node) && integer(x.term) && x.term > 0 && uuid(x.boot);
export const same = (a, b) =>
  !!a && !!b && a.term === b.term && a.node === b.node && a.boot === b.boot;

export function initial() {
  return { high: 0, fence: { term: 0, owner: 1, revision: 0, barrier: null } };
}

function validFence(f) {
  return (
    integer(f?.term) &&
    dataNode(f.owner) &&
    integer(f.revision) &&
    (f.barrier === null || (position(f.barrier) && BigInt(f.barrier) > 0n))
  );
}
export function validateState(s) {
  if (
    !integer(s?.high) ||
    !validFence(s.fence) ||
    (s.last !== undefined && (!ticket(s.last) || s.last.term !== s.high)) ||
    (s.last && s.high === s.fence.term && s.last.node !== s.fence.owner) ||
    s.high < s.fence.term ||
    (s.fence.term === 0 &&
      (s.fence.owner !== 1 || s.fence.revision || s.fence.barrier))
  )
    throw Error("Invalid voter journal");
  return s;
}

// A term is stamped in PostgreSQL only after election. A voter cannot
// authorize the other copy until sync replication crossed a durable barrier.
// A voter that missed a whole term can catch up from newer elected data.
export function eligible(fence, node, db) {
  if (
    !dataNode(node) ||
    !integer(db?.term) ||
    !dataNode(db.owner) ||
    typeof db.recovery !== "boolean" ||
    !position(db.lsn)
  )
    return false;
  if (
    db.term < fence.term ||
    (db.term === fence.term && db.owner !== fence.owner)
  )
    return false;
  if (db.term > fence.term)
    return db.owner === node ? !db.recovery : db.recovery;
  if (node === fence.owner) return !db.recovery;
  return (
    db.recovery &&
    fence.barrier !== null &&
    BigInt(db.lsn) >= BigInt(fence.barrier)
  );
}

export class Voter {
  constructor({ id, state, save, now = monotonic }) {
    if (!voters.includes(id) || typeof save !== "function")
      throw Error("Invalid voter");
    this.id = id;
    this.now = now;
    this.save = save;
    this.state = validateState(state);
    this.holder = null;
    // Conservatively wait out any pre-reboot grant. The epoch and data
    // fence survive reboot. Never trust an old wall clock or machine uptime.
    this.until = now() + grantMs;
  }
  persist(next) {
    try {
      this.save(validateState(next));
      this.state = next;
    } catch (e) {
      this.broken = true;
      throw e;
    }
  }
  inspect() {
    const held = this.now() < this.until;
    return {
      id: this.id,
      ...this.state,
      held,
      holder: held ? this.holder : null,
    };
  }
  handle(from, request) {
    if (this.broken || !dataNode(from)) throw Error("Voter unavailable");
    const { op, lease, db, stamp } = request;
    const view = this.inspect();
    if (op === "read") return view;
    const deny = { id: this.id, granted: false };
    if (!ticket(lease) || lease.node !== from) return deny;
    const { term, node, boot } = lease;
    const owns = view.held && same(view.holder, lease);
    if (op === "vote" || op === "renew") {
      if (!owns) {
        // A voter may have missed the election or restarted while the
        // other two kept the term alive. A same-term return requires the
        // exact persisted ballot, including its process incarnation. New
        // elections can only use a term above both the DB and our journal.
        const renewing = op === "renew";
        if (
          view.held ||
          term < view.high ||
          (term === view.high && (!renewing || !same(view.last, lease))) ||
          !eligible(view.fence, node, db) ||
          (renewing
            ? db.term !== term || db.owner !== node || db.recovery
            : db.term >= term)
        )
          return deny;
        if (term > view.high)
          this.persist({
            high: term,
            last: { term, node, boot },
            fence: view.fence,
          });
        this.holder = { term, node, boot };
      }
      this.until = this.now() + grantMs;
    } else if (op === "seal") {
      if (
        !owns ||
        !validFence(stamp) ||
        stamp.term !== term ||
        stamp.owner !== node
      )
        return deny;
      const old = view.fence;
      if (old.term === term) {
        if (
          stamp.revision < old.revision ||
          (stamp.revision === old.revision &&
            (stamp.barrier !== old.barrier || stamp.owner !== old.owner))
        )
          return deny;
      }
      if (old.term !== term || old.revision !== stamp.revision)
        this.persist({
          high: term,
          last: this.holder,
          fence: {
            term,
            owner: node,
            revision: stamp.revision,
            barrier: stamp.barrier,
          },
        });
      if (this.now() >= this.until) return deny;
    } else return deny;
    return {
      id: this.id,
      granted: true,
      lease: this.holder,
      fence: this.state.fence,
    };
  }
}

// A quorum must include our own voter and one independent peer. A
// duplicate answer, stale term or reply from the wrong endpoint cannot count.
export function quorum(node, replies, accepts) {
  const ids = new Set();
  for (const [id, reply] of replies)
    if (voters.includes(id) && reply?.id === id && accepts(reply)) ids.add(id);
  return ids.size >= 2 && ids.has(node);
}

export class Election {
  constructor(node, call, now = monotonic, wall = Date.now) {
    if (!dataNode(node)) throw Error("Only a data member may run for leader");
    Object.assign(this, { node, call, now, wall });
    this.boot = randomUUID();
    this.lease = null;
    this.revoke();
  }
  revoke() {
    // A pending preflight or first ballot has no lease to invalidate yet.
    this.generation = Symbol();
    this.deadline = 0;
    this.wallEnd = 0;
    this.lease = null;
    this.stamp = null;
  }
  valid(lease = this.lease) {
    return (
      !!lease &&
      same(lease, this.lease) &&
      this.now() < this.deadline &&
      this.wall() < this.wallEnd
    );
  }
  async reply(id, request) {
    try {
      return [id, await this.call(id, request)];
    } catch {
      return [id, null];
    }
  }
  ask(request) {
    // A read still collects all reachable views for the next term.
    return Promise.all(voters.map((id) => this.reply(id, request)));
  }
  async confirmed(request, accepts) {
    // Send to all three. A local vote and one independently checked peer
    // suffice. Late responses cannot be counted in a subsequent round.
    const pending = new Map(voters.map((id) => [id, this.reply(id, request)]));
    const received = [];
    while (pending.size) {
      const row = await Promise.race(pending.values());
      pending.delete(row[0]);
      received.push(row);
      if (quorum(this.node, received, accepts)) return true;
    }
    return false;
  }
  async acquire(db, views) {
    if (this.lease) return false;
    const generation = this.generation;
    const state = views ?? (await this.ask({ op: "read" }));
    if (
      !quorum(
        this.node,
        state,
        (r) => !r.held && eligible(r.fence, this.node, db),
      )
    )
      return false;
    const term = 1 + Math.max(db.term, ...state.map(([, v]) => v?.high ?? 0));
    if (!integer(term)) return false;
    const lease = { term, node: this.node, boot: this.boot };
    // A lost response may have left our own vote locked. Retry the same
    // ballot briefly. Never count a grant from an earlier round, issue a
    // new term over the first one, or prolong a minority indefinitely.
    const retryBefore = this.now() + useMs / 2;
    for (let round = 0; round < 3 && this.now() < retryBefore; round++) {
      if (this.lease || this.generation !== generation) return false;
      if (await this.collect(lease, db, true)) return true;
    }
    return false;
  }
  async collect(lease, db, first = false) {
    const generation = this.generation;
    const deadline = this.now() + useMs;
    const wallEnd = this.wall() + useMs;
    const confirmed = await this.confirmed(
      { op: first ? "vote" : "renew", lease, db },
      (r) => r.granted === true && same(r.lease, lease),
    );
    if (
      this.generation !== generation ||
      (first ? this.lease : !this.valid(lease))
    )
      return false;
    if (this.now() >= deadline || this.wall() >= wallEnd) return false;
    if (!confirmed || deadline < this.deadline || wallEnd < this.wallEnd)
      return false;
    Object.assign(this, { lease, deadline, wallEnd });
    return true;
  }
  async renew(db) {
    if (!this.valid()) return false;
    return this.collect(this.lease, db);
  }
  async seal(stamp) {
    const lease = this.lease;
    if (!this.valid(lease)) return false;
    const confirmed = await this.confirmed(
      { op: "seal", lease, stamp },
      (r) =>
        r.granted === true &&
        same(r.lease, lease) &&
        r.fence?.term === stamp.term &&
        r.fence?.owner === stamp.owner &&
        r.fence?.revision === stamp.revision &&
        r.fence?.barrier === stamp.barrier,
    );
    if (
      !confirmed ||
      !this.valid(lease) ||
      this.stamp?.revision > stamp.revision
    )
      return false;
    this.stamp = stamp;
    return true;
  }
}
