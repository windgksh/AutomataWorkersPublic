// The human decision is evidence about a fixed review. It cannot authorize an
// export, change the tests, or cause an upstream repository to be modified.
import { createHash } from "node:crypto";
import { digest, isObject, keys, requireThat } from "../shared/input.mjs";
import { reclaimedLedger } from "../shared/node-ledger.mjs";
import { projectPatch } from "../shared/node-patch.mjs";
import { one, readJob } from "./job-queries.mjs";
import { record } from "./job-admission.mjs";

export function reviewIdentity(job) {
  requireThat(
    job.ended &&
      job.reviewScope &&
      reclaimedLedger(job) &&
      (job.patchReady ||
        (job.status === "failed" && job.summary?.reason === "no_match")),
    "Complete the review and reclaim all attempts first",
    409,
  );
  const patch = job.patchReady
    ? createHash("sha256")
        .update(projectPatch(job.spec, job.summary.winner))
        .digest("hex")
    : null;
  const review = digest([
    job.id,
    job.reviewScope,
    job.spec.candidates,
    job.summary,
    patch,
  ]);
  return { review, scope: job.reviewScope, patch };
}

export function checkFeedback(body, identity) {
  requireThat(isObject(body), "Feedback required");
  keys(body, ["review", "decision"]);
  requireThat(body.review === identity.review, "Review changed", 409);
  const choices = identity.patch
    ? ["adopted", "declined", "incorrect_pass", "unsure"]
    : ["correct_block", "incorrect_block", "unsure"];
  requireThat(
    choices.includes(body.decision),
    "Decision does not match the review outcome",
  );
  return body.decision;
}
export async function reviewEvent(store, actor, id, action, body) {
  requireThat(actor.role === "reviewer", "Reviewer access required", 403);
  const result = await store.transaction(async (c) => {
    const job = await one(
      c,
      "SELECT submitted_by FROM aw_jobs WHERE id=$1 AND workspace=$2 FOR NO KEY UPDATE",
      [id, actor.workspace],
    );
    requireThat(job, "Job not found", 404);
    requireThat(
      job.submitted_by !== actor.member,
      "Use a different reviewer",
      403,
    );
    const current = await readJob(c, id);
    const { member } = actor;
    const identity = reviewIdentity(current);
    const prior = (event) =>
      current.events.find((e) => e.event === event && e.data.member === member);
    const started = prior("review_started");
    if (action === "begin-review") {
      requireThat(
        isObject(body) && !Object.keys(body).length,
        "Send an empty object",
      );
      if (started) return { ...started.data, duplicate: true };
      const row = { member, ...identity };
      await record(c, id, null, "review_started", row);
      return { ...row, duplicate: false };
    }
    requireThat(
      action === "feedback" && started?.data.review === identity.review,
      "Begin this review first",
      409,
    );
    const decision = checkFeedback(body, identity);
    const saved = prior("review_feedback");
    if (saved) {
      requireThat(
        saved.data.decision === decision,
        "A decision was already recorded",
        409,
      );
      return { ...saved.data, duplicate: true };
    }
    const time = await one(
      c,
      "SELECT GREATEST(0,round(extract(epoch FROM (clock_timestamp()-at))*1000))::float8 AS ms FROM aw_events WHERE job=$1 AND seq=$2",
      [id, started.seq],
    );
    const row = { member, ...identity, decision, elapsedMs: time.ms };
    await record(c, id, null, "review_feedback", row);
    return { ...row, duplicate: false };
  });
  if (!result.duplicate) store.change(id);
  return result;
}
