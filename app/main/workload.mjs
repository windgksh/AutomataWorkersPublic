// A host-wide PSI reading is useful evidence only if we can attribute its
// entire interval to one active job. No lease, VM or result is reused here.
import { randomUUID } from "node:crypto";
import { digest } from "../shared/input.mjs";
import { syntaxShape } from "./router.mjs";

const quantile = (list, q) =>
  list.slice().sort((a, b) => a - b)[Math.ceil(q * list.length) - 1];
const round = (n) => Math.round(n * 100) / 100;
const logSize = (n) => Math.floor(Math.log2(Math.max(1, n)));
const kind = (v) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const schema = (v) => {
  if (Array.isArray(v)) return ["list", [...new Set(v.map(kind))].sort()];
  if (v && typeof v === "object")
    return Object.keys(v)
      .sort()
      .map((k) => [k, kind(v[k])]);
  return kind(v);
};
function magnitude(item) {
  if (typeof item === "number") return Math.abs(item);
  if (item && typeof item === "object")
    return Object.values(item).reduce((n, x) => Math.max(n, magnitude(x)), 0);
  return 0;
}

// Only digests and coarse scales belong in the scheduling index. Job names,
// outputs and matching request IDs have no bearing on a resource match.
export async function describeWork(spec, route) {
  const runtime = route?.runtime ?? "python";
  const node = runtime === "node";
  const inputs = spec.items ?? spec.cases.map((c) => c.input);
  const size = inputs.map((x) => Buffer.byteLength(JSON.stringify(x)));
  const peak = inputs.map(magnitude);
  const shape = [...new Set(inputs.map((x) => digest(schema(x))))].sort();
  const program = node
    ? [
        spec.project.repository.toLowerCase(),
        spec.strategy ?? spec.mode ?? "review",
        spec.provision ?? "auto",
        spec.cases.map((c) => [c.input, c.expected]),
        spec.project.packages?.length ?? 0,
      ]
    : runtime === "rust"
      ? [route.kernel, route.plan, !!spec.reuse]
      : await syntaxShape(spec.source);
  const scales = [size, peak].flatMap((values) =>
    [0.5, 0.95].map((q) => logSize(quantile(values, q))),
  );
  if (node)
    scales.push(logSize(Buffer.byteLength(JSON.stringify(spec.project.files))));
  return {
    signature: digest([
      2,
      runtime,
      route?.abi ?? "",
      spec.kind,
      program,
      shape,
      spec.timeout,
    ]),
    scales,
    runtime,
  };
}

export function compatible(a, b) {
  return (
    a.family === b.family &&
    a.scales.length === b.scales.length &&
    a.count <= b.count * 2 &&
    b.count <= a.count * 2 &&
    a.scales.every((n, i) => Math.abs(n - b.scales[i]) <= 1)
  );
}

export function workerShape(node, runtime) {
  const s = node.scaling;
  if (
    !node.accepting ||
    !s?.adaptive ||
    !s.sample ||
    !node.limits?.target.learned
  )
    return null;
  const p = node.profile;
  const version =
    runtime === "node"
      ? p.node?.version
      : runtime === "rust"
        ? p.rust?.abi
        : p.python;
  if (
    !version ||
    (runtime === "rust" && !node.inventory?.rustReady) ||
    (runtime === "node" && !node.inventory?.nodeReady)
  )
    return null;
  return digest([
    node.id,
    s.sample.cpus,
    s.ceiling,
    node.limits.vmMiB,
    version,
    runtime,
  ]);
}

export class WorkMeter {
  constructor() {
    this.windows = [];
    // One opaque period per uninterrupted single-job host. A new worker
    // connection or an overlap invalidates every in-flight observation
    // from the previous period, even if its early windows were quiet.
    this.period = randomUUID();
    this.owner = null;
    this.previous = null;
  }
  assigned(tasks) {
    for (const t of tasks) {
      if (this.owner === null) this.owner = t.job;
      if (this.owner !== t.job) {
        this.owner = false;
        this.period = null;
      }
      // A new job anywhere inside this interval contaminates the whole one,
      // even when its leases finish before the next half-second poll.
      if (this.previous && this.owner !== this.previous.owner)
        this.previous = null;
    }
  }
  poll(sample, { target, used, enabled, vmMiB, ceiling }) {
    if (!enabled || !sample) this.previous = null;
    else if (this.seq !== sample.seq) {
      const p = this.previous;
      if (
        this.owner &&
        p?.owner === this.owner &&
        p.seq + 1 === sample.seq &&
        p.vmMiB === vmMiB &&
        p.ceiling === ceiling &&
        p.cpus === sample.cpus &&
        used > 0
      ) {
        this.windows.push({
          owner: this.owner,
          slots: p.used,
          full: p.used === p.target,
          ceiling,
          vmMiB,
          ...sample,
        });
        if (this.windows.length > 480) this.windows.shift();
      }
      this.seq = sample.seq;
      this.previous =
        used > 0 && this.owner
          ? {
              owner: this.owner,
              seq: this.seq,
              cpus: sample.cpus,
              target,
              used,
              vmMiB,
              ceiling,
            }
          : null;
    }
    // Keep a mixed host quarantined until all its leases and drains finish.
    if (!used) {
      this.owner = this.previous = null;
      this.period ??= randomUUID();
    }
  }
}

function mean(rows) {
  const span = rows.reduce((v, r) => v + r.spanUs, 0);
  const weighted = (key) =>
    round(rows.reduce((v, r) => v + r[key] * r.spanUs, 0) / span);
  return {
    samples: rows.length,
    observedMs: Math.round(span / 1000),
    busy: weighted("busy"),
    wait: round((rows.reduce((v, r) => v + r.waitUs, 0) * 100) / span),
  };
}

