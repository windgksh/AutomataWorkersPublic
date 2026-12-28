import { digest } from "./input.mjs";

// The result of a task only describes its last attempt. Confirm cleanup of
// every lease before using a job to compare VM isolation or release a patch.
export function reclaimedLedger({ spec, tasks, attempts }) {
  if (
    !Array.isArray(tasks) ||
    !tasks.length ||
    !Array.isArray(attempts) ||
    attempts.length < tasks.length
  )
    return false;
  const ledger = new Map(tasks.map((t) => [t.id, []]));
  if (ledger.size !== tasks.length) return false;
  const fresh = spec?.strategy === "fallback";
  const seen = { vm: new Set(), disk: new Set() };
  for (const a of attempts) {
    const entries = ledger.get(a.task);
    if (!entries || !a.ended || a.reclaimed !== true || !a.reclaimedAt)
      return false;
    if (fresh) {
      // A lost lease may predate VM assignment. All observed resources,
      // including the ones from abandoned attempts, must be distinct.
      for (const [key, ids] of Object.entries(seen)) {
        const id = a.metrics?.[key];
        if (id == null) continue;
        if (typeof id !== "string" || !id || ids.has(id)) return false;
        ids.add(id);
      }
      if (
        entries.length &&
        ["succeeded", "failed", "cancelled"].includes(entries.at(-1).status)
      )
        return false;
    }
    entries.push(a);
  }
  for (const task of tasks) {
    const entries = ledger.get(task.id);
    if (!task.id || entries.length !== task.attempts || !entries.length)
      return false;
    const latest = entries.at(-1);
    if (
      !task.error &&
      (!latest.metrics ||
        !task.metrics ||
        !latest.worker ||
        latest.worker !== latest.metrics.worker ||
        latest.status !== task.state ||
        digest(latest.metrics) !== digest(task.metrics))
    )
      return false;
  }
  return true;
}
