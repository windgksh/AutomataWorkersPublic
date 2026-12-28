// Prepare only the two pinned public examples. The operator never runs
// project code. Only the isolated worker can execute the supplied files.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validate, digest } from "../../app/shared/spec.mjs";
import { loadProject, verifiedPatch } from "../../app/cli/node-source.mjs";
import { reviewerTest, withReviewerTest } from "../../app/cli/review-test.mjs";
import { checkJob } from "../../app/cli/matrix-receipts.mjs";
import { summarize } from "../../app/cli/node-runs.mjs";
import { jobReview, reviewScope } from "../../app/shared/node-review.mjs";
import { reclaimedLedger } from "../../app/shared/node-ledger.mjs";

const bytes = (data) => createHash("sha256").update(data).digest("hex");
const truth = {
  fastify: [24, 24, 25, 25],
  rejected: [4, 6],
  corrected: [4, 6, 7, 7],
};

function fixtures() {
  const load = (name) =>
    loadProject(
      JSON.parse(readFileSync("examples/node/" + name + ".json", "utf8")),
      { filesPerVm: name === "process-warning" ? 2 : 1 },
    );
  const spec = load("abbrev/project");
  const extra = reviewerTest({
    "review-test": "examples/node/abbrev/contract.test.mjs",
    "review-count": "2",
    "review-failure": "multiple arguments keep later entries",
  });
  const corrected = withReviewerTest(spec, extra, 2);
  const rejected = validate({
    ...corrected,
    candidates: corrected.candidates.slice(0, 1),
  });
  const fastify = load("process-warning");
  assert.equal(reviewScope(rejected), reviewScope(corrected));
  return { fastify, rejected, corrected };
}

export function reviewReceipt({ name, spec, job, id, patch, note }) {
  const good = name !== "rejected";
  assert.ok(Object.hasOwn(truth, name));
  checkJob(spec, job, id);
  assert.ok(reclaimedLedger(job));
  assert.equal(job.reviewScope, reviewScope(spec));
  assert.equal(job.patchReady, good);
  assert.equal(job.status, good ? "succeeded" : "failed");
  const { byVariant } = summarize(job);
  const passed = byVariant.map((r) => r.testsPassed);
  assert.deepEqual(passed, truth[name]);
  assert.ok(
    byVariant.every(
      (r) =>
        r.incomplete === 0 && r.testsExpected === (name === "fastify" ? 25 : 7),
    ),
  );
  // The two controllers are test instances. Only the dedicated guest on
  // host 2 should ever own their leases.
  assert.ok(
    job.attempts.every((a) => a.worker === "worker-2" && a.reclaimedAt),
  );
  const resources = (key) => {
    const labels = job.tasks.map((t) => t.metrics?.[key]);
    assert.ok(labels.every(Boolean));
    assert.equal(new Set(labels).size, labels.length);
    return labels.map(digest);
  };
  if (good) {
    assert.equal(patch, verifiedPatch(spec, job.summary.winner));
    assert.equal(note, jobReview(job, patch));
  } else {
    assert.equal(job.summary.reason, "no_match");
    assert.equal(patch, null);
    assert.equal(note, null);
  }
  return {
    name,
    id: digest(id),
    scope: job.reviewScope,
    receipt: digest({
      id,
      spec: job.spec,
      tasks: job.tasks,
      attempts: job.attempts,
      summary: job.summary,
    }),
    status: job.status,
    passed,
    tasks: job.tasks.length,
    attempts: job.attempts.length,
    reclaimed: job.attempts.filter((a) => a.reclaimed && a.reclaimedAt).length,
    machines: resources("vm"),
    disks: resources("disk"),
    patchHash: good ? bytes(patch) : null,
    noteHash: good ? bytes(note) : null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  assert.ok(["load", "verify"].includes(arg));
  const result =
    arg === "load"
      ? fixtures()
      : reviewReceipt(JSON.parse(readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify(result) + "\n");
}
