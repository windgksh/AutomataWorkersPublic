// Build a source-free evidence set from the operator's private receipts.
// Pass a local JSON file mapping the runs to their wave IDs. No path, key,
// failure trace, test title, source or address enters the exported report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  read,
  readMatrix,
  uniqueResources,
  compareFailure,
} from "./matrix-reader.mjs";
import {
  checkJob,
  waveReceipt,
  median,
  sum,
} from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/spec.mjs";
import { verifiedPatch } from "../app/cli/node-source.mjs";
import { nodeVersion, nodeImage } from "../app/worker/node-projects.mjs";
import { uuid } from "../app/shared/wire.mjs";

const args = read(process.argv[2]);
const all = [];
const add = (r) => {
  all.push(...r.projects);
  return r;
};
const suite = read("examples/node/suites.json");
const pins = read("examples/node/patches.json");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inputs = [];
const waves = [];
const cohorts = ["snapshot", "direct", "ready", "limited"];
const verifiedNode = (j) =>
  j.attempts.every(
    (a) => a.metrics.nodeVersion === nodeVersion && a.metrics.memoryMiB === 256,
  );
for (const cohort of cohorts) {
  for (const [i, id] of args[cohort].entries()) {
    const { report, jobs } = readMatrix(id);
    const { summary: s, projects, before, after } = add(report);
    const limited = cohort === "limited";
    assert.equal(projects.length, suite.length);
    assert.equal(s.complete, projects.length);
    assert.equal(s.peakLeases, limited ? 8 : 16);
    assert.ok(jobs.every(verifiedNode));
    for (const inv of [before, after]) {
      assert.equal(inv.readySlots, limited ? 8 : 16);
      assert.ok(
        inv.workers.every(
          (w) =>
            w.vmMiB === 256 &&
            w.budgetMiB === (limited ? 1024 : 2048) &&
            w.active === 0 &&
            w.machines === 0 &&
            w.writableDisks === 0,
        ),
      );
      assert.equal(inv.unresolved, 0);
    }
    const rows = projects.map((p, index) => {
      const m = suite[index];
      assert.equal(m.repository, "https://github.com/" + p.repo + ".git");
      assert.equal(p.commit, m.commit);
      assert.equal(p.commit, p.testsAt);
      assert.equal(p.mode, "suite");
      assert.equal(p.attempts.length, 1);
      assert.deepEqual(
        p.files.map((f) => [f.file, f.expected]),
        Object.entries(m.tests),
      );
      const meta = {
        repo: p.repo,
        commit: p.commit,
        files: p.files.map((f) => ({
          path: f.file,
          tests: f.expected,
          identities: f.ids,
        })),
        input: p.input,
        tests: p.expected,
      };
      if (!inputs[index]) inputs.push(meta);
      else
        assert.deepEqual(
          inputs[index],
          meta,
          "Different sources or tests in " + p.repo,
        );
      const [a] = p.attempts;
      assert.equal(a.cache, cohort === "snapshot" ? "built" : "direct");
      assert.ok(
        a.reclaimed <= p.ended &&
          a.reclaimed >= a.end &&
          a.end <= p.ended &&
          a.start >= p.created,
      );
      const misses = [];
      const rows = jobs[index].tasks.flatMap((t) => t.rows);
      for (let k = 0; k < p.files.length; k++) {
        const f = p.files[k];
        if (f.pass) continue;
        assert.equal(f.status, "failed");
        assert.ok(f.passed < f.tests && f.expected === f.tests);
        const detail = rows[k].log;
        const classification =
          p.repo === "wooorm/trim-lines" &&
          detail.includes("did not pass in 30ms")
            ? "deadline-30ms"
            : p.repo === "sindresorhus/decamelize" &&
                /expected <1000ms/.test(detail)
              ? "deadline-1s"
              : p.repo === "sindresorhus/decamelize" &&
                  /expected <250ms/.test(detail)
                ? "deadline-250ms"
                : "test-failure";
        misses.push({ path: f.file, passed: f.passed, classification });
      }
      return {
        job: p.job,
        created: p.created,
        ended: p.ended,
        passed: p.passed,
        misses,
        ...a,
      };
    });
    waves.push({
      cohort,
      round: i + 1,
      utc: new Date(
        Math.min(...jobs.map((j) => Date.parse(j.created))),
      ).toISOString(),
      fetchMs: report.fetchMs,
      summary: s,
      rows,
    });
  }
}
const series = Object.fromEntries(
  cohorts.map((cohort) => {
    const runs = waves.filter((w) => w.cohort === cohort);
    const elapsed = runs.map((w) => w.summary.elapsedMs);
    const timeToBoth = runs.map((w) =>
      Math.max(
        ...["worker-1", "worker-2"].map((worker) =>
          Math.min(
            ...w.rows.filter((a) => a.worker === worker).map((a) => a.start),
          ),
        ),
      ),
    );
    return [
      cohort,
      {
        runs: runs.length,
        medianMs: median(elapsed),
        bothAssignedMs: median(timeToBoth),
        minMs: Math.min(...elapsed),
        maxMs: Math.max(...elapsed),
      },
    ];
  }),
);
const matrixVMs = uniqueResources(all);
const { jobs: patchJobs, report: patchReport, dir } = readMatrix(args.patches);
const exported = read(join(dir, "upstream.json"));
assert.equal(patchJobs.length, pins.length);
assert.equal(patchJobs.length, exported.length);
assert.ok(patchJobs.every(verifiedNode));
add(patchReport);
function reviewRow(p, j) {
  assert.ok(p.complete && p.status === "succeeded" && j.summary.winner);
  const versions = j.tasks.map((t) => ({
    phase: t.phase,
    candidate: t.offset,
    passed: sum(t.rows, (r) => r.value.passed),
    tests: sum(t.rows, (r) => r.expectedTests),
    vm: digest(t.metrics.vm),
    disk: digest(t.metrics.disk),
    worker: t.metrics.worker,
  }));
  const patch = verifiedPatch(j.spec, j.summary.winner);
  return {
    repo: p.repo,
    commit: p.commit,
    testsAt: p.testsAt,
    job: p.job,
    files: j.spec.cases.map((c) => c.input),
    tests: versions[0].tests,
    sha256: hash(patch),
    versions,
    elapsedMs: p.ended - p.created,
    reclaimed: p.attempts.length,
  };
}
const fixes = patchReport.projects.map((p, i) => {
  const j = patchJobs[i];
  const e = exported[i];
  const row = reviewRow(p, j);
  assert.equal(e.repo, p.repo);
  assert.equal(e.commit, pins[i].commit);
  assert.equal(e.fix, pins[i].changes[0].commit);
  assert.equal(e.fix, j.spec.candidates[0].commit);
  assert.deepEqual(
    e.paths,
    j.spec.candidates[0].files.map((f) => f.path).sort(),
  );
  assert.equal(row.sha256, e.sha256);
  for (const [k, phase] of ["baseline", "candidate", "replay"].entries()) {
    const v = row.versions[k];
    assert.equal(v.phase, phase);
    assert.ok(!k ? v.passed < v.tests : v.passed === v.tests);
    assert.deepEqual(
      j.tasks[k].rows.map((r) => r.value.identities),
      j.tasks[0].rows.map((r) => r.value.identities),
    );
  }
  return { ...row, fix: e.fix, paths: e.paths };
});
const patches = { summary: patchReport.summary, fixes };

