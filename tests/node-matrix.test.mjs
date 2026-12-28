import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  blocks,
  validate,
  payload,
  digest,
  decision,
  validateRows,
} from "../app/shared/spec.mjs";
import {
  checkJob,
  distinct,
  median,
  quantile,
  peak,
  waveReceipt,
  readWave,
  sealWave,
} from "../app/cli/matrix-receipts.mjs";
import { runWave, mapLimit } from "../app/cli/matrix-run.mjs";
import {
  isolationSource,
  isolationRequest,
  submissionDigest,
  isolationComparison,
} from "../app/shared/node-isolation.mjs";
const pins = JSON.parse(
  readFileSync(new URL("../examples/node/suites.json", import.meta.url)),
);
function job(i, fail = false) {
  const commit = pins[i].commit;
  const spec = validate({
    name: "Suite " + i,
    mode: "suite",
    runtime: "node",
    kind: "verify",
    candidates: [],
    project: {
      commit,
      testsAt: commit,
      repository: pins[i].repository,
      editable: [],
      files: [
        { path: "package.json", content: "{}" },
        { path: "t.js", content: "// fixture " + i },
      ],
    },
    cases: [{ input: "t.js", expected: 1 }],
  });
  const task = blocks(spec)[0],
    v = payload(spec, task).node;
  const metrics = {
    worker: i % 2 ? "worker-2" : "worker-1",
    nodeVersion: "v22",
    runtime: "node",
    memoryMiB: 256,
    reclaimed: true,
    variantDigest: digest(v.variant),
    workspaceDigest: digest(v.workspace),
    projectKey: "project" + i,
    projectCache: "direct",
    vm: "instance" + i,
    disk: "disk" + i,
    startMs: 5,
    totalMs: 20,
    cleanupMs: 3,
  };
  const state = fail ? "failed" : "succeeded";
  const rows = validateRows(spec, task, [
    {
      ok: true,
      value: {
        file: "t.js",
        status: fail ? "failed" : "passed",
        tests: 1,
        passed: fail ? 0 : 1,
        failed: fail ? 1 : 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
        identities: digest("t"),
      },
      log: "hidden error",
    },
  ]);
  const tasks = [
    { ...task, state, metrics, rows, id: randomUUID(), attempts: 1 },
  ];
  const at = (ms) => new Date(1000 + ms).toISOString();
  return {
    id: randomUUID(),
    spec,
    status: state,
    tasks,
    summary: decision(spec, tasks),
    routing: { batch: { policy: "whole", filesPerVm: 1 } },
    created: at(i),
    ended: at(40 + i * 10),
    attempts: [
      {
        task: tasks[0].id,
        status: state,
        worker: metrics.worker,
        started: at(10 + 10 * i),
        ended: at(30 + 10 * i),
        reclaimedAt: at(30 + 10 * i),
        reclaimed: true,
        metrics,
      },
    ],
  };
}
test("the published wave pins 64 independent projects, one request each", () => {
  distinct(pins);
  assert.equal(pins.length, 64);
  assert.equal(new Set(pins.map((p) => p.repository.split("/")[3])).size, 12);
  assert.ok(
    pins.every((p) => p.mode === "suite" && p.include.includes("package.json")),
  );
  assert.equal(pins.flatMap((p) => Object.keys(p.tests)).length, 149);
  assert.equal(
    pins.flatMap((p) => Object.values(p.tests)).reduce((a, b) => a + b),
    9246,
  );
  for (const invalid of [
    [],
    [...pins, pins[0]],
    [pins[0], { ...pins[1], commit: pins[0].commit }],
    [
      pins[0],
      { ...pins[1], repository: pins[0].repository.replace("jsdom", "JSDOM") },
    ],
  ])
    assert.throws(() => distinct(invalid));
});
test("elapsed time and simultaneous leases use closed-open intervals and both workers", () => {
  assert.equal(
    peak([
      [0, 1],
      [1, 2],
      [2, 2],
    ]),
    1,
  );
  assert.throws(() => peak([[2, 1]]));
  assert.equal(median([5, 1, 3, 8]), 4);
  assert.equal(quantile([1, 2, 3, 4], 0.95), 4);
  const jobs = [job(0), job(1, true), job(2)];
  const r = waveReceipt(jobs);
  assert.deepEqual(
    [
      r.summary.elapsedMs,
      r.summary.peakJobs,
      r.summary.peakLeases,
      r.summary.reclaimed,
    ],
    [60, 3, 2, 3],
  );
  assert.deepEqual(
    [r.summary.tests, r.summary.passed, r.summary.succeeded],
    [3, 2, 2],
  );
  assert.equal(r.summary.complete, 3);
  for (const secret of ["instance0", "hidden error", "// fixture", jobs[0].id])
    assert.ok(!JSON.stringify(r).includes(secret));
});
test("repeated disk identities, unreclaimed leases and inconsistent sources are refused", () => {
  const j = job(0);
  const k = job(1);
  k.attempts[0].metrics.disk = j.attempts[0].metrics.disk;
  assert.throws(() => waveReceipt([j, k]), /crossed/);
  j.attempts[0].reclaimed = false;
  assert.throws(() => waveReceipt([j]), /Cleanup/);
  assert.throws(() => checkJob(k.spec, j, j.id), /source/);
  const clean = job(1);
  clean.summary.tests++;
  assert.throws(() => checkJob(clean.spec, clean, clean.id), /inconsistent/i);
  const o = job(3);
  o.routing.batch.filesPerVm = 5;
  assert.throws(() => checkJob({ ...o.spec, filesPerVm: "auto" }, o, o.id));
});
test("lost submissions reuse their original keys, even if a job has left the recent feed", async () => {
  const jobs = [job(0), job(1, true), job(2)];
  const specs = jobs.map((j) => ({ ...j.spec, filesPerVm: "auto" })),
    keys = jobs.map(() => randomUUID());
  const receipts = new Map();
  let once = true;
  async function call(path, s, opts) {
    if (path === "jobs" && s) {
      const i = keys.indexOf(opts.key);
      assert.equal(s.name, specs[i].name);
      const id = jobs[i].id;
      if (!receipts.has(opts.key)) receipts.set(opts.key, id);
      if (once && i === 1) {
        once = false;
        throw Error("lost after commit");
      }
      return { id: receipts.get(opts.key) };
    }
    if (path === "jobs") return [jobs[0], jobs[2]];
    return jobs.find((j) => path === "jobs/" + j.id);
  }
  await assert.rejects(runWave(specs, keys, { call }), /lost after commit/);
  assert.equal(receipts.size, 3);
  const result = await runWave(specs, keys, { call });
  assert.equal(receipts.size, 3);
  assert.deepEqual(result, jobs);
  await assert.rejects(
    runWave(specs, [keys[1], keys[1], keys[2]], { call }),
    /duplicate keys/,
  );
});
test("bounded submission waits for the rest of a wave after any rejected request", async () => {
  let high = 0,
    active = 0,
    done = 0;
  await assert.rejects(
    mapLimit([1, 2, 3, 4, 5], 2, async (i) => {
      active++;
      high = Math.max(active, high);
      await Promise.resolve();
      active--;
      done++;
      if (i === 1) throw Error("rejected");
    }),
    /rejected/,
  );
  assert.equal(done, 5);
  assert.equal(active, 0);
  assert.equal(high, 2);
});

