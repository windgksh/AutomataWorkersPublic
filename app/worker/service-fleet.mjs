import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ServicePoints, version } from "./service-points.mjs";
import { digest } from "../shared/input.mjs";
import { uuid } from "../shared/wire.mjs";
import { serviceRoom, validTarget } from "../shared/service-policy.mjs";
import { hostMemory } from "./budget.mjs";
import { Runtime } from "./virtax.mjs";
const timed = (ms) => ({ signal: AbortSignal.timeout(ms) });
const mib = 1024 * 1024;
const key = (s) => s.uid + "/" + s.slot;
const empty = { revision: -1, instances: [], machines: 0, writableDisks: 0 };

async function sample(c, vm, s, values = [23, 3]) {
  const { profile, expiresAt } = s;
  const remaining =
    expiresAt === null
      ? 0
      : Math.min(86400, Math.ceil((expiresAt - Date.now()) / 1000));
  if (expiresAt !== null && remaining <= 0) throw Error("expired");
  const pipe = await c.machine.tunnel(vm, 17779, timed(4500));
  try {
    await pipe.write(JSON.stringify([profile, remaining, values]) + "\n");
    await pipe.end();
    let reply = "";
    for await (const part of pipe.output) {
      reply += Buffer.from(part).toString("utf8");
      if (reply.length > 4096) throw Error("response_size");
    }
    const r = JSON.parse(reply);
    if (
      r.service !== profile ||
      r.result !==
        (profile === "orders"
          ? values[0] * values[1]
          : values.every((v) => v >= 0)) ||
      !r.system?.python ||
      !r.system?.os ||
      !Number.isInteger(r.requests)
    )
      throw Error("bad_service_probe");
    return {
      system: r.system,
      requests: r.requests,
      started: r.started,
      probe: r.result,
    };
  } finally {
    await pipe.close().catch(() => {});
  }
}

