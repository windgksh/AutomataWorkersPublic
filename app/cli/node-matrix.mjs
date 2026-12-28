#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { api, consoleUrl } from "./node-runs.mjs";
import { diagnose } from "./doctor.mjs";
import { fetchProjects } from "./matrix-fetch.mjs";
import { runWave } from "./matrix-run.mjs";
import {
  distinct,
  projectName,
  waveReceipt,
  readWave,
  sealWave,
} from "./matrix-receipts.mjs";
import { uuid } from "../shared/wire.mjs";
import { validate, requireThat } from "../shared/spec.mjs";

const root = ".aw/matrices";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
async function main() {
  const { values: o } = parseArgs({
    options: {
      run: { type: "boolean" },
      manifest: { type: "string" },
      resume: { type: "string" },
      snapshot: { type: "boolean" },
      whole: { type: "boolean" },
      "per-file": { type: "boolean" },
      limit: { type: "string" },
      json: { type: "boolean" },
      reuse: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (o.help) {
    console.log(
      [
        "npm run node:matrix -- [--manifest file] [--limit N] [--run] [--json]",
        "  --whole          Keep all selected files for a version together.",
        "  --per-file       Give each file a separate VM. Up to 32 files per version.",
        "  --snapshot       Capture a project Point even for a single-use suite.",
        "  --reuse UUID     Start a new wave with previously fetched inputs.",
        "  --resume UUID    Recover the original receipts with the same submission keys.",
        "  --run            Contact GitHub and the configured console. A plan stays offline.",
        "Exit codes are 0 for success, 1 for failed projects, 2 for an incomplete check.",
      ].join("\n"),
    );
    return;
  }
  requireThat(!(o.whole && o["per-file"]), "Select only one batch width");
  requireThat(
    !(o.resume && (o.reuse || o.snapshot || o.whole || o["per-file"])),
    "Resume cannot change a wave",
  );
  const from = o.resume ?? o.reuse;
  if (from !== undefined)
    requireThat(
      uuid(from) && !o.manifest && !o.limit,
      "Supply a wave UUID alone",
    );
  let inputs, previous;
  if (from) {
    previous = read(join(root, from, "plan.json"));
    inputs = readWave(previous, from, { reuse: !!o.reuse });
  } else {
    inputs = read(
      o.manifest ?? new URL("../../examples/node/suites.json", import.meta.url),
    );
    requireThat(Array.isArray(inputs), "Manifest must be an array");
    if (o.limit !== undefined) {
      requireThat(
        /^[1-9][0-9]?$/.test(o.limit) &&
          Number(o.limit) <= Math.min(64, inputs.length),
        "Invalid limit",
      );
      inputs = inputs.slice(0, Number(o.limit));
    }
  }
  distinct(inputs);
  if (!o.resume && o.snapshot)
    requireThat(
      inputs.every((s) => s.mode === "suite"),
      "Snapshot comparison needs read-only suites",
    );
  if (!o.run) {
    const rows = inputs.map((m) => ({
      repository: projectName((m.project ?? m).repository),
      commit: (m.project ?? m).commit.slice(0, 12),
      files: previous ? m.cases.length : Object.keys(m.tests).length,
      tests: (previous
        ? m.cases.map((c) => c.expected)
        : Object.values(m.tests)
      ).reduce((a, b) => a + b, 0),
      mode: m.mode ?? "patch",
      filesPerVm: o["per-file"]
        ? 1
        : o.whole
          ? previous
            ? m.cases.length
            : Object.keys(m.tests).length
          : (m.filesPerVm ?? "auto"),
    }));
    if (o.json)
      console.log(JSON.stringify({ submitted: false, projects: rows }));
    else {
      console.table(rows);
      console.log(rows.length, "repositories. Add --run to submit.");
    }
    return;
  }
  const status = async (idle) =>
    diagnose(await api("status", undefined, { retryRead: true }), {
      dual: true,
      node: true,
      idle,
    });
  const initial = await status(!o.resume);
  requireThat(initial.ok, initial.problems.join(", "));
  const id = o.resume ?? randomUUID(),
    dir = join(root, id);
  const record = (name, data) => {
    const f = join(dir, name + ".json"),
      tmp = f + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(data) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(tmp, f);
  };
  let plan = previous;
  if (!o.resume) {
    const start = performance.now();
    const fetched = previous ? inputs : await fetchProjects(inputs);
    const specs = fetched.map((raw) => {
      const { provision, ...s } = raw;
      if (o.whole) s.filesPerVm = s.cases.length;
      if (o["per-file"]) s.filesPerVm = 1;
      return validate(o.snapshot ? { ...s, provision: "snapshot" } : s);
    });
    const fetchMs = previous ? null : Math.round(performance.now() - start);
    const ready = await status(true);
    requireThat(ready.ok, ready.problems.join(", "));
    const keys = specs.map(() => randomUUID());
    plan = sealWave({ id, keys, specs, fetchMs, ready });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    record("plan", plan);
  }
  console.error(
    "Wave",
    id,
    plan.specs.length,
    "projects",
    o.resume
      ? "resuming"
      : plan.fetchMs === null
        ? "previous pins"
        : "fetched in " + plan.fetchMs + " ms",
  );
  let last = -1;
  const jobs = await runWave(plan.specs, plan.keys, {
    record,
    progress: (n, count) => {
      if (n === count || n >= last + 8) {
        last = n;
        console.error(n + "/" + count, "finished");
      }
    },
  });
  const result = waveReceipt(jobs);
  let after;
  for (let i = 0; i < 20; i++) {
    after = await status(true);
    if (after.ok) break;
    await wait(550);
  }
  const report = {
    id,
    fetchMs: plan.fetchMs,
    before: plan.ready,
    after,
    ...result,
  };
  record("report", report);
  const { summary: s, projects } = report;
  if (o.json)
    console.log(JSON.stringify({ id, fetchMs: plan.fetchMs, ...s, after }));
  else {
    console.table(
      projects.map((p, i) => ({
        repo: p.repo,
        state: p.status,
        passed: p.passed,
        reported: p.tests,
        expected: p.expected,
        vm: p.attempts.length,
        ms: p.ended - p.created,
        ...(p.status !== "succeeded"
          ? { details: consoleUrl + "/#" + jobs[i].id }
          : {}),
      })),
    );
    console.log(s);
    console.log(join(dir, "report.json"));
  }
  requireThat(after.ok, after.problems.join(", "));
  if (s.succeeded !== jobs.length) process.exitCode = 1;
}
main().catch((e) => {
  console.error(e.message.slice(0, 850));
  process.exitCode = 2;
});