export function measureWork(windows, tasks, created, shape) {
  // Review replays do not exist at submission time. Exclude their dependency wait.
  const queue = tasks
    .filter((t) => t.phase !== "replay")
    .map((t) => Math.max(0, +new Date(t.started) - +new Date(created)));
  const result = {
    shape,
    leases: tasks.length,
    queueP95Ms: queue.length ? quantile(queue, 0.95) : null,
    samples: 0,
    observedMs: 0,
    busy: null,
    wait: null,
    levels: [],
    target: null,
    basis: "short",
  };
  // Python reports per-child CPU from wait4. Node's parent CPU excludes its
  // test subprocesses, and Rust has no analogous counter. Never infer sleep
  // time or guest CPU usage from the difference between two wall clocks.
  if (tasks.every((t) => t.metrics.runtime === "python")) {
    const rows = tasks.flatMap((t) => t.rows ?? []);
    if (
      rows.length &&
      rows.every(
        (r) =>
          Number.isFinite(r.cpuMs) &&
          r.cpuMs >= 0 &&
          Number.isFinite(r.durationMs) &&
          r.durationMs >= 0,
      )
    ) {
      result.guestCpuMs = round(rows.reduce((s, r) => s + r.cpuMs, 0));
      result.guestElapsedMs = round(rows.reduce((s, r) => s + r.durationMs, 0));
      if (result.guestElapsedMs > 0) {
        result.guestCpuPct = round(
          (100 * result.guestCpuMs) / result.guestElapsedMs,
        );
        // Very short handlers are dominated by launcher and timer overhead.
        // Distinguish sustained guest work from bursts of host VM setup.
        const useful = rows.filter((r) => r.durationMs >= 100);
        if (useful.length >= 8 && useful.length >= rows.length * 0.8) {
          const low =
            useful.filter((r) => r.cpuMs < r.durationMs * 0.25).length /
            useful.length;
          const high =
            useful.filter((r) => r.cpuMs >= r.durationMs * 0.7).length /
            useful.length;
          if (low >= 0.8 && high < 0.1) result.guestPattern = "waiting";
          else if (high >= 0.8 && low < 0.1) result.guestPattern = "compute";
          else if (high >= 0.2 && low >= 0.2) result.guestPattern = "mixed";
        }
      }
    }
  }
  if (!windows.length) return result;
  Object.assign(result, mean(windows));
  const { cpus, ceiling } = windows[0];
  const base = Math.min(cpus, ceiling);
  const valid = windows.filter(
    (s) => s.full && s.steal < 4 && s.memory < 1 && s.freeMiB >= s.vmMiB,
  );
  const levels = [...new Set(valid.map((s) => s.slots))]
    .sort((a, b) => a - b)
    .map((slots) => {
      const group = valid.filter((s) => s.slots === slots);
      return { slots, ...mean(group), pressured: group.filter(high).length };
    });
  result.levels = levels;
  if (valid.length < 4 || !shape || tasks.length < base * 2) return result;
  const quiet = valid.filter((s) => s.busy < 78 && s.wait < 25);
  const compute = valid.filter((s) => s.busy >= 90 || s.wait >= 42);
  const waiting = result.guestPattern === "waiting";
  // A burst at seven slots need not invalidate stable readings at five.
  // Only recommend an actually observed, well-supported level.
  const best = levels
    .filter(
      (s) =>
        s.samples >= 3 &&
        s.busy < 83 &&
        s.wait < (waiting ? 32 : 30) &&
        (waiting ? s.pressured <= s.samples * 0.1 : !s.pressured),
    )
    .at(-1);
  const pressure = valid.filter(high).length;
  if (
    result.guestPattern === "mixed" ||
    (!result.guestPattern &&
      quiet.length >= 3 &&
      compute.length >= Math.max(3, valid.length * 0.25))
  ) {
    result.basis = "mixed";
  } else if (
    best?.slots > base &&
    result.guestPattern !== "compute" &&
    result.queueP95Ms >= 750 &&
    (waiting || pressure < valid.length * 0.1)
  ) {
    result.target = best.slots;
    result.basis = "headroom";
  } else if (
    pressure >= 3 &&
    pressure >= valid.length * 0.3 &&
    levels.some((s) => s.slots === base - 1 && s.samples >= 3 && s.wait < 42)
  ) {
    result.target = Math.max(1, base - 1);
    result.basis = "pressure";
  } else {
    result.target = base;
    result.basis = "baseline";
  }
  return result;
}
const high = (s) => s.wait >= 65 || (s.busy >= 92 && s.wait >= 42);

export function forecast(profiles, base, ceiling) {
  if (!profiles.length) return { runs: 0, reason: "unseen", target: base };
  const recent = profiles.slice(0, 5);
  const evidence = {
    runs: recent.length,
    busy: round(
      quantile(
        recent.map((x) => x.busy),
        0.5,
      ),
    ),
    wait: round(
      quantile(
        recent.map((x) => x.wait),
        0.5,
      ),
    ),
    queueP95Ms: quantile(
      recent.map((x) => x.queueP95Ms),
      0.5,
    ),
  };
  // Do not average incompatible workloads into an optimistic start.
  if (
    recent.some(
      (p) => p.basis === "mixed" || !Number.isInteger(p.target) || p.target < 1,
    ) ||
    (recent.some((p) => p.target > base) &&
      recent.some((p) => p.target <= base))
  )
    return { ...evidence, target: base, reason: "conflict" };
  const target = Math.min(
    ceiling,
    base + (recent.length === 1 ? 2 : 3),
    quantile(
      recent.map((x) => x.target),
      0.5,
    ),
  );
  return {
    ...evidence,
    target,
    reason: target === base ? "baseline" : "history",
  };
}
