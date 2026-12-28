import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyMatrix } from "../demo/matrix/validate.mjs";
import { verifyAgents } from "../demo/matrix/agent-check.mjs";
import { at, lanes, selectRows } from "../demo/matrix/layout.mjs";
import { webAssets } from "../app/main/assets.mjs";

const load = (path) =>
  JSON.parse(readFileSync(new URL("../" + path, import.meta.url), "utf8"));
const matrix = load("results/node-matrix.json");
const suites = load("examples/node/suites.json");
const patches = load("examples/node/patches.json");
const agents = load("examples/node/agents.json");
const drafts = load("results/node-agents.json");

test("all 16 GitHub runs, quiet checks, reviewed patches and edited follow-ups reconcile", () => {
  const totals = verifyMatrix(matrix, suites, patches);
  assert.deepEqual(totals, { jobs: 1047, vms: 1083 });
  const { series } = matrix.summary;
  assert.equal(series.direct.medianMs, 24458.5);
  assert.equal(series.snapshot.medianMs, 34137);
  assert.equal(series.ready.medianMs, 23319);
  assert.equal(matrix.summary.alwaysPassed, 62);
  for (const w of matrix.waves) {
    const t = w.rows[0];
    assert.ok(at(w, t.start).active.some(Boolean));
    assert.equal(
      selectRows(matrix, w, "", "failed").length,
      64 - w.summary.succeeded,
    );
    assert.equal(selectRows(matrix, w, "TRIM-lines", "failed").length, 1);
    assert.throws(() => lanes(w.rows, "worker-1", 3), /overlap/);
  }
});
test("a shifted time, repeated boot disk, lost regression or missing test breaks the report", () => {
  for (const edit of [
    (w) => (w.rows[1].start = w.rows[1].end + 10),
    (w) => (w.rows[1].disk = w.rows[0].disk),
    (w) => (w.rows.find((r) => r.misses.length).misses = []),
    (w) => w.summary.tests--,
    (w) => w.summary.workers[0].leases++,
  ]) {
    const m = structuredClone(matrix);
    edit(m.waves[0]);
    assert.throws(() => verifyMatrix(m, suites, patches));
  }
});
test("all generated changes are gated, with no fallback or duplicate replay", () => {
  const checks = verifyAgents(drafts, agents);
  assert.ok(checks.jobs > 0 && checks.vms >= checks.jobs * 2);
  const copy = structuredClone(drafts);
  const accepted = copy.results
    .flatMap((m) => m.stages)
    .flatMap((s) => s.cases)
    .find((v) => v.status === "succeeded");
  accepted.download = 409;
  assert.throws(() => verifyAgents(copy, agents));
  const published = JSON.stringify([drafts, matrix]);
  // The upstream test file tests/options.env.test.js is a valid receipt path.
  const privateData =
    /https?:|@localhost|(?:^|[^\w.-])\.env\b|"source":|"previous":|"log":|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i;
  for (const path of [
    ".env",
    "copy .env.local",
    "config/.env",
    "../.env.test",
    "C:\\app\\.env",
  ])
    assert.match(JSON.stringify({ path }), privateData);
  assert.doesNotMatch(published, privateData);
});
test("operator assets and node verification screens are packaged", () => {
  const assets = webAssets();
  for (const key of [
    "/",
    "/icons.mjs",
    "/node-project.mjs",
    "/node-project.css",
    "/logs",
    "/manrope.woff2",
  ])
    assert.ok(assets.get(key)?.[1]?.length, key);
});

test("the original draft, stronger checks and correction retain separate decisions", async () => {
  const { verifyContract } = await import("../demo/matrix/contract-check.mjs");
  const r = load("results/node-contract.json");
  const m = load("examples/node/abbrev/project.json");
  const extra = readFileSync(
    new URL("../examples/node/abbrev/contract.test.mjs", import.meta.url),
    "utf8",
  );
  assert.deepEqual(verifyContract(r, drafts, m, extra), { jobs: 3, vms: 9 });
  for (const mutate of [
    (x) => (x.rounds[1].download = 200),
    (x) => (x.rounds[2].change = x.rounds[2].job),
    (x) => (x.rounds[2].phases[2].disk = x.rounds[0].phases[0].disk),
    (x) => (x.rounds[0].phases[1].identities[0] = x.rounds[0].job),
    (x) => (x.rounds[1].workspace = x.rounds[0].workspace),
    (x) => (x.rounds[0].patchHash = x.rounds[2].patchHash),
  ]) {
    const copy = structuredClone(r);
    mutate(copy);
    assert.throws(() => verifyContract(copy, drafts, m, extra));
  }
  assert.throws(() => verifyContract(r, drafts, m, extra + "// changed"));
});
test("standalone receipts show independent disks and no resources left on either host", () => {
  const reports = load("results/node-proof.json");
  const m = load("examples/node/fastify-error.json");
  assert.deepEqual(
    reports.hosts.map((v) => v.host),
    [1, 2],
  );
  assert.equal(new Set(reports.hosts.map((v) => v.sourceDigest)).size, 1);
  const vms = new Set(),
    disks = new Set();
  for (const h of reports.hosts) {
    assert.equal(h.commit, m.commit);
    assert.equal(h.testsAt, m.testsAt);
    assert.deepEqual(h.remaining, { machines: 0, points: 0, disks: 0 });
    assert.deepEqual(
      h.steps.map((s) => s.phase),
      ["baseline", "candidate", "candidate", "replay"],
    );
    assert.deepEqual(
      h.steps.map((s) => s.passed),
      [16, 15, 17, 17],
    );
    for (const s of h.steps) {
      assert.equal(s.expected, 17);
      assert.match(s.vm, /^[a-f0-9]{12}$/);
      assert.match(s.disk, /^[a-f0-9]{12}$/);
      vms.add(s.vm);
      disks.add(s.disk);
    }
  }
  assert.equal(vms.size, 8);
  assert.equal(disks.size, 8);
  const repeat = load("results/node-recovery.json");
  const prior = load("results/node-batches.json").recovery;
  assert.equal(repeat.previousWorker, "worker-" + prior.stoppedHost);
  assert.equal(repeat.retryWorker, "worker-" + prior.retryHost);
  assert.deepEqual(repeat.attempts, prior.attempts);
  assert.deepEqual(repeat.passedIncludingTimedFixture, prior.passed);
  assert.equal(repeat.interruptedAfterFiles, 1);
  assert.equal(repeat.reclaimed, 13);
  assert.equal(repeat.distinctVMs, 13);
  assert.deepEqual(repeat.after, {
    machines: 0,
    writableDisks: 0,
    orphanedLeases: 0,
    untrackedResources: 0,
  });
});
