// A wave contains one job per repository. All elapsed values below use the
// controller's PostgreSQL clock, including time spent waiting in the queue.
import { strict as assert } from "node:assert";
import { digest, validate, decision } from "../shared/spec.mjs";
import { gitRevision, repositoryUrl } from "../shared/node-project.mjs";
import { uuid } from "../shared/wire.mjs";

export const sum = (rows, f) => rows.reduce((n, r) => n + f(r), 0);
export const projectName = (url) =>
  repositoryUrl(url).slice("https://github.com/".length, -4);
export function distinct(list) {
  assert.ok(
    Array.isArray(list) && list.length && list.length <= 64,
    "Supply 1–64 independent repositories",
  );
  const names = new Set(),
    revisions = new Set();
  for (const item of list) {
    const v = item.project ?? item;
    const name = projectName(v.repository).toLowerCase();
    const revision = gitRevision(v.commit);
    assert.ok(!names.has(name), "Duplicate GitHub repository " + name);
    assert.ok(
      !revisions.has(revision),
      "Shared commit or repository alias " + name,
    );
    names.add(name);
    revisions.add(revision);
  }
}
export function peak(ranges) {
  const points = [];
  for (const [a, b] of ranges) {
    assert.ok(
      Number.isSafeInteger(a) && Number.isSafeInteger(b) && a <= b,
      "Invalid interval",
    );
    if (b > a) points.push([a, 1], [b, -1]);
  }
  let total = 0,
    high = 0;
  for (const [, v] of points.sort(([a, i], [b, j]) => a - b || i - j)) {
    total += v;
    high = Math.max(high, total);
  }
  assert.equal(total, 0);
  return high;
}
export function quantile(list, p) {
  assert.ok(list.length && p > 0 && p <= 1);
  return [...list].sort((a, b) => a - b)[Math.ceil(p * list.length) - 1];
}
export function median(list) {
  const a = [...list].sort((a, b) => a - b);
  assert.ok(a.length);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}
