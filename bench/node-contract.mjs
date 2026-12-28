// Reproduce an accepted model edit and audit it against the reviewer's
// independent requirements. Keep the original receipt, including its pass.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { read, uniqueResources } from "./matrix-reader.mjs";
import { digest } from "../app/shared/spec.mjs";
import { jobReview, reviewScope } from "../app/shared/node-review.mjs";
import { checkJob, sum, waveReceipt } from "../app/cli/matrix-receipts.mjs";
import {
  confirmCorrection,
  loadProject,
  verifiedPatch,
} from "../app/cli/node-source.mjs";
import { contractFixture, contractInputs } from "../app/cli/contract-proof.mjs";
import { consoleUrl, runProject, api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { verifyContract } from "../demo/matrix/contract-check.mjs";

const { values } = parseArgs({
  options: {
    run: { type: "boolean" },
    json: { type: "boolean" },
    "check-patch": { type: "boolean" },
  },
});
const agent = read("results/node-agents.json");
const { manifest, check } = contractFixture();
if (values["check-patch"]) {
  assert.ok(
    !values.run,
    "Use --check-patch by itself. It never submits a review.",
  );
  const ref = read("results/node-contract.json");
  verifyContract(ref, agent, manifest, check.content);
  const { winner, patchHash } = ref.rounds[2];
  const bytes = readFileSync("results/fix.patch");
  const note = readFileSync("results/node-review.md");
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  assert.equal(sha(bytes), patchHash, "Correction differs from the review");
  const proofs = read("results/node-contract-proof.json").hosts;
  assert.equal(proofs.length, 2);
  for (const h of proofs) {
    assert.equal(h.patchHash, patchHash);
    assert.equal(
      h.noteHash,
      sha(note),
      "Review note differs from the standalone record",
    );
  }
  const spec = contractInputs(loadProject(manifest), check)[2];
  assert.ok(note.includes(reviewScope(spec)) && note.includes(patchHash));
  const result = confirmCorrection(spec, winner, bytes.toString("utf8"));
  assert.deepEqual(result.paths, manifest.editable);
  if (values.json)
    console.log(
      JSON.stringify({
        ...result,
        patchHash,
        submitted: false,
        executedTests: false,
      }),
    );
  else
    console.log(
      "Verified",
      patchHash,
      "against",
      result.files,
      "files at",
      result.commit,
      "\nChanged",
      result.paths.join(", "),
      "and restored the original tree. No tests or VMs ran.",
    );
} else if (!values.run) {
  console.log(
    "Plan only. Rerun the recorded npm/abbrev-js draft on 5 upstream tests, on 7 tests and alongside a second edit. Add --run to submit.",
  );
} else {
  const ready = () =>
    api("status", undefined, { retryRead: true }).then((state) =>
      diagnose(state, { dual: true, node: true, idle: true }),
    );
  assert.ok((await ready()).ok, "Need two idle workers");
  const base = loadProject(manifest);
  const input = contractInputs(base, check);
  const [draft] = input;
  const change = digest(draft.candidates[0].files);
  const id = randomUUID(),
    dir = join(".aw", "reviews", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (name, data) =>
    writeFileSync(join(dir, name), data, { flag: "wx", mode: 0o600 });
  const projects = [],
    rounds = [];
  for (const [i, spec] of input.entries()) {
    assert.equal(digest(spec.candidates[0].files), change);
    const job = await runProject(spec, {
      onSubmit: (id) => console.error("Review", i + 1, id),
    });
    save("job-" + i + ".json", JSON.stringify(job));
    checkJob(spec, job, job.id);
    const project = waveReceipt([job]).projects[0];
    projects.push(project);
    assert.equal(project.attempts.length, job.tasks.length);
    const response = await fetch(consoleUrl + "/v1/jobs/" + job.id + "/patch", {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const md = await fetch(consoleUrl + "/v1/jobs/" + job.id + "/review", {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(md.status, response.status);
    assert.equal(job.reviewScope, reviewScope(spec));
    const row = {
      job: project.job,
      change: digest(job.spec.candidates[0].files),
      workspace: digest(job.spec.project.files),
      status: job.status,
      winner: job.summary.winner ?? null,
      reason: job.summary.reason ?? null,
      download: response.status,
      phases: job.tasks.map((t) => ({
        phase: t.phase,
        variant: t.offset,
        passed: sum(t.rows, (v) => v.value.passed),
        tests: sum(t.rows, (v) => v.value.tests),
        identities: t.rows.map((v) => v.value.identities),
        worker: t.metrics.worker,
        vm: digest(t.metrics.vm),
        disk: digest(t.metrics.disk),
      })),
      reclaimed: job.attempts.filter((a) => a.reclaimed).length,
    };
    assert.ok(job.attempts.every((a) => a.reclaimed));
    if (job.status === "succeeded") {
      assert.equal(response.status, 200);
      assert.ok(
        bytes.equals(Buffer.from(verifiedPatch(spec, job.summary.winner))),
      );
      row.patchHash = createHash("sha256").update(bytes).digest("hex");
      const note = await md.text();
      assert.equal(note, jobReview(job, bytes.toString("utf8")));
      assert.ok(note.includes(row.patchHash) && note.includes(job.reviewScope));
      save("review-" + i + ".md", note);
      save("review-" + i + ".patch", bytes);
    } else assert.equal(response.status, 409);
    rounds.push(row);
  }
  const result = {
    version: 1,
    repo: "npm/abbrev-js",
    commit: base.project.commit,
    testsAt: base.project.testsAt,
    check: digest(check.content),
    taskVMs: uniqueResources(projects),
    rounds,
  };
  verifyContract(result, agent, manifest, check.content);
  save("report.json", JSON.stringify(result, null, 2) + "\n");
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.table(
      rounds.map((r) => ({
        tests: r.phases.map((p) => p.passed + "/" + p.tests).join("  "),
        download: r.download,
        vm: r.reclaimed,
      })),
    );
    console.log(dir);
  }
}