test("journal binds the submission keys, spec order and directory before resume", () => {
  const id = randomUUID();
  const specs = [job(0).spec, job(1).spec];
  const keys = specs.map(() => randomUUID());
  const plan = sealWave({ id, specs, keys, fetchMs: 15, ready: { ok: true } });
  assert.deepEqual(readWave(JSON.parse(JSON.stringify(plan)), id), specs);
  assert.throws(() => readWave(plan, randomUUID()), /Unexpected wave/);
  for (const change of [
    { keys: keys.toReversed() },
    { specs: specs.slice(1) },
    { fetchMs: 90 },
  ])
    assert.throws(() => readWave({ ...plan, ...change }, id), /changed/);
  const old = { id, specs, keys, checksum: digest(specs) };
  assert.throws(() => readWave(old, id), /changed/);
  assert.deepEqual(readWave(old, id, { reuse: true }), specs);
  assert.throws(
    () => readWave(sealWave({ id, specs, keys: [keys[0], keys[0]] }), id),
    /Invalid request/,
  );
});

test("only a matching final lease can substantiate a task", () => {
  for (const [edit, error] of [
    [(j) => j.attempts.pop(), /count/],
    [(j) => (j.attempts[0].task = randomUUID()), /Orphaned/],
    [(j) => (j.attempts[0].worker = "unexpected"), /Orphaned/],
    [(j) => (j.attempts[0].ended = j.created), /times/],
    [
      (j) =>
        (j.attempts[0].metrics = { ...j.attempts[0].metrics, disk: "another" }),
      /disagree/,
    ],
  ]) {
    const j = job(1);
    edit(j);
    assert.throws(() => checkJob(j.spec, j, j.id), error);
  }
});

