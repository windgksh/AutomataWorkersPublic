// CPU-light wait, arithmetic, wait. These are transparent synthetic inputs.
// The GitHub comparison uses real repository suites in a different run.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { peak } from "../app/cli/matrix-receipts.mjs";
import { digest, validate } from "../app/shared/spec.mjs";
import { uuid } from "../app/shared/wire.mjs";

export const workers = ["worker-1", "worker-2"];
const width = 80;
const repeats = 120000;
export function loadSpec() {
  return {
    kind: "map",
    runtime: "python",
    name: "Capacity trial · wait / compute / wait",
    source: `def run(item):
    if item < 80 or item >= 160:
        import time
        time.sleep(1.20)
        return item
    total = 0
    for i in range(97 * 120000):
        total += i % 97
    return total + item`,
    items: Array.from({ length: width * 3 }, (_, i) => i),
    parallel: "auto",
    timeout: 10,
    blockSize: 1,
  };
}
export async function idle(timeout = 90000) {
  const end = performance.now() + timeout;
  do {
    const state = await api("status", undefined, { retryRead: true });
    const diag = diagnose(state, { dual: true, node: true, idle: true });
    if (
      diag.ok &&
      state.worker.nodes.length === 2 &&
      state.worker.nodes.every((n) => n.scaling?.sample && !n.limits.pending)
    )
      return state;
    await pause(750);
  } while (performance.now() < end);
  throw Error("Expected two idle workers with live CPU metrics");
}

export function checkMap(job) {
  const spec = loadSpec();
  assert.equal(job.status, "succeeded");
  assert.equal(job.summary.successful, spec.items.length);
  assert.equal(job.tasks.length, spec.items.length);
  assert.equal(job.attempts.length, spec.items.length);
  assert.deepEqual(job.spec, validate(spec));
  assert.equal(new Set(job.tasks.map((t) => t.id)).size, spec.items.length);
  const origin = Date.parse(job.created);
  const relative = (x) => Date.parse(x) - origin;
  const at = new Map(job.attempts.map((a) => [a.task, a]));
  const rows = job.tasks.map((t, i) => {
    assert.ok(
      t.state === "succeeded" &&
        t.offset === i &&
        t.ordinal === i &&
        t.size === 1 &&
        t.attempts === 1,
    );
    const a = at.get(t.id);
    assert.ok(
      a?.status === "succeeded" &&
        a.reclaimed &&
        a.reclaimedAt &&
        a.ended &&
        a.metrics.vm &&
        a.metrics.disk,
    );
    assert.ok(
      workers.includes(a.worker) &&
        a.metrics.worker === a.worker &&
        a.metrics.runtime === "python",
    );
    const group = Math.floor(i / width);
    assert.equal(t.rows.length, 1);
    assert.ok(t.rows[0].ok);
    assert.equal(t.rows[0].value, i + (group === 1 ? repeats * 97 * 48 : 0));
    const [start, end, reclaimed] = [a.started, a.ended, a.reclaimedAt].map(
      relative,
    );
    assert.ok(start >= 0 && end > start && reclaimed >= end);
    return {
      group,
      host: workers.indexOf(a.worker) + 1,
      start,
      end,
      reclaimed,
      vm: digest(a.metrics.vm),
      disk: digest(a.metrics.disk),
    };
  });
  for (const k of ["vm", "disk"])
    assert.equal(new Set(rows.map((r) => r[k])).size, rows.length);
  return {
    input: digest(spec),
    elapsedMs: relative(job.ended),
    rows,
    peak: peak(rows.map((r) => [r.start, r.end])),
  };
}

