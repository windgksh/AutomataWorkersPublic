const final = new Set(["failed", "succeeded", "cancelled"]);

// Replay only recorded lifecycle transitions. Do not create fictitious activity
// for queued tasks. The task index is reused after an expired lease.
export function replay(job, at) {
  const snapshots = job.tasks.map((task) => ({
    ...task,
    state: "queued",
    metrics: {},
    progress: 0,
    rows: null,
    error: null,
    attempts: 0,
  }));
  const lookup = new Map(snapshots.map((task) => [task.id, task]));
  const base = Date.parse(job.created);
  const receipts = new Map(
    (job.attempts ?? []).map((a) => [a.task, a.reclaimedAt]),
  );
  let outcome = "queued",
    hasReplay = false,
    authorized = job.spec?.strategy === "fallback" ? 1 : Infinity;
  for (const event of job.events) {
    if (Date.parse(event.at) - base > at) break;
    const task = lookup.get(event.task);
    if (!task) {
      if (event.event === "replay_queued") hasReplay = true;
      if (event.event === "fallback_queued") authorized = event.data.next;
      if (event.event === "cancel_requested") {
        outcome = "cancelling";
        for (const s of snapshots)
          if (s.state === "queued") s.state = "cancelled";
      }
      continue;
    }
    const real = job.tasks[task.ordinal];
    switch (event.event) {
      case "leased":
        task.state = "leased";
        task.attempts++;
        task.metrics = event.data.worker ? { worker: event.data.worker } : {};
        outcome = "running";
        break;
      case "running":
      case "cleaning":
        task.state = event.event;
        task.metrics = { ...task.metrics, ...event.data };
        if (
          event.event === "cleaning" &&
          real.rows &&
          task.attempts === real.attempts
        )
          task.progress = real.rows.length;
        break;
      case "step":
        task.progress = Math.max(task.progress, event.data.completed);
        break;
      case "retry":
        task.state = "queued";
        task.metrics = {};
        task.progress = 0;
        break;
      default:
        if (final.has(event.event)) {
          Object.assign(task, real);
          const confirmation = receipts.get(event.task);
          if (confirmation && Date.parse(confirmation) - base > at) {
            task.metrics = { ...real.metrics, reclaimed: false };
            for (const key of ["cleanupMs", "disposalMs", "disposalReason"])
              delete task.metrics[key];
          }
        }
    }
  }
  if (at >= Date.parse(job.ended) - base) return job;
  const visible = {
    ...job,
    status: outcome,
    ended: null,
    summary: null,
    events: job.events.filter((e) => Date.parse(e.at) - base <= at),
    tasks: snapshots.filter((s) =>
      s.phase === "replay"
        ? hasReplay
        : s.phase !== "candidate" ||
          authorized === Infinity ||
          s.offset <= authorized,
    ),
  };
  if (job.agent) {
    const known = (time) => !!time && Date.parse(time) - base <= at;
    visible.patchReady = false;
    visible.attempts = job.attempts
      .filter((a) => known(a.started))
      .map((a) => {
        const reclaimed = a.reclaimed && known(a.reclaimedAt);
        const finished = known(a.ended);
        return {
          task: a.task,
          worker: a.worker,
          started: a.started,
          ended: finished ? a.ended : null,
          status: finished ? a.status : "running",
          reclaimed,
          reclaimedAt: reclaimed ? a.reclaimedAt : null,
          metrics: {
            vm: (finished ? a.metrics : lookup.get(a.task)?.metrics)?.vm,
          },
        };
      });
    const retries = [];
    const prior = new Map();
    for (const attempt of visible.attempts) {
      const previous = prior.get(attempt.task);
      prior.set(attempt.task, attempt);
      if (!previous) continue;
      const task = lookup.get(attempt.task);
      retries.push({
        ordinal: task.ordinal,
        from: previous.worker,
        to: attempt.worker,
        recovered:
          previous.reclaimed &&
          attempt.reclaimed &&
          !task.error &&
          ["succeeded", "failed"].includes(attempt.status) &&
          task.rows?.length === task.size,
      });
    }
    visible.agent = {
      action: "wait",
      winner: null,
      retries,
      rejected: visible.events
        .filter((e) => e.event === "fallback_queued")
        .map((e) => ({ ...e.data.rejected, next: e.data.next })),
      attempts: visible.attempts.length,
      reclaimed: visible.attempts.filter((a) => a.reclaimed).length,
    };
  }
  return visible;
}

export function cleanupCounts(job) {
  // A reassigned block can account for multiple VM lifecycles. The final
  // attempt list includes cleanup confirmations received after a lease ended.
  if (job.ended && job.attempts) {
    return [
      job.attempts.filter((a) => a.reclaimed).length,
      job.attempts.length,
    ];
  }
  const retries = job.events.filter((e) => e.event === "retry");
  const planned = job.tasks.filter(
    (t) => t.state !== "cancelled" || t.attempts,
  );
  const cleared = planned.filter(
    (t) => final.has(t.state) && t.metrics?.reclaimed,
  ).length;
  return [
    cleared + retries.filter((e) => e.data.reclaimed).length,
    planned.length + retries.length,
  ];
}