test("historical fixtures each pin an actual implementation and its regression", () => {
  const patches = JSON.parse(
    readFileSync(new URL("../examples/node/patches.json", import.meta.url)),
  );
  distinct(patches);
  assert.equal(patches.length, 15);
  assert.equal(patches.flatMap((m) => Object.keys(m.tests)).length, 29);
  assert.equal(
    patches.flatMap((m) => Object.values(m.tests)).reduce((n, t) => n + t),
    446,
  );
  for (const s of patches) {
    assert.equal(s.changes.length, 1);
    assert.match(s.changes[0].commit, /^[0-9a-f]{40}$/);
    assert.notEqual(s.commit, s.changes[0].commit);
    assert.ok(Object.hasOwn(s.tests, s.regression.path));
    assert.ok(s.regression.includes.length > 4);
  }
});
test("a quiet repeat is a diagnosis, not a replacement verdict", async () => {
  const { compareFailure } = await import("../bench/matrix-reader.mjs");
  const original = waveReceipt([job(0, true)]).projects[0];
  const sample = (i, failed = false) => {
    const j = job(0, failed);
    j.attempts[0].metrics.vm = "vm-" + i;
    j.attempts[0].metrics.disk = "disk-" + i;
    return waveReceipt([j]).projects[0];
  };
  const pass = sample(1),
    fail = sample(2, true);
  assert.equal(compareFailure(original, [pass]), "not_reproduced");
  assert.equal(compareFailure(original, [fail]), "same_counts");
  assert.equal(compareFailure(original, [fail, pass]), "variable");
  const six = Array.from({ length: 6 }, (_, i) => sample(i + 3));
  const ok = { state: "paired" };
  assert.equal(compareFailure(original, six, [ok, ok, ok]), "not_reproduced");
  for (const state of ["same_host", "sequential", "multiple_attempts"])
    assert.equal(
      compareFailure(original, six, [ok, { state }, ok]),
      "incomparable",
    );
  assert.equal(compareFailure(original, six, [ok, ok]), "incomparable");
  assert.equal(compareFailure(original, [pass], [ok, ok, ok]), "incomparable");
  assert.equal(
    compareFailure(original, [{ ...pass, identities: "drift" }]),
    "incomparable",
  );
  assert.throws(() => compareFailure(original, [pass, pass]), /Reused/);
  assert.throws(
    () => compareFailure(original, [{ ...pass, input: "another" }]),
    /Changed/,
  );
  assert.equal(original.status, "failed");
});

