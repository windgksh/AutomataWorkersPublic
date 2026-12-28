// Three policies, equal workload, all six orders. Operator-only and opt-in.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { digest } from "../app/shared/input.mjs";
import { median, quantile } from "../app/cli/matrix-receipts.mjs";
import { uuid } from "../app/shared/wire.mjs";
import { read, readMatrix } from "./matrix-reader.mjs";
import { measure } from "./node-pressure.mjs";
import { sweep, rounds } from "./node-sweep.mjs";
import {
  idle,
  workers,
  trace,
  mixed,
  windows,
  overview,
} from "./adaptive-work.mjs";

export const orders = rounds.map((row) =>
  row.map((n) => (n === 6 ? "auto" : n)),
);

const write = (path, val) =>
  writeFileSync(path, JSON.stringify(val) + "\n", { mode: 0o600, flag: "wx" });
const corpus = () =>
  read(new URL("../results/node-matrix.json", import.meta.url)).inputs;
const policy = (n) =>
  n === "auto" ? "adaptive" : n === 4 ? "fixed8" : "fixed16";

export function describe(run) {
  // Keep complete host intervals inside the central part of the trial.
  // Admission timestamps are controller receipts, not exact guest events.
  const core = run.windows.flatMap((rows) =>
    rows.filter(
      (r) => r.ms - r.spanUs / 1000 >= 1000 && r.ms <= run.elapsedMs - 1000,
    ),
  );
  assert.ok(core.length >= 10);
  const sum = (f) => core.reduce((s, r) => s + f(r), 0);
  const duration = sum((r) => r.spanUs);
  const pct = (n) => Math.round((n * 10000) / duration) / 100;
  return {
    elapsedMs: run.elapsedMs,
    // One lease per task here. Synthetic tasks share their job origin.
    queueP95Ms: quantile(
      run.rows.map((r) => r.start - (r.created ?? 0)),
      0.95,
    ),
    peak: run.peak,
    leaseMs: run.rows.reduce((n, r) => n + r.end - r.start, 0),
    cpuWait: pct(sum((r) => r.waitUs)),
    cpuBusy: pct(sum((r) => (r.busy * r.spanUs) / 100)),
    peakTargets: run.windows.map((a) => Math.max(...a.map((r) => r.target))),
    aboveTarget: run.windows.flat().filter((r) => r.excess > 0).length,
    ...(run.failures
      ? { misses: run.failures.reduce((n, f) => n + f.misses, 0) }
      : {}),
  };
}
export function summarize(runs) {
  assert.equal(runs.length, 18);
  const size = runs[0].rows.length;
  const input = runs[0].input;
  assert.ok([64, 240].includes(size));
  for (const [i, r] of runs.entries()) {
    assert.equal(r.mode, policy(orders.flat()[i]));
    assert.ok(r.input === input && r.idle && r.rows.length === size);
    assert.equal(r.windows.length, 2);
    assert.ok(r.peak <= (r.mode === "fixed8" ? 8 : 16));
    for (const window of r.windows)
      for (const w of window) {
        const limit = r.mode === "fixed8" ? 4 : 8;
        assert.ok(
          w.active + w.draining <= limit && w.target >= 1 && w.target <= limit,
        );
        if (r.mode !== "adaptive") assert.equal(w.target, limit);
        assert.equal(w.excess, Math.max(0, w.active + w.draining - w.target));
      }
  }
  for (const k of ["vm", "disk"]) {
    const keys = runs.flatMap((r) => r.rows.map((x) => x[k]));
    assert.ok(keys.every((x) => /^[a-f0-9]{64}$/.test(x)));
    assert.equal(new Set(keys).size, size * runs.length);
  }
  return ["fixed8", "fixed16", "adaptive"].map((mode) => {
    const rows = runs.filter((r) => r.mode === mode);
    const stats = rows.map(describe);
    const mid = (k) => median(stats.map((s) => s[k]));
    assert.equal(stats.length, 6);
    return {
      mode,
      medianMs: mid("elapsedMs"),
      minMs: Math.min(...stats.map((s) => s.elapsedMs)),
      maxMs: Math.max(...stats.map((s) => s.elapsedMs)),
      medianLeaseMs: mid("leaseMs"),
      medianCpuWait: mid("cpuWait"),
      medianCpuBusy: mid("cpuBusy"),
      peak: Math.max(...stats.map((r) => r.peak)),
      overSamples: stats.reduce((n, r) => n + r.aboveTarget, 0),
      ...(size === 64
        ? {
            decamelize: rows.filter((r) =>
              r.failures.some((f) => f.repo === "sindresorhus/decamelize"),
            ).length,
            misses: stats.reduce((n, s) => n + s.misses, 0),
          }
        : {}),
    };
  });
}

