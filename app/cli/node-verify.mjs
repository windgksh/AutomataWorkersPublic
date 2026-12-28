#!/usr/bin/env node
import {
  reviewOptions,
  reviewerTest,
  withReviewerTest,
} from "./review-test.mjs";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, blocks, validate } from "../shared/spec.mjs";
import { canDownloadPatch } from "../shared/node-patch.mjs";
import { jobReview } from "../shared/node-review.mjs";
import {
  loadProject,
  loadDraftProject,
  verifiedPatch,
  withDraft,
} from "./node-source.mjs";
import { api, consoleUrl, runProject, summarize } from "./node-runs.mjs";

async function main() {
  const { values: opt } = parseArgs({
    options: {
      ...reviewOptions,
      manifest: { type: "string" },
      patch: { type: "string", multiple: true },
      "files-per-vm": { type: "string" },
      "replay-window-ms": { type: "string" },
      parallel: { type: "string" },
      draft: { type: "boolean" },
      "draft-only": { type: "boolean" },
      fallback: { type: "boolean" },
      run: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (opt.help) {
    console.log(
      "npm run node:verify -- [--manifest examples/node/process-warning.json] [--patch file.patch ...] [--review-test FILE --review-count N [--review-failure LABEL]] [--draft | --draft-only] [--fallback] [--files-per-vm N|auto] [--replay-window-ms 0..15000] [--parallel N] [--run] [--json]",
    );
    console.log(
      "--fallback runs the next supplied patch only after a confirmed test failure. The first passing patch gets a fresh replay.",
    );
    console.log(
      "Fetch pinned public Git files without a checkout. --patch replaces example candidates with local diffs. --draft adds a local model candidate. --draft-only verifies the model by itself, with no reference candidate. --run submits to the loopback console and exports only a replayed patch for review.",
    );
    return;
  }
  const check = reviewerTest(opt);
  const windowText = opt["replay-window-ms"];
  if (
    windowText !== undefined &&
    (!/^(0|[1-9][0-9]{0,4})$/.test(windowText) || Number(windowText) > 15000)
  )
    throw Error("Use --replay-window-ms with an integer from 0 to 15000");
  const manifest = JSON.parse(
    readFileSync(
      opt.manifest ??
        new URL("../../examples/node/process-warning.json", import.meta.url),
      "utf8",
    ),
  );
  if (
    manifest.mode === "suite" &&
    (opt.draft || opt["draft-only"] || opt.patch)
  )
    throw Error("Read-only suites cannot take edits");
  if (opt["draft-only"] && (opt.draft || opt.patch))
    throw Error("--draft-only cannot be mixed with --draft or --patch");
  const options = {
    replayWindowMs: windowText === undefined ? undefined : Number(windowText),
    patches: opt.patch?.map((file) =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        readFileSync(file),
      ),
    ),
    filesPerVm:
      opt["files-per-vm"] === "auto"
        ? "auto"
        : opt["files-per-vm"] === undefined
          ? undefined
          : Number(opt["files-per-vm"]),
    parallel:
      opt.parallel === undefined
        ? undefined
        : opt.parallel === "auto"
          ? "auto"
          : Number(opt.parallel),
  };
  // Validate the final width after appending the operator's file.
  const finalWidth = options.filesPerVm ?? manifest.filesPerVm;
  if (check) options.filesPerVm = "auto";
  const plan = (input) => api("plan", input, { timeout: 129000 });
  let spec, draft;
  if (opt["draft-only"]) {
    ({ spec, report: draft } = await loadDraftProject(manifest, options, plan));
  } else {
    spec = loadProject(manifest, options);
    if (opt.draft)
      ({ spec, report: draft } = await withDraft(spec, manifest.draft, plan));
  }
  spec = withReviewerTest(
    spec,
    check,
    finalWidth ?? (check ? spec.cases.length + 1 : undefined),
  );
  if (opt.fallback) spec = validate({ ...spec, strategy: "fallback" });
  const packageInfo = spec.project.packages
    ? {
        packages: spec.project.packages.map(
          ({ name, version, integrity, files }) => ({
            name,
            version,
            integrity,
            files: files.length,
          }),
        ),
      }
    : {};
  if (!opt.run) {
    const metadata = {
      ...packageInfo,
      name: spec.name,
      commit: spec.project.commit,
      testsAt: spec.project.testsAt,
      ...(check
        ? { reviewTest: check.path, reviewDigest: digest(check.content) }
        : {}),
      filesPerVm: spec.filesPerVm,
      ...(spec.replayWindowMs === undefined
        ? {}
        : { replayWindowMs: spec.replayWindowMs }),
      tests: spec.cases.reduce((n, c) => n + c.expected, 0),
      versions: spec.candidates.map((c) => c.name),
      ...(spec.strategy ? { strategy: spec.strategy } : {}),
      initialVMs:
        spec.filesPerVm === "auto"
          ? "assigned on submission"
          : blocks(spec).length,
      replayVMs:
        spec.mode === "suite"
          ? 0
          : spec.filesPerVm === "auto"
            ? "assigned on submission"
            : Math.ceil(spec.cases.length / spec.filesPerVm),
      draft,
      submitted: false,
    };
    console.log(JSON.stringify(metadata, null, 2));
    return;
  }
  const key = randomUUID();
  const job = await runProject(spec, {
    key,
    onSubmit: (id) => {
      if (!opt.json) console.log(consoleUrl + "/#" + id);
    },
  });
  const report = {
    ...summarize(job),
    ...(spec.replayWindowMs === undefined
      ? {}
      : { replayWindowMs: spec.replayWindowMs }),
    ...(job.agent ? { agent: job.agent } : {}),
    ...packageInfo,
    draft,
    ...(check
      ? { reviewTest: check.path, reviewDigest: digest(check.content) }
      : {}),
  };
  const dir = fileURLToPath(
    new URL("../../.aw/patches/" + job.id + "/", import.meta.url),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (name, content) =>
    writeFileSync(join(dir, name), content, { flag: "wx", mode: 0o600 });
  if (job.status !== "succeeded" || !job.attempts.every((a) => a.reclaimed))
    process.exitCode = 1;
  else if (job.spec.mode !== "suite") {
    if (job.patchReady !== true || !canDownloadPatch(job))
      throw Error("Incomplete patch evidence");
    const patch = verifiedPatch(spec, job.summary.winner);
    save("review.md", jobReview(job, patch));
    report.reviewNote = join(dir, "review.md");
    save("fix.patch", patch);
    report.reviewPatch = join(dir, "fix.patch");
    report.change = spec.candidates[job.summary.winner - 1].name;
  }
  const evidence = {
    ...report,
    specDigest: digest(job.spec),
    submittedDigest: digest(spec),
    tasks: job.tasks.map((t) => ({
      ordinal: t.ordinal,
      variant: t.offset,
      phase: t.phase,
      state: t.state,
      error: t.error,
      metrics: t.metrics,
      files: t.rows?.map((r) => ({
        pass: r.pass,
        report: r.value,
        expected: r.expectedTests,
        diagnostic: r.log,
        durationMs: r.durationMs,
      })),
    })),
    attemptHistory: job.attempts,
  };
  save("verification.json", JSON.stringify(evidence, null, 2) + "\n");
  if (opt.json) console.log(JSON.stringify(report));
  else {
    console.table(report.byVariant);
    console.log(
      job.status,
      job.summary?.reason ??
        report.change ??
        (report.summary?.mode === "suite"
          ? "pinned suite"
          : "cleanup unconfirmed"),
      report.elapsedMs + " ms",
      report.taskVMs + " task VMs",
      report.reclaimed + "/" + report.attempts + " reclaimed",
    );
    if (draft)
      console.log(
        "Local draft",
        draft.model,
        draft.elapsedMs + " ms",
        draft.duplicate ?? (draft.unchanged ? "unchanged" : ""),
      );
    console.log(join(dir, "verification.json"));
    if (report.reviewPatch)
      console.log("Review", report.reviewPatch, report.reviewNote);
  }
}
main().catch((error) => {
  console.error(error.message.slice(0, 640));
  process.exitCode = 1;
});
