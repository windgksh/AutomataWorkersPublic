// Two pinned Node.js suites with one test file per lease. This is a match
// check across repeat submissions. The project cache can also get warmer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { loadProject } from "../app/cli/node-source.mjs";
import { api, runProject } from "../app/cli/node-runs.mjs";
import {
  checkJob,
  waveReceipt,
  projectName,
  quantile,
} from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/spec.mjs";
import { workers, idle } from "./adaptive-work.mjs";

const read = (name) =>
  JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
const suites = read("examples/node/suites.json").slice(1, 3);
const hash = /^[a-f0-9]{64}$/;

export function extractSuite(spec, job, id) {
  checkJob(spec, job, id);
  const [p] = waveReceipt([job]).projects;
  assert.ok(p.complete && p.filesPerVm === 1 && p.status === "succeeded");
  assert.equal(p.attempts.length, p.files.length);
  assert.equal(p.expected, p.tests);
  assert.equal(p.tests, p.passed);
  const { starts, observed } = job.workload;
  return {
    repo: p.repo,
    commit: p.commit,
    source: digest(job.spec.project),
    identities: p.identities,
    outcome: p.outcome,
    tests: p.passed,
    elapsedMs: p.ended,
    files: p.files.map(({ file, passed, tests, pass }) => {
      assert.ok(pass && passed === tests);
      return [file, passed];
    }),
    attempts: p.attempts.map(
      ({ worker, start, end, reclaimed, cache, vm, disk }) => ({
        worker: workers.indexOf(worker) + 1,
        start,
        end,
        reclaimed,
        cache,
        vm,
        disk,
      }),
    ),
    workers: workers.map((key) => ({
      start: starts[key],
      observed: observed[key],
    })),
  };
}

export function checkSuites(rows) {
  const uniqueVM = new Set(),
    uniqueDisk = new Set();
  let tests = 0;
  assert.equal(rows.length, 4);
  for (const [i, r] of rows.entries()) {
    const manifest = suites[i % 2];
    assert.equal(r.repo, projectName(manifest.repository));
    assert.equal(r.commit, manifest.commit);
    for (const name of ["source", "identities", "outcome"])
      assert.match(r[name], hash);
    assert.deepEqual(r.files, Object.entries(manifest.tests));
    assert.equal(
      r.tests,
      r.files.reduce((n, [, count]) => n + count, 0),
    );
    tests += r.tests;
    assert.equal(r.attempts.length, r.files.length);
    for (const a of r.attempts) {
      assert.ok(
        [1, 2].includes(a.worker) &&
          a.start >= 0 &&
          a.end > a.start &&
          a.end <= r.elapsedMs &&
          a.reclaimed >= a.end,
      );
      assert.match(a.vm, hash);
      assert.match(a.disk, hash);
      assert.ok(!uniqueVM.has(a.vm) && !uniqueDisk.has(a.disk));
      uniqueVM.add(a.vm);
      uniqueDisk.add(a.disk);
    }
    assert.equal(r.workers.length, 2);
    for (const [w, { start, observed: s }] of r.workers.entries()) {
      const own = r.attempts.filter((a) => a.worker === w + 1);
      assert.ok(own.length && s.leases === own.length);
      assert.ok(
        s.observedMs * 2 >= r.elapsedMs,
        "Insufficient single-job measurements",
      );
      assert.ok(
        Math.abs(
          quantile(
            own.map((a) => a.start),
            0.95,
          ) - s.queueP95Ms,
        ) <= 100,
      );
      assert.ok(
        s.samples >= 1 &&
          s.busy >= 0 &&
          s.busy <= 100 &&
          s.wait >= 0 &&
          s.wait <= 100,
      );
      assert.ok(
        start.target >= 1 &&
          start.target <= 8 &&
          start.runs >= 0 &&
          start.runs <= 5,
      );
      if (i >= 2) {
        const first = rows[i - 2];
        for (const name of ["source", "identities", "outcome"])
          assert.equal(r[name], first[name]);
        const prior = first.workers[w].observed;
        if (prior.target !== null || prior.basis === "mixed") {
          assert.ok(start.runs > 0, "Eligible prior was not found");
          if (start.runs === 1) {
            for (const k of ["busy", "wait", "queueP95Ms"])
              assert.equal(start[k], prior[k]);
          }
        }
      }
    }
  }
  return { tests, taskVMs: uniqueVM.size, disks: uniqueDisk.size };
}

async function run() {
  const specs = suites.map((m) =>
    loadProject(m, { filesPerVm: 1, parallel: "auto" }),
  );
  const rows = [];
  for (const round of [1, 2]) {
    for (const spec of specs) {
      const current = await idle();
      assert.ok(
        current.worker.nodes.every(
          (n) =>
            n.limits.target.learned &&
            n.limits.vmMiB === 256 &&
            n.scaling.ceiling === 8 &&
            n.scaling.sample.cpus === 4,
        ),
        "Use two idle, history-enabled four-CPU workers with eight 256 MiB slots each",
      );
      const request = { ...spec, name: spec.name + " · history " + round };
      const j = await runProject(request, {
        onSubmit: (id) => console.error("Submitted", id),
      });
      await idle();
      const job = await api("jobs/" + j.id, undefined, { retryRead: true });
      rows.push(extractSuite(request, job, j.id));
      await wait(6000);
    }
  }
  checkSuites(rows);
  process.stdout.write(JSON.stringify(rows) + "\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { values } = parseArgs({ options: { run: { type: "boolean" } } });
  if (values.run) await run();
  else
    console.log(
      "Verified recorded suites offline",
      checkSuites(read("results/learned-node.json")),
    );
}
