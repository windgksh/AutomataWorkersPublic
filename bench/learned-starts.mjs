// Both controls use the existing adaptive CPU policy. Only the initial
// history lookup changes. The default invocation prints a plan offline.
import assert from "node:assert/strict";
import { randomUUID, randomInt } from "node:crypto";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { api } from "../app/cli/node-runs.mjs";
import { digest, validate } from "../app/shared/spec.mjs";
import { idle, trace, workers } from "./adaptive-work.mjs";
import { peak, quantile } from "../app/cli/matrix-receipts.mjs";

// Balance both orders independently. In each group of four pairs each
// duration gets both policy orders both before and after the other duration.
export function matchedDesign() {
  const types = ["wait", "long"];
  const runs = types.map((type) => ({
    stage: "train",
    type,
    pair: 0,
    learned: true,
    matched: true,
  }));
  for (let pair = 1; pair <= 8; pair++) {
    for (const type of pair % 2 ? types : [...types].reverse()) {
      const first = [1, 4, 6, 7].includes(pair) === (type === "wait");
      for (const learned of [first, !first]) {
        runs.push({ stage: "compare", type, pair, learned, matched: true });
      }
    }
  }
  return runs;
}

// The two original campaigns used different batch sizes and separate training jobs.
export function design(long = false) {
  const runs = (long ? ["long"] : ["wait", "cpu", "drift"]).map((type) => ({
    stage: "train",
    type,
    pair: 0,
    learned: true,
  }));
  for (let pair = 1; pair <= 6; pair++) {
    for (const type of long
      ? ["long"]
      : pair % 2
        ? ["wait", "cpu"]
        : ["cpu", "wait"]) {
      const first = [1, 4, 5].includes(pair) === (type === "wait");
      for (const learned of [first, !first])
        runs.push({ stage: "compare", type, pair, learned });
    }
  }
  if (!long)
    for (const pair of [1, 2])
      runs.push({ stage: "shift", type: "drift", pair, learned: true });
  return runs;
}
export function workload({ type, pair, matched = false }, marker) {
  assert.ok(
    ["wait", "cpu", "drift", "long"].includes(type) &&
      Number.isSafeInteger(marker) &&
      marker > 0 &&
      marker < 2 ** 31,
  );
  assert.ok(!matched || type === "wait" || type === "long");
  assert.ok(Number.isInteger(pair) && pair >= 0 && pair <= (matched ? 8 : 6));
  const param = pair ? "row" + pair : "item";
  const count =
    matched || type === "long"
      ? pair
        ? 48
        : 96
      : type === "cpu"
        ? pair
          ? 64
          : 96
        : pair
          ? 72
          : 128;
  const varied = type === "drift";
  const items = Array.from({ length: count }, (_, i) => {
    const v = 1080 + pair * 130 + i;
    return varied ? { compute: !!pair, index: v } : v;
  });
  const key = varied ? param + '["index"]' : param;
  const delay = `    import time
    time.sleep(${type === "long" ? "4.60" : "1.96"} + (${key} % 7) * 0.078)
    return ${key} + ${marker}`;
  const loop = `    total = 0
    for i in range(97 * ${varied ? 78000 : 48000}):
        total += i % 97
    return ${key} + ${marker} + total`;
  const body = varied
    ? `    if ${param}["compute"]:
${loop
  .split("\n")
  .map((line) => "    " + line)
  .join("\n")}
${delay}`
    : type === "wait" || type === "long"
      ? delay
      : loop;
  return {
    source: `def run(${param}):
${body}`,
    runtime: "python",
    name: `Capacity memory · ${type} · ${pair}`,
    items,
    kind: "map",
    parallel: "auto",
    timeout: 10,
    blockSize: 1,
  };
}
export function confirm(run, marker, job) {
  const spec = workload(run, marker),
    size = spec.items.length;
  assert.deepEqual(job.spec, validate(spec));
  assert.equal(job.status, "succeeded");
  assert.equal(job.summary.successful, size);
  assert.equal(job.tasks.length, size);
  assert.equal(job.attempts.length, size);
  const relative = (t) => Date.parse(t) - Date.parse(job.created);
  const byId = new Map(job.attempts.map((a) => [a.task, a]));
  const rows = job.tasks.map((task, i) => {
    assert.ok(
      task.ordinal === i &&
        task.size === 1 &&
        task.offset === i &&
        task.attempts === 1 &&
        task.state === "succeeded",
    );
    const a = byId.get(task.id);
    assert.ok(
      a?.reclaimed &&
        a.reclaimedAt &&
        a.metrics.vm &&
        a.metrics.disk &&
        a.status === "succeeded",
    );
    assert.ok(
      workers.includes(a.worker) &&
        a.worker === task.metrics.worker &&
        a.metrics.runtime === "python",
    );
    const x = spec.items[i],
      expected =
        (x.index ?? x) +
        marker +
        (run.type === "cpu" ? 48000 : x.compute ? 78000 : 0) * 97 * 48;
    const [reply] = task.rows;
    assert.equal(reply.value, expected);
    assert.ok(reply.ok);
    const start = relative(a.started),
      end = relative(a.ended);
    assert.ok(start >= 0 && end > start && relative(a.reclaimedAt) >= end);
    return {
      worker: workers.indexOf(a.worker) + 1,
      start,
      end,
      cpu: reply.cpuMs,
      wall: reply.durationMs,
      vm: digest(a.metrics.vm),
      disk: digest(a.metrics.disk),
    };
  });
  for (const k of ["vm", "disk"])
    assert.equal(new Set(rows.map((r) => r[k])).size, size);
  assert.equal(!!job.workload, run.learned);
  return {
    rows,
    elapsedMs: relative(job.ended),
    input: digest(spec),
    peak: peak(rows.map((r) => [r.start, r.end])),
    queueP95Ms: quantile(
      rows.map((r) => r.start),
      0.95,
    ),
  };
}

