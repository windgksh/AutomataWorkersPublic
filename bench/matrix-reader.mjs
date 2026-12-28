import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { uuid } from "../app/shared/wire.mjs";
import { digest } from "../app/shared/spec.mjs";
import {
  checkJob,
  readWave,
  waveReceipt,
} from "../app/cli/matrix-receipts.mjs";

export const read = (file) => JSON.parse(readFileSync(file, "utf8"));
export function readMatrix(id, root = ".aw/matrices") {
  assert.ok(uuid(id), "Expected a saved wave UUID");
  const dir = join(root, id);
  const plan = read(join(dir, "plan.json"));
  const inputs = readWave(plan, id, { reuse: true });
  const ids = read(join(dir, "ids.json"));
  assert.equal(ids.length, inputs.length);
  const jobs = ids.map((key, i) => {
    assert.ok(uuid(key), "Invalid receipt ID");
    const s = read(join(dir, "submission-" + i + ".json"));
    assert.ok(s.key === plan.keys[i] && s.id === key, "Submission changed");
    return checkJob(inputs[i], read(join(dir, key + ".json")), key);
  });
  const report = read(join(dir, "report.json"));
  assert.ok(
    report.id === id && plan.fetchMs === report.fetchMs,
    "Different wave",
  );
  const wave = waveReceipt(jobs);
  for (const field of ["projects", "summary"])
    assert.equal(
      digest(wave[field]),
      digest(report[field]),
      "Receipt mismatch in " + field,
    );
  assert.ok(
    report.before.ok &&
      report.before.idle &&
      report.after.ok &&
      report.after.idle,
    "No idle inventory around this run",
  );
  return { jobs, report, dir };
}
export function uniqueResources(projects) {
  const leases = projects.flatMap((p) => p.attempts);
  for (const [items, field] of [
    [projects, "job"],
    [leases, "vm"],
    [leases, "disk"],
  ]) {
    const values = items.map((x) => x[field]);
    assert.ok(
      values.every((x) => /^[0-9a-f]{64}$/.test(x)),
      "Missing " + field,
    );
    assert.equal(new Set(values).size, values.length, "Reused " + field);
  }
  return leases.length;
}
// A pair of requests can land on the same host or execute sequentially.
// Use PostgreSQL lease timestamps, not the order of HTTP responses.
export function pairPlacement(jobs) {
  assert.equal(jobs.length, 2);
  assert.notEqual(jobs[0].id, jobs[1].id, "Same review submitted twice");
  assert.equal(
    digest(jobs[0].spec),
    digest(jobs[1].spec),
    "Paired inputs changed",
  );
  if (jobs.some((j) => j.attempts.length !== 1))
    return { state: "multiple_attempts" };
  const attempts = jobs.map((j) => j.attempts[0]);
  const windows = attempts.map((a) => [
    Date.parse(a.started),
    Date.parse(a.ended),
  ]);
  assert.ok(
    windows.every(
      ([start, end]) =>
        Number.isFinite(start) && end > start && Number.isFinite(end),
    ),
    "Invalid lease interval",
  );
  const overlapMs = Math.max(
    0,
    Math.min(...windows.map((w) => w[1])) -
      Math.max(...windows.map((w) => w[0])),
  );
  const workers = attempts.map((a) => a.worker);
  assert.ok(workers.every((w) => ["worker-1", "worker-2"].includes(w)));
  const state =
    workers[0] === workers[1]
      ? "same_host"
      : overlapMs > 0
        ? "paired"
        : "sequential";
  const first = Math.min(...windows.map((w) => w[0]));
  const leasesMs = windows.map((w) => w.map((t) => t - first));
  return { state, workers, overlapMs, leasesMs };
}

// An optional series number gives a new diagnostic its own request keys.
// The default journal path stays compatible with earlier measurements.
export function diagnosticPath(wave, paired, series) {
  assert.ok(uuid(wave), "Expected a saved wave UUID");
  const dir = join(".aw", "triage", wave);
  if (series === undefined) return paired ? join(dir, "paired") : dir;
  assert.ok(
    paired && typeof series === "string" && /^[1-9][0-9]{0,2}$/.test(series),
    "Use --series 1 to 999 with --paired",
  );
  return join(dir, "paired-" + series);
}

export function compareFailure(original, rechecks, pairs) {
  assert.ok(
    original.mode === "suite" &&
      original.status === "failed" &&
      rechecks.length > 0,
  );
  const all = [original, ...rechecks];
  uniqueResources(all);
  for (const p of all) {
    assert.ok(
      p.mode === "suite" &&
        p.input === original.input &&
        p.expected === original.expected &&
        p.filesPerVm === original.filesPerVm,
      "Changed inputs",
    );
  }
  if (
    pairs !== undefined &&
    (pairs.length !== 3 ||
      rechecks.length !== pairs.length * 2 ||
      pairs.some((p) => p.state !== "paired"))
  )
    return "incomparable";
  if (all.some((p) => !p.complete || p.identities !== original.identities))
    return "incomparable";
  if (rechecks.every((p) => p.status === "succeeded")) return "not_reproduced";
  if (rechecks.every((p) => p.outcome === original.outcome))
    return "same_counts";
  return "variable";
}

// A draft-only stage can have no runnable inputs. Preserve the denominator and
// retry chain, but never allow an empty plan into the task submission path.
export function readAgentStage(id, root = ".aw/matrices") {
  assert.ok(uuid(id), "Expected a saved wave UUID");
  const dir = join(root, id);
  const plan = read(join(dir, "plan.json"));
  assert.ok(plan.drafts?.length && plan.id === id, "Expected an agent stage");
  if (plan.specs.length) return { ...readMatrix(id, root), plan };
  const { checksum, ...body } = plan;
  assert.ok(
    body.version === 2 && checksum === digest(body),
    "Changed draft stage",
  );
  assert.deepEqual(plan.specs, []);
  assert.deepEqual(plan.keys, []);
  assert.ok(
    plan.drafts.every((d) =>
      ["unchanged", "repeated", "input_error", "draft_error"].includes(
        d.status,
      ),
    ),
    "Missing runnable proposal",
  );
  return {
    dir,
    plan,
    jobs: [],
    report: {
      projects: [],
      summary: { succeeded: 0, reclaimed: 0, elapsedMs: 0 },
    },
  };
}
