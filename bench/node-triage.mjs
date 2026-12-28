// A diagnostic lane. Never replace the original status with a later success.
// Each request has the same spec and a journaled key across restarts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { runProject, api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { digest } from "../app/shared/spec.mjs";
import { waveReceipt, checkJob } from "../app/cli/matrix-receipts.mjs";
import {
  compareFailure,
  diagnosticPath,
  pairPlacement,
  readMatrix,
  read,
  uniqueResources,
} from "./matrix-reader.mjs";

async function idle() {
  let state;
  for (let i = 0; i < 20; i++) {
    state = diagnose(await api("status", undefined, { retryRead: true }), {
      dual: true,
      idle: true,
      node: true,
    });
    if (state.ok) return;
    await delay(500);
  }
  throw Error(state.problems.join(", "));
}
async function main() {
  const { values: o } = parseArgs({
    options: {
      wave: { type: "string" },
      paired: { type: "boolean" },
      series: { type: "string" },
      run: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const dir = diagnosticPath(o.wave, o.paired, o.series);
  const { jobs, report } = readMatrix(o.wave);
  const failures = report.projects
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => p.status === "failed");
  assert.ok(
    report.projects.every((p) => p.mode === "suite"),
    "Select a read-only suite wave",
  );
  const width = o.paired ? 2 : 1;
  if (o.paired)
    assert.ok(
      failures.every(({ i }) => jobs[i].tasks.length === 1),
      "Paired checks require one batch per project. Use a --whole wave.",
    );
  if (!o.run || !failures.length) {
    console.log(
      JSON.stringify({
        submitted: false,
        failed: failures.map(({ p }) => p.repo),
        repeats: 3 * width,
        ...(o.paired ? { pairs: 3, journal: dir } : {}),
      }),
    );
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (file, data, first = false) => {
    const dst = dir + "/" + file + ".json",
      tmp = first ? dst : dst + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(data) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    if (!first) renameSync(tmp, dst);
  };
  const file = dir + "/keys.json";
  const source = digest(failures.map(({ p }) => [p.input, p.job]));
  if (!existsSync(file)) {
    const keys = Array.from({ length: 3 * width * failures.length }, () =>
      randomUUID(),
    );
    save("keys", { keys, checksum: digest({ source, keys }) }, true);
  }
  const { keys, checksum } = read(file);
  assert.ok(
    checksum === digest({ source, keys }) &&
      keys.length === 3 * width * failures.length &&
      new Set(keys).size === keys.length,
    "Recheck journal changed",
  );
  const results = [];
  let next = 0;
  for (const { p, i } of failures) {
    const repeats = [],
      pairs = [];
    for (let a = 0; a < 3; a++) {
      await idle();
      const spec = jobs[i].spec;
      // Journal keys before sending. If a client restarts, recover the
      // same jobs and report any missing overlap instead of inventing a pair.
      const batch = keys.slice(next, next + width);
      next += width;
      const completed = await Promise.allSettled(
        batch.map(async (key) => {
          const job = await runProject(spec, { key });
          checkJob(spec, job, job.id);
          save(job.id, job);
          return job;
        }),
      );
      const group = completed.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      if (o.paired) pairs.push(pairPlacement(group));
      for (const job of group) repeats.push(waveReceipt([job]).projects[0]);
      await idle();
    }
    const finding = compareFailure(p, repeats, o.paired ? pairs : undefined);
    results.push({
      repo: p.repo,
      original: p.status,
      finding,
      repeats,
      ...(o.paired ? { pairs } : {}),
    });
  }
  uniqueResources([...report.projects, ...results.flatMap((p) => p.repeats)]);
  save("report", results);
  if (o.paired) {
    // Export identifiers that were already hashed in waveReceipt. Keep the
    // unredacted jobs, diagnostic text, timestamps and keys in the journal.
    const compact = (p) => ({
      job: p.job,
      passed: p.passed,
      tests: p.tests,
      identities: p.identities,
      input: p.input,
      attempts: p.attempts.map(
        ({ worker, vm, disk, start, end, reclaimed }) => ({
          worker,
          vm,
          disk,
          start,
          end,
          reclaimed,
        }),
      ),
    });
    save("evidence", {
      version: 1,
      wave: {
        projects: report.summary.repositories,
        slots: report.before.workers.map((w) => w.slots),
        tests: report.summary.tests,
        passed: report.summary.passed,
        elapsedMs: report.summary.elapsedMs,
        reclaimed: report.summary.reclaimed,
      },
      comparisons: results.map(({ repo, pairs, repeats, finding }, i) => ({
        repo,
        original: compact(failures[i].p),
        finding,
        pairs: pairs.map((placement, n) => ({
          ...placement,
          repeats: repeats.slice(2 * n, 2 * n + 2).map(compact),
        })),
      })),
    });
  }
  const rows = results.map(({ repo, original, finding, repeats, pairs }) => ({
    repo,
    original,
    finding,
    passed: repeats.map((p) => p.passed + "/" + p.tests).join(" · "),
    workers: repeats
      .map((p) =>
        p.attempts.map((a) => a.worker.replace("worker-", "")).join("+"),
      )
      .join(" · "),
    ...(pairs
      ? {
          placement: pairs.map((p) => p.state).join(" · "),
          overlapMs: pairs.map((p) => p.overlapMs ?? "—").join(" · "),
        }
      : {}),
  }));
  if (o.json) console.log(JSON.stringify(rows));
  else console.table(rows);
  if (results.some((r) => r.finding === "incomparable")) process.exitCode = 2;
}
main().catch((e) => {
  console.error(e.message.slice(0, 500));
  process.exitCode = 2;
});