async function github(dir, source, targets) {
  const script = fileURLToPath(
    new URL("../app/cli/node-matrix.mjs", import.meta.url),
  );
  const args = [script, "--whole", "--reuse", source, "--run", "--json"];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    timeout: 600000,
  }).catch((e) => {
    if (e.code === 1 && e.stdout) return e;
    throw Error("Check the wave journal. Client did not finish");
  });
  const { id } = JSON.parse(stdout);
  assert.ok(uuid(id));
  write(join(dir, "wave.json"), { id, targets });
  const samples = await trace();
  write(join(dir, "hosts.json"), samples);
  const original = readMatrix(id),
    pins = corpus();
  const policy = workers.map((id) => targets[id]);
  const data = measure(original, pins, policy[0].adaptive);
  assert.equal(data.slots, policy[0].budgetMiB / 128);
  const begin = Math.min(...original.jobs.map((j) => Date.parse(j.created)));
  const report = {
    input: digest(pins),
    elapsedMs: data.elapsedMs,
    peak: data.peakLeases,
    rows: data.rows,
    failures: data.failures,
    windows: windows(samples, begin, data.elapsedMs, policy),
    idle: true,
  };
  write(join(dir, "report.json"), report);
  return report;
}
async function settle(targets) {
  for (let i = 0; i < 20; i++) {
    const nodes = (await idle()).worker.nodes;
    for (const n of nodes) assert.deepEqual(n.limits.target, targets[n.id]);
    if (
      nodes.every(
        (n) =>
          n.scaling.target ===
          Math.min(
            n.scaling.ceiling,
            n.scaling.adaptive ? n.scaling.sample.cpus : n.scaling.ceiling,
          ),
      )
    )
      return;
    await pause(750);
  }
  throw Error("Adaptive baseline was not quiet between trials");
}
async function main() {
  const { values: o } = parseArgs({
    options: {
      run: { type: "boolean" },
      reuse: { type: "string" },
      mixed: { type: "boolean" },
    },
  });
  assert.ok(!o.mixed || !o.reuse);
  const kind = o.mixed ? "mixed" : "github";
  if (!o.run) {
    console.log(
      JSON.stringify({
        submitted: false,
        kind,
        orders,
        vmCount: 18 * (o.mixed ? 240 : 64),
        usage:
          "Use --run with either --mixed or --reuse WAVE_ID. Temporarily changes limits on two dedicated idle adaptive workers.",
      }),
    );
    return;
  }
  if (!o.mixed) {
    assert.ok(uuid(o.reuse), "Expected a complete pinned --whole wave");
    measure(readMatrix(o.reuse), corpus());
  }
  const dir = join(".aw", "comparisons", randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  console.error("Study directory", dir);
  const record = (m) =>
    appendFileSync(join(dir, "journal.jsonl"), JSON.stringify(m) + "\n", {
      mode: 0o600,
    });
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"])
    process.on(sig, () => {
      stopping = true;
    });
  const runs = [];
  record({ kind, source: o.reuse });
  await sweep({
    initial: "auto",
    orders,
    record,
    stopping: () => stopping,
    async run(n, targets) {
      await settle(targets);
      if (stopping) throw Error("Stopped before submission");
      const index = runs.length + 1;
      const folder = join(dir, String(index));
      mkdirSync(folder, { mode: 0o700 });
      record({ index, targets });
      const data = o.mixed
        ? await mixed(folder)
        : await github(folder, o.reuse, targets);
      const row = { mode: policy(n), ...data };
      runs.push(row);
      const info = describe(row);
      console.error(
        "Trial",
        index,
        row.mode,
        "ms",
        row.elapsedMs,
        "peak",
        row.peak,
        "wait",
        info.cpuWait,
        "misses",
        info.misses ?? 0,
        "target",
        overview(data.windows)
          .map((h) => h.changes.map((v) => v[1]).join("/"))
          .join(" | "),
      );
      return index;
    },
  });
  const groups = summarize(runs);
  write(join(dir, "report.json"), { version: 1, kind, groups, runs });
  console.log(JSON.stringify(groups));
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  await main();
