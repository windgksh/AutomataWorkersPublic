import { Election, monotonic, quorum, same } from "./lease.mjs";

// Only re-seed a replica from a leader recognized by two distinct voters.
// The candidate itself must have sealed its local DB generation.
export function certifiedLeader(views) {
  for (const [id, v] of views) {
    const ticket = v?.holder;
    if (
      ![1, 2].includes(id) ||
      id !== v?.id ||
      !ticket ||
      !v.held ||
      ticket.node !== id
    )
      continue;
    if (
      quorum(
        id,
        views,
        (row) =>
          row.held &&
          same(row.holder, ticket) &&
          row.fence?.term === ticket.term &&
          row.fence?.owner === ticket.node,
      )
    )
      return ticket;
  }
  return null;
}

export class Member {
  constructor({ id, call, database, service, event }) {
    this.id = id;
    this.election = new Election(id, call);
    this.db = database;
    this.service = service;
    this.event = event;
    this.phase = "waiting";
    this.lastBroadcast = 0;
    this.renewing = new Set();
    this.proof = null;
  }
  status() {
    const { phase, election: e, proof, service } = this;
    const primary = phase === "primary" && e.valid() && !!e.stamp;
    return {
      node: this.id,
      phase,
      primary,
      admitting: primary && service.ready(),
      term: e.lease?.term ?? proof?.term ?? null,
      owner: proof?.owner ?? null,
      recovery: proof?.recovery ?? null,
      lsn: proof?.lsn ?? null,
      sync: primary && !!e.stamp.barrier,
      barrier: primary ? e.stamp.barrier : null,
    };
  }
  check(lease) {
    if (!this.election.valid(lease)) throw Error("Lease no longer valid");
  }
  // A separate fast timer keeps the writer's deadline independent of
  // potentially slow base backups, SQL calls and worker traffic.
  watch() {
    const e = this.election;
    if (!e.lease) return;
    if (!e.valid()) {
      this.service.stop();
      return;
    }
    const now = e.now();
    const left = e.deadline - now;
    if (left > 4000 || this.renewing.size >= 2) return;
    // A 1450 ms RPC timeout can otherwise leave too little of the 5200 ms
    // window for a third attempt. Only overlap in the final 2400 ms, and
    // require a complete majority in the new round under the same lease.
    if (this.renewing.size) {
      const pending = this.renewing.values().next().value;
      if (left > 2400 || now - pending.started < 600) return;
      this.event("renew-overlap");
    }
    const ticket = e.lease;
    const attempt = { started: now, deadline: e.deadline };
    this.renewing.add(attempt);
    e.renew(this.proof)
      .then((ok) => {
        if (ok && e.valid(ticket) && this.phase === "primary")
          this.service.extend(e);
        else if (
          !ok &&
          same(ticket, e.lease) &&
          e.deadline === attempt.deadline
        )
          this.event("renew-missed");
      })
      .catch(() => {
        // A broken IPC channel cannot deliver a deadline. Discard the
        // child. Never infer that renewing the voter lease revived it.
        if (same(ticket, e.lease)) this.service.stop();
      })
      .finally(() => {
        this.renewing.delete(attempt);
      });
  }
  async fence() {
    const wasWriter = !!this.election.lease;
    this.service.stop();
    this.phase = "waiting";
    this.election.revoke();
    this.renewing.clear();
    if (wasWriter) {
      this.event("fenced");
      await this.db.stop();
    }
  }
  async inactive() {
    const e = this.election;
    const views = await e.ask({ op: "read" });
    const owner = certifiedLeader(views);
    if (owner && owner.node !== this.id) {
      const local = await this.db.position();
      if (
        !local?.recovery ||
        local.owner !== owner.node ||
        local.term !== owner.term
      ) {
        this.phase = "copying";
        this.event("copy");
        this.proof = await this.db.follow();
        if (this.proof.term !== owner.term)
          throw Error("Source changed while copying");
        this.event("replica");
      } else this.proof = local;
      this.phase = "replica";
      return;
    }
    // A single response or a live lease is not permission to replace the
    // database or activate the application.
    if (views.filter(([, v]) => v && !v.held).length < 2) return;
    if (!this.db.online && this.db.hasData()) await this.db.start();
    this.proof = await this.db.position();
    if (!this.proof || !(await e.acquire(this.proof, views))) return;
    const lease = e.lease;
    this.phase = "promoting";
    this.event("elected");
    this.proof = await this.db.promote(lease);
    this.check(lease);
    if (
      this.proof.term !== lease.term ||
      this.proof.owner !== this.id ||
      this.proof.recovery
    )
      throw Error("Unconfirmed generation");
    this.revision = 0;
    this.syncConfigured = false;
    this.boundary = null;
    this.missing = null;
    // No client writes until a quorum remembers that the old copy is
    // ineligible, even if its former owner comes back during this term.
    await this.commitMode(lease, null);
    this.phase = "primary";
    this.event("primary");
    this.service.start(e);
  }
  async commitMode(lease, barrier) {
    this.check(lease);
    const stamp = {
      term: lease.term,
      owner: this.id,
      revision: ++this.revision,
      barrier,
    };
    // The voter may have persisted this revision before its reply was
    // lost. Resend only the identical transition under the original lease.
    // Each round needs its own majority, including this member's vote.
    for (let round = 0; round < 3; round++) {
      this.check(lease);
      if (round) this.event("seal-retry");
      if (await this.election.seal(stamp)) {
        this.check(lease);
        this.lastBroadcast = monotonic();
        return;
      }
    }
    throw Error("Cannot seal data generation");
  }
  async active() {
    const e = this.election;
    const lease = e.lease;
    this.check(lease);
    this.proof = await this.db.position();
    if (
      this.proof?.term !== lease.term ||
      this.proof.owner !== this.id ||
      this.proof.recovery
    )
      throw Error("Database changed generation");
    const peer = await this.db.peer();
    this.check(lease);
    if (peer) {
      this.missing = null;
      if (!this.syncConfigured) {
        // First turn ON remote apply. Only then may a barrier be advertised.
        await this.db.synchronous(true);
        this.syncConfigured = true;
      } else if (peer.sync === "sync" && !e.stamp.barrier) {
        this.boundary ??= peer.inserted;
        if (BigInt(peer.replay) >= BigInt(this.boundary)) {
          await this.commitMode(lease, this.boundary);
          this.event("synchronous");
        }
      }
    } else if (this.syncConfigured) {
      this.missing ??= monotonic();
      if (monotonic() - this.missing > 1700) {
        // The reverse transition must be ordered the other way: first deny
        // promotion of the remote replica, then allow local-only commits.
        await this.commitMode(lease, null);
        this.check(lease);
        await this.db.synchronous(false);
        this.boundary = null;
        this.syncConfigured = false;
        this.event("single");
      }
    }
    if (monotonic() - this.lastBroadcast > 3200) {
      // Catch up a voter that was disconnected during a prior mode change.
      await e.seal(e.stamp);
      this.lastBroadcast = monotonic();
    }
    this.check(lease);
    if (!this.service.running()) this.service.start(e);
  }
  async tick() {
    try {
      if (this.phase === "primary") await this.active();
      else await this.inactive();
    } catch (error) {
      await this.fence();
      throw error;
    }
  }
}