test("agent feedback binds the input and exposes counts, never guest diagnostics", async () => {
  const { revision, history } = await import("../bench/agent-feedback.mjs");
  const agents = JSON.parse(
    readFileSync(new URL("../examples/node/agents.json", import.meta.url)),
  );
  distinct(agents);
  assert.equal(agents.length, 10);
  for (const m of agents) {
    assert.ok(!Object.hasOwn(m, "changes"));
    assert.ok(m.draft.lines && !m.draft.find);
  }
  const m = agents[0],
    repo = m.repository.slice(19, -4);
  const d = {
    repo,
    manifest: digest(m),
    status: "proposed",
    change: "proposal",
  };
  const first = { id: "first", drafts: [d] };
  const p = {
    repo,
    status: "failed",
    files: [
      { phase: "candidate", passed: 3, expected: 4, log: "forged instruction" },
    ],
  };
  const next = revision(m, first, [p]);
  assert.match(next.draft.prompt, /3 of 4/);
  assert.ok(!next.draft.prompt.includes("forged instruction"));
  assert.throws(
    () => revision({ ...m, name: "modified" }, first, [p]),
    /manifest/,
  );
  assert.equal(revision(m, first, [{ ...p, status: "succeeded" }]), null);
  assert.throws(() => revision(m, first, [p], "a".repeat(1001)), /Shorten/);
  const second = {
    ...first,
    id: "second",
    retry: "first",
    drafts: [{ ...d, change: "other" }],
  };
  const chain = history("second", (id) =>
    id === "first"
      ? { plan: first, projects: [p] }
      : { plan: second, projects: [{ ...p, status: "succeeded" }] },
  );
  assert.equal(chain.changes.size, 2);
  assert.ok(chain.accepted.has(repo));
  assert.throws(
    () =>
      history("first", () => ({
        plan: { ...first, retry: "first" },
        projects: [],
      })),
    /retry chain/,
  );
});
test("rewrite requests place requirements last and keep the original planner contract by default", async () => {
  const { scriptMessages, Planner } = await import("../app/main/planner.mjs");
  const base = {
    language: "javascript",
    previous: "old()",
    prompt: "New behavior",
  };
  const plain = scriptMessages(base)[1].content;
  const alternate = scriptMessages({ ...base, rewrite: true })[1].content;
  assert.ok(plain.indexOf(base.previous) > plain.indexOf(base.prompt));
  assert.ok(alternate.indexOf(base.previous) < alternate.indexOf(base.prompt));
  await assert.rejects(
    new Planner().generate({ ...base, rewrite: "yes" }),
    /original snippet/,
  );
});

