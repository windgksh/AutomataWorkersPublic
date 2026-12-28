// A lease is a PostgreSQL scheduling interval. VM memory is the assigned
// size during that interval. Neither value is host RSS, CPU time or a bill.
import { digest, requireThat } from "./input.mjs";

// pg supplies a Date while a downloaded job has ISO strings. Date.parse(Date)
// goes through toString(), losing sub-second precision on the controller.
const time = (t) =>
  t instanceof Date ? t.getTime() : typeof t === "string" ? Date.parse(t) : NaN;
const nonnegative = (v) => Number.isSafeInteger(v) && v >= 0;
const ensure = (ok) => requireThat(ok, "Incomplete lease accounting", 409);
const resource = (v) => (typeof v === "string" && v ? digest(v) : null);

export function meterRanges(durationMs, attempts) {
  ensure(nonnegative(durationMs) && Array.isArray(attempts));
  const events = [];
  let leaseMs = 0,
    measuredMiBMs = 0,
    missingSizes = 0;
  for (const { from, to, memoryMiB } of attempts) {
    ensure(
      nonnegative(from) && nonnegative(to) && from <= to && to <= durationMs,
    );
    if (to > from) events.push([from, 1], [to, -1]);
    leaseMs += to - from;
    if (memoryMiB === null) missingSizes++;
    else {
      ensure(nonnegative(memoryMiB) && memoryMiB > 0);
      measuredMiBMs += memoryMiB * (to - from);
    }
  }
  ensure(nonnegative(leaseMs) && nonnegative(measuredMiBMs));
  events.sort(([a, i], [b, j]) => a - b || i - j);
  let active = 0,
    peak = 0,
    prior = 0,
    busyMs = 0;
  for (const [t, d] of events) {
    if (active > 0) busyMs += t - prior;
    active += d;
    peak = Math.max(active, peak);
    prior = t;
  }
  return {
    durationMs,
    leaseMs,
    busyMs,
    withoutLeaseMs: durationMs - busyMs,
    peak,
    attempts: attempts.length,
    assignedMiBMs: missingSizes ? null : measuredMiBMs,
    missingSizes,
  };
}

export function meterJob(job) {
  const { created, ended, attempts, tasks, status } = job;
  const start = time(created);
  const end = time(ended);
  ensure(
    Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      Array.isArray(attempts) &&
      Array.isArray(tasks),
  );
  const counts = new Map(tasks.map((t) => [t.id, t.attempts]));
  ensure(counts.size === tasks.length);
  const rows = attempts.map((a) => {
    const n = counts.get(a.task);
    ensure(nonnegative(n) && n > 0);
    counts.set(a.task, n - 1);
    const from = time(a.started) - start;
    const to = time(a.ended) - start;
    const reclaimedAt = time(a.reclaimedAt) - start;
    ensure(a.reclaimed === true && nonnegative(reclaimedAt));
    // Reconciliation can finish after a retry succeeded. Do not extend
    // the earlier lease past its end or silently drop its resource use.
    const m = a.metrics ?? {};
    return {
      worker: a.worker,
      status: a.status,
      from,
      to,
      reclaimedAt,
      vm: resource(m.vm),
      disk: resource(m.disk),
      memoryMiB: m.memoryMiB ?? null,
      workerMs: nonnegative(m.totalMs) ? m.totalMs : null,
      startMs: nonnegative(m.startMs) ? m.startMs : null,
      cleanupMs: nonnegative(m.cleanupMs) ? m.cleanupMs : null,
    };
  });
  ensure([...counts.values()].every((n) => n === 0));
  const totals = meterRanges(end - start, rows);
  const payload = {
    version: 1,
    id: job.id,
    status,
    clock: "controller",
    created: new Date(start).toISOString(),
    firstLeaseMs: rows.length ? Math.min(...rows.map((a) => a.from)) : null,
    reconciledMs: Math.max(end - start, ...rows.map((a) => a.reclaimedAt)),
    tasks: tasks.length,
    ...totals,
    rows,
  };
  return { ...payload, checksum: digest(payload) };
}
