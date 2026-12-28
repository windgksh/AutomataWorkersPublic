import { readFileSync } from "node:fs";
import { countVMs, validateLimits } from "../shared/limits.mjs";

export function hostMemory(text = readFileSync("/proc/meminfo", "utf8")) {
  const mib = (key) =>
    Math.floor(
      Number(text.match(new RegExp("^" + key + ":\\s+(\\d+) kB$", "m"))?.[1]) /
        1024,
    );
  const hostMiB = mib("MemTotal");
  const availableMiB = mib("MemAvailable");
  if (
    !Number.isSafeInteger(hostMiB) ||
    !Number.isSafeInteger(availableMiB) ||
    availableMiB < 0 ||
    availableMiB > hostMiB
  )
    throw Error("missing_host_memory");
  // Leave room for Linux, the model, database, VMM and any other services.
  const reserveMiB = Math.max(
    Math.min(2048, Math.ceil(hostMiB / 2)),
    Math.ceil(hostMiB / 4),
  );
  return {
    hostMiB,
    availableMiB,
    reserveMiB,
    ceilingMiB: hostMiB - reserveMiB,
  };
}

// Reserve *before* starting a disk copy. A reused machine retains the same
// reservation through every lease. Only a confirmed VM + disk removal frees it.
export class MemoryBudget {
  constructor(config, ceilingMiB) {
    const { vmMiB, budgetMiB } = validateLimits(config, ceilingMiB);
    this.ceilingMiB = ceilingMiB;
    this.vmMiB = vmMiB;
    this.budgetMiB = budgetMiB;
    this.ids = new Set();
    this.waiters = new Set();
    this.waiting = 0;
    this.peak = 0;
    this.replacements = 0;
  }
  get capacity() {
    return countVMs(this.budgetMiB, this.vmMiB);
  }
  headroom(slots, active, retiring = 0) {
    // Each idle VM can satisfy an exact hit or be replaced after deletion.
    return Math.max(0, Math.min(slots, this.capacity - retiring) - active);
  }
  // Changes are applied only after the old leases finish. Never publish the
  // new, smaller budget while the previous reservations still exceed it.
  resize(target, pool) {
    const { budgetMiB, vmMiB } = validateLimits(target, this.ceilingMiB);
    const capacity = vmMiB === this.vmMiB ? countVMs(budgetMiB, vmMiB) : 0;
    if (this.ids.size > capacity) {
      if (!pool) throw Error("budget_still_busy");
      pool.trim(capacity, "budget");
      return "draining";
    }
    if (!capacity) return "recapture";
    if (this.budgetMiB !== budgetMiB) {
      this.budgetMiB = budgetMiB;
      this.peak = this.ids.size;
      this.replacements = 0;
    }
    return "applied";
  }
  async acquire(id, pool, signal) {
    signal.throwIfAborted();
    if (!id || this.ids.has(id)) throw Error("bad_reservation");
    this.waiting++;
    try {
      // Let all matching hits from this assignment batch borrow first.
      if (this.ids.size >= this.capacity) await Promise.resolve();
      while (this.ids.size >= this.capacity) {
        signal.throwIfAborted();
        if (pool?.failed) throw Error("cleanup_pending");
        // Count queued removals too. Several new guests can wait at once,
        // but never retire more idle machines than the outstanding demand.
        if (pool && pool.retiring < this.waiting) {
          const victim = pool.victim();
          if (victim) {
            pool.retire(victim, "budget");
            this.replacements++;
            pool.pump();
          }
        }
        const progress = pool?.deleting;
        if (!progress) throw Error("memory_exhausted");
        // A fresh guest can finish first. Its confirmed release is just
        // as usable as a pool eviction. All waiters recheck the budget
        // synchronously before claiming the newly available capacity.
        const free = Promise.withResolvers();
        this.waiters.add(free.resolve);
        signal.addEventListener("abort", free.resolve, { once: true });
        try {
          await Promise.race([progress, free.promise]);
        } finally {
          this.waiters.delete(free.resolve);
          signal.removeEventListener("abort", free.resolve);
        }
      }
      signal.throwIfAborted();
      if (pool?.failed) throw Error("cleanup_pending");
      if (this.ids.has(id)) throw Error("duplicate_reservation");
      this.ids.add(id);
      this.peak = Math.max(this.peak, this.ids.size);
    } finally {
      this.waiting--;
    }
  }
  release(id) {
    if (!this.ids.delete(id)) return;
    for (const wake of this.waiters) wake();
  }
  report() {
    return {
      budgetMiB: this.budgetMiB,
      vmMiB: this.vmMiB,
      ceilingMiB: this.ceilingMiB,
      maxVMs: this.capacity,
      reserved: this.ids.size,
      reservedMiB: this.ids.size * this.vmMiB,
      waiting: this.waiting,
      peak: this.peak,
      replacements: this.replacements,
    };
  }
}
