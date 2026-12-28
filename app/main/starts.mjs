import { digest } from "../shared/input.mjs";
import {
  describeWork,
  compatible,
  workerShape,
  measureWork,
  forecast,
} from "./workload.mjs";

// PostgreSQL stores compact observations on the original job. The index
// excludes unfinished and failed submissions. A read is bounded to the most
// recent 24 in the family, and includes only finalized disposal receipts.
export async function previous(c, work) {
  const { rows } = await c.query(
    `
    SELECT j.workload, (extract(epoch FROM (j.ended - j.created))*1000)::float8 AS "elapsedMs" FROM aw_jobs j
     WHERE j.workload IS NOT NULL AND j.status='succeeded'
       AND j.workload->>'family'=$1 AND j.ended>now()-interval '14 days'
       AND j.workload ? 'observed'
       AND NOT EXISTS (
         SELECT 1 FROM aw_tasks t JOIN aw_attempts a ON a.task=t.id
          WHERE t.job=j.id AND NOT a.reclaimed
       )
     ORDER BY j.ended DESC,j.id DESC LIMIT 24`,
    [work.family],
  );
  return rows.filter((r) => compatible(work, r.workload));
}

const median = (times) => {
  const sorted = [...times].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[half]
    : (sorted[half - 1] + sorted[half]) / 2;
};

// Elapsed time belongs to the whole job. Never splice the fastest worker
// from one run onto a different worker from another run.
export function rankStarts(trials, workers) {
  if (!workers.length) return null;
  const groups = new Map();
  for (const { initial, elapsedMs } of trials) {
    if (
      !initial ||
      Object.keys(initial).length !== workers.length ||
      !Number.isFinite(elapsedMs) ||
      elapsedMs <= 0
    )
      continue;
    const limits = workers.map((id) => initial[id]);
    if (!limits.every((n) => Number.isSafeInteger(n) && n > 0)) continue;
    const key = limits.join(",");
    if (!groups.has(key)) groups.set(key, { initial, times: [] });
    groups.get(key).times.push(elapsedMs);
  }
  const repeated = [];
  for (const { initial, times } of groups.values()) {
    if (times.length < 3) continue;
    const ms = median(times);
    const deviation = median(times.map((t) => Math.abs(t - ms)));
    repeated.push({ initial, runs: times.length, ms, deviation });
  }
  repeated.sort((a, b) => a.ms - b.ms);
  if (repeated.length < 2) return null;
  const [winner, next] = repeated;
  // Require a material lead beyond typical run-to-run noise. This is a
  // conservative selection heuristic, not a test of statistical significance.
  if (
    repeated
      .slice(1)
      .some(
        (other) =>
          other.ms - winner.ms <=
          Math.max(other.ms * 0.02, winner.deviation + other.deviation),
      )
  )
    return null;
  return {
    limits: winner.initial,
    runs: winner.runs,
    medianMs: Math.round(winner.ms),
    nextMedianMs: Math.round(next.ms),
    nextRuns: next.runs,
    nextLimits: next.initial,
  };
}

function timedPlan(work, history, nodes) {
  const ids = nodes.map((n) => n.id).sort();
  const trials = [];
  const patterns = new Set();
  for (const { workload, elapsedMs } of history) {
    if (workload.cohort !== work.cohort || !workload.initial) continue;
    if (
      !nodes.every((n) => {
        const v = workload.observed?.[n.id];
        const base = Math.min(n.scaling.sample.cpus, n.scaling.ceiling);
        const start = workload.initial[n.id];
        return (
          v?.shape === work.advice[n.id].shape &&
          v.observedMs * 2 >= elapsedMs &&
          Number.isInteger(v.target) &&
          v.target > 0 &&
          v.leases >= start &&
          start >= Math.max(1, base - 1) &&
          start <= Math.min(base + 3, n.scaling.ceiling)
        );
      })
    )
      continue;
    // An identical Python function can switch between waiting and
    // computing based on its data. Avoid crediting that change to slots.
    for (const id of ids) {
      const pattern = workload.observed[id].guestPattern;
      if (pattern) patterns.add(pattern);
    }
    if (patterns.has("mixed") || patterns.size > 1) return null;
    trials.push({ initial: workload.initial, elapsedMs });
  }
  const best = rankStarts(trials, ids);
  if (!best) return null;
  for (const n of nodes) {
    const prior = work.advice[n.id];
    const base = Math.min(n.scaling.sample.cpus, n.scaling.ceiling);
    // Do not undo a CPU-driven reduction or use timings to justify
    // expansion on a host whose recent readings disagree.
    if (
      prior.reason === "unseen" ||
      (best.limits[n.id] > prior.target &&
        (prior.target < base || prior.reason !== "history"))
    )
      return null;
  }
  return best;
}

