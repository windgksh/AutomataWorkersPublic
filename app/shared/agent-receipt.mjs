import { reclaimedLedger } from "./node-ledger.mjs";

// For ordered reviews the durable queue and the agent have different jobs.
// The agent consumes counts and pinned file names, never guest log text.
export function agentReceipt(job) {
  const { tasks, attempts, summary, status, events, patchReady } = job;
  const rejected = events
    .filter((e) => e.event === "fallback_queued")
    .map((e) => ({ ...e.data.rejected, next: e.data.next }));
  if (summary?.rejected) rejected.push({ ...summary.rejected, next: null });
  const retries = [];
  const previous = new Map();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const a of attempts) {
    const prior = previous.get(a.task);
    previous.set(a.task, a);
    if (!prior) continue;
    const t = byId.get(a.task);
    retries.push({
      ordinal: t.ordinal,
      phase: t.phase,
      variant: t.offset,
      reason: prior.status,
      completedBeforeStop: prior.metrics?.completed ?? null,
      from: prior.worker,
      to: a.worker,
      recovered:
        !t.error &&
        a.reclaimed &&
        prior.reclaimed &&
        ["succeeded", "failed"].includes(a.status) &&
        t.rows?.length === t.size,
    });
  }
  let action = "wait";
  if (status === "cancelled") action = "cancelled";
  else if (status === "succeeded")
    action = patchReady ? "review_patch" : "inspect";
  else if (status === "failed")
    action =
      summary?.reason === "no_match" && summary.rejected && reclaimedLedger(job)
        ? "revise"
        : "inspect";
  return {
    action,
    retries,
    rejected,
    winner: patchReady ? summary.winner : null,
    reclaimed: attempts.filter((a) => a.reclaimed).length,
    attempts: attempts.length,
  };
}
