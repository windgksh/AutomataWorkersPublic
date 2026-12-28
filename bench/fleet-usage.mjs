// Prepare once, then feed those exact source bytes to every trial over stdin.
// No other leases may be active. The controller and both hosts stay online.
// Each run releases its own short worker-2 hold even if an assertion fails.
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { validate, digest } from "../app/shared/spec.mjs";
import { projectPatch } from "../app/shared/node-patch.mjs";
import { meterJob, meterRanges } from "../app/shared/usage.mjs";
import { loadProject } from "../app/cli/node-source.mjs";
import { api, consoleUrl, runProject } from "../app/cli/node-runs.mjs";
import {
  checkJob,
  projectName,
  distinct,
} from "../app/cli/matrix-receipts.mjs";
import { diagnose } from "../app/cli/doctor.mjs";

const manifests = JSON.parse(
  fs.readFileSync(new URL("../examples/node/patches.json", import.meta.url)),
).slice(0, 8);
const args = process.argv.slice(2).join(" ");
if (args === "--prepare") {
  const items = manifests.map((m) => validate(loadProject(m)));
  console.log(JSON.stringify(items));
  process.exit(0);
}
const options = /^--run --hosts ([12])(?: --window (0|15000))?$/.exec(args);
if (!options)
  throw Error(
    "Use --prepare > private.json, then --run --hosts 1|2 [--window 0|15000] < private.json",
  );
const windowMs = options[2] === undefined ? undefined : Number(options[2]);
const specs = JSON.parse(fs.readFileSync(0, "utf8")).map((s) => {
  assert.equal(s.replayWindowMs, undefined);
  return validate(
    windowMs === undefined ? s : { ...s, replayWindowMs: windowMs },
  );
});
distinct(specs);
assert.equal(specs.length, manifests.length);
specs.forEach((s, i) => {
  const m = manifests[i];
  assert.equal(s.project.repository, m.repository);
  assert.equal(s.project.commit, m.commit);
  assert.equal(s.project.testsAt, m.testsAt);
  assert.deepEqual(
    s.cases.map((c) => [c.input, c.expected]),
    Object.entries(m.tests),
  );
  assert.equal(s.filesPerVm, s.cases.length);
  assert.equal(s.candidates.length, 1);
});
const hosts = Number(options[1]);
const expectedWindow = windowMs ?? (hosts === 1 ? 15000 : 0);
const endpoint = "workers/worker-2/hold";
const token = randomUUID();
const accepted = new Set();

async function idle() {
  const deadline = performance.now() + 30000;
  do {
    const s = await api("status");
    const health = diagnose(
      { ...s, managed: await api("services") },
      { node: true, managed: true, dual: true, idle: true },
    );
    if (health.ok && s.worker.nodes.length === 2) return s;
    if (performance.now() > deadline)
      throw Error("Wait for two idle, managed Node workers");
    await wait(400);
  } while (true);
}
async function evidence(job, spec, start) {
  checkJob(spec, job, job.id);
  assert.ok(job.patchReady && job.status === "succeeded");
  const [receipt, response] = await Promise.all([
    api("jobs/" + job.id + "/usage"),
    fetch(consoleUrl + "/v1/jobs/" + job.id + "/patch", {
      signal: AbortSignal.timeout(20000),
    }),
  ]);
  assert.deepEqual(receipt, meterJob(job));
  assert.equal(response.status, 200);
  const bytes = await response.text();
  assert.equal(bytes, projectPatch(spec, job.summary.winner));
  const patch = createHash("sha256").update(bytes).digest("hex");
  const rows = job.tasks.flatMap((t) =>
    t.rows.map((r) => [
      t.phase,
      t.offset,
      r.value.file,
      r.value.status,
      r.value.passed,
      r.value.tests,
      r.value.identities,
    ]),
  );
  assert.deepEqual(
    job.tasks.map((t) => t.phase),
    ["baseline", "candidate", "replay"],
  );
  assert.equal(receipt.attempts, 3);
  for (const a of job.attempts)
    assert.equal(a.metrics.replayWindowMs, expectedWindow);
  const { replayWindowMs, ...input } = spec;
  assert.equal(receipt.missingSizes, 0);
  assert.ok(receipt.rows.every((a) => a.vm && a.disk));
  return {
    id: digest(job.id),
    repository: projectName(spec.project.repository),
    spec: digest(input),
    submittedSpec: digest(spec),
    patch,
    tests: digest(rows),
    fileRuns: rows.length,
    submitted: Date.parse(job.created) - start,
    durationMs: receipt.durationMs,
    firstLeaseMs: receipt.firstLeaseMs,
    rows: receipt.rows.map((a, i) => ({
      ...a,
      cache: job.attempts[i].metrics.projectCache,
      windowMs: job.attempts[i].metrics.replayWindowMs,
    })),
  };
}
const initial = await idle();
const profile = initial.worker.nodes
  .map((n) => ({
    worker: n.id,
    vmMiB: n.limits.vmMiB,
    budgetMiB: n.limits.budgetMiB,
    adaptive: n.scaling.adaptive,
    learned: n.scaling.learned,
    ceiling: n.scaling.ceiling,
    target: n.scaling.target,
    version: n.profile.node.version,
  }))
  .sort((a, b) => a.worker.localeCompare(b.worker));
let jobs;
try {
  if (hosts === 1) await api(endpoint, { token, seconds: 180 });
  const before = await api("status");
  assert.deepEqual(
    before.worker.nodes
      .filter((n) => n.accepting)
      .map((n) => n.id)
      .sort(),
    ["worker-1", "worker-2"].slice(0, hosts),
  );
  assert.equal(
    before.stats.active + before.stats.waiting + before.stats.unresolved,
    0,
  );
  const results = await Promise.allSettled(
    specs.map((spec) =>
      runProject(spec, { timeout: 100000, onSubmit: (id) => accepted.add(id) }),
    ),
  );
  for (const r of results) if (r.status === "rejected") throw r.reason;
  jobs = results.map((r) => r.value);
  const after = await api("status");
  if (hosts === 1)
    assert.ok(after.worker.nodes.find((w) => w.id === "worker-2").holdMs > 0);
} finally {
  if (hosts === 1) await api(endpoint, { token, seconds: 0 });
  if (!jobs)
    for (const id of accepted) {
      const job = await api("jobs/" + id).catch(() => null);
      if (job && !job.ended)
        await api("jobs/" + id + "/cancel", {}).catch(() => {});
    }
}
const start = Math.min(...jobs.map((j) => Date.parse(j.created)));
const projects = await Promise.all(
  jobs.map((j, i) => evidence(j, specs[i], start)),
);
const rows = projects.flatMap((p) =>
  p.rows.map((a) => ({
    ...a,
    from: a.from + p.submitted,
    to: a.to + p.submitted,
  })),
);
const durationMs = Math.max(...projects.map((p) => p.submitted + p.durationMs));
const usage = meterRanges(durationMs, rows);
const actual = [...new Set(rows.map((a) => a.worker))].sort();
assert.deepEqual(actual, ["worker-1", "worker-2"].slice(0, hosts));
for (const k of ["vm", "disk"])
  assert.equal(new Set(rows.map((a) => a[k])).size, 24);
await idle();
const log = {
  version: 1,
  hosts,
  profile,
  projects,
  usage,
  idle: true,
  windowMs: expectedWindow,
  ...(windowMs === undefined ? { automatic: true } : {}),
};
console.log(JSON.stringify({ ...log, checksum: digest(log) }));