// This offer is provisional until the first claim commits. Re-check the
// current occupancy, memory, telemetry, job mix and policy under the job lock.
export function offer(row, n, prior) {
  const a = n.scaling,
    s = a?.sample;
  if (
    !prior ||
    !s ||
    !n.limits?.target.learned ||
    !a.adaptive ||
    !n.accepting ||
    n.active + n.draining ||
    row.owners?.includes(n.id) ||
    row.cancelling ||
    row.away ||
    !row.waiting ||
    row.retrying ||
    workerShape(n, prior.runtime) !== prior.shape
  )
    return null;
  const base = Math.min(s.cpus, a.ceiling);
  const { runtime, shape, ...evidence } = prior;
  // A new job arriving in the five-second idle grace period must not
  // inherit a different program's enlarged target.
  const result = {
    ...evidence,
    base,
    before: a.target,
    target: Math.min(base, a.target),
  };
  if (prior.reason !== "history") return result;
  if (
    !Number.isSafeInteger(prior.target) ||
    prior.target < 1 ||
    prior.target > a.ceiling
  )
    return { ...result, reason: "bounded" };
  // Never let an optimistic history undo a recent reduction. One stale
  // sample, even from an otherwise healthy worker, is enough to defer.
  if (
    a.ageMs > 1250 ||
    s.busy >= 55 ||
    s.wait >= 12 ||
    s.memory >= 1 ||
    s.steal >= 4 ||
    a.target < base ||
    a.memoryHold
  )
    return { ...result, reason: "busy" };
  const cap = Math.min(
    a.ceiling,
    Math.floor(s.freeMiB / n.limits.vmMiB),
    row.waiting,
    row.parallel === "auto" ? Infinity : Number(row.parallel) - row.active,
  );
  if (
    cap < prior.target ||
    (prior.target > base && row.waiting < prior.target * 2)
  )
    return { ...result, reason: "bounded" };
  return { ...result, target: prior.target };
}

