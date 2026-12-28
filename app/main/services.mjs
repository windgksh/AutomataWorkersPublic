import { randomUUID } from "node:crypto";
import { digest, isObject, keys, requireThat } from "../shared/input.mjs";
import {
  assignments,
  planServices,
  serviceRoom,
  inventory,
} from "../shared/service-policy.mjs";
import { assertAuthority } from "../ha/guard.mjs";
import { ServiceCalls } from "./service-calls.mjs";

const stateQuery =
  "SELECT revision,services FROM aw_service_state WHERE singleton";
async function save(c, revision, services, event, details, plan = null) {
  const {
    rows: [state],
  } = await c.query(
    "UPDATE aw_service_state SET revision=$1,services=$2 WHERE singleton RETURNING revision,services",
    [revision, JSON.stringify(services)],
  );
  await c.query(
    "INSERT INTO aw_service_events (plan,revision,event,details) VALUES ($1,$2,$3,$4)",
    [plan, revision, event, JSON.stringify(details)],
  );
  return state;
}

export class Services {
  constructor(store, fleet) {
    this.store = store;
    this.fleet = fleet;
    this.reports = new Map();
    this.last = new Map();
    this.calls = new ServiceCalls(this);
  }
  async init() {
    this.state = (await this.store.pool.query(stateQuery)).rows[0];
    await this.expire();
    this.store.services = this;
    for (const node of this.fleet.nodes) node.services = this;
  }
  // Both resource edits take this lock first. A plan cannot spend memory
  // already granted to the job queue, even during a concurrent resize.
  async reserveJobs(c, worker, budgetMiB) {
    const {
      rows: [state],
    } = await c.query(stateQuery + " FOR UPDATE");
    const node = this.fleet.nodes.find((n) => n.worker === worker);
    const limits = node?.status().limits;
    const reserved = assignments(state, worker).instances.reduce(
      (n, s) => n + s.vmMiB,
      0,
    );
    const seen = this.reports.get(worker);
    const observed = seen?.instances.reduce((n, s) => n + s.vmMiB, 0) ?? 0;
    requireThat(
      limits && budgetMiB + Math.max(reserved, observed) <= limits.ceilingMiB,
      "Leave memory for managed services",
      409,
    );
  }
  publish(state) {
    if (state.revision > this.state.revision) {
      this.state = state;
      this.calls.invalidate();
      this.store.change();
    }
  }
  async expire() {
    const now = Date.now();
    const expired = (s) => s.expiresAt !== null && s.expiresAt <= now;
    if (!this.state.services.some(expired)) return;
    const next = await this.store.transaction(async (c) => {
      const {
        rows: [current],
      } = await c.query(stateQuery + " FOR UPDATE");
      const names = current.services.filter(expired).map((s) => s.name);
      return names.length
        ? save(
            c,
            current.revision + 1,
            current.services.filter((s) => !expired(s)),
            "expired",
            { names },
          )
        : current;
    });
    this.publish(next);
  }
  fresh(worker) {
    const r = this.reports.get(worker);
    const age = Date.now() - Date.parse(r?.checkedAt);
    return (
      !!r &&
      r.revision >= 0 &&
      !r.error &&
      age >= -30000 &&
      age < (r.machines ? 15000 : 45000)
    );
  }
  hosts(budgets = new Map()) {
    return this.fleet.nodes.map((n) => {
      const h = n.status();
      const limitMiB = h.limits
        ? serviceRoom(
            Math.max(
              h.limits.budgetMiB,
              h.limits.target.budgetMiB,
              budgets.get(h.id) ?? 0,
            ),
            h.limits.ceilingMiB,
          )
        : 0;
      return { id: h.id, ready: h.accepting && this.fresh(h.id), limitMiB };
    });
  }
  plan(input) {
    requireThat(isObject(input), "Supply changes");
    keys(input, ["changes"]);
    return planServices(this.state, input.changes, this.hosts()).preview;
  }
  async apply(input) {
    requireThat(
      isObject(input) &&
        typeof input.plan === "string" &&
        /^[a-f0-9]{64}$/.test(input.plan),
      "Review a valid plan first",
    );
    keys(input, ["changes", "plan"]);
    const { plan, changes } = input;
    const result = await this.store.transaction(async (c) => {
      const {
        rows: [current],
      } = await c.query(stateQuery + " FOR UPDATE");
      const prior = (
        await c.query(
          "SELECT revision,details FROM aw_service_events WHERE plan=$1",
          [plan],
        )
      ).rows[0];
      if (prior) {
        requireThat(
          digest(prior.details.changes) === digest(changes),
          "Plan reused for different changes",
          409,
        );
        return { state: current, revision: prior.revision, duplicate: true };
      }
      const { rows } = await c.query(
        "SELECT worker,budget_mib FROM aw_worker_limits",
      );
      const { preview, entries } = planServices(
        current,
        changes,
        this.hosts(new Map(rows.map((h) => [h.worker, h.budget_mib]))),
      );
      requireThat(
        preview.approved && preview.plan === plan,
        "Placement changed. Review a new plan",
        409,
      );
      const now = Date.now();
      for (const s of entries) {
        if (!s.uid) {
          s.uid = randomUUID();
          if (s.lifetime === "temporary")
            s.expiresAt = now + s.ttlSeconds * 1000;
        }
        requireThat(
          s.expiresAt === null || s.expiresAt > now,
          "Expired service. Refresh the plan",
          409,
        );
      }
      const state = await save(
        c,
        current.revision + 1,
        entries,
        "applied",
        { changes: preview.requested, review: preview.review },
        plan,
      );
      return { state, revision: state.revision, duplicate: false };
    });
    this.publish(result.state);
    return { revision: result.revision, duplicate: result.duplicate };
  }
  target(worker) {
    return assignments(this.state, worker);
  }
  async observe(worker, report) {
    if (!report) {
      this.reports.delete(worker);
      return;
    }
    report = inventory(report);
    const fingerprint = digest([
      report.revision,
      report.error ?? null,
      report.instances.map((i) => [i.name, i.slot, i.vm, i.ready]),
    ]);
    if (this.last.get(worker) !== fingerprint && report.revision >= 0) {
      assertAuthority();
      const details = {
        worker,
        instances: report.instances.map(
          ({ name, slot, vm, ready, vmMiB, profile }) => ({
            name,
            slot,
            vm,
            ready,
            vmMiB,
            profile,
          }),
        ),
        error: report.error ?? null,
      };
      await this.store.pool.query(
        "INSERT INTO aw_service_events (revision,event,details) VALUES ($1,'inventory',$2)",
        [report.revision, JSON.stringify(details)],
      );
      this.last.set(worker, fingerprint);
    }
    this.reports.set(worker, report);
  }
  status() {
    const workers = this.fleet.nodes.map((n) => {
      const worker = n.worker,
        connected = n.status().online;
      const seen = connected ? this.reports.get(worker) : null;
      const desired = this.target(worker);
      const settled =
        !!seen &&
        this.fresh(worker) &&
        seen.revision === desired.revision &&
        seen.templates.pending === 0 &&
        seen.templates.points ===
          new Set(desired.instances.map((s) => s.vmMiB)).size &&
        seen.machines === desired.instances.length &&
        seen.writableDisks === desired.instances.length &&
        seen.instances.length === desired.instances.length &&
        desired.instances.every((s) =>
          seen.instances.some(
            (v) =>
              v.ready &&
              v.name === s.name &&
              v.expiresAt === s.expiresAt &&
              v.uid === s.uid &&
              v.slot === s.slot &&
              v.vmMiB === s.vmMiB &&
              v.profile === s.profile,
          ),
        );
      return {
        worker,
        connected,
        settled,
        desired: desired.instances.length,
        inventory: seen ?? null,
      };
    });
    return { ...this.state, settled: workers.every((w) => w.settled), workers };
  }
  async logs() {
    const { rows } = await this.store.pool.query(
      "SELECT seq,at,revision,event,details FROM aw_service_events ORDER BY seq DESC LIMIT 64",
    );
    return { events: rows };
  }
}
