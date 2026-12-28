// Demonstrate the difference between per-file process isolation, per-batch
// VM isolation, and reusing a frozen project across fresh patch reviews.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { read, uniqueResources } from "./matrix-reader.mjs";
import {
  api,
  consoleUrl,
  runProject,
  summarize,
} from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { loadProject, verifiedPatch } from "../app/cli/node-source.mjs";
import { withReviewerTest } from "../app/cli/review-test.mjs";
import { checkJob, waveReceipt } from "../app/cli/matrix-receipts.mjs";
import { controlSpecs, scratchCheck } from "../app/cli/scratch-control.mjs";
import { digest } from "../app/shared/spec.mjs";
import { canDownloadPatch } from "../app/shared/node-patch.mjs";

const { values } = parseArgs({
  options: { run: { type: "boolean" }, json: { type: "boolean" } },
});
const { path, content } = scratchCheck();
const manifest = read(new URL("../examples/node/pino.json", import.meta.url));
const folder = join(".aw", "boundaries", randomUUID());
const save = (name, body) =>
  writeFileSync(join(folder, name), body, { mode: 0o600, flag: "wx" });

async function checkIdle() {
  for (let i = 0; i < 20; i++) {
    const state = diagnose(
      await api("status", undefined, { retryRead: true }),
      { dual: true, node: true, idle: true },
    );
    if (state.ok) return;
    await wait(500);
  }
  throw Error("Need two idle Node workers with confirmed cleanup");
}

async function main() {
  if (!values.run) {
    console.log(
      JSON.stringify({
        submitted: false,
        repository: manifest.repository,
        steps: [
          "Two Node processes in one VM",
          "Two processes in separate VMs",
          "Three patch reviews with a fresh replay each",
        ],
        expected: ["3/4, EEXIST", "4/4", "74/75 to 75/75 to 75/75"],
      }),
    );
    return;
  }
  await checkIdle();
  const start = performance.now(),
    base = loadProject(manifest, { filesPerVm: 4 });
  const fetchMs = Math.round(performance.now() - start);
  const review = withReviewerTest(base, { path, content, expected: 2 });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const runs = [],
    projects = [];
  let original;
  for (const [i, spec] of [
    ...controlSpecs(base, content),
    review,
    review,
    review,
  ].entries()) {
    const key = randomUUID();
    const job = await runProject(spec, {
      key,
      ...(i === 1 ? { isolateFrom: original } : {}),
      onSubmit: (id) => console.error("Run", i + 1, id),
    });
    save("job-" + i + ".json", JSON.stringify(job));
    checkJob(spec, job, job.id);
    const project = waveReceipt([job]).projects[0];
    projects.push(project);
    const response = await fetch(consoleUrl + "/v1/jobs/" + job.id + "/patch", {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const report = summarize(job);
    const rows = job.tasks.flatMap((t) => t.rows);
    assert.equal(job.patchReady, i >= 2);
    assert.equal(canDownloadPatch(job), i >= 2);
    assert.equal(response.status, i < 2 ? 409 : 200);
    assert.equal(report.attempts, report.reclaimed);
    assert.equal(report.attempts, [1, 2, 3, 3, 3][i]);
    assert.equal(report.taskVMs, report.attempts);
    const passes = report.byVariant.map((v) => v.testsPassed);
    assert.deepEqual(passes, i === 0 ? [3] : i === 1 ? [4] : [74, 75, 75]);
    assert.equal(report.status, i === 0 ? "failed" : "succeeded");
    if (i === 1) {
      assert.equal(job.isolation.state, "passed_separately");
      assert.equal(
        (await api("receipt", { isolate: original }, { key })).id,
        job.id,
      );
      const duplicate = await api("jobs/" + original + "/isolate", {}, { key });
      assert.equal(duplicate.id, job.id);
      assert.ok(duplicate.duplicate);
      await assert.rejects(
        api("receipt", { retry: original }, { key }),
        (e) => e.status === 409,
      );
      await assert.rejects(
        api("jobs/" + original + "/isolate", { filesPerVm: 2 }, { key }),
        (e) => e.status === 400,
      );
      assert.equal((await api("jobs/" + original)).status, "failed");
    }
    if (i === 0) {
      original = job.id;
      assert.equal(job.canIsolate, true);
      assert.equal(rows[0].pass, true);
      assert.equal(rows[1].pass, false);
      assert.match(rows[1].log, /EEXIST/);
    }
    if (i < 2) {
      await response.arrayBuffer();
    } else {
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(
        bytes.equals(Buffer.from(verifiedPatch(spec, job.summary.winner))),
      );
      save("review-" + i + ".patch", bytes);
      assert.equal(
        rows.filter((r) => r.value.file === path && r.pass).length,
        3,
      );
    }
    runs.push({
      job: project.job,
      mode: i === 0 ? "shared" : i === 1 ? "separate" : "review",
      status: report.status,
      filesPerVm: report.filesPerVm,
      elapsedMs: report.elapsedMs,
      passed: passes,
      expected: report.byVariant.map((v) => v.testsExpected),
      ...(i === 0 ? { error: "EEXIST" } : {}),
      download: response.status,
      workspace: job.tasks[0].metrics.workspaceDigest,
      tasks: project.attempts.map(({ vm, disk, cache, worker }) => ({
        vm,
        disk,
        cache,
        worker,
      })),
      reclaimed: report.reclaimed,
    });
  }
  assert.equal(runs[0].workspace, runs[1].workspace);
  assert.equal(projects[0].identities, projects[1].identities);
  assert.equal(new Set(runs.slice(2).map((v) => v.workspace)).size, 1);
  const taskVMs = uniqueResources(projects);
  await checkIdle();
  const report = {
    version: 1,
    repository: manifest.repository,
    commit: manifest.commit,
    testsAt: manifest.testsAt,
    probe: digest(content),
    packages: manifest.packages.map(({ name, version, integrity }) => ({
      name,
      version,
      integrity,
    })),
    fetchMs,
    taskVMs,
    runs,
  };
  save("report.json", JSON.stringify(report, null, 2) + "\n");
  if (values.json) console.log(JSON.stringify(report));
  else {
    console.table(
      runs.map((r) => ({
        mode: r.mode,
        passed: r.passed.join(" / "),
        ms: r.elapsedMs,
        vms: r.tasks.length,
        cache: r.tasks.map((t) => t.cache).join(" "),
        download: r.download,
      })),
    );
    console.log(taskVMs, "distinct task VMs and disks reclaimed.", folder);
  }
}
main().catch((e) => {
  console.error(e.message.slice(0, 500));
  process.exitCode = 1;
});