const triageRoot = join(".aw/triage", args.triage);
const { report: original } = readMatrix(args.triage);
const triageJobs = readdirSync(triageRoot)
  .filter((f) => uuid(f.slice(0, -5)) && f.endsWith(".json"))
  .map((f) => {
    const j = read(join(triageRoot, f));
    checkJob(j.spec, j, f.slice(0, -5));
    assert.ok(verifiedNode(j));
    return waveReceipt([j]).projects[0];
  });
const triage = read(join(triageRoot, "report.json")).map(
  ({ repo, finding, repeats }) => {
    const p = original.projects.find((p) => p.repo === repo);
    assert.equal(repeats.length, 3);
    assert.equal(finding, compareFailure(p, repeats));
    for (const r of repeats)
      assert.deepEqual(
        triageJobs.find((v) => v.job === r.job),
        r,
      );
    all.push(...repeats);
    return {
      repo,
      finding,
      runs: repeats.map(({ job, passed, tests, attempts: [a] }) => ({
        job,
        passed,
        tests,
        vm: a.vm,
        disk: a.disk,
        worker: a.worker,
      })),
    };
  },
);
assert.equal(
  triage.length,
  original.projects.filter((p) => p.status === "failed").length,
);
const trim = args.trim.map((file, i) => {
  const j = read(file);
  checkJob(j.spec, j, j.id);
  assert.ok(verifiedNode(j));
  const [p] = add(waveReceipt([j])).projects;
  assert.equal(p.repo, "wooorm/trim-lines");
  const input = inputs.find((v) => v.repo === p.repo);
  assert.equal(p.commit, input.commit);
  const suiteJob = readMatrix(args.triage).jobs.find(
    (v) => v.spec.project.repository === j.spec.project.repository,
  );
  const files = j.spec.project.files;
  for (const old of suiteJob.spec.project.files)
    assert.deepEqual(
      files.find((f) => f.path === old.path),
      old,
    );
  if (i === 1)
    assert.equal(
      files.find((f) => f.path === "boundaries.mjs").content,
      readFileSync("examples/node/trim-lines/boundaries.mjs", "utf8"),
    );
  const row = reviewRow(p, j);
  assert.equal(j.summary.winner, 2);
  assert.ok(j.tasks[0].rows[0].log.includes("did not pass in 30ms"));
  assert.deepEqual(
    row.versions.map((v) => v.passed),
    i ? [3, 0, 4, 4] : [1, 0, 2, 2],
  );
  return row;
});
assert.equal(trim[0].sha256, trim[1].sha256);
const summary = {
  series,
  matrixVMs,
  distinctTaskVMs: uniqueResources(all),
  allReclaimed: sum(all, (p) => p.attempts.length),
  pairedVMs: sum(
    waves.filter((w) => ["snapshot", "direct"].includes(w.cohort)),
    (w) => w.summary.taskVMs,
  ),
  sourceFiles: sum(inputs, (p) => p.files.length),
  tests: sum(inputs, (p) => p.tests),
  alwaysPassed: inputs.filter((p, i) =>
    waves.every((w) => !w.rows[i].misses.length),
  ).length,
};
const result = {
  version: 1,
  profile: {
    nodeVersion,
    nodeImage,
    vmMiB: 256,
    workers: 2,
    logicalCpusEach: 4,
  },
  summary,
  inputs,
  waves,
  patches,
  triage,
  trim,
};
const path = process.argv[3] ?? "results/node-matrix.json";
writeFileSync(path, JSON.stringify(result) + "\n");
console.log(summary);
console.log(path, Math.round(JSON.stringify(result).length / 1024), "KiB");