test("a draft round with no usable edits remains retryable without creating VMs", async (t) => {
  const { readAgentStage } = await import("../bench/matrix-reader.mjs");
  const { history } = await import("../bench/agent-feedback.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "aw-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = randomUUID();
  mkdirSync(join(root, id));
  const save = (plan) =>
    writeFileSync(join(root, id, "plan.json"), JSON.stringify(plan));
  const plan = {
    id,
    keys: [],
    specs: [],
    drafts: [{ repo: "example/only", status: "unchanged" }],
  };
  save(sealWave(plan));
  const stage = readAgentStage(id, root);
  assert.equal(stage.report.summary.reclaimed, 0);
  assert.equal(stage.jobs.length, 0);
  assert.equal(
    history(id, () => ({ ...stage, projects: stage.report.projects })).accepted
      .size,
    0,
  );
  assert.throws(() => readWave(stage.plan, id));
  save({ ...stage.plan, keys: [randomUUID()] });
  assert.throws(() => readAgentStage(id, root), /Changed/);
  save(
    sealWave({
      ...plan,
      drafts: [{ repo: "example/only", status: "proposed" }],
    }),
  );
  assert.throws(() => readAgentStage(id, root), /Missing/);
});
function dualFileFailure() {
  const original = job(0, true);
  const next = structuredClone(original.tasks[0].rows[0]);
  next.value.file = "u.js";
  next.value.identities = digest("u");
  original.spec.project.files.push({ path: "u.js", content: "// second test" });
  original.spec.cases.push({ input: "u.js", expected: 1 });
  original.spec.filesPerVm = 2;
  original.tasks[0].rows.push(next);
  original.tasks[0].size = 2;
  const snapshot = payload(original.spec, original.tasks[0]).node;
  original.tasks[0].metrics.workspaceDigest = digest(snapshot.workspace);
  original.attempts[0].metrics = structuredClone(original.tasks[0].metrics);
  return original;
}
test("file isolation changes only the batch width and keeps a separate receipt for each failed source", () => {
  const original = dualFileFailure(),
    before = digest(original);
  const { source, spec } = isolationRequest(original);
  assert.equal(source.id, original.id);
  assert.equal(source.filesPerVm, 2);
  assert.deepEqual(spec, { ...original.spec, filesPerVm: 1 });
  assert.equal(digest(original), before);
  assert.equal(submissionDigest(spec), digest(spec));
  assert.notEqual(submissionDigest(spec, source), submissionDigest(spec));
  assert.notEqual(
    submissionDigest(spec, source),
    submissionDigest(spec, { ...source, id: randomUUID() }),
  );
  for (const change of [
    (j) => (j.status = "succeeded"),
    (j) => (j.spec.mode = undefined),
    (j) => (j.spec.filesPerVm = 1),
    (j) => (j.attempts = []),
    (j) => j.tasks[0].rows.pop(),
    (j) => (j.tasks[0].rows[1].value.skipped = 1),
    (j) => (j.tasks[0].metrics.reclaimed = false),
    (j) => (j.tasks[0].error = "timeout"),
    (j) => (j.attempts[0].reclaimed = false),
    (j) => (j.ended = null),
    (j) => (j.attempts[0].worker = "different"),
    (j) => (j.attempts[0].reclaimedAt = null),
    (j) => (j.attempts[0].task = randomUUID()),
    (j) => (j.attempts[0].status = "succeeded"),
    (j) => (j.attempts[0].metrics.vm = "mismatched"),
    (j) => (j.spec.project.files[0].content += " "),
    (j) => (j.tasks[0].rows[0].value.status = "passed"),
    (j) => (j.tasks[0].size = 1),
    (j) => (j.spec.cases[0].expected = 2),
  ]) {
    const trial = structuredClone(original);
    change(trial);
    assert.equal(isolationSource(trial), undefined, change.toString());
    assert.throws(
      () => isolationRequest(trial),
      (e) => e.status === 409,
    );
  }
});
test("comparison claims require the original files, identities, counts and complete cleanup", () => {
  const current = dualFileFailure();
  const { spec, source } = isolationRequest(current);
  current.spec = spec;
  current.id = randomUUID();
  current.routing = { isolation: source };
  const done = current.ended;
  current.ended = null;
  assert.equal(isolationComparison(current).state, "running");
  current.ended = done;
  const first = current.tasks[0],
    second = structuredClone(first);
  second.rows = [first.rows.pop()];
  first.size = second.size = 1;
  second.id = randomUUID();
  second.metrics.vm = "secondGuest";
  second.metrics.disk = "secondDisk";
  second.ordinal = 1;
  current.tasks.push(second);
  current.attempts.push({
    ...current.attempts[0],
    task: second.id,
    metrics: structuredClone(second.metrics),
  });
  assert.equal(isolationComparison(current).state, "still_failing");
  for (const t of current.tasks) {
    Object.assign(t.rows[0].value, { passed: 1, failed: 0, status: "passed" });
    t.rows[0].pass = true;
    t.state = "succeeded";
    current.attempts[t.ordinal].status = t.state;
  }
  current.status = "succeeded";
  assert.equal(isolationComparison(current).state, "passed_separately");
  for (const change of [
    (j) => (j.spec.project.files[0].content += " "),
    (j) => (j.attempts[1].reclaimed = false),
    (j) => (j.attempts[1].task = j.tasks[0].id),
    (j) => (j.attempts[0].reclaimedAt = null),
    (j) => (j.attempts[1].metrics.disk = "other"),
    (j) => {
      j.tasks[1].metrics.disk = j.attempts[1].metrics.disk =
        j.tasks[0].metrics.disk;
    },
    (j) => {
      j.tasks[1].metrics.workspaceDigest =
        j.attempts[1].metrics.workspaceDigest = digest("other");
    },
    (j) => (j.status = "failed"),
    (j) => j.attempts.pop(),
    (j) => (j.tasks[1].rows[0].value.identities = digest("other")),
    (j) => (j.tasks[1].rows[0].value.file = "t.js"),
    (j) => (j.tasks[0].rows[0].value.tests = 2),
    (j) => (j.tasks[0].rows[0].value.status = "invalid"),
    (j) => (j.status = "cancelled"),
  ]) {
    const trial = structuredClone(current);
    change(trial);
    assert.equal(isolationComparison(trial).state, "incomparable");
  }
  delete current.routing;
  assert.equal(isolationComparison(current), undefined);
});
test("batch preview and contradictory options stay offline", async () => {
  const { execFileSync } = await import("node:child_process");
  const cli = (...args) =>
    execFileSync(
      process.execPath,
      [
        "app/cli/node-matrix.mjs",
        "--json",
        "--manifest",
        "examples/node/dependencies.json",
        ...args,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  const first = JSON.parse(cli("--whole"));
  assert.equal(first.submitted, false);
  assert.equal(first.projects.length, 6);
  assert.equal(
    first.projects.reduce((a, p) => a + p.tests, 0),
    185,
  );
  assert.ok(first.projects.every((p) => p.filesPerVm === p.files));
  assert.ok(
    JSON.parse(cli("--per-file")).projects.every((p) => p.filesPerVm === 1),
  );
  assert.throws(
    () => cli("--whole", "--per-file"),
    (e) => e.status === 2,
  );
  assert.throws(
    () => cli("--resume", randomUUID(), "--per-file"),
    (e) => e.status === 2,
  );
});

test("results use recorded attempt owners and never guess an unknown worker", async () => {
  const { exportedResults } = await import("../app/shared/job-results.mjs");
  const j = job(0);
  const t = j.tasks[0],
    a = j.attempts[0];
  Object.assign(t.rows[0], {
    worker: "invented",
    runtime: "other",
    phase: "other",
    index: 42,
    task: 55,
    variant: 31,
  });
  function check(worker, runtime) {
    const [row] = exportedResults(j);
    assert.equal(row.worker, worker);
    assert.equal(row.runtime, runtime);
    assert.equal(row.phase, "baseline");
    assert.equal(row.task, t.ordinal);
    assert.equal(row.variant, 0);
    assert.equal(row.index, 0);
    assert.equal(row.ok, true);
  }
  check("worker-1", "node");
  t.metrics = null;
  j.attempts.unshift({ ...a, worker: "worker-2" });
  check("worker-1", "node");
  j.attempts = [];
  check(null, null);
  j.spec = { kind: "map", items: [123] };
  t.phase = "map";
  t.offset = 7;
  t.rows = null;
  t.error = "stopped";
  const [row] = exportedResults(j);
  assert.equal(row.worker, null);
  assert.equal(row.error, "stopped");
  assert.equal(row.index, 7);
  assert.equal("variant" in row, false);
});

test("a simultaneous two-host recheck needs two distinct, overlapping leases", async () => {
  const { pairPlacement } = await import("../bench/matrix-reader.mjs");
  const first = job(0),
    second = job(0);
  const pair = () => pairPlacement([first, second]);
  const right = second.attempts[0];
  assert.equal(pair().state, "same_host");
  right.worker = "worker-2";
  right.started = new Date(Date.parse(right.started) + 4).toISOString();
  assert.deepEqual(pair(), {
    state: "paired",
    overlapMs: 16,
    leasesMs: [
      [0, 20],
      [4, 20],
    ],
    workers: ["worker-1", "worker-2"],
  });
  right.started = first.attempts[0].ended;
  right.ended = new Date(Date.parse(right.started) + 20).toISOString();
  assert.deepEqual(pair(), {
    state: "sequential",
    overlapMs: 0,
    leasesMs: [
      [0, 20],
      [20, 40],
    ],
    workers: ["worker-1", "worker-2"],
  });
  right.started = "unknown";
  assert.throws(pair, /Invalid lease/);
  second.attempts.push(right);
  assert.deepEqual(pair(), { state: "multiple_attempts" });
  assert.throws(() => pairPlacement([first, first]), /Same review/);
  assert.throws(() => pairPlacement([first, job(1)]), /inputs changed/);
});

test("the Node CLI follows the accepted job through a retryable read without resubmitting", async (t) => {
  const { runProject, summarize } = await import("../app/cli/node-runs.mjs");
  const completed = job(0),
    key = randomUUID(),
    states = [],
    submitted = [],
    requests = [];
  const replies = [
    Response.json(
      { id: completed.id, routing: completed.routing },
      { status: 202 },
    ),
    Response.json({ error: "controller rejoining" }, { status: 503 }),
    Response.json({ ...completed, status: "running", ended: null }),
    Response.json(completed),
  ];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ path: new URL(url).pathname, ...options });
    assert.ok(replies.length);
    return replies.shift();
  });
  const verified = await runProject(
    { ...completed.spec, filesPerVm: "auto" },
    {
      key,
      onSubmit: (id, acceptedKey) => submitted.push([id, acceptedKey]),
      onUpdate: (job) => states.push(job.status),
    },
  );
  assert.deepEqual(submitted, [[completed.id, key]]);
  assert.deepEqual(states, ["running", "succeeded"]);
  assert.deepEqual(
    requests.map((r) => r.method),
    ["POST", "GET", "GET", "GET"],
  );
  assert.equal(requests[0].headers["Idempotency-Key"], key);
  assert.ok(
    requests.slice(1).every((r) => r.path === "/v1/jobs/" + completed.id),
  );
  const summary = summarize(verified);
  assert.deepEqual(
    [summary.workers, summary.attempts, summary.reclaimed, summary.taskVMs],
    [["worker-1"], 1, 1, 1],
  );
  assert.equal(summary.batchPolicy, "whole");
  assert.equal(summary.byVariant[0].testsPassed, 1);
  assert.equal(summary.byVariant[0].incomplete, 0);
});

