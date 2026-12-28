import { workspaceLimits } from "../shared/workspace.mjs";

// Max-min fairness in whole slots. No lease is revoked by the scheduler.
// Work on a disconnected/paused worker still counts toward the caller's
// explicit parallelism bound, but must not strand slots on healthy workers.
export function schedule(slots, rows) {
  if (!Number.isSafeInteger(slots) || slots < 0)
    throw Error("invalid_capacity");
  const groups = new Map(),
    owners = new Map();
  const jobs = rows.map(
    ({
      id,
      name,
      parallel,
      waiting,
      active,
      away = 0,
      last = 0,
      cancelling = false,
      workspace,
    }) => {
      const ceiling =
        parallel === "auto" ? slots : Math.max(0, Number(parallel) - away);
      if (
        ![waiting, active, away, ceiling].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw Error("invalid_demand");
      // A cancellation removes demand immediately, but the worker may
      // still hold its lease until the stop finishes or the lease expires.
      const demand = cancelling ? 0 : Math.min(ceiling, active + waiting);
      if (workspace) {
        let budget = groups.get(workspace);
        if (!budget)
          groups.set(
            workspace,
            (budget = {
              targets: workspaceLimits.leases,
              available: workspaceLimits.leases,
            }),
          );
        // A disconnected worker still holds its leases. Keep its share charged.
        budget.targets -= away;
        budget.available -= active + away;
        owners.set(id, budget);
      }
      return {
        id,
        name,
        parallel,
        cancelling,
        active,
        away,
        waiting,
        demand,
        target: 0,
        grants: 0,
        last,
      };
    },
  );
  // A remaining indivisible slot goes first to a job that has waited longest
  // since its last grant. Stable input order breaks ties by submission time.
  const turn = jobs.slice().sort((a, b) => a.last - b.last);
  let remaining = slots;
  while (remaining) {
    const prior = remaining;
    for (const j of turn) {
      const group = owners.get(j.id);
      if (j.target < j.demand && (!group || group.targets > 0)) {
        if (group) group.targets--;
        j.target++;
        if (!--remaining) break;
      }
    }
    if (prior === remaining) break;
  }
  const active = jobs.reduce((s, j) => s + j.active, 0);
  const order = [];
  while (order.length < slots - active) {
    let next = null;
    for (const job of turn) {
      const projected = job.active + job.grants;
      if (owners.get(job.id)?.available <= 0) continue;
      if (projected >= job.target) continue;
      if (!next || projected < next.active + next.grants) next = job;
    }
    if (!next) break;
    const group = owners.get(next.id);
    if (group) group.available--;
    next.grants++;
    order.push(next.id);
  }
  for (const j of jobs) {
    j.draining = Math.max(0, j.active - j.target);
    delete j.last;
  }
  const unallocated = Math.max(0, slots - active - order.length);
  return { slots, active, unallocated, jobs, order };
}

// Advertise only the ordered prefix PG would currently admit. An unacked
// entry continues to consume its place, even while a worker is reconnecting.
export function publishable(plan, rows) {
  const queues = new Map(
    rows.map((r) => [
      r.id,
      { ids: r.ids ?? [], fresh: new Set(r.fresh), pos: 0 },
    ]),
  );
  const ids = [];
  for (const id of plan.order) {
    const q = queues.get(id),
      task = q.ids[q.pos++];
    if (q.fresh.has(task)) ids.push(task);
  }
  return ids;
}

// A single immutable suite has no sibling to distribute. Whichever ready
// worker claims it can run immediately. On retries, prefer a different host
// from the *actual* previous owner, even if that owner stole the first lease.
export function acceptsNode(job, worker, ready) {
  if (!ready.includes(worker)) return false;
  if (ready.length === 1) return true;
  const width = Math.ceil(job.spec.cases.length / job.spec.filesPerVm);
  if (job.spec.mode === "suite" && width === 1 && !job.attempts) return true;
  const waited = Number(job.now_ms) - Number(job.prefer_since ?? job.now_ms);
  if (waited >= 850) return true;
  if (job.attempts && job.previous_worker)
    return worker !== job.previous_worker;
  // Stagger the first batches of sibling versions across the two workers.
  const position =
    job.phase === "replay"
      ? job.first_item * width + (job.ordinal % width) + 1
      : job.ordinal;
  return worker === ready[(position + job.attempts) % ready.length];
}

// Limit only an all-single-suite delivery. Replays, retried tasks, multi-file
// partitions and map jobs retain their normal placement rules. Count queued
// permits including IDs already advertised in the stream.
export function singleSuiteDemand(plan, rows) {
  if (!plan.order.length) return 0;
  const initial = new Set(rows.filter((r) => r.single_suite).map((r) => r.id));
  return plan.order.every((id) => initial.has(id)) ? plan.order.length : 0;
}

// A fast local poll can consume a small wave before the remote poll arrives.
// Split the pending leases in proportion to capacity, crediting work already
// in flight. This is only a Redis read limit. PG still decides every lease.
export function suiteReadLimit(n, worker, pending, capacity) {
  const {
    nodeWorkers: hosts,
    nodeBusy: busy,
    nodeSlots: slots,
  } = capacity ?? {};
  if (
    !hosts ||
    hosts.length < 2 ||
    !hosts.includes(worker) ||
    !Number.isSafeInteger(pending) ||
    pending < 1
  )
    return n;
  let total = 0,
    used = 0;
  for (const id of hosts) {
    const size = slots?.[id],
      load = busy?.[id];
    if (
      !Number.isInteger(size) ||
      size <= 0 ||
      !Number.isInteger(load) ||
      load < 0 ||
      load > size
    )
      return n;
    total += size;
    used += load;
  }
  // A pair may arrive in two publishes. After the first claim, a faster
  // poller can see just one pending grant. Give each idle host one chance,
  // even with unequal capacities. An isolated submission can still start on
  // either host. BufferQueue bounds the wait if the peer does not poll.
  if (used + pending <= hosts.length) return busy[worker] ? 0 : Math.min(n, 1);
  if (used + pending >= total) return n;
  const target = Math.ceil(((used + pending) * slots[worker]) / total);
  return Math.min(n, Math.max(0, target - busy[worker]));
}