export function reduceRun(run, marker, job, history) {
  const checked = confirm(run, marker, job);
  const offset = Date.parse(job.created);
  const readings = history.map((node, i) => {
    assert.equal(node.id, workers[i]);
    const measured = node.history.filter(
      (w) => w.at >= offset && w.at <= Date.parse(job.ended),
    );
    assert.ok(
      measured.length >= 5 &&
        measured.every(
          (w) => w.learned === run.learned && w.adaptive && w.ceiling === 8,
        ),
    );
    const start = job.workload?.starts[node.id] ?? {
      before: 4,
      target: 4,
      runs: 0,
      reason: "reactive",
    };
    assert.equal(start.before, 4);
    assert.ok(start.target >= 1 && start.target <= 8);
    const stats = job.workload?.observed[node.id];
    const owned = checked.rows.filter((r) => r.worker === i + 1);
    if (run.learned) {
      assert.ok(job.workload.starts[node.id]);
      assert.equal(stats.leases, owned.length);
      assert.equal(
        stats.queueP95Ms,
        quantile(
          job.tasks
            .filter((t) => t.metrics.worker === node.id)
            .map((t) => Date.parse(t.started) - offset),
          0.95,
        ),
      );
    }
    const samples = measured.map((w) => [
      w.at - offset,
      w.spanUs,
      w.busy,
      w.waitUs,
      w.target,
      w.active,
      w.draining,
    ]);
    assert.ok(
      samples[0][0] < 2000 && checked.elapsedMs - samples.at(-1)[0] < 2000,
    );
    return { start, stats, samples };
  });
  const core = readings
    .flatMap((w) => w.samples)
    .filter(
      ([ms, span]) =>
        ms - span / 1000 >= 1000 && ms <= checked.elapsedMs - 1000,
    );
  assert.ok(core.length >= 6);
  const sum = (fn) => core.reduce((s, r) => s + fn(r), 0),
    span = sum((r) => r[1]);
  return {
    ...run,
    ...checked,
    readings,
    busy: Math.round((100 * sum((r) => r[1] * r[2])) / span) / 100,
    wait: Math.round((10000 * sum((r) => r[3])) / span) / 100,
  };
}

