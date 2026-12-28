import net from "node:net";
import { Admission } from "./admission.mjs";
import { takeTracked, remainingHold } from "./lease-hold.mjs";
import { WorkHistory } from "./starts.mjs";
import { WorkMeter } from "./workload.mjs";
import { assertAuthority } from "../ha/guard.mjs";
import {
  frames,
  send,
  uuid,
  localSocket,
  localWorkerDirectory,
} from "../shared/wire.mjs";
import { safe, isObject, requireThat } from "../shared/spec.mjs";
import { supportsRust, supportsNode } from "./router.mjs";
import {
  countVMs,
  sameLimits,
  sizes,
  validateLimits,
} from "../shared/limits.mjs";

export class WorkerHub {
  constructor(store, queue, worker = "worker-2") {
    this.worker = worker;
    this.store = store;
    this.queue = queue;
    this.last = 0;
    this.active = 0;
    this.slots = 0;
    this.profile = null;
    this.server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.setTimeout(30000, () => socket.destroy());
      this.serve(socket)
        .catch((e) => console.warn("worker channel", e.code || e.name))
        .finally(() => {
          socket.destroy();
          if (socket === this.socket) this.socket = null;
        });
    });
  }
  listen() {
    // Identity is fixed by the socket and its OS permissions, never a
    // self-reported worker name in the handshake.
    return localSocket(
      this.server,
      "queue",
      this.worker === "worker-1" ? localWorkerDirectory : undefined,
    );
  }
  async serve(socket) {
    let boot;
    for await (const msg of frames(socket)) {
      assertAuthority();
      if (!boot) {
        // A worker asks for its persisted shape before creating any Point.
        // This is not a recovery acknowledgement or an online signal.
        if (msg.op === "settings") {
          send(socket, { limits: this.desired ?? null });
          continue;
        }
        requireThat(
          msg.op === "hello" &&
            uuid(msg.boot) &&
            Number.isInteger(msg.slots) &&
            msg.slots > 0 &&
            msg.slots <= 8 &&
            isObject(msg.profile),
          "Expected worker hello",
        );
        safe(msg.profile);
        this.socket?.destroy();
        this.socket = socket;
        boot = msg.boot;
        this.slots = msg.slots;
        this.profile = msg.profile;
        this.inventory = null;
        this.observed = 0;
        this.last = 0;
        this.active = 0;
        this.draining = 0;
        this.pool = null;
        this.limits = null;
        this.admission = new Admission();
        this.meter = new WorkMeter();
        this.lastStart = null;
        this.series = [];
        // A fresh boot certifies only this worker's local Virtax namespace.
        await this.store.recover(boot, this.worker);
        send(socket, { ok: true });
        continue;
      }
      requireThat(
        socket === this.socket &&
          msg.op === "poll" &&
          Array.isArray(msg.leases) &&
          msg.leases.length <= this.slots &&
          msg.leases.every(uuid) &&
          Number.isInteger(msg.draining ?? 0) &&
          (msg.draining ?? 0) >= 0 &&
          (msg.draining ?? 0) + msg.leases.length <= this.slots &&
          Number.isInteger(msg.headroom ?? this.slots) &&
          (msg.headroom ?? 0) >= 0 &&
          Array.isArray(msg.events) &&
          msg.events.length <= 256,
        "Bad worker poll",
      );
      if (msg.limits) {
        const v = msg.limits;
        validateLimits(
          { vmMiB: v.vmMiB, budgetMiB: v.budgetMiB, revision: 0 },
          v.ceilingMiB,
        );
        requireThat(
          v.vmMiB === this.profile.memoryMiB &&
            v.maxVMs === countVMs(v.budgetMiB, v.vmMiB) &&
            msg.leases.length + (msg.draining ?? 0) <= v.maxVMs &&
            Number.isSafeInteger(v.reserved) &&
            v.reserved >= 0 &&
            v.reserved <= v.maxVMs &&
            v.reservedMiB === v.vmMiB * v.reserved,
          "Invalid reservations",
        );
      }
      // Publish one coherent poll before yielding to PG. The previous active
      // count can include exactly the leases now reported as draining.
      this.last = Date.now();
      this.active = msg.leases.length;
      this.draining = msg.draining ?? 0;
      this.pool = msg.pool ?? null;
      this.limits = msg.limits ?? null;
      if (msg.inventory?.checkedAt !== this.inventory?.checkedAt)
        this.observed = this.last;
      this.inventory = msg.inventory ?? null;
      if (this.services) {
        try {
          await this.services.observe(this.worker, msg.services);
          this.services.calls.receive(this.worker, msg.serviceReplies);
        } catch (e) {
          if (this.services.reports.has(this.worker))
            console.warn("Service inventory unavailable", e.code || e.name);
          this.services.reports.delete(this.worker);
        }
      }
      const queued = this.queue?.hasDemand?.() === true;
      const available =
        this.last - this.observed < 12000 &&
        !!this.inventory?.templateReady &&
        !this.inventory.pressure &&
        !this.inventory.orphanedLeases &&
        !this.inventory.untrackedResources &&
        sameLimits(this.limits, this.desired);
      this.admission.update(msg.load, {
        adaptive: this.desired?.adaptive === true,
        max: Math.min(this.slots, this.limits?.maxVMs ?? this.slots),
        used: this.active + this.draining,
        vmMiB: this.limits?.vmMiB ?? this.profile.memoryMiB,
        queued,
        available,
      });
      // Previous admission windows are diagnostic, never lease authority.
      // Retain a bounded host-only trace with no task or VM identifiers.
      const sample = this.admission.sample;
      this.meter.poll(sample, {
        target: this.admission.limit,
        used: this.active + this.draining,
        enabled: !!this.desired?.learned && !!this.limits && available,
        vmMiB: this.limits?.vmMiB,
        ceiling: this.admission.max,
      });
      if (sample && this.limits && this.series.at(-1)?.seq !== sample.seq) {
        const a = this.admission.status(this.active + this.draining);
        this.series.push({
          at: this.last,
          ...sample,
          revision: this.desired?.revision ?? 0,
          adaptive: a.adaptive,
          learned: !!this.desired?.learned,
          ceiling: a.ceiling,
          target: a.target,
          active: this.active,
          draining: this.draining,
          queued,
          excess: a.excess,
          reason: a.reason,
          memoryHold: a.memoryHold,
        });
        if (this.series.length > 240) this.series.shift();
      }
      const owner = { worker: this.worker, boot };
      const cancel = await this.store.heartbeat(msg.leases, owner);
      for (const { lease, event, data, why } of msg.events) {
        requireThat(uuid(lease), "Expected lease");
        if (event === "done") {
          requireThat(
            !why ||
              [
                "worker_error",
                "cleanup_pending",
                "cancelled",
                "deadline",
                "guest_incomplete",
              ].includes(why),
            "Bad worker result",
          );
        } else if (event === "disposed") {
          requireThat(
            isObject(data) &&
              (data.poolId === undefined || uuid(data.poolId)) &&
              [
                "idle",
                "age",
                "uses",
                "capacity",
                "budget",
                "memory",
                "storage",
                "unknown",
                "shutdown",
                "invalid",
                "fresh",
                "cleanup",
              ].includes(data.reason) &&
              (data.poolId
                ? data.reason !== "fresh"
                : data.reason === "fresh") &&
              Number.isSafeInteger(data.cleanupMs) &&
              data.cleanupMs >= 0 &&
              (data.totalMs === undefined ||
                (Number.isSafeInteger(data.totalMs) &&
                  data.totalMs >= data.cleanupMs)),
            "Invalid cleanup receipt",
          );
        } else {
          requireThat(
            ["running", "cleaning", "step"].includes(event) && isObject(data),
            "Invalid progress",
          );
        }
      }
      if (msg.events.length) await this.store.applyEvents(msg.events, owner);
      if (socket !== this.socket) return;
      const worker = this.status();
      // Heartbeats and cleanup acknowledgements still flow during quarantine.
      const room = Math.min(
        (worker.scaling?.target ?? worker.slots) -
          msg.leases.length -
          this.draining,
        msg.headroom ?? this.slots,
      );
      const tasks =
        worker.accepting && room > 0
          ? await takeTracked(
              this,
              room,
              boot,
              supportsRust(worker),
              this.worker,
              msg.headroom ?? this.slots,
            )
          : [];
      if (socket !== this.socket) return;
      if (tasks.length) {
        this.meter.assigned(tasks);
        const start = tasks[0].start;
        if (start) {
          this.admission.start(start);
          this.lastStart = { ...start, at: Date.now() };
          // The guest never needs historical workload data.
          delete tasks[0].start;
        } else if (!this.active && !this.draining) this.lastStart = null;
      }
      this.active = msg.leases.length + tasks.length;
      for (const task of tasks) {
        if (task.runtime === "node") {
          requireThat(supportsNode(worker), "Node project runtime missing");
          continue; // Capture the matching project Point locally, under reservation.
        }
        const source = templates(worker).find(
          (t) => t.runtime === task.runtime && t.available,
        );
        requireThat(source, "Missing local Point");
        task.point = source.point;
      }
      // A configuration edit may race a claim. The already-leased batch
      // always runs under its original policy. Drain it before resizing.
      assertAuthority();
      send(socket, {
        tasks,
        cancel,
        ...(this.services && msg.services
          ? {
              services: this.services.target(this.worker),
              serviceCalls: this.services.calls.take(this.worker),
            }
          : {}),
        limits: tasks.length ? null : (this.desired ?? null),
      });
    }
  }
  status() {
    const seenMs = this.last ? Date.now() - this.last : null;
    const online = !!this.socket && seenMs !== null && seenMs < 5500;
    const inventory =
      online && this.observed && Date.now() - this.observed < 12000
        ? this.inventory
        : null;
    const occupied = online ? this.active + (this.draining ?? 0) : 0;
    const scaling =
      online && this.limits && this.admission
        ? this.admission.status(occupied)
        : null;
    if (scaling) {
      scaling.learned = !!this.desired?.learned;
      if (scaling.learned && this.lastStart) scaling.lastStart = this.lastStart;
    }
    const pending =
      !sameLimits(this.limits, this.desired) ||
      !!(scaling && scaling.adaptive !== (this.desired?.adaptive === true));
    const holdMs = remainingHold(this);
    const accepting =
      holdMs === 0 &&
      inventory?.templateReady === true &&
      !inventory.orphanedLeases &&
      !inventory.untrackedResources &&
      !pending &&
      !inventory.pressure &&
      !scaling?.memoryHold;
    return {
      id: this.worker,
      holdMs,
      online,
      accepting,
      seenMs,
      // Credit existing leases above the new target. This keeps the other
      // worker schedulable while the excess finishes without replacement.
      slots: scaling
        ? Math.max(occupied, scaling.target)
        : Math.min(this.slots, this.limits?.maxVMs ?? this.slots),
      scaling,
      limits: this.limits
        ? {
            ...this.limits,
            cpuSlots: this.slots,
            sizes,
            pending,
            target: this.desired ?? {
              vmMiB: this.limits.vmMiB,
              budgetMiB: this.limits.budgetMiB,
              revision: 0,
              adaptive: false,
              learned: false,
            },
          }
        : null,
      active: online ? this.active : 0,
      draining: online ? (this.draining ?? 0) : 0,
      pool: online ? (this.pool ?? null) : null,
      profile: this.profile,
      inventory,
    };
  }
  close() {
    this.socket?.destroy();
    this.server.close();
  }
}

