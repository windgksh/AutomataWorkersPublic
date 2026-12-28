#!/usr/bin/env node
// Operator-authorized, bounded repair after an ordered review is exhausted.
// No dynamic instruction from a test output is ever copied into a prompt.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { api, consoleUrl, runProject } from "./node-runs.mjs";
import { checkJob } from "./matrix-receipts.mjs";
import { verifiedPatch, withDraft } from "./node-source.mjs";
import { agentReceipt } from "../shared/agent-receipt.mjs";
import { reclaimedLedger } from "../shared/node-ledger.mjs";
import { validReport } from "../shared/node-project.mjs";
import { canDownloadPatch } from "../shared/node-patch.mjs";
import { reviewScope, jobReview } from "../shared/node-review.mjs";
import {
  digest,
  keys,
  isObject,
  requireThat,
  text,
  safe,
} from "../shared/input.mjs";
import { uuid } from "../shared/wire.mjs";

export function revisionPlan(parent, instructions) {
  const p = instructions;
  safe(p);
  requireThat(isObject(p), "Expected revision instructions");
  keys(p, ["scope", "path", "find", "goal", "feedback"]);
  requireThat(
    parent?.spec?.strategy === "fallback" &&
      parent.reviewScope === p.scope &&
      reviewScope(parent.spec) === p.scope,
    "Review scope changed",
  );
  checkJob(parent.spec, parent, parent.id);
  const receipt = agentReceipt(parent);
  requireThat(
    receipt.action === "revise" &&
      receipt.rejected.length === parent.spec.candidates.length &&
      digest(receipt) === digest(parent.agent),
    "Expected an exhausted, reclaimed ordered review",
  );
  const { path, find, goal, feedback } = p;
  text(goal, 750, "goal");
  text(find, 1500, "snippet");
  requireThat(
    parent.spec.project.editable.includes(path) &&
      parent.spec.project.files
        .find((f) => f.path === path)
        ?.content.split(find).length === 2,
    "Expected one approved edit",
  );
  if (feedback !== undefined) {
    requireThat(isObject(feedback), "Invalid feedback rule");
    keys(feedback, ["file", "test", "hint"]);
    requireThat(
      parent.spec.cases.some((c) => c.input === feedback.file),
      "Unreviewed feedback file",
    );
    text(feedback.test, 256, "test");
    text(feedback.hint, 950, "feedback hint");
  }
  const grades = receipt.rejected.map((r) => r.passed + "/" + r.tests);
  const count = grades.length === 2 ? "Two" : String(grades.length);
  return {
    scope: p.scope,
    path,
    find,
    prompt:
      count +
      " drafts failed the same review (" +
      grades.join(" and ") +
      "). " +
      goal,
    feedback,
    limit: feedback ? 2 : 1,
  };
}

export function allowedFeedback(job, rule) {
  if (
    !rule ||
    job.status !== "failed" ||
    job.summary?.reason !== "no_match" ||
    !reclaimedLedger(job)
  )
    return false;
  const files = (phase) =>
    job.tasks.filter((t) => t.phase === phase).flatMap((t) => t.rows ?? []);
  const rows = files("candidate"),
    base = files("baseline");
  if (rows.length !== job.spec.cases.length || base.length !== rows.length)
    return false;
  // Keep the hint gate independently testable. Neither a missing report nor
  // an incomplete pass can be interpreted as the approved single failure.
  for (const [i, row] of rows.entries()) {
    const { input, expected } = job.spec.cases[i];
    const current = row?.value;
    const original = base[i]?.value;
    if (
      !row?.ok ||
      !base[i]?.ok ||
      !validReport(current, input) ||
      !validReport(original, input) ||
      current.identities !== original.identities ||
      current.tests !== expected ||
      current.passed + current.failed !== expected ||
      current.status !== (current.failed ? "failed" : "passed") ||
      row.pass !== (current.failed === 0)
    )
      return false;
  }
  const misses = rows.filter((r) => !r.pass);
  return (
    misses.length === 1 &&
    misses[0].value.file === rule.file &&
    misses[0].value.failed === 1 &&
    misses[0].value.failedNames?.length === 1 &&
    misses[0].value.failedNames[0] === rule.test
  );
}

