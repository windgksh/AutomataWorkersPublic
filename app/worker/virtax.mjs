import { connect, MiB } from "virtax";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { safe, digest } from "../shared/spec.mjs";
import {
  NODE_ABI,
  NODE_MIN_MIB,
  validReport,
} from "../shared/node-project.mjs";
import {
  captureNode,
  ProjectPoints,
  nodeVersion,
  nodeImage,
} from "./node-projects.mjs";
import { sizes } from "../shared/limits.mjs";
import { encodeNative, kernels, RUST_ABI } from "../shared/native.mjs";
const python = readFileSync(new URL("./guest.py", import.meta.url), "utf8");
export const imageRef =
  "docker.io/library/python@sha256:8c37df459620ab644e3142a181e01740087b8ad1b0fe52b82529949098fb8e10";
const py = "/usr/local/bin/python3";
const elapsed = (t) => Math.round(performance.now() - t);
const timed = (ms, signal) => ({
  signal: signal
    ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
    : AbortSignal.timeout(ms),
});
const decode = (data) => new TextDecoder().decode(data);
const workerKey = () =>
  process.env.VIRTAX_API_KEY ||
  readFileSync(process.env.CREDENTIALS_DIRECTORY + "/virtax", "utf8").trim();

async function execute(c, vm, task, signal, event, start) {
  const { source, inputs, timeout } = task;
  const rust = task.runtime === "rust";
  const request = rust
    ? encodeNative(task)
    : JSON.stringify(
        task.runtime === "node"
          ? {
              variant: task.node.variant,
              inputs,
              timeout,
              ...(task.node.direct ? { workspace: task.node.workspace } : {}),
            }
          : { source, inputs, timeout },
      ) + "\n";
  const limit = timed(6000 + timeout * 1000 * inputs.length, signal);
  const pipe = await c.machine.tunnel(vm, 17777, limit);
  const rows = [];
  try {
    await pipe.write(request);
    await pipe.end();
    let buf = Buffer.alloc(0);
    for await (const chunk of pipe.output) {
      buf = Buffer.concat([buf, chunk]);
      let nl;
      while ((nl = buf.indexOf(10)) >= 0) {
        if (nl > 16384 || rows.length >= inputs.length)
          throw Error("invalid_guest_frame");
        const row = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        buf = buf.subarray(nl + 1);
        if (
          typeof row?.ok !== "boolean" ||
          !Number.isFinite(row.durationMs) ||
          !Number.isInteger(row.pid) ||
          (task.runtime === "node" &&
            (!row.ok || !validReport(row.value, inputs[rows.length]))) ||
          (rust &&
            (row.ok
              ? !Number.isSafeInteger(row.value)
              : row.error !== "timeout"))
        )
          throw Error("invalid_guest_frame");
        const item = {
          ok: row.ok,
          ...(row.ok
            ? { value: row.value ?? null }
            : { error: String(row.error).slice(0, 450).toWellFormed() }),
          log: String(row.log ?? "")
            .slice(0, 1024)
            .toWellFormed(),
          pid: row.pid,
          durationMs: row.durationMs,
          cpuMs: row.cpuMs,
          peakKiB: row.peakKiB,
          receivedMs: elapsed(start),
        };
        try {
          safe(item);
          rows.push(item);
        } catch {
          rows.push({
            ok: false,
            error: "unsupported_json_output",
            log: "",
            pid: row.pid,
            durationMs: row.durationMs,
          });
        }
        if (inputs.length > 1) event("step", { completed: rows.length });
      }
      if (buf.length > 16384) throw Error("guest_output_limit");
    }
    if (rows.length !== inputs.length || buf.length)
      throw Error("guest_incomplete");
    return rows;
  } finally {
    await pipe.close().catch(() => {});
  }
}