// Live catalog of worker-owned Virtax Points. The source images stay on the
// owning host. A stale profile is useful for diagnosis but cannot be selected.
export function templates(node) {
  const p = node.profile;
  if (!p) return [];
  const entry = (runtime, point, version, available) => ({
    worker: node.id,
    runtime,
    point,
    version,
    memoryMiB: p.memoryMiB,
    available: !!available,
    reusable: runtime === "rust" && !!node.pool?.limit,
  });
  return [
    ...(p.point ? [entry("python", p.point, p.python, node.accepting)] : []),
    ...(p.node?.point
      ? [entry("node", p.node.point, p.node.version, supportsNode(node))]
      : []),
    ...(p.rust?.point
      ? [entry("rust", p.rust.point, p.rust.abi, supportsRust(node))]
      : []),
  ];
}

// Expose local state for each node. An aggregate inventory must never imply
// that an unreachable worker has no outstanding resources.
export function fleetStatus(nodes) {
  const online = nodes.filter((n) => n.online);
  const ready = nodes.filter((n) => n.accepting);
  const sum = (fn) => nodes.reduce((a, n) => a + fn(n), 0);
  const primary =
    ready.findLast(supportsRust) ??
    ready.at(-1) ??
    online.at(-1) ??
    nodes.at(-1);
  let inventory = null;
  if (
    nodes.length &&
    nodes.every(
      (n) => n.inventory && Number.isFinite(Date.parse(n.inventory.checkedAt)),
    )
  ) {
    inventory = {
      checkedAt: new Date(
        Math.min(...nodes.map((n) => Date.parse(n.inventory.checkedAt))),
      ).toISOString(),
      templateReady: nodes.every((n) => n.inventory.templateReady),
      rustReady: nodes.every((n) => n.inventory.rustReady),
      nodeReady: nodes.some((n) => n.inventory.nodeReady),
      byRuntime: Object.fromEntries(
        ["rust", "python", "node"].map((runtime) => [
          runtime,
          sum((n) => n.inventory.byRuntime?.[runtime] ?? 0),
        ]),
      ),
    };
    for (const name of [
      "machines",
      "guestMiB",
      "poolMachines",
      "poolDisks",
      "points",
      "writableDisks",
      "frozenDisks",
      "orphanedLeases",
      "reapedLeases",
      "untrackedResources",
    ]) {
      inventory[name] = sum((n) => n.inventory[name] ?? 0);
    }
  }
  return {
    nodes,
    registry: nodes.flatMap(templates),
    projects: nodes.flatMap((n) =>
      (n.inventory?.projects ?? []).map((p) => ({ ...p, worker: n.id })),
    ),
    draining: sum((n) => n.draining ?? 0),
    idle: sum((n) => n.pool?.idle ?? 0),
    retiring: sum((n) => n.pool?.deleting ?? 0),
    online: online.length > 0,
    accepting: ready.length > 0,
    degraded: ready.length !== nodes.length,
    slots: sum((n) => (n.online ? n.slots : 0)),
    readySlots: sum((n) => (n.accepting ? n.slots : 0)),
    targetSlots: sum((n) => (n.accepting ? (n.scaling?.target ?? n.slots) : 0)),
    active: sum((n) => n.active),
    seenMs: primary?.seenMs ?? null,
    profile: primary?.profile ?? null,
    inventory,
  };
}