export async function trace() {
  return Promise.all(
    workers.map((id) =>
      api("workers/" + id + "/scaling", undefined, { retryRead: true }),
    ),
  );
}
export function windows(history, begin, elapsedMs, policy) {
  return history.map((h, i) => {
    assert.equal(h.id, workers[i]);
    assert.ok(h.online);
    // The controller and job timestamps share a clock. Keep the edges for
    // replay. describe() excludes partial windows when computing CPU shares.
    const bounds = h.history.filter(
      (x) => x.at >= begin && x.at <= begin + elapsedMs,
    );
    const first = bounds[0]?.at - begin,
      last = begin + elapsedMs - bounds.at(-1)?.at;
    assert.ok(first < 1800 && last < 1800, "Missing host history");
    const p = policy[i];
    return bounds.map((r, j) => {
      assert.ok(
        r.adaptive === p.adaptive &&
          r.revision === p.revision &&
          r.ceiling === p.budgetMiB / p.vmMiB,
      );
      if (j)
        assert.ok(
          r.seq === bounds[j - 1].seq + 1 &&
            r.at > bounds[j - 1].at &&
            r.at - bounds[j - 1].at < 2100,
          "Gap in host readings",
        );
      assert.ok(
        r.target >= 1 &&
          r.target <= r.ceiling &&
          r.active + r.draining <= r.ceiling,
      );
      assert.equal(r.excess, Math.max(0, r.active + r.draining - r.target));
      assert.ok(!r.memoryHold);
      const {
        busy,
        wait,
        steal,
        memory,
        spanUs,
        waitUs,
        target,
        active,
        draining,
        queued,
        excess,
        reason,
      } = r;
      return {
        ms: r.at - begin,
        busy,
        wait,
        steal,
        memory,
        spanUs,
        waitUs,
        target,
        active,
        draining,
        queued,
        excess,
        reason,
      };
    });
  });
}

export function overview(samples) {
  return samples.map((rows) => {
    const changes = [];
    for (const [i, r] of rows.entries())
      if (!i || rows[i - 1].target !== r.target)
        changes.push([r.ms, r.target, r.reason]);
    return {
      samples: rows.length,
      changes,
      peak: Math.max(...rows.map((r) => r.active + r.draining)),
      over: rows.filter((r) => r.excess > 0).length,
    };
  });
}

export async function mixed(folder) {
  const before = await idle();
  const policy = before.worker.nodes.map((n) => n.limits.target);
  for (const row of policy)
    assert.ok(row.vmMiB === 256 && [1024, 2048].includes(row.budgetMiB));
  const key = randomUUID();
  const save = (file, value) =>
    writeFileSync(join(folder, file), JSON.stringify(value) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
  save("request.json", { key, policy });
  const { id } = await api("jobs", loadSpec(), { key });
  assert.ok(uuid(id));
  save("receipt.json", { id });
  const until = performance.now() + 135000;
  let job;
  do {
    await pause(1400);
    const jobs = await api("jobs", undefined, { retryRead: true });
    if (jobs.find((j) => j.id === id)?.ended) {
      job = await api("jobs/" + id, undefined, { retryRead: true });
      break;
    }
  } while (performance.now() < until);
  assert.ok(
    job?.ended,
    "Job still active. Check receipt before changing limits",
  );
  save("job.json", job);
  const samples = await trace();
  save("hosts.json", samples);
  const result = checkMap(job);
  const windowsByHost = windows(
    samples,
    Date.parse(job.created),
    result.elapsedMs,
    policy,
  );
  const after = await idle();
  assert.deepEqual(
    after.worker.nodes.map((n) => n.limits.target),
    policy,
  );
  const report = {
    ...result,
    windows: windowsByHost,
    policy: policy.map(({ vmMiB, budgetMiB, adaptive }) => ({
      vmMiB,
      budgetMiB,
      adaptive,
    })),
    idle: true,
  };
  save("report.json", report);
  return report;
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const { values } = parseArgs({ options: { run: { type: "boolean" } } });
  if (!values.run)
    console.log(
      JSON.stringify({
        submitted: false,
        inputs: loadSpec().items.length,
        description:
          "Two idle development hosts. Run with --run to exercise 240 separate Python VMs. Does not change settings.",
      }),
    );
  else {
    const dir = join(".aw", "adaptive", randomUUID());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    console.error("Run directory", dir);
    const result = await mixed(dir);
    console.log(
      JSON.stringify({
        elapsedMs: result.elapsedMs,
        peak: result.peak,
        hosts: overview(result.windows),
        verified: result.rows.length,
      }),
    );
  }
}