export function checkJob(spec, job, id) {
  assert.ok(uuid(id) && job.id === id && job.ended, "Missing final job");
  const batch = job.routing?.batch;
  let width = spec.filesPerVm;
  if (width === "auto") {
    assert.ok(
      ["whole", "split_idle"].includes(batch?.policy),
      "Missing batch assignment",
    );
    width =
      batch.policy === "whole"
        ? spec.cases.length
        : Math.ceil(spec.cases.length / 2);
    assert.equal(batch.filesPerVm, width);
  }
  const resolved = validate({ ...spec, filesPerVm: width });
  assert.equal(
    digest(job.spec),
    digest(resolved),
    "The stored source differs from the submitted revision",
  );
  const history = new Map();
  for (const t of job.tasks) {
    assert.ok(uuid(t.id) && !history.has(t.id), "Unknown or repeated task");
    history.set(t.id, []);
  }
  for (const a of job.attempts) {
    const entries = history.get(a.task);
    assert.ok(entries && a.worker === a.metrics?.worker, "Orphaned lease");
    assert.ok(
      Date.parse(a.started) >= Date.parse(job.created) &&
        Date.parse(a.ended) >= Date.parse(a.started) &&
        Date.parse(a.ended) <= Date.parse(job.ended),
      "Invalid lease times",
    );
    entries.push(a);
  }
  for (const t of job.tasks) {
    const entries = history.get(t.id);
    assert.ok(
      entries.length && entries.length === t.attempts,
      "Lease count changed",
    );
    const last = entries.at(-1);
    if (!t.error)
      assert.ok(
        t.state === last.status && digest(t.metrics) === digest(last.metrics),
        "The task and lease disagree",
      );
  }
  const verdict = decision(resolved, job.tasks);
  assert.ok(
    ["succeeded", "failed"].includes(job.status) &&
      verdict.status === job.status,
    "Incomplete receipts",
  );
  assert.equal(
    digest(job.summary),
    digest(verdict),
    "Inconsistent verification decision",
  );
  return job;
}
export function waveReceipt(jobs) {
  distinct(jobs.map((j) => j.spec));
  assert.equal(
    new Set(jobs.map((j) => j.id)).size,
    jobs.length,
    "Duplicate receipt",
  );
  const start = Math.min(...jobs.map((j) => Date.parse(j.created)));
  const ms = (s) => Date.parse(s) - start;
  const seenVM = new Set(),
    seenDisk = new Set();
  const projects = jobs.map((j) => {
    const { spec } = j;
    const rows = j.tasks.flatMap((t) => t.rows ?? []);
    const files = j.tasks.flatMap((t) =>
      (t.rows ?? []).map((r) => ({
        phase: t.phase,
        variant: t.offset,
        file: r.value?.file ?? null,
        status: r.value?.status ?? "missing",
        tests: r.value?.tests ?? 0,
        passed: r.value?.passed ?? 0,
        expected: r.expectedTests,
        pass: r.pass === true,
        ids: r.value?.identities ?? null,
        ms: r.durationMs ?? 0,
      })),
    );
    const attempts = j.attempts.map((a) => {
      const m = a.metrics;
      assert.ok(
        a.reclaimed && a.ended && a.reclaimedAt,
        "Cleanup not confirmed",
      );
      assert.ok(
        ["worker-1", "worker-2"].includes(a.worker),
        "Unexpected worker",
      );
      for (const [id, seen] of [
        [m.vm, seenVM],
        [m.disk, seenDisk],
      ]) {
        // A failed allocation can end before a machine or disk exists.
        if (!id) {
          assert.ok(!m.resultMs, "Missing VM identity");
          continue;
        }
        assert.ok(!seen.has(id), "A VM or writable disk crossed leases");
        seen.add(id);
      }
      return {
        worker: a.worker,
        start: ms(a.started),
        end: ms(a.ended),
        reclaimed: ms(a.reclaimedAt),
        cache: m.projectCache ?? "none",
        vm: m.vm ? digest(m.vm) : null,
        disk: m.disk ? digest(m.disk) : null,
        memoryMiB: m.memoryMiB ?? null,
        projectMs: m.startup?.projectMs ?? null,
        startMs: m.startMs ?? null,
        cleanupMs: m.cleanupMs ?? null,
        totalMs: m.totalMs ?? null,
      };
    });
    const plannedFiles = j.tasks.reduce((n, t) => n + t.size, 0);
    const variantCount =
      1 +
      spec.candidates.length +
      Number(j.tasks.some((t) => t.phase === "replay"));
    const expected = sum(spec.cases, (c) => c.expected) * variantCount;
    const tests = sum(files, (r) => r.tests),
      passed = sum(files, (r) => r.passed);
    const complete =
      files.length === plannedFiles &&
      files.every((f) => f.tests === f.expected) &&
      tests === expected;
    if (j.status === "succeeded" && spec.mode === "suite") {
      assert.ok(
        complete && rows.every((r) => r.pass) && passed === expected,
        "Incomplete suite was accepted",
      );
    }
    return {
      repo: projectName(spec.project.repository),
      commit: spec.project.commit,
      testsAt: spec.project.testsAt,
      mode: spec.mode ?? "patch",
      job: digest(j.id),
      status: j.status,
      reason: j.summary?.reason ?? null,
      created: ms(j.created),
      ended: ms(j.ended),
      expected,
      tests,
      passed,
      complete,
      filesPerVm: spec.filesPerVm,
      scheduled: plannedFiles,
      attempts,
      files,
      // Include file identities even on failure. No source, test title,
      // diagnostic, job address or operator credential in the summary.
      identities: digest(files.map((f) => [f.phase, f.variant, f.file, f.ids])),
      outcome: digest(
        files.map((f) => [
          f.phase,
          f.variant,
          f.file,
          f.pass,
          f.passed,
          f.tests,
          f.status,
        ]),
      ),
      input: digest({ ...spec, provision: undefined, filesPerVm: undefined }),
    };
  });
  const attempts = projects.flatMap((p) => p.attempts);
  const active = attempts.map((a) => [a.start, a.end]);
  const admitted = projects.map((p) => [p.created, p.ended]);
  const durations = projects.map((p) => p.ended - p.created);
  const workers = ["worker-1", "worker-2"].map((worker) => {
    const local = attempts.filter((a) => a.worker === worker);
    return {
      worker,
      leases: local.length,
      peak: peak(local.map((a) => [a.start, a.end])),
    };
  });
  const boot = attempts.flatMap((a) => (a.startMs == null ? [] : [a.startMs]));
  return {
    summary: {
      repositories: jobs.length,
      owners: new Set(projects.map((p) => p.repo.split("/")[0].toLowerCase()))
        .size,
      succeeded: projects.filter((p) => p.status === "succeeded").length,
      complete: projects.filter((p) => p.complete).length,
      elapsedMs: Math.max(...projects.map((p) => p.ended)),
      admittedMs: Math.max(...projects.map((p) => p.created)),
      firstMs: Math.min(...projects.map((p) => p.ended)),
      p50Ms: median(durations),
      p95Ms: quantile(durations, 0.95),
      peakJobs: peak(admitted),
      peakLeases: peak(active),
      leases: attempts.length,
      taskVMs: seenVM.size,
      disks: seenDisk.size,
      reclaimed: attempts.length,
      builds: attempts.filter((a) => a.cache === "built").length,
      direct: attempts.filter((a) => a.cache === "direct").length,
      medianBootMs: boot.length ? median(boot) : null,
      plannedFiles: sum(projects, (p) => p.scheduled),
      files: sum(projects, (p) => p.files.length),
      expected: sum(projects, (p) => p.expected),
      tests: sum(projects, (p) => p.tests),
      passed: sum(projects, (p) => p.passed),
      workers,
    },
    projects,
  };
}

// Invalid local journals must fail before any network request. A checksum
// detects accidental edits, not a malicious operator who can rewrite it.
export function sealWave(plan) {
  const body = { ...plan, version: 2 };
  return { ...body, checksum: digest(body) };
}
export function readWave(plan, id, { reuse = false } = {}) {
  const { checksum, ...body } = plan;
  assert.ok(uuid(id) && body.id === id, "Unexpected wave");
  // Pre-release journals covered the inputs alone. New jobs can reuse the
  // bytes with fresh keys, but cannot resume an unbound set of keys.
  assert.ok(
    (body.version === 2 && checksum === digest(body)) ||
      (reuse && body.version === undefined && checksum === digest(body.specs)),
    "Saved inputs or request keys changed",
  );
  distinct(body.specs);
  if (!reuse) {
    assert.ok(
      Array.isArray(body.keys) &&
        body.keys.length === body.specs.length &&
        body.keys.every(uuid) &&
        new Set(body.keys).size === body.specs.length,
      "Invalid request keys",
    );
  }
  return body.specs.map(validate);
}
