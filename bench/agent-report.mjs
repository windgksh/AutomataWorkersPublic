// Check the operator's pinned runs and the patch endpoint. Keep summarized
// evidence and digests only. Never export unreviewed generated code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { read, readAgentStage, uniqueResources } from "./matrix-reader.mjs";
import { digest } from "../app/shared/spec.mjs";
import { verifiedPatch } from "../app/cli/node-source.mjs";
import { projectName, sum } from "../app/cli/matrix-receipts.mjs";
import { consoleUrl } from "../app/cli/node-runs.mjs";

const recipe = read(process.argv[2]);
const inputs = read("examples/node/agents.json");
const hints = read("examples/node/reviewer-hints.json");
const seen = [];
const results = [];
for (const ids of recipe) {
  const accepted = new Set(),
    proposed = new Set();
  const stages = [];
  let model, prior;
  for (const id of ids) {
    const { jobs, plan, report } = readAgentStage(id);
    assert.equal(plan.retry, prior);
    prior = id;
    seen.push(...report.projects);
    const cases = [];
    const expected = inputs.filter(
      (m) => !accepted.has(projectName(m.repository)),
    );
    assert.equal(expected.length, plan.drafts.length);
    for (const [index, d] of plan.drafts.entries()) {
      const m = expected[index];
      assert.equal(d.repo, projectName(m.repository));
      assert.equal(d.manifest, digest(m));
      assert.ok(
        ["proposed", "repeated", "unchanged", "draft_error"].includes(d.status),
      );
      if (d.model) {
        model ??= d.model;
        assert.equal(model, d.model);
      }
      const row = {
        repo: d.repo,
        draft: d.status,
        request: d.request,
        modelMs: d.elapsedMs ?? null,
      };
      cases.push(row);
      const pos = report.projects.findIndex((p) => p.repo === d.repo);
      if (d.status !== "proposed") {
        assert.equal(pos, -1);
        if (d.status === "repeated") assert.ok(proposed.has(d.repo + d.change));
        continue;
      }
      assert.ok(!proposed.has(d.repo + d.change));
      proposed.add(d.repo + d.change);
      const j = jobs[pos],
        p = report.projects[pos];
      assert.equal(j.spec.candidates.length, 1);
      const [c] = j.spec.candidates;
      assert.equal(c.name, "Local AI");
      assert.ok(!c.commit && digest(c.files) === d.change);
      assert.equal(p.commit, m.commit);
      assert.equal(p.testsAt, m.testsAt);
      assert.deepEqual(
        j.spec.cases.map((v) => [v.input, v.expected]),
        Object.entries(m.tests),
      );
      assert.ok(p.attempts.every((a) => a.memoryMiB === 256));
      const response = await fetch(consoleUrl + "/v1/jobs/" + j.id + "/patch", {
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      const raw = Buffer.from(await response.arrayBuffer());
      const tests = sum(j.spec.cases, (x) => x.expected);
      const phases = j.tasks.map((t) => ({
        phase: t.phase,
        tests: sum(t.rows, (v) => v.value.tests),
        passed: sum(t.rows, (v) => v.value.passed),
        worker: t.metrics.worker,
        vm: digest(t.metrics.vm),
        disk: digest(t.metrics.disk),
      }));
      assert.equal(phases[0].phase, "baseline");
      assert.ok(phases[0].passed < tests && phases[0].tests === tests);
      assert.equal(phases[1].phase, "candidate");
      Object.assign(row, {
        job: p.job,
        change: d.change,
        tests,
        phases,
        status: p.status,
        download: response.status,
      });
      if (p.status === "succeeded") {
        assert.equal(response.status, 200);
        assert.ok(
          Buffer.from(verifiedPatch(j.spec, j.summary.winner)).equals(raw),
        );
        row.patchHash = createHash("sha256").update(raw).digest("hex");
        assert.equal(phases[2].phase, "replay");
        assert.ok(phases.slice(1).every((v) => v.passed === tests));
        accepted.add(p.repo);
      } else {
        assert.equal(response.status, 409);
        assert.equal(p.reason, "no_match");
      }
    }
    const guided = !!plan.hints && plan.hints !== digest({});
    if (guided) assert.equal(plan.hints, digest(hints));
    stages.push({
      feedback: !!plan.retry,
      rewrite: !!plan.rewrite,
      hints: guided,
      preparationMs: plan.preparationMs,
      verificationMs: report.summary.elapsedMs,
      reclaimed: report.summary.reclaimed,
      proposed: jobs.length,
      accepted: report.summary.succeeded,
      cases,
    });
  }
  results.push({
    model,
    stages,
    requested: inputs.length,
    proposed: proposed.size,
    accepted: accepted.size,
  });
}
const data = { version: 1, taskVMs: uniqueResources(seen), results };
console.log(
  data.results.map(({ model, requested, accepted, proposed }) => ({
    model,
    requested,
    accepted,
    proposed,
  })),
  data.taskVMs,
);
writeFileSync(
  process.argv[3] ?? "results/node-agents.json",
  JSON.stringify(data, null, 2) + "\n",
);
