// Small single-host entry point. Use the production task format and verifier.
// There is no local fallback that would run project code on the operator.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  blocks,
  payload,
  decision,
  digest,
  validateRows,
} from "../shared/spec.mjs";
import { controlSpecs } from "./scratch-control.mjs";
import { verifiedPatch } from "./node-source.mjs";
import { mapLimit } from "./matrix-run.mjs";

export async function review(runtime, spec, signal, onProgress = () => {}) {
  assert.ok(
    spec.kind === "verify" &&
      spec.runtime === "node" &&
      spec.mode === undefined,
  );
  return executeBatches(runtime, spec, signal, onProgress);
}

async function executeBatches(runtime, spec, signal, onProgress) {
  const execute = async (block) => {
    signal.throwIfAborted();
    const input = {
      ...payload(spec, block),
      runtime: "node",
      phase: block.phase,
      lease: randomUUID(),
    };
    const reply = await runtime.run(input, signal, () => {});
    const metrics = reply.metrics;
    assert.ok(
      metrics.reclaimed === true && metrics.vm && metrics.disk,
      "Cleanup missing",
    );
    assert.equal(
      metrics.workspaceDigest,
      digest(input.node.workspace),
      "Workspace mismatch",
    );
    assert.equal(
      metrics.variantDigest,
      digest(input.node.variant),
      "Candidate mismatch",
    );
    const rows = validateRows(spec, block, reply.rows);
    const task = {
      ...block,
      rows,
      metrics,
      state: rows.every((r) => r.pass) ? "succeeded" : "failed",
    };
    onProgress({
      batch: block.ordinal + 1,
      phase: block.phase,
      version: block.offset,
      passed: rows.reduce((n, r) => n + r.value.passed, 0),
      expected: rows.reduce((n, r) => n + r.expectedTests, 0),
      vm: digest(metrics.vm).slice(0, 12),
      disk: digest(metrics.disk).slice(0, 12),
      cache: metrics.projectCache,
    });
    return task;
  };
  const width = Math.min(3, spec.parallel === "auto" ? 3 : spec.parallel);
  const tasks = await mapLimit(blocks(spec), width, execute);
  let selected = decision(spec, tasks);
  while (selected.fallback) {
    tasks.push(...(await mapLimit(selected.fallback, width, execute)));
    selected = decision(spec, tasks);
  }
  if (selected.replays)
    tasks.push(...(await mapLimit(selected.replays, width, execute)));
  const summary = decision(spec, tasks);
  const ids = (key) => new Set(tasks.map((t) => t.metrics[key]));
  assert.equal(ids("vm").size, tasks.length, "Repeated task VM");
  assert.equal(ids("disk").size, tasks.length, "Repeated writable disk");
  assert.equal(ids("projectKey").size, 1, "Workspace drift");
  const patch =
    spec.mode !== "suite" && summary.status === "succeeded"
      ? verifiedPatch(spec, summary.winner)
      : null;
  return { summary, tasks, patch };
}

// Allocate an independent label namespace for every new proof.
export const proofNamespace = () =>
  "aw-proof-" + randomUUID().replaceAll("-", "").slice(0, 22);

// This deliberate collision must fail for the expected reason. A timeout,
// missing test, changed identity or reused disk invalidates the whole proof.
export async function compareScratch(
  runtime,
  spec,
  content,
  signal,
  onProgress = () => {},
) {
  const result = [];
  for (const input of controlSpecs(spec, content)) {
    const shared = input.filesPerVm === 2;
    const tasks = [];
    const run = await executeBatches(runtime, input, signal, (v) =>
      tasks.push(v),
    );
    assert.equal(run.patch, null);
    assert.equal(run.summary.status, shared ? "failed" : "succeeded");
    const rows = run.tasks.flatMap((t) => t.rows);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => [row.value.tests, row.value.passed]),
      [
        [2, 2],
        [2, shared ? 1 : 2],
      ],
    );
    if (shared) {
      assert.equal(run.summary.reason, "suite_failed");
      assert.match(rows[1].log, /EEXIST/);
    }
    const row = {
      mode: shared ? "shared" : "separate",
      passed: rows.reduce((n, r) => n + r.value.passed, 0),
      expected: 4,
      ...(shared ? { error: "EEXIST" } : {}),
      workspace: run.tasks[0].metrics.workspaceDigest,
      identities: digest(rows.map((r) => [r.value.file, r.value.identities])),
      tasks: tasks.sort((a, b) => a.batch - b.batch),
    };
    result.push(row);
    onProgress(row);
  }
  assert.equal(
    result[0].workspace,
    result[1].workspace,
    "Changed scratch workspace",
  );
  assert.equal(
    result[0].identities,
    result[1].identities,
    "Changed scratch tests",
  );
  for (const key of ["vm", "disk"])
    assert.equal(
      new Set(result.flatMap((r) => r.tasks).map((t) => t[key])).size,
      3,
      "Scratch control reused " + key,
    );
  return result;
}