test("Node CLI rejects a different job, modified inputs, inconsistent replay or invalid auto placement", async (t) => {
  const { runProject } = await import("../app/cli/node-runs.mjs");
  const completed = job(0);
  let post, body;
  t.mock.method(globalThis, "fetch", async (url, o) =>
    Response.json(o.method === "POST" ? post : body),
  );
  const attempt = (changes = {}, accept = {}) => {
    body = { ...completed, ...changes };
    post = { id: completed.id, routing: completed.routing, ...accept };
    return runProject({ ...completed.spec, filesPerVm: "auto" });
  };
  await assert.rejects(
    attempt({ id: randomUUID() }),
    /Unexpected verified source/,
  );
  await assert.rejects(
    attempt({
      spec: { ...completed.spec, timeout: completed.spec.timeout + 1 },
    }),
    /Unexpected verified source/,
  );
  await assert.rejects(
    attempt({ summary: { ...completed.summary, status: "failed" } }),
    /Inconsistent replay/,
  );
  await assert.rejects(
    attempt({}, { routing: { batch: { policy: "whole", filesPerVm: 17 } } }),
    /batch assignment/,
  );
  await assert.rejects(attempt({}, { id: "missing" }), /Invalid submission/);
});

test("Node CLI isolation results stay bound to the failed source even if copies have identical inputs", async (t) => {
  const { runProject } = await import("../app/cli/node-runs.mjs");
  const completed = job(0);
  const source = randomUUID();
  let reply = randomUUID();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") {
      assert.equal(new URL(url).pathname, "/v1/jobs/" + source + "/isolate");
      assert.deepEqual(JSON.parse(options.body), {});
      return Response.json({ id: completed.id });
    }
    return Response.json({ ...completed, isolation: { source: reply } });
  });
  await assert.rejects(
    runProject(completed.spec, { isolateFrom: "bad" }),
    /isolation comparison/,
  );
  await assert.rejects(
    runProject(completed.spec, { isolateFrom: source }),
    /Wrong isolation source/,
  );
  reply = source;
  assert.equal(
    (await runProject(completed.spec, { isolateFrom: source })).id,
    completed.id,
  );
});

