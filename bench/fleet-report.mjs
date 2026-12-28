// Validate the single-host vs dual-host experiment before aggregating it.
// A roll-up is invalid if even one test identity, input or patch differs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { meterRanges } from "../app/shared/usage.mjs";
import { digest } from "../app/shared/input.mjs";
import { median, projectName, sum } from "../app/cli/matrix-receipts.mjs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const manifests = read(
  new URL("../examples/node/patches.json", import.meta.url),
).slice(0, 8);
const hash = (value) => assert.match(value, /^[a-f0-9]{64}$/);
const duration = (n) => assert.ok(Number.isSafeInteger(n) && n >= 0);
const percent = (a, b) => Math.round(1000 * (1 - b / a)) / 10;
const sequence = "12212112";

function validateTrial(trial, shared) {
  const { receipt, measurements } = trial;
  const { checksum, ...data } = receipt;
  assert.equal(checksum, digest(data), "Changed receipt");
  const { projects, hosts, profile, usage, idle } = data;
  assert.equal(data.version, 1);
  assert.equal(idle, true);
  assert.ok(hosts === 1 || hosts === 2);
  assert.equal(projects.length, 8);
  assert.deepEqual(
    profile.map((p) => p.worker),
    ["worker-1", "worker-2"],
  );
  for (const p of profile) {
    assert.ok(
      Number.isInteger(p.target) && p.target > 0 && p.target <= p.ceiling,
    );
    assert.match(p.version, /^v\d+\.\d+\.\d+$/);
    assert.equal(p.adaptive, true);
    assert.equal(p.learned, true);
    assert.equal(p.vmMiB, 256);
    assert.equal(p.budgetMiB, 2048);
    assert.equal(p.ceiling, 8);
  }
  const software = profile.map((p) => p.version);
  assert.equal(new Set(software).size, 1);
  shared.versions ??= software;
  assert.deepEqual(software, shared.versions);
  const distinct = (id, set) => {
    hash(id);
    assert.ok(!set.has(id), "Repeated job or resource");
    set.add(id);
  };
  for (const [i, p] of projects.entries()) {
    distinct(p.id, shared.jobs);
    assert.equal(p.repository, projectName(manifests[i].repository));
    for (const key of ["spec", "tests", "patch"]) hash(p[key]);
    const signature = [p.repository, p.spec, p.tests, p.patch];
    shared.signatures[i] ??= signature;
    assert.deepEqual(
      signature,
      shared.signatures[i],
      "Input, test outcomes or patch changed",
    );
    assert.equal(p.fileRuns, Object.keys(manifests[i].tests).length * 3);
    duration(p.submitted);
    duration(p.durationMs);
    assert.equal(p.rows.length, 3);
    assert.equal(p.firstLeaseMs, Math.min(...p.rows.map((a) => a.from)));
    assert.equal(p.rows.filter((a) => a.status === "failed").length, 1);
    assert.equal(p.rows.filter((a) => a.status === "succeeded").length, 2);
    for (const a of p.rows) {
      assert.equal(a.memoryMiB, 256);
      assert.ok(["joined", "built", "hit"].includes(a.cache));
      for (const k of [
        "workerMs",
        "startMs",
        "cleanupMs",
        "reclaimedAt",
        "from",
        "to",
      ])
        duration(a[k]);
      assert.ok(a.from < a.to && a.to <= p.durationMs && a.reclaimedAt >= a.to);
      distinct(a.vm, shared.vms);
      distinct(a.disk, shared.disks);
    }
  }
  const rows = projects.flatMap((p) =>
    p.rows.map((a) => ({
      ...a,
      from: a.from + p.submitted,
      to: a.to + p.submitted,
    })),
  );
  assert.equal(Math.min(...projects.map((p) => p.submitted)), 0);
  const span = Math.max(...projects.map((p) => p.submitted + p.durationMs));
  assert.deepEqual(usage, meterRanges(span, rows));
  assert.deepEqual(
    [...new Set(rows.map((r) => r.worker))].sort(),
    ["worker-1", "worker-2"].slice(0, hosts),
  );
  assert.equal(measurements.length, 2);
  for (const m of measurements) {
    for (const v of Object.values(m)) duration(v);
    for (const key of [
      "rxBytes",
      "txBytes",
      "cpuStallUs",
      "busyTicks",
      "cpuTicks",
      "samples",
      "windowMs",
    ])
      duration(m[key]);
    assert.ok(m.windowMs >= span && m.samples >= 2);
    assert.ok(
      m.fsBytes >= m.peakUsedBytes &&
        m.peakUsedBytes >= Math.max(m.startUsedBytes, m.endUsedBytes),
    );
    assert.ok(
      m.cpuTicks > 0 &&
        m.cpuTicks >= m.busyTicks &&
        m.cpuStallUs <= m.windowMs * 1000 + 1000,
    );
  }
  return {
    hosts,
    elapsedMs: span,
    assignedMiBMs: usage.assignedMiBMs,
    leaseMs: usage.leaseMs,
    peak: usage.peak,
    builds: rows.filter((a) => a.cache === "built").length,
    hits: rows.filter((a) => a.cache === "hit").length,
    joins: rows.filter((a) => a.cache === "joined").length,
    startupMs: sum(rows, (a) => a.startMs),
    firstLeaseMs: median(projects.map((p) => p.firstLeaseMs)),
    rxBytes: sum(measurements, (m) => m.rxBytes),
    txBytes: sum(measurements, (m) => m.txBytes),
    sampledPeakGrowthBytes: sum(
      measurements,
      (m) => m.peakUsedBytes - m.startUsedBytes,
    ),
    fsGrowthBytes: sum(measurements, (m) => m.endUsedBytes - m.startUsedBytes),
    sampleMs: median(measurements.map((m) => m.windowMs)),
    cpuWaitPct: measurements.map(
      (m) => Math.round(m.cpuStallUs / m.windowMs) / 10,
    ),
    cpuBusyPct: measurements.map(
      (m) => Math.round((1000 * m.busyTicks) / m.cpuTicks) / 10,
    ),
  };
}
export function validateFleet(body) {
  assert.equal(body.version, 1);
  const shared = {
    jobs: new Set(),
    vms: new Set(),
    disks: new Set(),
    signatures: [],
  };
  assert.equal(body.trials.map((t) => t.receipt.hosts).join(""), sequence);
  const rows = body.trials.map((t) => validateTrial(t, shared));
  const group = (hosts) => {
    const select = rows.filter((t) => t.hosts === hosts);
    const m = (key) => median(select.map((r) => r[key]));
    return Object.fromEntries(
      Object.keys(select[0])
        .filter((k) => typeof select[0][k] === "number")
        .map((k) => [k, m(k)]),
    );
  };
  const one = group(1),
    two = group(2);
  const pairs = [];
  for (let i = 0; i < rows.length; i += 2) {
    const [a, b] = rows.slice(i, i + 2).sort((a, b) => a.hosts - b.hosts);
    pairs.push(percent(a.elapsedMs, b.elapsedMs));
  }
  return {
    node: shared.versions[0],
    inputResults: digest(shared.signatures),
    projects: shared.signatures.length,
    jobs: shared.jobs.size,
    vms: shared.vms.size,
    disks: shared.disks.size,
    one,
    two,
    pairs,
    elapsedReductionPct: percent(one.elapsedMs, two.elapsedMs),
    rows,
  };
}
export function verifyFleet(data) {
  const { checksum, ...body } = data;
  assert.equal(checksum, digest(body), "Changed fleet export");
  return validateFleet(body);
}
export function compareFleet(before, after) {
  const a = verifyFleet(before),
    b = verifyFleet(after);
  assert.equal(a.inputResults, b.inputResults);
  assert.equal(a.node, b.node);
  const all = before.trials
    .concat(after.trials)
    .flatMap((x) => x.receipt.projects);
  assert.equal(new Set(all.map((p) => p.id)).size, all.length);
  for (const k of ["vm", "disk"]) {
    const ids = all.flatMap((p) => p.rows.map((row) => row[k]));
    assert.equal(new Set(ids).size, ids.length);
  }
  const change = (field) =>
    Object.fromEntries(
      ["one", "two"].map((k) => [k, percent(a[k][field], b[k][field])]),
    );
  return {
    before: a,
    after: b,
    elapsedReductionPct: change("elapsedMs"),
    leaseReductionPct: change("leaseMs"),
    buildReductionPct: change("builds"),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, dir, ...rest] = process.argv.slice(2);
  if (mode === "--pack" && dir && !rest.length) {
    const files = readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort();
    assert.deepEqual(
      files,
      [...sequence].map((_, i) => "0" + (i + 1) + ".json"),
    );
    const body = { version: 1, trials: files.map((f) => read(join(dir, f))) };
    validateFleet(body);
    console.log(JSON.stringify({ ...body, checksum: digest(body) }));
  } else if (mode === "--compare" && dir && rest.length === 1) {
    console.log(
      JSON.stringify(compareFleet(read(dir), read(rest[0])), null, 2),
    );
  } else
    throw Error("Use --pack RAW_DIRECTORY or --compare BEFORE.json AFTER.json");
}
