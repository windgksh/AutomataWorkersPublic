// Guided one-shot drafting. No upstream candidate or reference implementation
// is supplied to the local model or to the VM gate.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { diagnose } from "../app/cli/doctor.mjs";
import { loadDraftProject } from "../app/cli/node-source.mjs";
import { api } from "../app/cli/node-runs.mjs";
import {
  distinct,
  sealWave,
  projectName,
} from "../app/cli/matrix-receipts.mjs";
import { read, readAgentStage } from "./matrix-reader.mjs";
import { revision, history } from "./agent-feedback.mjs";
import { digest } from "../app/shared/spec.mjs";

async function main() {
  const { values: o } = parseArgs({
    options: {
      manifest: { type: "string" },
      run: { type: "boolean" },
      "retry-from": { type: "string" },
      hints: { type: "string" },
      rewrite: { type: "boolean" },
      "local-socket": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const inputs = read(o.manifest ?? "examples/node/agents.json");
  distinct(inputs);
  for (const m of inputs) {
    assert.ok(
      !m.changes && m.draft && m.editable.includes(m.draft.path),
      "An agent manifest needs one draft and no reference candidates",
    );
  }
  const retry = o["retry-from"];
  assert.ok(!o.hints || retry, "Hints require a previous run");
  const hints = o.hints ? read(o.hints) : {};
  const { changes, accepted, previous } = history(retry, (id) => {
    const { plan, report } = readAgentStage(id);
    return { plan, projects: report.projects };
  });
  const queue = inputs
    .filter((m) => !accepted.has(projectName(m.repository)))
    .map((m) => ({
      original: m,
      next: retry
        ? revision(
            m,
            previous.plan,
            previous.projects,
            hints[projectName(m.repository)],
          )
        : m,
    }));
  if (!o.run || !queue.length) {
    console.log(
      JSON.stringify(
        {
          submitted: false,
          projects: queue.map(({ next: m }) => ({
            repo: projectName(m.repository),
            draft: m.draft,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  let local;
  if (o["local-socket"]) {
    assert.ok(
      process.env.AW_MODEL_SOCKET?.startsWith("/") &&
        process.env.AW_MODEL_LABEL?.trim(),
      "A local socket and its model label are required",
    );
    const { Planner } = await import("../app/main/planner.mjs");
    local = new Planner();
    await local.check();
    assert.ok(local.online, "Check the local model socket");
  }
  const status = async () => {
    const state = await api("status", undefined, { retryRead: true });
    const ready = diagnose(state, { dual: true, node: true, idle: true });
    assert.ok(
      ready.ok && (local?.online || state.planner?.online),
      "Need two idle workers and the configured local model",
    );
    return ready;
  };
  await status();
  const id = randomUUID(),
    dir = join(".aw/matrices", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (file, obj) =>
    writeFileSync(join(dir, file + ".json"), JSON.stringify(obj) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  const specs = [],
    drafts = [];
  const started = performance.now();
  for (const { original, next: m } of queue) {
    const repo = projectName(m.repository);
    const data = { repo, manifest: digest(original) };
    let sent = false;
    try {
      const { spec, report } = await loadDraftProject(
        m,
        { filesPerVm: Object.keys(m.tests).length },
        async function (request) {
          assert.equal(sent, false);
          sent = true;
          if (o.rewrite) request.rewrite = true;
          data.request = digest(request);
          const reply = local
            ? {
                ...(await local.generate(request)),
                model: process.env.AW_MODEL_LABEL,
              }
            : await api("plan", request, { timeout: 129000 });
          Object.assign(data, {
            model: reply.model,
            elapsedMs: reply.elapsedMs,
          });
          return reply;
        },
      );
      assert.ok(
        spec.candidates.length === 1 &&
          !spec.candidates[0].commit &&
          spec.candidates[0].name === "Local AI",
      );
      data.tokens = report.tokens;
      data.change = digest(spec.candidates[0].files);
      if (changes.has(repo + ":" + data.change)) {
        data.status = "repeated";
      } else {
        specs.push(spec);
        data.status = "proposed";
      }
    } catch (e) {
      // Errors stay local. A failed draft cannot silently become the
      // historical upstream solution, or disappear from the denominator.
      data.status = !sent
        ? "input_error"
        : e.message.includes("did not change")
          ? "unchanged"
          : "draft_error";
      save("error-" + drafts.length, { error: e.message.slice(0, 360) });
    }
    drafts.push(data);
    console.error(repo, data.status, data.elapsedMs ?? 0, "ms");
    save("draft-" + (drafts.length - 1), data);
  }
  const preparationMs = Math.round(performance.now() - started);
  save("drafts", { id, drafts, preparationMs });
  const ready = await status();
  save(
    "plan",
    sealWave({
      id,
      keys: specs.map(() => randomUUID()),
      specs,
      fetchMs: null,
      ready,
      drafts,
      ...(retry ? { retry, hints: digest(hints) } : {}),
      ...(o.rewrite ? { rewrite: true } : {}),
      ...(local ? { modelSocket: true } : {}),
      preparationMs,
    }),
  );
  if (specs.length) {
    console.error("Verification wave", id);
    const res = spawnSync(
      process.execPath,
      ["app/cli/node-matrix.mjs", "--run", "--resume", id, "--json"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    if (res.status !== 0 && res.status !== 1)
      throw Error("Incomplete verification. Resume " + id);
  }
  const { report } = readAgentStage(id);
  const rows = drafts.map((d) => {
    const p = report.projects.find((p) => p.repo === d.repo);
    return {
      repo: d.repo,
      proposal: d.status,
      status: p?.status ?? "no_candidate",
      reason: p?.reason ?? null,
      passed:
        p?.files
          .filter((f) => f.phase === "candidate")
          .reduce((n, r) => n + r.passed, 0) ?? 0,
      replay: p?.files.some((f) => f.phase === "replay") ?? false,
    };
  });
  const succeeded = report.summary.succeeded;
  const result = {
    id,
    requested: queue.length,
    proposed: specs.length,
    succeeded,
    preparationMs,
    verificationMs: report.summary.elapsedMs,
    rows,
  };
  save("agent-report", result);
  if (o.json) console.log(JSON.stringify(result));
  else {
    console.table(rows);
    console.log(succeeded, "of", queue.length, "accepted for review", id);
  }
  process.exitCode = drafts.some(
    (d) => d.status === "input_error" || d.status === "draft_error",
  )
    ? 2
    : succeeded === queue.length
      ? 0
      : 1;
}
main().catch((e) => {
  console.error(e.message.slice(0, 450));
  process.exitCode = 2;
});
