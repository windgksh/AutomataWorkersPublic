// Read the stored job graph. The worker may have executed several test files
// in one VM, or replaced a lost attempt. A phase and a lease are different.
export function stagesOf(job) {
  const groups = new Map();
  const total = job.spec.cases.reduce((n, c) => n + c.expected, 0);
  const tasks = new Map();
  const last = new Map();
  for (const task of job.tasks) {
    const key = task.phase + "/" + task.offset;
    let group = groups.get(key);
    if (!group) {
      group = {
        phase: task.phase,
        variant: task.offset,
        total,
        passed: 0,
        finished: 0,
        files: 0,
        failedFiles: [],
        workers: new Set(),
        repeats: [],
        tries: 0,
        from: null,
        to: null,
      };
      groups.set(key, group);
    }
    tasks.set(task.id, group);
    group.files += task.size;
    for (const r of task.rows ?? []) {
      group.passed += r.value?.passed ?? 0;
      group.finished++;
      if (!r.pass && r.value?.file) group.failedFiles.push(r.value.file);
    }
  }
  for (const a of job.attempts) {
    const group = tasks.get(a.task);
    if (!group) throw Error("Missing phase");
    if (last.has(a.task)) group.repeats.push([last.get(a.task), a.worker]);
    last.set(a.task, a.worker);
    group.workers.add(a.worker);
    group.tries++;
    if (a.started)
      group.from = Math.min(group.from ?? Infinity, Date.parse(a.started));
    if (a.ended) group.to = Math.max(group.to ?? 0, Date.parse(a.ended));
  }
  return [...groups.values()].map(({ workers, from, to, ...g }) => ({
    ...g,
    workers: [...workers].sort(),
    complete: g.finished === g.files,
    ms: from !== null && to !== null ? Math.max(0, to - from) : null,
  }));
}

export function reviewModel(job, usage, patch, who) {
  if (
    (usage && usage.id !== job.id) ||
    (job.patchReady === true) !== (typeof patch === "string")
  )
    throw Error("Incomplete review");
  const event = (type) =>
    job.events.find((e) => e.event === type && e.data.member === who.member)
      ?.data;
  const ready = !!usage && job.patchReady;
  const blocked =
    !!usage && job.status === "failed" && job.summary?.reason === "no_match";
  const decision = who.role === "reviewer" ? event("review_feedback") : null;
  const start = who.role === "reviewer" ? event("review_started") : null;
  const eligible =
    (ready || blocked) &&
    who.role === "reviewer" &&
    job.submittedBy !== who.member;
  const project = job.spec.project;
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    repo: project.repository
      .replace(/^https:\/\/github\.com\//, "")
      .replace(/\.git$/, ""),
    commit: project.commit,
    testsAt: project.testsAt,
    scope: job.reviewScope,
    by: job.submittedBy,
    eligible,
    start,
    decision,
    patch,
    ready,
    blocked,
    mode: job.spec.mode ?? "review",
    finished: !!job.ended,
    stages: stagesOf(job),
    receipts: job.events
      .filter((e) => e.event === "review_feedback")
      .map((e) => e.data),
    durationMs: usage?.durationMs,
    leaseMs: usage?.leaseMs,
    peak: usage?.peak,
    assignedMiBMs: usage?.assignedMiBMs,
    attempts: job.attempts.length,
    reclaimed: job.attempts.filter((a) => a.reclaimed && a.reclaimedAt).length,
  };
}
