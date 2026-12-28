import { setTimeout as wait } from "node:timers/promises";
import { supportsNode } from "../main/router.mjs";

// Service replicas and their Points have a separate inventory. A stopped
// definition may still exist after all of its resources have been released.
function serviceHealth(snapshot, nodes, problems) {
  const { revision, workers, services } = snapshot ?? {};
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !Array.isArray(services) ||
    !Array.isArray(workers) ||
    workers.length !== nodes.length ||
    !nodes.length
  ) {
    problems.push("Managed service inventory missing");
    return { settled: false, idle: false };
  }
  const reports = nodes.map(({ id }) => {
    const w = workers.find((v) => v?.worker === id);
    const inv = w?.inventory;
    const settled =
      w?.connected === true &&
      w.settled === true &&
      inv?.revision === revision &&
      !inv.error &&
      inv.templates?.pending === 0 &&
      Number.isSafeInteger(inv.templates.points) &&
      inv.templates.points >= 0 &&
      Number.isSafeInteger(w.desired) &&
      w.desired >= 0 &&
      inv.machines === w.desired &&
      inv.writableDisks === w.desired &&
      Array.isArray(inv.instances) &&
      inv.instances.length === w.desired &&
      inv.instances.every((s) => s?.ready === true);
    return {
      id,
      settled,
      desired: w?.desired ?? null,
      machines: inv?.machines ?? null,
      writableDisks: inv?.writableDisks ?? null,
      points: inv?.templates?.points ?? null,
    };
  });
  const settled = snapshot.settled === true && reports.every((w) => w.settled);
  if (!settled) problems.push("Managed services not settled");
  return {
    settled,
    idle:
      settled &&
      services.every((s) => s?.state === "stopped") &&
      reports.every((w) => !w.desired && !w.points),
    definitions: services.length,
    workers: reports,
  };
}