// Independent ownership, transport and inventory. Never sweep the job pool.
// A stopped controller cannot extend a temporary VM's deadline.
export class ServiceFleet {
  constructor(
    local,
    budget,
    runtime = new Runtime(local ? "aw-managed-1" : "aw-managed-2"),
  ) {
    this.runtime = runtime;
    this.budget = budget;
    this.points = new ServicePoints(runtime);
    this.live = new Map();
    this.replies = [];
    this.calls = new Set();
    this.report = { ...empty };
    this.failures = new Map();
  }
  accept(target) {
    if (
      this.closed ||
      !validTarget(target) ||
      target.revision < (this.wanted?.revision ?? 0)
    )
      return;
    const changed = !this.wanted || this.wanted.revision !== target.revision;
    this.wanted = target;
    if (changed) this.wake();
  }
  dispatch(calls) {
    if (this.closed || !Array.isArray(calls) || calls.length > 4) return;
    for (const call of calls) {
      if (!uuid(call?.id) || this.calls.size >= 4 || this.replies.length >= 8)
        continue;
      const { id, uid, vm, revision, values } = call;
      const item = this.live.get(vm);
      const respond = (result) => this.replies.push({ id, vm, result });
      if (
        !item ||
        revision !== this.wanted?.revision ||
        revision !== this.report.revision ||
        this.report.error ||
        item.s.uid !== uid ||
        !Array.isArray(values) ||
        values.length !== 2 ||
        !values.every((x) => Number.isInteger(x) && Math.abs(x) <= 100000)
      ) {
        respond(null);
        continue;
      }
      const p = sample(this.runtime.c, item.vm, item.s, values)
        .then(
          (r) => respond(r.probe),
          () => respond(null),
        )
        .finally(() => this.calls.delete(p));
      this.calls.add(p);
    }
  }
  wake() {
    if (this.closed || this.pending || !this.wanted) return;
    clearTimeout(this.timer);
    const target = this.wanted;
    this.pending = this.sync(target)
      .then((report) => {
        this.report = report;
      })
      .catch((e) => {
        if (!this.report.error)
          console.warn(
            "Managed guest reconciliation pending",
            e.failure?.code || e.name,
          );
        this.report = { ...this.report, error: "reconciliation_pending" };
      })
      .finally(() => {
        this.pending = null;
        if (this.closed) return;
        const next =
          this.wanted.revision !== target.revision
            ? 0
            : this.report.error
              ? 2500
              : this.wanted.instances.length
                ? 1400
                : 15000;
        this.timer = setTimeout(() => this.wake(), next).unref();
      });
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending;
    await Promise.allSettled([...this.calls]);
    // Healthy persistent services are adopted after the next worker boot.
    await this.runtime.c?.close();
  }
  async create(s, point, revision) {
    const r = this.runtime;
    const labels = {
      ...r.labels,
      awrole: "service",
      awuid: s.uid,
      awslot: String(s.slot),
      awrun: randomUUID(),
      awprofile: s.profile,
      awpoint: digest(point.id).slice(0, 16),
      awbuild: version,
    };
    const disk = await r.c.disk.copy(point.disks.boot, {
      labels,
      wait: true,
      ...timed(18000),
    });
    const from = await r.c.image.point(point, { disk, ...timed(10000) });
    if (
      this.closed ||
      this.wanted.revision !== revision ||
      (s.expiresAt !== null && s.expiresAt <= Date.now())
    ) {
      await r.clean(labels, false);
      return;
    }
    const vm = await r.c.machine.create({ labels, from });
    if (Number(vm.memory) !== s.vmMiB * mib) throw Error("service_memory");
    await r.c.machine.until(vm, "running", timed(25000));
    return vm;
  }
  async sync(target) {
    const r = this.runtime;
    if (!r.c) await r.open();
    const current = () =>
      target.instances.filter(
        (s) => s.expiresAt === null || s.expiresAt > Date.now(),
      );
    const list = async () =>
      Promise.all(["machine", "disk"].map((k) => r.owned(k)));
    const [machines, disks] = await list();
    const desired = new Map(current().map((s) => [key(s), s]));
    const kept = new Map();
    // Only complete, controller-issued ownership labels qualify for removal.
    const tags = (x) => {
      const l = x.labels;
      if (
        l?.awapp !== r.labels.awapp ||
        l.awrole !== "service" ||
        !uuid(l.awuid) ||
        !uuid(l.awrun) ||
        !/^[0-7]$/.test(l.awslot)
      )
        throw Error("unowned_service_resource");
      return l;
    };
    for (const item of [...machines, ...disks]) tags(item);
    const remove = async (l) =>
      r.clean(
        { ...r.labels, awrole: "service", awuid: l.awuid, awrun: l.awrun },
        false,
      );
    const vmRuns = new Set(machines.map((m) => tags(m).awrun));
    for (const d of disks)
      if (!vmRuns.has(tags(d).awrun)) await remove(tags(d));
    for (const m of machines) {
      const l = tags(m),
        id = l.awuid + "/" + l.awslot;
      const s = desired.get(id);
      if (
        !s ||
        kept.has(id) ||
        l.awbuild !== version ||
        s.profile !== l.awprofile ||
        Number(m.memory) !== s.vmMiB * mib ||
        m.phase !== "running"
      ) {
        await remove(l);
        this.failures.delete(m.id);
      } else kept.set(id, m);
    }
    const budget = this.budget();
    const cap = serviceRoom(budget.budgetMiB, budget.ceilingMiB);
    const total = current().reduce((n, s) => n + s.vmMiB, 0);
    if (total > cap) throw Error("insufficient_service_memory");
    const entries = current(),
      sizes = new Set(entries.map((s) => s.vmMiB));
    await this.points.prune(sizes);
    const missing = entries.filter((s) => !kept.has(key(s)));
    if (missing.length) {
      const h = hostMemory();
      const commitment = missing.reduce((n, s) => n + s.vmMiB, 0);
      if (h.availableMiB < h.reserveMiB + commitment)
        throw Error("host_pressure");
    }
    const aborted = () =>
      this.closed || this.wanted.revision !== target.revision;
    const points = new Map();
    const all = async (tasks) => {
      const results = await Promise.allSettled(tasks);
      const error = results.find((r) => r.status === "rejected");
      if (error) throw error.reason;
      return results.map((r) => r.value);
    };
    if (!aborted())
      await all(
        [...new Set(missing.map((s) => s.vmMiB))].map(async (size) => {
          const point = await this.points.prepare(size);
          points.set(size, point);
        }),
      );
    const handles = new Map();
    const instances = (
      await all(
        entries.map(async (s) => {
          if (aborted() || (s.expiresAt !== null && s.expiresAt <= Date.now()))
            return;
          const prior = kept.get(key(s));
          const vm =
            prior ??
            (await this.create(s, points.get(s.vmMiB), target.revision));
          if (!vm) return;
          const info = {
            ...s,
            vm: digest(vm.id).slice(0, 16),
            point: tags(vm).awpoint,
            build: version,
          };
          try {
            if (!prior) await wait(30);
            const status = await sample(r.c, vm, s);
            this.failures.delete(vm.id);
            handles.set(info.vm, { vm, s });
            return { ...info, ...status, ready: true };
          } catch {
            const failures = (this.failures.get(vm.id) ?? 0) + 1;
            if (failures >= 3) {
              await remove(tags(vm));
              this.failures.delete(vm.id);
            } else this.failures.set(vm.id, failures);
            return { ...info, ready: false };
          }
        }),
      )
    ).filter(Boolean);
    this.live = handles;
    const templates = await this.points.inspect();
    const [live, remaining] = await list();
    for (const instance of instances) {
      const machine = live.find(
        (m) => digest(m.id).slice(0, 16) === instance.vm,
      );
      const copies = machine
        ? remaining.filter(
            (d) => !d.frozen && tags(d).awrun === tags(machine).awrun,
          )
        : [];
      if (copies.length !== 1) throw Error("unconfirmed_service_disk");
      instance.disk = digest(copies[0].id).slice(0, 16);
    }
    return {
      revision: target.revision,
      instances,
      machines: live.length,
      templates,
      writableDisks: remaining.filter((d) => !d.frozen).length,
      checkedAt: new Date().toISOString(),
    };
  }
}