export class WorkerFleet {
  constructor(store, queue, local = process.env.AW_LOCAL_QUEUE === "1") {
    this.store = store;
    this.nodes = (local ? ["worker-1", "worker-2"] : ["worker-2"]).map(
      (id) => new WorkerHub(store, queue, id),
    );
    if (store) store.workloads = new WorkHistory(this.nodes);
  }
  async listen() {
    for (const { worker, ...limits } of (await this.store?.workerLimits()) ??
      []) {
      const node = this.nodes.find((n) => n.worker === worker);
      if (node) node.desired = limits;
    }
    // Keep the controller and remote queue reachable if the optional local
    // socket directory has not been provisioned. Never use a shared fallback.
    const local = this.nodes.find((node) => node.worker === "worker-1");
    const remote = this.nodes.find((node) => node.worker === "worker-2");
    await remote.listen();
    if (!local) return;
    const start = async () => {
      if (this.closed) return;
      try {
        await local.listen();
      } catch (error) {
        if (local.server.listening) local.close();
        if (!this.retry)
          console.warn("Local queue unavailable", error.code ?? error.name);
        if (!this.closed) this.retry = setTimeout(start, 5000).unref();
      }
    };
    await start();
  }
  history(id) {
    const node = this.nodes.find((n) => n.worker === id);
    requireThat(node, "Unknown worker", 404);
    const { online, scaling } = node.status();
    return { id, online, scaling, history: node.series?.slice() ?? [] };
  }
  async configure(id, input) {
    const node = this.nodes.find((n) => n.worker === id);
    requireThat(node, "Unknown worker", 404);
    const state = node.status();
    requireThat(state.online && state.limits, "Worker is unavailable", 409);
    const desired = validateLimits(input, state.limits.ceilingMiB);
    const reserved =
      node.services?.target(id).instances.reduce((n, s) => n + s.vmMiB, 0) ?? 0;
    requireThat(
      desired.budgetMiB + reserved <= state.limits.ceilingMiB,
      "Leave memory for managed services",
      409,
    );
    const saved = await this.store.setLimits(id, desired);
    if ((node.desired?.revision ?? 0) < saved.revision) {
      node.desired = saved;
      node.lastStart = null;
    }
    return {
      worker: id,
      ...saved,
      maxVMs: countVMs(saved.budgetMiB, saved.vmMiB),
    };
  }
  status() {
    return fleetStatus(this.nodes.map((n) => n.status()));
  }
  close() {
    this.closed = true;
    clearTimeout(this.retry);
    for (const node of this.nodes) node.close();
  }
}
