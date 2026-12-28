import { uuid } from "../shared/wire.mjs";
import { pressure } from "./pool.mjs";
import { hostMemory } from "./budget.mjs";

// The exclusive worker owns this namespace. A late Virtax operation can finish
// after a cancelled request already saw an empty inventory. Observe the orphan
// across multiple scans before reaping only that exact task lease.
export class ResourceMonitor {
  constructor(runtime, active, now = () => performance.now()) {
    this.runtime = runtime;
    this.active = active;
    this.now = now;
    this.suspects = new Map();
    this.reaped = 0;
  }
  async inspect() {
    const r = this.runtime;
    const activeAtStart = new Set(this.active.keys());
    const knownPools = new Set(r.pool?.entries.keys() ?? []);
    const idle = r.pool?.idle().map((e) => [e.id, e.lease]);
    const scopes = new Set(r.projects?.scopes);
    const knownPoints = new Set(
      r.projects
        ?.report()
        .map((p) => p.point)
        .filter(Boolean),
    );
    const snapshot = await r.resources();
    const [machines, , disks] = snapshot;
    const report = await r.inventory(snapshot);
    let reason = null;
    const host = r.budget ? hostMemory() : null;
    if (r.pool || r.budget) {
      const [node] = await r.c.node.list({ kind: "worker" });
      reason =
        host && host.availableMiB < host.reserveMiB + r.budget.vmMiB
          ? "memory"
          : pressure(node);
      r.pool?.reconcile(idle, machines, disks, reason);
    }
    const swept = await r.projects?.sweep(reason, knownPoints, snapshot[1]);
    const now = this.now();
    const seen = new Map();
    let untracked = 0;
    for (const x of [
      ...machines,
      ...disks.filter((d) => !d.frozen),
      ...snapshot[1].filter((p) => p.labels?.awrole === "project"),
    ]) {
      const tag = x.labels;
      if (tag?.awapp !== r.labels.awapp) continue;
      if (tag.awrole === "project" && uuid(tag.awslot)) {
        if (scopes.has(tag.awslot) || r.projects?.scopes.has(tag.awslot))
          continue;
        const key = "project/" + tag.awslot;
        seen.set(key, this.suspects.get(key) ?? now);
        continue;
      }
      if (tag.awrole === "pool" && uuid(tag.awslot)) {
        if (knownPools.has(tag.awslot) || r.pool?.entries.has(tag.awslot))
          continue;
        const key = "pool/" + tag.awslot;
        seen.set(key, this.suspects.get(key) ?? now);
        continue;
      }
      if (tag.awrole !== "task" || !uuid(tag.awlease)) {
        untracked++;
        continue;
      }
      const lease = tag.awlease;
      if (activeAtStart.has(lease) || this.active.has(lease)) continue;
      seen.set(lease, this.suspects.get(lease) ?? now);
    }
    this.suspects = seen;
    let changed = !!swept;
    for (const [lease, since] of seen) {
      const projectId = lease.startsWith("project/") ? lease.slice(8) : null;
      const poolId = lease.startsWith("pool/") ? lease.slice(5) : null;
      if (
        now - since < 5000 ||
        (projectId && r.projects?.scopes.has(projectId)) ||
        (poolId ? r.pool?.entries.has(poolId) : this.active.has(lease))
      )
        continue;
      await r.clean(
        {
          ...r.labels,
          ...(projectId
            ? { awrole: "project", awslot: projectId }
            : poolId
              ? { awrole: "pool", awslot: poolId }
              : { awrole: "task", awlease: lease }),
        },
        !!projectId,
      );
      seen.delete(lease);
      this.reaped++;
      changed = true;
    }
    return {
      ...(changed ? await r.inventory() : report),
      orphanedLeases: seen.size,
      reapedLeases: this.reaped,
      untrackedResources: untracked,
      ...(host ? { host, pressure: reason } : {}),
    };
  }
}