const generate = (request) => api("plan", request, { timeout: 125000 });
async function artifacts(job) {
  const get = (type) =>
    fetch(consoleUrl + "/v1/jobs/" + job.id + "/" + type, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  const [patch, review] = await Promise.all([get("patch"), get("review")]);
  const publish = canDownloadPatch(job);
  requireThat(
    job.patchReady === publish &&
      patch.status === (publish ? 200 : 409) &&
      review.status === patch.status,
    "Export gate mismatch",
  );
  if (!publish) return { http: patch.status };
  const bytes = await patch.text();
  requireThat(
    bytes === verifiedPatch(job.spec, job.summary.winner) &&
      (await review.text()) === jobReview(job, bytes),
    "Review bytes changed",
  );
  return {
    http: patch.status,
    patchHash: createHash("sha256").update(bytes).digest("hex"),
  };
}
export async function revise(
  parent,
  instructions,
  {
    plan = generate,
    run = runProject,
    readArtifacts = artifacts,
    onSubmit,
  } = {},
) {
  const policy = revisionPlan(parent, instructions);
  const { strategy, ...base } = parent.spec;
  const used = new Set(base.candidates.map((c) => digest(c.files)));
  const seen = { vm: new Set(), disk: new Set() };
  function evidence(job) {
    requireThat(reclaimedLedger(job), "Unreclaimed attempts");
    return job.attempts.map((a) => {
      const record = { worker: a.worker, reclaimed: a.reclaimed };
      for (const key of ["vm", "disk"]) {
        const value = a.metrics?.[key];
        requireThat(
          value && !seen[key].has(value),
          "Missing or reused revision resource",
        );
        seen[key].add(value);
        record[key] = digest(value);
      }
      return record;
    });
  }
  const result = {
    version: 1,
    parent: digest(parent.id),
    scope: policy.scope,
    policy: digest(instructions),
    previous: evidence(parent),
    rounds: [],
  };
  let prompt = policy.prompt,
    previous = policy.find;
  for (let n = 0; n < policy.limit; n++) {
    let draft;
    const proposed = await withDraft(
      {
        ...base,
        candidates: [],
        name:
          "AI revision " +
          (n + 1) +
          " · " +
          base.project.repository.split("/").at(-1),
      },
      { path: policy.path, find: policy.find, prompt },
      async (request) => {
        draft = await plan({ ...request, previous });
        return draft;
      },
    );
    requireThat(
      !proposed.report.unchanged && proposed.spec.candidates.length === 1,
      "Model did not change the snippet",
    );
    const spec = proposed.spec,
      change = digest(spec.candidates[0].files);
    requireThat(
      !used.has(change) && reviewScope(spec) === policy.scope,
      "Draft repeated or review changed",
    );
    used.add(change);
    const job = await run(spec, { onSubmit });
    checkJob(spec, job, job.id);
    requireThat(
      job.reviewScope === policy.scope,
      "Review scope changed while running",
    );
    const attempts = evidence(job);
    const exports = await readArtifacts(job);
    const stages = job.tasks.map((t) => ({
      phase: t.phase,
      worker: t.metrics.worker,
      passed: t.rows.reduce((s, r) => s + r.value.passed, 0),
      tests: t.rows.reduce((s, r) => s + r.value.tests, 0),
    }));
    const retry = n === 0 && allowedFeedback(job, policy.feedback);
    const action = canDownloadPatch(job)
      ? "review_patch"
      : retry
        ? "revise"
        : "inspect";
    result.rounds.push({
      job: digest(job.id),
      model: draft.model,
      modelMs: draft.elapsedMs,
      tokens: draft.tokens,
      prompt: digest(prompt),
      change,
      attempts,
      stages,
      action,
      ...exports,
    });
    if (!retry) break;
    // Only a preconfigured hint may be used. No arbitrary VM text.
    previous = draft.source.trim();
    prompt = policy.feedback.hint;
  }
  return { ...result, digest: digest(result) };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values: o } = parseArgs({
      options: {
        job: { type: "string" },
        instructions: { type: "string" },
        run: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
    if (o.help)
      console.log(
        "npm run node:revise -- --job ID --instructions FILE [--run]",
      );
    else {
      requireThat(
        uuid(o.job) && o.instructions,
        "Expected a review ID and an instructions file",
      );
      const parent = await api("jobs/" + o.job);
      requireThat(parent.id === o.job, "Wrong parent job");
      const rules = JSON.parse(readFileSync(o.instructions, "utf8"));
      const proposal = revisionPlan(parent, rules);
      const report = o.run
        ? await revise(parent, rules, {
            onSubmit: (id) => console.error("Review", consoleUrl + "/#" + id),
          })
        : {
            scope: proposal.scope,
            path: proposal.path,
            maximumNewJobs: proposal.limit,
            willExecute: false,
          };
      console.log(JSON.stringify(report, null, 2));
      if (o.run && report.rounds.at(-1).action !== "review_patch")
        process.exitCode = 2;
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