export class Runtime {
  constructor(namespace, memory = 128) {
    if (!/^[a-z][a-z0-9-]{2,32}$/.test(namespace) || !sizes.includes(memory))
      throw Error("bad runtime config");
    this.labels = { awapp: namespace };
    this.memory = memory;
  }
  async owned(kind, labels = this.labels) {
    const list = await this.c[kind].list({ labels });
    return list.filter((item) =>
      Object.entries(labels).every(([k, v]) => item.labels?.[k] === v),
    );
  }
  async resources() {
    return Promise.all(
      ["machine", "point", "disk"].map((kind) => this.owned(kind)),
    );
  }
  async inventory(resources) {
    const [machines, points, disks] = resources ?? (await this.resources());
    // The frozen boot disk is created by capture. Virtax 0.1.22 does not copy
    // Point labels onto it. Count only explicitly referenced template disks.
    const byId = new Map(disks.map((d) => [d.id, d]));
    for (const p of points) {
      const boot = p.disks?.boot;
      if (!boot || byId.has(boot.id ?? boot)) continue;
      const disk = await this.c.disk.get(boot);
      byId.set(disk.id, disk);
    }
    return {
      checkedAt: new Date().toISOString(),
      machines: machines.length,
      guestMiB: machines.reduce(
        (sum, vm) => sum + Number(vm.memory) / (1024 * 1024),
        0,
      ),
      ...(this.projects ? { projects: this.projects.report() } : {}),
      byRuntime: {
        node: machines.filter((m) => m.labels?.awruntime === "node").length,
        rust: machines.filter((m) => m.labels?.awruntime === "rust").length,
        python: machines.filter((m) => m.labels?.awruntime === "python").length,
      },
      points: points.length,
      writableDisks: disks.filter((d) => !d.frozen).length,
      poolMachines: machines.filter((m) => m.labels?.awrole === "pool").length,
      poolDisks: disks.filter((d) => !d.frozen && d.labels?.awrole === "pool")
        .length,
      frozenDisks: [...byId.values()].filter((d) => d.frozen).length,
      templateReady: !!this.point && points.some((p) => p.id === this.point.id),
      nodeReady:
        !!this.nodePoint && points.some((p) => p.id === this.nodePoint.id),
      rustReady:
        !!this.rustPoint && points.some((p) => p.id === this.rustPoint.id),
    };
  }
  async remove(vm) {
    const now = await this.c.machine.get(vm);
    if (
      now.wanted !== now.phase ||
      !["stopped", "hibernated"].includes(now.phase)
    ) {
      const state = await this.c.machine.stop(vm, {
        force: true,
        wait: true,
        ...timed(12000),
      });
      if (!("arrived" in state)) throw Error("stop_failed");
    }
    await this.c.machine.remove(vm, { disks: "boot" });
  }
  async clean(labels = this.labels, includeTemplate = true) {
    if (labels.awapp !== this.labels.awapp) throw Error("foreign_namespace");
    const kinds = includeTemplate
      ? ["machine", "point", "disk"]
      : ["machine", "disk"];
    for (let pass = 0; pass < 6; pass++) {
      for (const k of kinds)
        for (const obj of await this.owned(k, labels)) {
          try {
            if (k === "machine") await this.remove(obj);
            else if (k !== "disk" || !obj.frozen) await this.c[k].remove(obj);
          } catch (e) {
            if (pass >= 4) console.warn("reap", k, e.failure?.code ?? "retry");
          }
        }
      const count = await Promise.all(
        kinds.map(async (k) => (await this.owned(k, labels)).length),
      );
      if (count.every((n) => !n))
        return Object.fromEntries(kinds.map((k, i) => [k, count[i]]));
      await wait(200 * (pass + 1));
    }
    throw new Error("cleanup_pending");
  }
  async capture(rust) {
    const labels = {
      ...this.labels,
      awrole: rust ? "rust-template" : "template",
      awruntime: rust ? "rust" : "python",
    };
    const bytes = rust
      ? readFileSync(new URL("./aw-native", import.meta.url))
      : null;
    const image = await this.c.image.oci(imageRef, {
      labels,
      architecture: "x86-64",
      ...timed(180000),
    });
    const base = await this.c.machine.create({
      labels,
      from: image,
      cpus: 1,
      memory: MiB(this.memory),
      command: rust ? ["/bin/sh"] : [py],
      args: rust
        ? [
            "-ec",
            "until test -e /tmp/aw-start; do sleep 0.05; done; exec /usr/local/bin/aw-native",
          ]
        : ["-I", "-S", "-B", "-u", "-c", python],
    });
    await this.c.machine.until(base, "running", timed(30000));
    if (rust) {
      const file = await this.c.machine.fs.write(
        base,
        "/usr/local/bin/aw-native",
        bytes,
        { mode: 0o755 },
      );
      if (file.size !== bytes.length) throw Error("native_upload");
      await this.c.machine.fs.write(base, "/tmp/aw-start", "ready");
    }
    const probe = await this.c.machine.exec(
      base,
      [
        "/bin/sh",
        "-ec",
        "for i in $(seq 1 80);do if [ -s /tmp/aw-ready ];then cat /tmp/aw-ready; exit 0;fi;sleep 0.1;done;exit 55",
      ],
      { timeout: 10, ...timed(12000) },
    );
    if (probe.code !== 0)
      throw Error("guest_setup_" + decode(probe.errors).slice(-220));
    const version = decode(probe.output).trim();
    if (rust && version !== "aw-integer-v" + RUST_ABI)
      throw Error("native_abi");
    const check = await this.c.machine.exec(
      base,
      [
        "/bin/sh",
        "-ec",
        'set -o pipefail; test -z "$(ip route show default)"; test -z "$(ip -6 route show default)"; ip link show | awk \'/^[0-9]+:/ && $2 != "lo:" && /[<,]UP[,>]/ {exit 1}\'; mkdir -p /work; chown 65534:65534 /work; sync',
      ],
      { timeout: 5, ...timed(10000) },
    );
    if (check.code !== 0) throw Error("guest_network_check");
    const point = await this.c.machine.capture(
      base,
      { labels },
      { wait: true, ...timed(60000) },
    );
    await this.remove(base);
    return { point, version };
  }
  async open() {
    this.c = await connect({
      endpoint: process.env.VIRTAX_API ?? "127.0.0.1",
      apiKey: workerKey(),
    });
  }
  async prepareNode() {
    if (this.memory < NODE_MIN_MIB) throw Error("Node guest needs more memory");
    const labels = {
      ...this.labels,
      awrole: "node-template",
      awruntime: "node",
    };
    const start = performance.now();
    try {
      this.nodePoint = await captureNode(this, labels);
      this.projects = new ProjectPoints(this);
      return {
        abi: NODE_ABI,
        version: nodeVersion,
        image: nodeImage,
        point: this.nodePoint.id,
        setupMs: elapsed(start),
      };
    } catch (e) {
      this.nodePoint = null;
      this.projects = null;
      try {
        await this.clean(labels);
      } catch (cause) {
        throw new Error("cleanup_pending", { cause });
      }
      throw e;
    }
  }
  async prepare({ rust = false, node = false } = {}) {
    const t = performance.now();
    await this.open();
    // Exclusive namespace, held by just this one worker daemon. Reap the previous boot after a crash.
    await this.clean();
    this.rustPoint = null;
    const primary = await this.capture(false);
    this.point = primary.point;
    this.profile = {
      point: this.point.id,
      cpus: 1,
      memoryMiB: this.memory,
      python: primary.version,
      setupMs: elapsed(t),
      image: imageRef,
    };
    if (rust) {
      const start = performance.now();
      try {
        const native = await this.capture(true);
        this.rustPoint = native.point;
        // Advertise the capability only once the real clone, tunnel, child
        // and cleanup path have all succeeded, including negative division.
        const sample = await this.run(
          {
            lease: randomUUID(),
            runtime: "rust",
            kernel: "integer",
            abi: RUST_ABI,
            program: ["v0", "c3", "div"],
            inputs: [[-4], [9]],
            timeout: 3,
          },
          AbortSignal.timeout(45000),
          () => {},
        );
        if (
          sample.rows[0]?.value !== -2 ||
          sample.rows[1]?.value !== 3 ||
          !sample.metrics.reclaimed
        )
          throw Error("native_probe");
        this.profile.rust = {
          abi: RUST_ABI,
          point: native.point.id,
          setupMs: elapsed(start),
        };
      } catch (e) {
        this.rustPoint = null;
        // This runs before the first lease. Never leave a failed probe alive.
        await this.clean({ ...this.labels, awrole: "task" }, false);
        await this.clean({ ...this.labels, awrole: "rust-template" });
        console.warn(
          "Rust template unavailable, retaining Python",
          e.failure?.code || e.code || e.name,
        );
      }
    }
    this.nodePoint = null;
    this.projects = null;
    if (node && this.memory >= NODE_MIN_MIB) {
      try {
        this.profile.node = await this.prepareNode();
      } catch (e) {
        if (e.message === "cleanup_pending") throw e;
        console.warn(
          "Node template unavailable",
          e.failure?.code || e.code || e.name,
        );
      }
    }
    return this.profile;
  }
  async run(task, signal, event, publish) {
    const { lease, runtime = "python", phase = "map" } = task;
    // Keep the template local to this lease. All runtimes share the
    // same bounded pool of slots and can start concurrently.
    const node = runtime === "node";
    let point = runtime === "rust" ? this.rustPoint : node ? null : this.point;
    let project;
    const t = performance.now(),
      fresh = { ...this.labels, awrole: "task", awlease: lease };
    const metrics = {
      runtime,
      point: point?.id ?? null,
      memoryMiB: this.memory,
      ...(runtime === "rust" ? { kernel: task.kernel } : {}),
      ...(task.routeReason ? { routeReason: task.routeReason } : {}),
    };
    const rows = [];
    // Cumulative copyMs/startMs are retained for old clients. Differences
    // from the same monotonic clock add up to the displayed cold start.
    const startup = {};
    let last = 0;
    const boundary = (name) => {
      const at = elapsed(t);
      startup[name] = at - last;
      last = at;
      return at;
    };
    let vm,
      entry,
      returned = false;
    try {
      signal.throwIfAborted();
      if (
        (node ? !this.projects || phase === "map" || !task.node : !point) ||
        (task.point !== undefined && task.point !== point?.id) ||
        !["rust", "python", "node"].includes(runtime) ||
        !["map", "baseline", "candidate", "replay"].includes(phase) ||
        (runtime === "rust" &&
          (!kernels.includes(task.kernel) || phase !== "map")) ||
        (runtime === "python" && typeof task.source !== "string")
      )
        throw Error("runtime_unavailable");
      // Only bounded internal categories are visible on Virtax resources.
      // Cleanup always uses the stable identity, even if these labels change.
      entry = this.pool?.borrow(task);
      const labels = {
        ...(entry?.scope ?? fresh),
        awruntime: runtime,
        awphase: phase,
        ...(runtime === "rust" ? { awkernel: task.kernel } : {}),
      };
      if (entry) {
        metrics.poolId = entry.id;
        metrics.poolHit = !!entry.vm;
        metrics.use = entry.uses;
      }
      if (entry?.vm) {
        if (this.budget && !this.budget.ids.has(entry.id))
          throw Error("missing_reservation");
        vm = entry.vm;
        metrics.disk = entry.disk.id;
        metrics.copyMs = 0;
      } else {
        if (this.budget) {
          await this.budget.acquire(entry?.id ?? lease, this.pool, signal);
          metrics.reservedMiB = this.budget.report().reservedMiB;
          metrics.budgetMiB = this.budget.budgetMiB;
        }
        boundary("reserveMs");
        if (node) {
          project = await this.projects.acquire(task.node, {
            scope: task.cacheScope,
            phase,
            job: task.job,
          });
          signal.throwIfAborted();
          point = project.point;
          Object.assign(metrics, {
            point: point.id,
            parentPoint: this.nodePoint.id,
            projectKey: project.key,
            projectCache: project.cache,
            ...(task.node.replayWindowMs === undefined
              ? {}
              : { replayWindowMs: task.node.replayWindowMs }),
            files: task.inputs.length,
            workspaceDigest: digest(task.node.workspace),
            variantDigest: digest(task.node.variant),
            nodeVersion,
          });
          boundary("projectMs");
        }
        const disk = await this.c.disk.copy(point.disks.boot, {
          labels,
          wait: true,
          ...timed(18000, signal),
        });
        metrics.disk = disk.id;
        metrics.copyMs = boundary("diskMs");
        const from = await this.c.image.point(point, {
          disk,
          ...timed(10000, signal),
        });
        boundary("pointMs");
        signal.throwIfAborted();
        vm = await this.c.machine.create({ from, labels });
        boundary("createMs");
        if (Number(vm.memory) !== this.memory * 1024 * 1024)
          throw Error("guest_memory_mismatch");
        await this.c.machine.until(vm, "running", timed(20000, signal));
        if (entry) Object.assign(entry, { vm, disk });
      }
      metrics.vm = vm.id;
      if (entry && metrics.poolHit) metrics.startMs = elapsed(t);
      else {
        metrics.startMs = boundary("runningMs");
        metrics.startup = startup;
      }
      event("running", { ...metrics });
      rows.push(...(await execute(this.c, vm, task, signal, event, t)));
      metrics.resultMs = elapsed(t);
      signal.throwIfAborted();
      if (entry && rows.every((row) => row.ok)) {
        metrics.totalMs = metrics.resultMs;
        metrics.reclaimed = false;
        metrics.disposition = "pooled";
        this.pool.release(entry, lease);
        returned = true;
      }
    } catch (e) {
      e.metrics = metrics;
      throw e;
    } finally {
      if (!returned) {
        event("cleaning", { ...metrics });
        // Only the worker daemon publishes early. Probes still await full
        // cleanup. No failed or partial execution can enter the idle pool.
        if (
          !node &&
          publish &&
          metrics.resultMs != null &&
          !signal.aborted &&
          !entry
        ) {
          publish({
            rows,
            metrics: { ...metrics, disposition: "deleting", reclaimed: false },
          });
        }
        const before = performance.now();
        if (entry) await this.pool.discard(entry, lease);
        else {
          if (vm)
            try {
              await this.remove(vm);
            } catch {
              /* verify by lease below */
            }
          await this.clean(fresh, false);
          project?.release();
          if (this.projects?.failed) throw Error("cleanup_pending");
          this.budget?.release(lease);
        }
        metrics.cleanupMs = elapsed(before);
        metrics.totalMs = elapsed(t);
        metrics.reclaimed = true;
      }
    }
    return { rows, metrics };
  }
  async close() {
    if (!this.c) return;
    try {
      await this.pool?.close();
      return await this.clean();
    } finally {
      await this.c.close();
    }
  }
}
