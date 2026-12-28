import { firstFile } from "./node-project.mjs";

// The database orders attempts by start time. Older jobs can predate the
// worker field in task metrics. Never assign them to a presumed default.
export function exportedResults(job) {
  const latest = new Map(job.attempts.map((a) => [a.task, a]));
  return job.tasks.flatMap((t) =>
    Array.from({ length: t.size }, (_, index) => ({
      ...(t.rows?.[index] || { ok: false, error: t.error || t.state }),
      task: t.ordinal,
      phase: t.phase,
      worker: t.metrics?.worker ?? latest.get(t.id)?.worker ?? null,
      runtime:
        t.metrics?.runtime ??
        latest.get(t.id)?.metrics?.runtime ??
        (job.routing.reason === "legacy" ? "python" : null),
      index:
        t.phase === "map"
          ? t.offset + index
          : job.spec.runtime === "node"
            ? firstFile(job.spec, t) + index
            : index,
      ...(job.spec.runtime === "node" ? { variant: t.offset } : {}),
    })),
  );
}