const save = (folder, name, value) =>
  writeFileSync(join(folder, name + ".json"), JSON.stringify(value) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
const policies = (s) => s.worker.nodes.map((n) => n.limits.target);
const update = (id, newPolicy) => api("workers/" + id + "/limits", newPolicy);
export async function switchPolicy(owned, learned, record, change = update) {
  for (const [i, id] of workers.entries()) {
    const prev = owned[i];
    if (prev.learned === learned) continue;
    const request = { ...prev, learned };
    const expected = { ...request, revision: prev.revision + 1 };
    record?.({ id, request });
    let response;
    try {
      response = await change(id, request);
    } catch (e) {
      if (!e.status || e.status >= 500 || e.status === 408) owned[i] = expected;
      throw e;
    }
    owned[i] = expected;
    assert.equal(response.revision, expected.revision);
    assert.equal(response.learned, learned);
  }
}
async function ready(owned) {
  const until = performance.now() + 75000;
  do {
    const s = await idle();
    assert.deepEqual(
      policies(s),
      owned,
      "Worker limits were edited during the comparison",
    );
    if (
      s.worker.nodes.every((n) => {
        const a = n.scaling;
        return (
          a.target === 4 &&
          a.sample.cpus === 4 &&
          a.ceiling === 8 &&
          a.ageMs < 1200 &&
          a.sample.wait < 8 &&
          a.sample.busy < 30 &&
          a.sample.memory < 1 &&
          a.sample.steal < 4
        );
      })
    )
      return;
    await wait(750);
  } while (performance.now() < until);
  throw Error("Both hosts must be idle at their four-slot baseline");
}
export async function execute(folder, run, marker, owned) {
  mkdirSync(folder, { mode: 0o700 });
  await ready(owned);
  const key = randomUUID();
  save(folder, "request", { key, run, marker, owned });
  const receipt = await api("jobs", workload(run, marker), {
    key,
    timeout: 30000,
  });
  save(folder, "receipt", receipt);
  const deadline = performance.now() + 140000;
  let done = false;
  while (performance.now() < deadline) {
    await wait(1300);
    const state = await api("status", undefined, { retryRead: true });
    if (state.stats.waiting + state.stats.active === 0) {
      done = true;
      break;
    }
  }
  assert.ok(done, "Timed out. Inspect the saved receipt.");
  const after = await idle();
  assert.deepEqual(policies(after), owned);
  const job = await api("jobs/" + receipt.id, undefined, { retryRead: true }),
    history = await trace();
  save(folder, "job", job);
  save(folder, "history", history);
  const row = reduceRun(run, marker, job, history);
  save(folder, "report", row);
  console.log(
    run.stage,
    run.type,
    run.pair,
    run.learned ? "learned" : "reactive",
    row.elapsedMs,
    "ms",
    "start",
    row.readings.map((h) => h.start.target).join("+"),
    "peak",
    row.peak,
    "next",
    row.readings.map((h) => h.stats?.target ?? "-").join("+"),
    "wait",
    row.wait,
  );
  return row;
}
async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: "boolean" },
      long: { type: "boolean" },
      matched: { type: "boolean" },
    },
  });
  assert.ok(
    !(values.matched && values.long),
    "Choose either --matched or --long",
  );
  const cases = values.matched ? matchedDesign() : design(values.long);
  if (!values.run) {
    return console.log(
      "Plan only.",
      cases.length,
      "runs,",
      cases.reduce((n, r) => n + workload(r, 1).items.length, 0),
      "fresh Python VMs. Two dedicated idle adaptive workers, 4 logical CPUs and eight 256 MiB slots each. --run temporarily switches use of history. Both initial policies are restored at the end.",
    );
  }
  const marker = randomInt(1, 2 ** 31);
  const dir = join(".aw", "history", randomUUID());
  mkdirSync(dir, { mode: 0o700, recursive: true });
  console.log("Private trial directory", dir);
  const baseline = policies(await idle()),
    owned = structuredClone(baseline);
  assert.ok(
    baseline.length === 2 &&
      baseline.every(
        (s) =>
          s.adaptive &&
          typeof s.learned === "boolean" &&
          s.vmMiB === 256 &&
          s.budgetMiB === 2048,
      ),
  );
  const log = (row) =>
    appendFileSync(join(dir, "policies.jsonl"), JSON.stringify(row) + "\n", {
      mode: 0o600,
    });
  let stop = false;
  process.on("SIGINT", () => {
    stop = true;
  });
  process.on("SIGTERM", () => {
    stop = true;
  });
  save(dir, "plan", { marker, cases, baseline });
  try {
    for (const [i, run] of cases.entries()) {
      if (stop) throw Error("Stopped before the next trial");
      assert.deepEqual(policies(await idle()), owned);
      await switchPolicy(owned, run.learned, log);
      if (i) await wait(5000);
      if (stop) throw Error("Stopped before submission");
      const row = await execute(
        join(dir, String(i).padStart(2, "0")),
        run,
        marker,
        owned,
      );
      if (run.stage === "train")
        assert.ok(row.readings.every((r) => r.start.runs === 0));
    }
  } finally {
    const current = policies(await idle());
    const unresolved = [];
    for (const [i, id] of workers.entries()) {
      if (current[i].learned === baseline[i].learned) continue;
      if (!isDeepStrictEqual(current[i], owned[i])) {
        unresolved.push(id);
        continue;
      }
      try {
        await update(id, { ...baseline[i], revision: current[i].revision });
      } catch {
        unresolved.push(id);
      }
    }
    const final = policies(await idle());
    log({ restored: final });
    assert.ok(
      !unresolved.length &&
        final.every((t, i) =>
          isDeepStrictEqual(
            { ...t, revision: baseline[i].revision },
            baseline[i],
          ),
        ),
      "Check workers after a concurrent edit or missing reply",
    );
    console.log("Both original policies verified. No work or pending cleanup.");
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await main();