// Read-only release checks. Keep diagnostics compact and omit user inputs,
// machine IDs, revision keys and runtime connection details.
export function diagnose(
  state,
  { dual = false, idle = false, node = false, managed = false } = {},
) {
  const { worker, stats, redis, postgres, planner, schedule } = state;
  const nodes = worker?.nodes ?? [],
    problems = [],
    warnings = [];
  if (!postgres?.online) problems.push("PostgreSQL unavailable");
  if (!redis?.online) problems.push("Redis unavailable");
  if (!planner?.online) warnings.push("Code drafting unavailable");
  if (!nodes.length || !worker?.accepting)
    problems.push("No worker accepting work");
  if (
    dual &&
    !["worker-1", "worker-2"].every((id) =>
      nodes.some((n) => n.id === id && n.accepting),
    )
  )
    problems.push("Two ready workers required");
  if (node && nodes.filter(supportsNode).length < (dual ? 2 : 1))
    problems.push(dual ? "Two Node workers required" : "No ready Node worker");
  if (postgres?.conflicts?.exhausted)
    warnings.push("DB conflict retry limit reached since startup");
  if (stats?.unresolved !== 0) problems.push("Unconfirmed cleanup");
  const leaseCount = schedule?.jobs?.reduce((n, j) => n + j.active + j.away, 0);
  const waiting = schedule?.jobs?.reduce((n, j) => n + j.waiting, 0);
  if (
    !stats ||
    !schedule ||
    leaseCount !== stats.active ||
    waiting !== stats.waiting
  )
    problems.push("Inconsistent queue counters");
  const workers = nodes.map((n) => {
    const limits = n.limits,
      inv = n.inventory;
    const note = (s) => n.id + " / " + s;
    if (!n.online || !n.accepting || !inv?.templateReady)
      problems.push(note("unavailable"));
    if (!inv) problems.push(note("inventory unknown"));
    else {
      if (!inv.rustReady) warnings.push(note("Rust unavailable"));
      if (inv.orphanedLeases !== 0 || inv.untrackedResources !== 0)
        problems.push(note("unowned resources"));
      if (inv.pressure) problems.push(note("host pressure"));
    }
    if (!limits || limits.pending) problems.push(note("limits not settled"));
    else if (
      limits.reservedMiB !== limits.reserved * limits.vmMiB ||
      limits.reservedMiB > limits.budgetMiB ||
      n.active + n.draining > n.slots ||
      n.slots > Math.floor(limits.budgetMiB / limits.vmMiB)
    )
      problems.push(note("resource limit mismatch"));
    const a = n.scaling;
    if (a) {
      if (
        !Number.isInteger(a.target) ||
        a.target < 1 ||
        a.target > a.ceiling ||
        a.ceiling !== Math.min(limits?.cpuSlots, limits?.maxVMs) ||
        a.excess !== Math.max(0, n.active + n.draining - a.target) ||
        n.slots !== Math.max(n.active + n.draining, a.target) ||
        (!a.adaptive && a.target !== a.ceiling)
      )
        problems.push(note("inconsistent admission limit"));
      if (a.adaptive && !a.sample)
        warnings.push(note("CPU sample missing. One-slot safety limit"));
    }
    return {
      id: n.id,
      ...(a
        ? {
            adaptive: a.adaptive,
            learned: a.learned === true,
            lastStart: a.lastStart ?? null,
            targetSlots: a.target,
            slotCeiling: a.ceiling,
            cpuBusy: a.sample?.busy ?? null,
            cpuWait: a.sample?.wait ?? null,
            excess: a.excess,
          }
        : {}),
      ready: !!n.accepting,
      slots: n.slots,
      ...(node
        ? {
            nodeReady: supportsNode(n),
            vmMiB: limits?.vmMiB ?? null,
            projectPoints: inv?.projects?.filter((p) => p.point).length ?? 0,
          }
        : {}),
      active: n.active,
      reservedMiB: limits?.reservedMiB ?? null,
      budgetMiB: limits?.budgetMiB ?? null,
      machines: inv?.machines ?? null,
      writableDisks: inv?.writableDisks ?? null,
    };
  });
  const services = managed
    ? serviceHealth(state.managed, nodes, problems)
    : null;
  const empty =
    (!managed || services.idle) &&
    !!nodes.length &&
    nodes.every(
      (n) =>
        n.online &&
        n.inventory &&
        [
          n.active,
          n.draining,
          n.limits?.reserved,
          n.inventory.machines,
          n.inventory.writableDisks,
          n.inventory.orphanedLeases,
          n.inventory.untrackedResources,
        ].every((v) => v === 0),
    ) &&
    [
      stats?.active,
      stats?.waiting,
      stats?.unresolved,
      stats?.retained,
      stats?.draining,
      redis?.stream,
      worker?.idle,
      worker?.retiring,
    ].every((v) => v === 0);
  if (idle && !empty) problems.push("Work or cleanup still pending");
  return {
    ok: !problems.length,
    idle: empty,
    ...(managed ? { managed: services } : {}),
    idleGuests: worker?.idle ?? null,
    retiringGuests: worker?.retiring ?? null,
    retainedAttempts: stats?.retained ?? null,
    readySlots: worker?.readySlots ?? 0,
    waiting: stats?.waiting ?? null,
    active: stats?.active ?? null,
    unresolved: stats?.unresolved ?? null,
    databaseConflicts: postgres?.conflicts ?? null,
    workers,
    problems,
    warnings,
  };
}

// The Rust pool can outlive its last job. Wait only for a normal drain.
// Unknown inventory, a missing worker or an unconfirmed lease fails at once.
export async function checkFleet(
  read,
  { wait: seconds, ...options } = {},
  { now = () => performance.now(), sleep = wait } = {},
) {
  if (
    seconds !== undefined &&
    (!options.idle || !/^[1-9]\d{0,2}$/.test(seconds) || Number(seconds) > 600)
  )
    throw Error("Use doctor --idle --wait SECONDS with a value from 1 to 600");
  const deadline = now() + 1000 * Number(seconds ?? 0);
  for (;;) {
    const state = await read();
    const result = diagnose(state, options);
    const left = deadline - now();
    if (
      result.ok ||
      left <= 0 ||
      !diagnose(state, { ...options, idle: false }).ok
    )
      return result;
    await sleep(Math.min(left, 1500));
  }
}
