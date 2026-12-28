// Paired comparisons of the same locked packages and tests. Run from
// the repository root with a configured two-host console on loopback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { uuid } from "../app/shared/wire.mjs";
import { packagePins } from "../app/shared/node-packages.mjs";
import { median } from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/input.mjs";
import { read, readMatrix, uniqueResources } from "./matrix-reader.mjs";

const manifest = "examples/node/dependencies.json";
const { values: o } = parseArgs({
  options: {
    run: { type: "boolean" },
    json: { type: "boolean" },
    saved: { type: "string" },
  },
});
const planned = Array.from({ length: 6 }, (_, i) =>
  i % 2 ? ["per-file", "whole"] : ["whole", "per-file"],
);
const replay = o.saved !== undefined;
if (replay)
  assert.ok(
    !o.run && uuid(o.saved),
    "Use --saved with a package-run UUID alone",
  );
if (!o.run && !replay) {
  console.log(
    JSON.stringify({
      submitted: false,
      projects: read(manifest).length,
      pairs: planned,
    }),
  );
} else {
  const dir = join(".aw", "package-runs", o.saved ?? randomUUID());
  if (!replay) mkdirSync(dir, { recursive: true, mode: 0o700 });
  console.error("Dependency experiment", dir);
  const save = (name, data) =>
    writeFileSync(
      join(dir, name + ".json"),
      JSON.stringify(data, null, 2) + "\n",
      { mode: 0o600, flag: "wx" },
    );
  const ids = [],
    projects = [],
    runs = [];
  let first, fetchMs, hosts;
  const pins = read(manifest);
  for (const [p, order] of planned.entries()) {
    for (const mode of order) {
      const info = replay
        ? read(join(dir, "wave-" + (ids.length + 1) + ".json"))
        : JSON.parse(
            execFileSync(
              process.execPath,
              [
                "app/cli/node-matrix.mjs",
                "--run",
                "--json",
                "--" + mode,
                ...(ids.length
                  ? ["--reuse", ids[0]]
                  : ["--manifest", manifest]),
              ],
              {
                encoding: "utf8",
                timeout: 300000,
                stdio: ["ignore", "pipe", "inherit"],
              },
            ),
          );
      ids.push(info.id);
      if (!replay) save("wave-" + ids.length, info);
      const { report, jobs } = readMatrix(info.id);
      for (const sample of [report.before, report.after]) {
        const capacity = sample.workers.map(
          ({ id, slots, budgetMiB, vmMiB }) => ({
            id,
            slots,
            budgetMiB,
            vmMiB,
          }),
        );
        hosts ??= capacity;
        assert.deepEqual(capacity, hosts, "Worker capacity changed");
      }
      for (const [i, job] of jobs.entries()) {
        assert.equal(job.spec.project.repository, pins[i].repository);
        assert.equal(job.spec.project.commit, pins[i].commit);
        const deps = job.spec.project.packages.map(({ files, ...p }) => ({
          ...p,
          include: files.map((f) => f.path).sort(),
        }));
        assert.deepEqual(
          deps,
          packagePins(pins[i].packages),
          "Lock or selected package files changed",
        );
      }
      const corpus = report.projects.map((r, i) => ({
        repo: r.repo,
        commit: r.commit,
        tests: r.tests,
        files: r.files.length,
        input: r.input,
        identities: r.identities,
        packages: jobs[i].spec.project.packages.map(
          (pkg) => pkg.name + "@" + pkg.version,
        ),
      }));
      if (!first) {
        first = corpus;
        fetchMs = info.fetchMs;
      } else
        assert.deepEqual(corpus, first, "Files, packages or tests changed");
      const s = report.summary;
      assert.equal(s.repositories, 6);
      assert.equal(s.files, 12);
      assert.equal(s.passed, 185);
      assert.equal(s.tests, 185);
      assert.equal(s.succeeded, 6);
      assert.equal(s.taskVMs, mode === "whole" ? 6 : 12);
      assert.equal(s.reclaimed, s.taskVMs);
      projects.push(...report.projects);
      runs.push({
        pair: p + 1,
        mode,
        elapsedMs: s.elapsedMs,
        peak: s.peakLeases,
        workers: s.workers.map((w) => w.leases),
        tests: s.tests,
        passed: s.passed,
        taskVMs: s.taskVMs,
        reclaimed: s.reclaimed,
        builders: s.builds,
        direct: s.direct,
        receipt: digest(report.projects),
        tasks: report.projects.flatMap((p, i) =>
          p.attempts.map(
            ({ vm, disk, worker, cache, startMs, cleanupMs }, a) => {
              const m = jobs[i].attempts[a].metrics;
              assert.ok(vm === digest(m.vm) && disk === digest(m.disk));
              return {
                repo: p.repo,
                vm,
                disk,
                worker,
                cache,
                startMs,
                runningMs: m.startup.runningMs,
                cleanupMs,
              };
            },
          ),
        ),
      });
    }
  }
  const taskVMs = uniqueResources(projects);
  const middle = (mode) =>
    median(runs.filter((r) => r.mode === mode).map((r) => r.elapsedMs));
  const result = {
    version: 2,
    hosts,
    manifest: digest(pins),
    corpus: first,
    fetchMs,
    runs,
    taskVMs,
    medianMs: { whole: middle("whole"), perFile: middle("per-file") },
  };
  if (!replay) save("report", result);
  if (o.json) console.log(JSON.stringify(result));
  else {
    console.table(runs.map(({ receipt, ...v }) => v));
    console.log(
      result.medianMs,
      taskVMs,
      "distinct task VMs and disks reclaimed.",
      dir,
    );
  }
}