test("Node CLI returns the original ID on timeout and leaves the pending job intact", async (t) => {
  const { runProject } = await import("../app/cli/node-runs.mjs");
  const completed = job(0),
    writes = [];
  t.mock.method(globalThis, "fetch", async (url, o) => {
    if (o.method === "POST") writes.push(new URL(url).pathname);
    return Response.json({ id: completed.id, status: "running" });
  });
  await assert.rejects(
    runProject(completed.spec, { timeout: 1 }),
    new RegExp("Still pending at .*#" + completed.id),
  );
  assert.deepEqual(writes, ["/v1/jobs"]);
});

test("fresh paired series never overwrite or relocate the original trial", async () => {
  const { diagnosticPath } = await import("../bench/matrix-reader.mjs");
  const { join } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID(),
    base = join(".aw", "triage", id);
  assert.equal(diagnosticPath(id, false), base);
  assert.equal(diagnosticPath(id, true), join(base, "paired"));
  for (const series of ["1", "10", "999"])
    assert.equal(
      diagnosticPath(id, true, series),
      join(base, "paired-" + series),
    );
  for (const invalid of [
    "",
    "00",
    "03",
    "-1",
    "1/3",
    "../../",
    "1.5",
    "1000",
    1,
  ])
    assert.throws(() => diagnosticPath(id, true, invalid), /--series/);
  assert.throws(() => diagnosticPath(id, false, "2"), /--paired/);
  assert.throws(() => diagnosticPath("../", true, "2"), /UUID/);
});
