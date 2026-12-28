#!/usr/bin/env node
import { strict as assert } from "node:assert";
import {
  reviewOptions,
  reviewerTest,
  withReviewerTest,
} from "./review-test.mjs";
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Runtime } from "../worker/virtax.mjs";
import { loadProject } from "./node-source.mjs";
import { scratchCheck } from "./scratch-control.mjs";
import {
  contractFixture,
  contractInputs,
  contractPlan,
  compareContract,
} from "./contract-proof.mjs";
import { proofNamespace, review, compareScratch } from "./proof-run.mjs";
import { digest } from "../shared/spec.mjs";
import { proofReview } from "../shared/node-review.mjs";
import { beginProof, finishProof, confirmStopped } from "./proof-recovery.mjs";
const root = join(".aw", "proofs");

async function main() {
  const { values: o } = parseArgs({
    options: {
      ...reviewOptions,
      manifest: { type: "string" },
      boundary: { type: "boolean" },
      contract: { type: "boolean" },
      recover: { type: "string" },
      patch: { type: "string", multiple: true },
      run: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (o.help) {
    console.log(
      "npm run proof -- --run [--manifest file.json] [--patch changes.patch] [--review-test FILE --review-count N [--review-failure LABEL]] [--json]",
    );
    console.log(
      "npm run proof -- --boundary --run   Compare shared and separate scratch files before the Pino review",
    );
    console.log(
      "npm run proof -- --contract --run   Reproduce all three npm/abbrev-js reviews on one host",
    );
    console.log("npm run proof -- --recover aw-proof-... --run");
    return;
  }
  const requested = reviewerTest(o);
  if (o.boundary || o.contract)
    assert.ok(
      !(o.boundary && o.contract) &&
        !requested &&
        o.manifest === undefined &&
        !o.patch &&
        o.recover === undefined,
      o.boundary
        ? "The boundary proof uses only its bundled fixtures"
        : "The contract proof uses only its bundled fixtures",
    );
  const fixture = o.contract ? contractFixture() : null;
  const check = o.boundary ? scratchCheck() : (fixture?.check ?? requested);
  if (o.recover !== undefined) {
    assert.ok(
      !check && !o.manifest && !o.patch,
      "Recovery only accepts a proof id",
    );
    confirmStopped(root, o.recover);
    if (!o.run)
      return console.log("Process stopped. Add --run to reclaim this proof.");
    const runtime = new Runtime(o.recover, 256);
    let before, counts;
    try {
      await runtime.open();
      before = await runtime.inventory();
    } finally {
      counts = await runtime.close();
    }
    const remaining = finishProof(root, o.recover, counts);
    console.log(JSON.stringify({ recovered: o.recover, before, remaining }));
    return;
  }
  const manifest =
    fixture?.manifest ??
    JSON.parse(
      readFileSync(
        o.manifest ??
          new URL(
            o.boundary
              ? "../../examples/node/pino.json"
              : "../../examples/node/fastify-error.json",
            import.meta.url,
          ),
        "utf8",
      ),
    );
  assert.ok(
    !manifest.mode && manifest.repository && manifest.tests,
    "Expected a patch review manifest",
  );
  if (!o.run) {
    console.log(
      JSON.stringify(
        {
          repository: manifest.repository,
          revision: manifest.commit,
          ...(manifest.packages
            ? {
                packages: manifest.packages.map(
                  ({ name, version }) => name + "@" + version,
                ),
              }
            : {}),
          testsAt: manifest.testsAt,
          files: [
            ...Object.keys(manifest.tests),
            ...(check ? [check.path] : []),
          ],
          ...(check ? { reviewDigest: digest(check.content) } : {}),
          candidates: o.patch?.length ?? manifest.changes?.length,
          ...(o.boundary
            ? {
                control: ["3/4 shared (EEXIST)", "4/4 separate"],
                review: ["74/75", "75/75", "75/75"],
                taskVMs: 6,
              }
            : {}),
          ...(o.contract
            ? {
                reviews: contractPlan,
                taskVMs: 9,
                export: "final correction only",
              }
            : {}),
          parallel: 3,
          vmMiB: 256,
          submitted: false,
        },
        null,
        2,
      ),
    );
    return;
  }
  assert.ok(
    process.env.VIRTAX_API_KEY || process.env.CREDENTIALS_DIRECTORY,
    "Set VIRTAX_API_KEY on the Virtax machine",
  );
  const patches = o.patch?.map((path) =>
    new TextDecoder("utf8", { fatal: true }).decode(readFileSync(path)),
  );
  const base = loadProject(manifest, {
    patches,
    filesPerVm: Object.keys(manifest.tests).length,
    parallel: 3,
  });
  const inputs = o.contract ? contractInputs(base, check) : null;
  const spec = inputs?.at(-1) ?? withReviewerTest(base, check);
  const ns = proofNamespace();
  const runtime = new Runtime(ns, 256);
  const dir = join(root, ns);
  beginProof(root, ns);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(600000),
  ]);
  const steps = [];
  let output, profile, remaining, control, contract;
  try {
    console.error("Preparing a fresh Virtax Point in", ns);
    await runtime.open();
    profile = await runtime.prepareNode();
    if (o.boundary)
      control = await compareScratch(
        runtime,
        spec,
        check.content,
        signal,
        (row) =>
          console.error(
            "Control",
            row.mode,
            row.passed + "/" + row.expected,
            row.error ?? "passed",
            row.tasks.length,
            "reclaimed",
          ),
      );
    const progress = (round, row) => {
      if (!inputs || round === inputs.length) steps.push(row);
      if (inputs) console.error("Review", round, "of", inputs.length);
      console.error(
        "VM",
        row.vm,
        "disk",
        row.disk,
        row.phase,
        row.version,
        row.passed + "/" + row.expected,
        "reclaimed",
      );
    };
    if (inputs)
      ({ output, contract } = await compareContract(
        runtime,
        inputs,
        check,
        signal,
        progress,
      ));
    else
      output = await review(runtime, spec, signal, (row) => progress(1, row));
    if (control) {
      for (const field of ["vm", "disk"]) {
        const refs = [...control.flatMap((r) => r.tasks), ...steps].map(
          (r) => r[field],
        );
        assert.equal(refs.length, 6, "Missing boundary proof task");
        assert.equal(
          new Set(refs).size,
          refs.length,
          "Boundary and review shared " + field,
        );
      }
      assert.deepEqual(
        steps
          .slice()
          .sort((a, b) => a.batch - b.batch)
          .map((r) => [r.passed, r.expected]),
        [
          [74, 75],
          [75, 75],
          [75, 75],
        ],
      );
    }
    signal.throwIfAborted();
    const inventory = await runtime.inventory();
    assert.equal(
      inventory.machines + inventory.writableDisks,
      0,
      "Unreclaimed work",
    );
  } finally {
    // Keep the recovery marker until the label-filtered inventory is empty.
    const counts = await runtime.close();
    if (counts) remaining = finishProof(root, ns, counts);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
  signal.throwIfAborted();
  assert.ok(remaining, "Proof cleanup unconfirmed");
  const report = {
    repository: spec.project.repository,
    commit: spec.project.commit,
    testsAt: spec.project.testsAt,
    status: output.summary.status,
    summary: output.summary,
    node: profile.version,
    image: profile.image,
    sourceDigest: digest(spec),
    ...(check
      ? { reviewTest: check.path, reviewDigest: digest(check.content) }
      : {}),
    ...(spec.project.packages
      ? {
          packages: spec.project.packages.map(
            ({ name, version, integrity }) => ({ name, version, integrity }),
          ),
        }
      : {}),
    ...(control ? { control } : {}),
    ...(contract ? { contract } : {}),
    steps: steps.sort((a, b) => a.batch - b.batch),
    remaining,
    receipt: join(dir, "review.json"),
    patch: output.patch ? join(dir, "fix.patch") : null,
    reviewNote: output.patch ? join(dir, "review.md") : null,
  };
  if (output.patch)
    writeFileSync(report.reviewNote, proofReview(spec, output), {
      flag: "wx",
      mode: 0o600,
    });
  writeFileSync(
    report.receipt,
    JSON.stringify({ ...report, tasks: output.tasks }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  if (output.patch)
    writeFileSync(report.patch, output.patch, { flag: "wx", mode: 0o600 });
  if (o.json) console.log(JSON.stringify(report));
  else {
    if (contract)
      console.table(
        contract.rounds.map((r, i) => ({
          review: ["Upstream", "With reviewer tests", "With correction"][i],
          results: r.phases.map((p) => p.passed + "/" + p.tests).join(" → "),
          decision: [
            "Draft passed five checks",
            "Draft blocked",
            "Correction replayed",
          ][i],
          reclaimed: r.reclaimed,
        })),
      );
    else console.table(report.steps);
    console.log(
      report.status,
      report.summary.reason ?? "fresh replay passed",
      report.receipt,
    );
    if (report.patch) console.log("Review", report.patch, report.reviewNote);
  }
  if (report.status !== "succeeded") process.exitCode = 1;
}
main().catch((e) => {
  const message = String(e.message).split("\n")[0].slice(0, 300);
  const key = process.env.VIRTAX_API_KEY;
  console.error(key ? message.replaceAll(key, "[redacted]") : message);
  process.exitCode = 2;
});
