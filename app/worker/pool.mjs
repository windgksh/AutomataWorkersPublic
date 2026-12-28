import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { digest } from "../shared/spec.mjs";
import { RUST_ABI } from "../shared/native.mjs";

const mib = 1024 * 1024;
const nonnegative = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export function pressure(node) {
  if (!node) return "unknown";
  const { memoryInUse, memoryTotal, poolFree } = node;
  if (memoryTotal == null || memoryInUse == null || poolFree == null)
    return "unknown";
  const total = Number(memoryTotal),
    free = total - Number(memoryInUse),
    disk = Number(poolFree);
  if (![total, free, disk].every(Number.isFinite) || total <= 0)
    return "unknown";
  if (free < Math.max(1024 * mib, total * 0.12)) return "memory";
  if (disk < 2048 * mib) return "storage";
  return null;
}

// One per daemon. The manager may recycle fixed, non-root integer kernels.
// A physical pool ID is unique for a VM's lifetime, independent of task leases.
export class RustPool {
  constructor(
    runtime,
    {
      limit = 8,
      idleMs = 60000,
      maxUses = 128,
      maxAgeMs = 900000,
      maxDisposals = 4,
      now = () => performance.now(),
      onDispose = () => {},
      onFailure = () => {},
      sleep = delay,
    } = {},
  ) {
    if (
      !nonnegative(limit, 8) ||
      !nonnegative(idleMs, 3600000) ||
      !nonnegative(maxUses, 4096) ||
      !maxUses ||
      !nonnegative(maxAgeMs, 86400000) ||
      !maxAgeMs ||
      !nonnegative(maxDisposals, 4) ||
      !maxDisposals
    )
      throw Error("bad_pool_configuration");
    this.runtime = runtime;
    this.limit = limit;
    this.idleMs = idleMs;
    this.maxUses = maxUses;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.onDispose = onDispose;
    this.onFailure = onFailure;
    this.sleep = sleep;
    this.entries = new Map();
    this.queue = [];
    this.maxDisposals = maxDisposals;
    this.removing = new Set();
    this.blocked = null;
    this.counters = { hits: 0, misses: 0, evicted: 0, retries: 0, failed: 0 };
    this.reasons = {};
  }
  idle() {
    return [...this.entries.values()]
      .filter((e) => e.state === "idle")
      .sort((a, b) => a.last - b.last);
  }
  get passive() {
    return [...this.entries.values()].filter((e) => e.state !== "busy").length;
  }
  borrow(task) {
    if (
      !this.limit ||
      this.closed ||
      this.blocked ||
      task.runtime !== "rust" ||
      (task.phase ?? "map") !== "map" ||
      task.abi !== RUST_ABI ||
      typeof task.reuseKey !== "string" ||
      !/^[a-f0-9]{64}$/.test(task.reuseKey)
    )
      return null;
    this.sweep();
    const key = digest({
      source: task.reuseKey,
      abi: task.abi,
      kernel: task.kernel,
      program: task.program,
      point: this.runtime.rustPoint.id,
    });
    // No await between selecting and reserving an entry.
    let entry = this.idle().findLast((e) => e.key === key);
    if (!entry) {
      const id = randomUUID();
      entry = {
        id,
        key,
        created: this.now(),
        uses: 0,
        scope: { ...this.runtime.labels, awrole: "pool", awslot: id },
      };
      this.entries.set(id, entry);
      this.counters.misses++;
    } else this.counters.hits++;
    entry.state = "busy";
    entry.lease = task.lease;
    entry.uses++;
    return entry;
  }
  release(entry, lease) {
    if (
      this.entries.get(entry.id) !== entry ||
      entry.state !== "busy" ||
      lease !== entry.lease ||
      !entry.vm ||
      !entry.disk
    )
      throw Error("pool_owner");
    entry.state = "idle";
    entry.last = this.now();
    entry.missesAtReturn = this.counters.misses;
    this.sweep();
  }
  async discard(entry, lease) {
    if (entry.state !== "busy" || entry.lease !== lease)
      throw Error("pool_owner");
    entry.state = "deleting";
    await this.remove(entry, "invalid");
  }
  // Snapshot only machines that were idle at the beginning of this scan.
  reconcile(candidates, machines, disks, reason) {
    this.blocked = reason;
    for (const [id, lease] of candidates) {
      const entry = this.entries.get(id);
      if (entry?.state !== "idle" || entry.lease !== lease) continue;
      const vm = machines.find((m) => m.id === entry.vm.id);
      const disk = disks.find((d) => d.id === entry.disk.id);
      if (
        !vm ||
        vm.phase !== "running" ||
        vm.labels?.awslot !== id ||
        !disk ||
        disk.labels?.awslot !== id ||
        disk.frozen
      )
        this.retire(entry, "invalid");
    }
    this.sweep();
  }
  sweep() {
    const now = this.now();
    for (const entry of this.idle()) {
      const reason = this.closed
        ? "shutdown"
        : this.blocked ||
          (entry.uses >= this.maxUses
            ? "uses"
            : now - entry.created >= this.maxAgeMs
              ? "age"
              : now - entry.last >= this.idleMs
                ? "idle"
                : null);
      if (reason) this.retire(entry, reason);
    }
    this.trim(this.limit, "capacity");
  }
  victim(idle = this.idle()) {
    // Among recently used programs, give up a redundant guest first.
    // After a pool's worth of misses without a return, a dormant program
    // loses that preference. A burst of new work can replace the whole pool.
    const counts = new Map();
    const recent = new Set();
    for (const entry of idle) {
      counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1);
      if (this.counters.misses - entry.missesAtReturn < this.limit)
        recent.add(entry.key);
    }
    // idle() is oldest first. That order breaks ties within and across keys.
    const most = Math.max(...counts.values());
    return (
      idle.find((e) => !recent.has(e.key)) ??
      idle.find((e) => counts.get(e.key) === most)
    );
  }
  trim(limit, reason) {
    let idle = this.idle();
    while (idle.length > limit && idle.length) {
      this.retire(this.victim(idle), reason);
      idle = this.idle();
    }
    this.pump();
  }
  retire(entry, reason) {
    if (entry.state !== "idle") return;
    entry.state = "queued";
    this.queue.push([entry, reason]);
  }
  get retiring() {
    return this.queue.length + this.removing.size;
  }
  get deleting() {
    // Wake reservations on the first verified removal, regardless of order.
    return this.removing.size ? Promise.race(this.removing) : null;
  }
  pump() {
    while (
      !this.failed &&
      this.queue.length &&
      this.removing.size < this.maxDisposals
    ) {
      const [entry, reason] = this.queue.shift();
      this.startRemoval(entry, reason);
    }
  }
  startRemoval(entry, reason) {
    entry.state = "deleting";
    const fail = () => {
      if (this.failed) return;
      this.failed = true;
      this.blocked = "cleanup";
      this.onFailure();
    };
    const watchdog = setTimeout(fail, 90000).unref();
    const pending = this.remove(entry, reason)
      .catch(() => {
        // Retain ownership until a new boot verifies a whole-namespace sweep.
        this.counters.failed++;
        fail();
      })
      .finally(() => {
        clearTimeout(watchdog);
        this.removing.delete(pending);
        this.pump();
      });
    this.removing.add(pending);
  }
  async remove(entry, reason) {
    const start = this.now();
    for (let i = 0; ; i++) {
      try {
        await this.runtime.clean(entry.scope, false);
        break;
      } catch (error) {
        if (i === 2) throw error;
        this.counters.retries++;
        await this.sleep(200 * 2 ** i);
      }
    }
    this.runtime.budget?.release(entry.id);
    this.entries.delete(entry.id);
    this.counters.evicted++;
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    this.onDispose(entry.lease, {
      poolId: entry.id,
      reason,
      cleanupMs: Math.round(this.now() - start),
    });
  }
  status() {
    const idle = this.idle();
    return {
      limit: this.limit,
      idleMs: this.idleMs,
      maxUses: this.maxUses,
      idle: idle.length,
      held: this.entries.size - this.passive,
      deleting: this.passive - idle.length,
      maxDisposals: this.maxDisposals,
      removing: this.removing.size,
      keys: new Set(idle.map((e) => e.key)).size,
      idleMiB: idle.length * this.runtime.memory,
      pressure: this.blocked,
      ...this.counters,
      reasons: { ...this.reasons },
    };
  }
  async close() {
    this.closed = true;
    this.sweep();
    while (this.removing.size) await this.deleting;
  }
}