export class WorkHistory {
  constructor(nodes) {
    this.nodes = nodes;
  }
  get enabled() {
    return this.nodes.some((n) => n.desired?.learned);
  }
  identify(spec, route) {
    return this.enabled ? describeWork(spec, route) : null;
  }
  async prepare(c, signature, spec, count, sole = true) {
    if (!signature) return null;
    const { runtime, scales } = signature;
    const family = digest([
      signature.signature,
      spec.blockSize ?? spec.filesPerVm ?? spec.cases.length,
    ]);
    const work = { family, scales, count, runtime, advice: {}, periods: {} };
    const history = await previous(c, work);
    const nodes = this.nodes.map((h) => h.status());
    for (const [i, n] of nodes.entries()) {
      const h = this.nodes[i];
      const shape = workerShape(n, runtime);
      if (!shape) continue;
      work.periods[n.id] = h.meter?.period ?? null;
      // Check coverage again when reading pre-upgrade observations. A
      // few quiet seconds at the beginning cannot stand in for a long job.
      const evidence = [];
      for (const { workload, elapsedMs } of history) {
        const v = workload.observed[n.id];
        if (
          v?.shape === shape &&
          v.observedMs * 2 >= elapsedMs &&
          (v.target !== null || v.basis === "mixed")
        )
          evidence.push(v);
      }
      const a = n.scaling;
      const guess = forecast(
        evidence,
        Math.min(a.sample.cpus, a.ceiling),
        a.ceiling,
      );
      work.advice[n.id] = { runtime, shape, ...guess };
    }
    // No speculative exploration. Compare only like-sized solitary runs
    // with the same fixed partition and the same set of eligible hosts.
    // A review can queue an extra replay; a reused VM has a different cost.
    if (
      sole &&
      !spec.reuse &&
      (spec.kind === "map" || spec.mode === "suite") &&
      nodes.length &&
      nodes.every((n) => work.advice[n.id] && !n.active && !n.draining)
    ) {
      const shapes = Object.fromEntries(
        nodes.map((n) => [n.id, work.advice[n.id].shape]),
      );
      work.cohort = digest([
        family,
        scales,
        count,
        spec.parallel,
        spec.items?.length,
        spec.reduce,
        spec.mode === "suite" ? digest(spec.project) : null,
        shapes,
      ]);
      const timing = timedPlan(work, history, nodes);
      if (timing) work.timing = timing;
    }
    return work;
  }
  offers(rows) {
    if (rows.length !== 1 || !rows[0].advice) return {};
    const row = rows[0],
      { timing } = row;
    const nodes = this.nodes.map((h) => h.status());
    if (
      timing &&
      Object.keys(timing.limits).length === nodes.length &&
      (row.parallel === "auto" ||
        Object.values(timing.limits).reduce((sum, n) => sum + n, 0) <=
          Number(row.parallel))
    ) {
      const chosen = {};
      let safe = true;
      for (const n of nodes) {
        const prior = row.advice[n.id];
        const target = timing.limits[n.id];
        if (
          !prior ||
          workerShape(n, prior.runtime) !== prior.shape ||
          !target
        ) {
          safe = false;
          break;
        }
        if (row.owners?.includes(n.id)) continue;
        const proposal = offer(row, n, {
          ...prior,
          reason: "history",
          target,
          timing,
        });
        if (proposal?.reason !== "history") {
          safe = false;
          break;
        }
        chosen[n.id] = proposal;
      }
      if (safe) return chosen;
    }
    const starts = {};
    for (const n of nodes) {
      const proposal = offer(row, n, row.advice[n.id]);
      if (proposal) starts[n.id] = proposal;
    }
    return starts;
  }
  observed(job, tasks, status, elapsedMs) {
    const work = job.workload;
    if (
      !work ||
      status !== "succeeded" ||
      tasks.some(
        (t) =>
          t.attempts !== 1 || t.error || t.metrics.runtime !== work.runtime,
      )
    )
      return null;
    const out = {};
    for (const h of this.nodes) {
      const n = h.status();
      const shape = workerShape(n, work.runtime);
      const owned = tasks.filter((t) => t.metrics.worker === n.id);
      const prior = work.advice[n.id];
      if (!shape || shape !== prior?.shape || !owned.length) continue;
      const samples = h.meter.windows.filter(
        (s) =>
          s.owner === job.id &&
          s.vmMiB === n.limits.vmMiB &&
          s.ceiling === n.scaling.ceiling &&
          s.cpus === n.scaling.sample.cpus,
      );
      const measurement = measureWork(samples, owned, job.created, shape);
      // Even an exclusive CPU sample is insufficient if its queue delay
      // includes service of another job. Keep the diagnostics, drop the vote.
      if (!work.periods?.[n.id] || work.periods[n.id] !== h.meter.period) {
        measurement.basis = "shared";
        measurement.target = null;
      } else if (measurement.observedMs * 2 < elapsedMs) {
        measurement.basis = "partial";
        measurement.target = null;
      }
      out[n.id] = measurement;
    }
    return out;
  }
}

export function publicWork(job) {
  if (!job.workload) return;
  const starts = {};
  for (const event of job.events)
    if (event.event === "leased" && event.data.start)
      starts[event.data.worker] ??= event.data.start;
  const observed = {};
  for (const [worker, value] of Object.entries(job.workload.observed ?? {})) {
    const { shape, ...metrics } = value;
    observed[worker] = metrics;
  }
  job.workload = { starts, observed };
}
