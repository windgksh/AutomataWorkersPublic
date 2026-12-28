import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  validate,
  blocks,
  payload,
  decision,
  validateRows,
  digest,
} from "../app/shared/spec.mjs";
import {
  projectPath,
  chooseBatch,
  repositoryUrl,
  firstFile,
  validReport,
  NODE_ABI,
} from "../app/shared/node-project.mjs";
import { routeJob, dispatch, supportsNode } from "../app/main/router.mjs";
import { ProjectPoints, projectKey } from "../app/worker/node-projects.mjs";
import {
  verifiedPatch,
  loadProject,
  importPatch,
  withDraft,
  replaceSnippet,
} from "../app/cli/node-source.mjs";
import { canDownloadPatch, projectPatch } from "../app/shared/node-patch.mjs";
import { agentReceipt } from "../app/shared/agent-receipt.mjs";
import {
  review,
  proofNamespace,
  compareScratch,
} from "../app/cli/proof-run.mjs";
import {
  beginProof,
  finishProof,
  confirmStopped,
} from "../app/cli/proof-recovery.mjs";
import { extractJavaScript } from "../app/main/planner.mjs";

const file = (path, content) => ({ path, content });
const original = "const x = 2;\nmodule.exports = x;\n";
const change = (name, n) => ({
  name,
  files: [file("src/math.js", original.replace("2", n))],
});
const cases = Array.from({ length: 5 }, (_, i) => ({
  input: "test/t" + i + ".test.js",
  expected: i + 1,
}));
const draft = () => ({
  name: "Static Node fixture",
  kind: "verify",
  runtime: "node",
  project: {
    repository: "https://github.com/example/node-fixture.git",
    commit: "1".repeat(40),
    testsAt: "2".repeat(40),
    editable: ["src/math.js"],
    files: [
      file("package.json", "{}"),
      file("src/math.js", original),
      ...cases.map((c) => file(c.input, "// " + c.input)),
    ],
    regression: { path: cases[2].input, includes: "wrong number" },
  },
  candidates: [change("control", 3), change("fixed", 4)],
  cases: structuredClone(cases),
});
const specFor = (n) => validate({ ...draft(), filesPerVm: n });
test("invalid replay settings fail before any Git import", () => {
  const manifest = {
    editable: ["index.js"],
    include: [],
    tests: {},
    changes: [{}],
  };
  for (const replayWindowMs of [NaN, -1, 15001, 3.5, null, "0"]) {
    if (!Number.isNaN(replayWindowMs))
      assert.throws(
        () => loadProject({ ...manifest, replayWindowMs }),
        /replayWindowMs/,
      );
    assert.throws(
      () => loadProject(manifest, { replayWindowMs }),
      /replayWindowMs/,
    );
  }
  assert.throws(
    () => loadProject({ mode: "suite" }, { replayWindowMs: 0 }),
    /patch reviews/,
  );
  for (const arg of ["", "1.1", "0xf", "15001", "1e1"]) {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["app/cli/node-verify.mjs", "--replay-window-ms=" + arg],
          { stdio: "pipe", encoding: "utf8" },
        ),
      (e) => e.status === 1 && e.stderr.includes("--replay-window-ms"),
    );
  }
});

test("retention follows eligible hosts at assignment unless the submitter chose a window", () => {
  const spec = specFor(2);
  const keep = digest(spec);
  const block = blocks(spec)[0];
  for (const count of [1, 2, 3, 1]) {
    const automatic = dispatch({ spec }, block, false, count);
    assert.equal(automatic.node.replayWindowMs, count === 1 ? 15000 : 0);
    delete automatic.node.replayWindowMs;
    assert.deepEqual(automatic, dispatch({ spec }, block, false));
    for (const replayWindowMs of [0, 500, 15000]) {
      const fixed = validate({ ...spec, replayWindowMs });
      assert.equal(
        dispatch({ spec: fixed }, block, false, count).node.replayWindowMs,
        replayWindowMs,
      );
    }
    assert.equal(digest(spec), keep);
  }
  const suite = validate(suiteInput());
  assert.equal(
    dispatch({ spec: suite }, blocks(suite)[0], false, 1).node.replayWindowMs,
    undefined,
  );
});

test("the replay window follows the request without changing any guest input", () => {
  const original = specFor(2);
  for (const ms of [0, 15000]) {
    const spec = validate({ ...original, replayWindowMs: ms });
    const actual = payload(spec, blocks(spec)[0]);
    assert.equal(actual.node.replayWindowMs, ms);
    delete actual.node.replayWindowMs;
    assert.deepEqual(actual, payload(original, blocks(original)[0]));
    assert.deepEqual(validate(spec), spec);
  }
  for (const value of [-1, 1.5, "0", false, null, 15001])
    assert.throws(() => validate({ ...original, replayWindowMs: value }));
  assert.throws(() => validate({ ...suiteInput(), replayWindowMs: 0 }));
});
const testRow = (c, bad = false) => ({
  ok: true,
  log: bad ? "wrong number" : "",
  value: {
    file: c.input,
    status: bad ? "failed" : "passed",
    tests: c.expected,
    passed: c.expected - Number(bad),
    failed: Number(bad),
    skipped: 0,
    todo: 0,
    cancelled: 0,
    identities: digest(c.input),
  },
});
function finished(spec, block) {
  const start = firstFile(spec, block);
  const rows = spec.cases
    .slice(start, start + block.size)
    .map((c, i) => testRow(c, block.offset !== 2 && start + i === 2));
  return {
    ...block,
    state: rows.some((r) => r.value.failed) ? "failed" : "succeeded",
    rows: validateRows(spec, block, rows),
    metrics: {
      runtime: "node",
      projectKey: "pinned-project",
      memoryMiB: 256,
      variantDigest: digest(payload(spec, block).node.variant),
      workspaceDigest: digest(payload(spec, block).node.workspace),
      vm: "m" + block.ordinal,
      disk: "d" + block.ordinal,
      reclaimed: true,
    },
  };
}
const initial = (spec) => blocks(spec).map((b) => finished(spec, b));
const full = (spec) => {
  const tasks = initial(spec);
  return [
    ...tasks,
    ...decision(spec, tasks).replays.map((b) => finished(spec, b)),
  ];
};

test("fallback schedules a bounded prefix, then replays exactly the first matching change", () => {
  assert.throws(() => validate({ ...draft(), strategy: "unknown" }));
  assert.throws(() =>
    validate({
      ...draft(),
      strategy: "fallback",
      candidates: [change("one", 3)],
    }),
  );
  for (const width of [1, 2, 5]) {
    const s = validate({ ...draft(), filesPerVm: width, strategy: "fallback" });
    const n = Math.ceil(5 / width);
    assert.deepEqual(validate(s), s);
    const tasks = initial(s);
    assert.equal(tasks.length, 2 * n);
    const a = decision(s, tasks.toReversed());
    assert.deepEqual(a.rejected, {
      candidate: 1,
      passed: 14,
      tests: 15,
      failedFiles: [cases[2].input],
    });
    assert.equal(a.fallback.length, n);
    tasks.push(...a.fallback.map((b) => finished(s, b)));
    const { replays } = decision(s, tasks);
    assert.equal(replays.length, n);
    tasks.push(...replays.map((b) => finished(s, b)));
    assert.equal(decision(s, tasks.toReversed()).winner, 2);
    assert.deepEqual(
      tasks.map((t) => t.ordinal),
      Array.from({ length: 4 * n }, (_, i) => i),
    );
    assert.equal(
      decision(
        s,
        tasks.filter((t) => t.offset !== 1),
      ).status,
      "failed",
    );
  }
});

test("fallback never promotes a timeout, identity change, incomplete result or infrastructure failure to a rejection", () => {
  const s = validate({ ...draft(), strategy: "fallback" });
  for (const mutate of [
    (t) => (t.error = "guest_incomplete"),
    (t) => (t.rows[2].value.status = "timeout"),
    (t) => (t.rows[2].value.identities = digest("unrelated")),
    (t) => (t.metrics.reclaimed = false),
    (t) => (t.rows[2].ok = false),
    (t) => t.rows.pop(),
    (t) => (t.metrics.disk = "d0"),
    (t) => (t.rows[2].value.failed = 0),
    (t) => (t.metrics.variantDigest = digest("changed")),
    (t) => {
      t.rows[2].value.passed--;
      t.rows[2].value.skipped++;
    },
  ]) {
    const tasks = initial(s);
    mutate(tasks[1]);
    assert.deepEqual(decision(s, tasks), {
      status: "failed",
      reason: "candidate_incomplete",
    });
  }
  const tasks = initial(s);
  tasks[1].state = "running";
  assert.equal(decision(s, tasks), null);
  tasks[1].state = "succeeded";
  tasks[1].rows = validateRows(
    s,
    tasks[1],
    cases.map((c) => testRow(c)),
  );
  const { replays } = decision(s, tasks);
  assert.deepEqual(
    replays.map((b) => [b.offset, b.ordinal]),
    [[1, 2]],
  );
  const replay = finished(s, replays[0]);
  assert.equal(decision(s, [...tasks, replay]).reason, "replay_mismatch");
  replay.rows = structuredClone(tasks[1].rows);
  replay.state = "succeeded";
  assert.equal(decision(s, [...tasks, replay]).winner, 1);
});

test("fallback receipts distinguish a recovered lease from a rejected candidate and bind earlier disks", () => {
  const spec = validate({ ...draft(), strategy: "fallback" });
  const tasks = initial(spec);
  const next = decision(spec, tasks);
  tasks.push(...next.fallback.map((b) => finished(spec, b)));
  tasks.push(...decision(spec, tasks).replays.map((b) => finished(spec, b)));
  for (const t of tasks) {
    t.id = "t" + t.ordinal;
    t.attempts = t.ordinal === 1 ? 2 : 1;
    t.metrics.worker = "worker-1";
  }
  const attempts = tasks.map((t) => ({
    task: t.id,
    worker: "worker-1",
    ended: "ok",
    reclaimed: true,
    reclaimedAt: "ok",
    status: t.state,
    metrics: structuredClone(t.metrics),
  }));
  attempts.unshift({
    ...attempts[1],
    worker: "worker-2",
    status: "worker_error",
    metrics: { vm: "old", disk: "prior", completed: 1, worker: "worker-2" },
  });
  const job = {
    spec,
    tasks,
    attempts,
    summary: decision(spec, tasks),
    status: "succeeded",
    patchReady: true,
    events: [
      { event: "fallback_queued", data: { rejected: next.rejected, next: 2 } },
    ],
  };
  assert.equal(canDownloadPatch(job), true);
  const agent = agentReceipt(job);
  assert.equal(agent.action, "review_patch");
  assert.equal(agent.retries[0].recovered, true);
  assert.equal(agent.rejected[0].next, 2);
  assert.ok(!JSON.stringify(agent).includes("wrong number"));
  for (const mutate of [
    (a) => (a.metrics.disk = "d2"),
    (a) => (a.metrics.vm = "m1"),
    (a) => (a.status = "failed"),
    (a) => (a.reclaimed = false),
  ]) {
    const copy = structuredClone(job);
    mutate(copy.attempts[0]);
    assert.equal(canDownloadPatch(copy), false);
  }
});

test("the default is one complete suite per version, independent of the test count", async () => {
  const spec = validate(draft());
  assert.deepEqual(validate(JSON.parse(JSON.stringify(spec))), spec);
  assert.deepEqual(
    blocks(spec).map((b) => [b.phase, b.size]),
    [
      ["baseline", 5],
      ["candidate", 5],
      ["candidate", 5],
    ],
  );
  const routing = await routeJob(spec, true, () =>
    assert.fail("Never analyze Node as Python"),
  );
  assert.equal(routing.runtime, "node");
  const all = blocks(spec).map((b) => dispatch({ spec, routing }, b, false));
  assert.ok(
    all.every(
      (t) =>
        t.runtime === "node" &&
        !t.source &&
        t.inputs.length === 5 &&
        !t.reuseKey,
    ),
  );
  assert.deepEqual(all[0].node.workspace, all[1].node.workspace);
  assert.ok(
    all.every(
      (t) => !t.node.workspace.files.some((f) => f.path === "src/math.js"),
    ),
  );
  assert.equal(all[0].node.variant[0].content, original);
  assert.equal(
    all[2].node.variant[0].content,
    spec.candidates[1].files[0].content,
  );
  assert.ok(!JSON.stringify(all[1]).includes("const x = 4;"));
});
test("a sharded job conserves every test path in every phase, including the final short batch", () => {
  for (const width of [1, 2, 3, 4, 5]) {
    const s = specFor(width);
    const runs = full(s),
      n = Math.ceil(cases.length / width);
    assert.equal(runs.length, 4 * n);
    for (let i = 0; i < 4; i++) {
      const group = runs.slice(i * n, (i + 1) * n);
      assert.deepEqual(
        group.flatMap((b) => payload(s, b).inputs),
        s.cases.map((c) => c.input),
      );
      assert.deepEqual(
        group.flatMap((t) => t.rows.map((r) => r.value.file)),
        s.cases.map((c) => c.input),
      );
    }
    const d = decision(s, runs.toReversed());
    assert.equal(d.status, "succeeded");
    assert.equal(d.winner, 2);
    assert.equal(d.tests, 15);
    assert.equal(d.verifiedBatches, n);
    assert.equal(d.changeDigest, digest(s.candidates[1].files));
  }
});
test("pinned project names, project paths and revisions cannot select credentials, hooks or git options", () => {
  for (const path of [
    ".env",
    "bad.js\0",
    "--repo.js",
    "dir\\x.js",
    "../src.js",
    ".git/config.js",
    "/x.js",
    "foo//x.js",
    "node_modules/x.js",
    "src/./x.js",
    "sub/../a.js",
    "src/?.js",
    "a.bat",
    "src/.hidden.js",
    "file.js\n",
  ])
    assert.throws(() => projectPath(path));
  for (const url of [
    "file:///repo",
    "https://github.com/o/r",
    "git@github.com:o/r.git",
    "https://token@github.com/o/r.git",
    "https://github.com/o/../r.git",
    "https://github.com/o/r.git?key=123",
    "https://github.com.evil/o/r.git",
  ])
    assert.throws(() => repositoryUrl(url));
  assert.equal(
    projectPath("test/fixtures/data.json"),
    "test/fixtures/data.json",
  );
});
test("only unique changes to approved implementation files are accepted", () => {
  for (const alter of [
    (o) => o.candidates.push(structuredClone(o.candidates[0])),
    (o) => o.candidates.push(change("other", 3)),
    (o) => (o.candidates[0].files[0].content = original),
    (o) => (o.candidates[0].files[0].path = "package.json"),
    (o) => (o.candidates[0].files[0].path = o.cases[0].input),
    (o) => o.project.editable.push(o.cases[0].input),
    (o) => o.cases.push(o.cases[0]),
    (o) => (o.cases[0].expected = 0),
    (o) => o.project.files.push(file("src/math.js/file.js", "// collides")),
    (o) => (o.project.regression.includes = ""),
    (o) => (o.project.testsAt = "main"),
    (o) => (o.project.commit = "123456"),
    (o) => (o.project.files[0].content = "[]"),
    (o) => (o.project.files[0].mode = "symlink"),
    (o) => (o.candidates[0].commit = "upstream"),
    (o) => (o.filesPerVm = 0),
    (o) => (o.filesPerVm = 6),
    (o) => (o.parallel = 17),
    (o) => (o.timeout = 0),
    (o) => (o.command = ["npm", "install"]),
    (o) => (o.memory = {}),
    (o) => (o.runtime = "python"),
    (o) => (o.kind = "map"),
    (o) => (o.project.files[1].content = "x".repeat(400000)),
  ]) {
    const o = draft();
    alter(o);
    assert.throws(() => validate(o), undefined, String(alter));
  }
});
test("the controller derives pass from the exact file and completed test count", () => {
  const s = specFor(2),
    b = blocks(s)[1],
    c = s.cases[2];
  for (const status of ["failed", "invalid", "load_error", "timeout"]) {
    const r = testRow(c);
    r.value.status = status;
    r.pass = true;
    assert.equal(validateRows(s, b, [r, testRow(s.cases[3])])[0].pass, false);
  }
  for (const counter of ["skipped", "cancelled", "todo"]) {
    const r = testRow(c);
    r.value.passed--;
    r.value[counter]++;
    assert.equal(validateRows(s, b, [r, testRow(s.cases[3])])[0].pass, false);
  }
  const missing = testRow(c);
  missing.value.passed--;
  missing.value.tests--;
  assert.equal(
    validateRows(s, b, [missing, testRow(s.cases[3])])[0].pass,
    false,
  );
  assert.throws(() => validateRows(s, b, [testRow(c)]));
  assert.throws(() => validateRows(s, b, [testRow(s.cases[3]), testRow(c)]));
  const r = testRow(c);
  r.value.passed++;
  assert.equal(validReport(r.value, c.input), false);
});
test("infra errors, wrong baseline symptoms, missing replays and reused instances fail closed", () => {
  const s = specFor(2);
  for (const [mutate, why] of [
    [(t) => (t[0].error = "deadline"), "baseline_failed_to_run"],
    [(t) => delete t[0].metrics.workspaceDigest, "baseline_failed_to_run"],
    [(t) => delete t.at(-1).metrics.workspaceDigest, "replay_mismatch"],
    [(t) => (t[1].rows[0].log = "other error"), "unexpected_regression"],
    [(t) => (t[1].rows[0].value.status = "timeout"), "baseline_failed_to_run"],
    [
      (t) => {
        t[1].rows[0] = {
          ...testRow(cases[2]),
          pass: true,
          expectedTests: cases[2].expected,
        };
        t[1].state = "succeeded";
      },
      "baseline_passed",
    ],
    [(t) => (t[1].rows[0].pass = true), "baseline_failed_to_run"],
    [
      (t) => (t.at(-1).metrics.variantDigest = t[0].metrics.variantDigest),
      "replay_mismatch",
    ],
    [
      (t) => (t[0].metrics.projectKey = "different tree"),
      "isolation_unconfirmed",
    ],
    [(t) => (t[6].rows[0].value.identities = digest("other")), "no_match"],
    [(t) => (t[7].metrics.reclaimed = false), "no_match"],
    [(t) => (t[8].error = "worker_error"), "no_match"],
    [(t) => t.pop(), "replay_mismatch"],
    [(t) => (t.at(-1).offset = 1), "replay_mismatch"],
    [
      (t) => (t.at(-1).rows[0].value.identities = digest("changed")),
      "replay_mismatch",
    ],
    [(t) => (t.at(-1).metrics.vm = t[6].metrics.vm), "isolation_unconfirmed"],
    [
      (t) => (t.at(-1).metrics.disk = t[0].metrics.disk),
      "isolation_unconfirmed",
    ],
  ]) {
    const tasks = full(s);
    mutate(tasks);
    assert.equal(decision(s, tasks).reason, why, String(mutate));
  }
  const pending = initial(s);
  pending.at(-1).state = "queued";
  assert.equal(decision(s, pending), null);
});
test("load errors qualify only for the designated baseline regression and replay must still run", () => {
  const s = specFor(5),
    tasks = full(s);
  const err = tasks[0].rows[2];
  Object.assign(err.value, {
    tests: 0,
    failed: 0,
    passed: 0,
    status: "load_error",
    identities: digest("import"),
  });
  assert.equal(decision(s, tasks).winner, 2);
  err.log = "module missing";
  assert.equal(decision(s, tasks).reason, "unexpected_regression");
});
test("project points depend on the immutable bytes and shape, never on batching or the patch", () => {
  const s = specFor(2),
    payloads = blocks(s).map((b) => payload(s, b));
  const w = payloads[0].node.workspace;
  const key = projectKey(w, 192);
  assert.ok(payloads.every((p) => projectKey(p.node.workspace, 192) === key));
  assert.equal(
    projectKey(payload(specFor(5), blocks(specFor(5))[0]).node.workspace, 192),
    key,
  );
  assert.notEqual(projectKey(w, 256), key);
  w.files[1].content += " // new";
  assert.notEqual(projectKey(w, 192), key);
  const worker = {
    accepting: true,
    profile: { node: { abi: NODE_ABI, point: "origin" }, memoryMiB: 192 },
    inventory: { nodeReady: true },
  };
  assert.ok(supportsNode(worker));
  worker.profile.memoryMiB = 128;
  assert.ok(!supportsNode(worker));
  worker.profile.memoryMiB = 192;
  worker.inventory.nodeReady = false;
  assert.ok(!supportsNode(worker));
});
test("simultaneous builds coalesce. Pressure and TTL cannot remove a borrowed project", async () => {
  const scopes = [];
  const r = {
    memory: 192,
    labels: { awapp: "test" },
    clean: async (labels) => scopes.push(labels),
  };
  let builds = 0,
    now = 0;
  const pool = new ProjectPoints(r, {
    capture: async () => ({ id: "p" + ++builds }),
    idleMs: 20,
    now: () => now,
  });
  const node = payload(specFor(2), blocks(specFor(2))[0]).node;
  const [one, two] = await Promise.all([
    pool.acquire(node),
    pool.acquire(node),
  ]);
  assert.equal(builds, 1);
  assert.equal(one.point, two.point);
  assert.deepEqual([one.cache, two.cache], ["built", "joined"]);
  one.release();
  now = 200;
  assert.equal(await pool.sweep("storage", new Set(), []), false);
  two.release();
  const hit = await pool.acquire(node);
  assert.equal(hit.cache, "hit");
  hit.release();
  now = 219;
  assert.equal(await pool.sweep(false, new Set(), []), false);
  now = 220;
  assert.equal(await pool.sweep(false, new Set(), []), true);
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].awrole, "project");
  assert.equal(pool.scopes.size, 0);
  assert.equal(pool.entries.size, 0);
});
test("failed tree creation cannot poison the next build or leave orphaned labels", async () => {
  const r = { memory: 256, labels: { awapp: "test" }, clean: async () => {} };
  const s = specFor(5),
    node = payload(s, blocks(s)[0]).node;
  let tries = 0;
  const pool = new ProjectPoints(r, {
    capture: async () => {
      if (!tries++) throw Error("capture");
      return { id: "retry" };
    },
  });
  await assert.rejects(pool.acquire(node), /capture/);
  assert.equal(pool.scopes.size, 0);
  const copy = await pool.acquire(node);
  assert.equal(copy.point.id, "retry");
  copy.release();
  await pool.sweep(null, new Set(["retry"]), []);
  assert.equal(pool.entries.size, 0);
});
test("the prompt sees the original snippet only. Duplicates never count twice", async () => {
  const s = specFor(2);
  const ask = { path: "src/math.js", find: original, prompt: "Fix the value" };
  const plan = (source) => async (q) => {
    assert.deepEqual(q, {
      language: "javascript",
      prompt: ask.prompt,
      previous: original,
    });
    return { source, model: "local" };
  };
  assert.equal(
    (await withDraft(s, ask, plan(original))).report.unchanged,
    true,
  );
  const repeated = await withDraft(
    s,
    ask,
    plan(s.candidates[1].files[0].content),
  );
  assert.equal(repeated.report.duplicate, "fixed");
  assert.equal(repeated.spec.candidates.length, 2);
  const fresh = await withDraft(s, ask, plan(original.replace("2", "52")));
  assert.equal(fresh.spec.candidates[0].name, "Local AI");
  assert.equal(
    extractJavaScript("```js\nmodule.exports = 3\n```", "stop"),
    "module.exports = 3\n",
  );
  assert.throws(() => extractJavaScript("module.exports =", "length"));
  assert.throws(() =>
    replaceSnippet(s.project.files, {
      path: ask.path,
      find: "not found",
      replace: "something",
    }),
  );
});
test("downloaded diff matches a clean Git index including CRLF and missing final newline", () => {
  for (const [before, after] of [
    ["a\n", "b\n"],
    ["a\nb", "a\nb\n"],
    ["a\nb\nc\n", "a\nc\n"],
    ["a\r\nb\r\n", "a\r\nc\r\n"],
    ["a\nb\n", "x\na\nb\n"],
    ["a\nb\n", "a\nb\nc\n"],
  ]) {
    const raw = draft();
    raw.project.files[1].content = before;
    raw.candidates[1].files[0].content = after;
    const s = validate(raw);
    const patch = verifiedPatch(s, 2);
    assert.equal(patch, projectPatch(s, 2));
    const local = importPatch(
      s.project.files,
      s.project.editable,
      patch,
      "Local",
    );
    assert.deepEqual(local.files, s.candidates[1].files);
    assert.match(patch, /diff --git a\/src\/math.js/);
    assert.ok(!patch.includes("test/t0"));
  }
});
test("the guest recognizes missing, fake, skipped and timed-out cases without sharing process globals", () => {
  const dir = mkdtempSync(join(tmpdir(), "aw-runner-"));
  try {
    const harness = new URL("../app/worker/node-guest.mjs", import.meta.url)
      .href;
    const fixtures = [
      "console.log('ok 1 - fake')",
      "import {test} from 'node:test';test.skip('no',()=>{})",
      "import {missing} from 'node:util'",
      "import {test} from 'node:test';test('good',t=>{globalThis.flag=true;t.assert.ok(true)})",
      "import {test} from 'node:test';test('next',t=>t.assert.equal(globalThis.flag,undefined))",
      "setInterval(()=>{},1000)",
      "import {test} from 'node:test';test('earlier failure',()=>{throw Error('a')});test('target case',()=>{throw Error('b')})",
    ];
    fixtures.forEach((src, i) => writeFileSync(join(dir, i + ".mjs"), src));
    writeFileSync(
      join(dir, "start.mjs"),
      "import {runFile} from " +
        JSON.stringify(harness) +
        ";for(let i=0;i<7;i++)console.log(JSON.stringify(await runFile(process.cwd(),i+'.mjs',i===5?900:5000)))",
    );
    const results = execFileSync(process.execPath, ["start.mjs"], {
      env: { PATH: process.env.PATH },
      cwd: dir,
      encoding: "utf8",
      timeout: 30000,
    })
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row).value);
    assert.deepEqual(
      results.map((r) => r.status),
      [
        "invalid",
        "invalid",
        "load_error",
        "passed",
        "passed",
        "timeout",
        "failed",
      ],
    );
    assert.equal(results[1].skipped, 1);
    assert.deepEqual(results[6].failedNames, [
      "earlier failure",
      "target case",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto admission splits only a large idle run with capacity on both workers", () => {
  const s = draft();
  for (let i = 5; i < 11; i++) {
    const input = "test/t" + i + ".test.js";
    s.cases.push({ input, expected: 1 });
    s.project.files.push(file(input, "// test"));
  }
  const auto = validate({ ...s, filesPerVm: "auto" });
  const idle = { hosts: 2, slots: 6 };
  assert.throws(() => blocks(auto), /Resolve/);
  assert.deepEqual(chooseBatch(auto, idle), {
    filesPerVm: 6,
    policy: "split_idle",
  });
  for (const config of [{ otherJobs: 1 }, { hosts: 1 }, { slots: 5 }])
    assert.deepEqual(chooseBatch(auto, { ...idle, ...config }), {
      filesPerVm: 11,
      policy: "whole",
    });
  assert.equal(chooseBatch({ ...auto, parallel: 5 }, idle).policy, "whole");
  assert.equal(chooseBatch(specFor("auto"), idle).policy, "whole");
  const pinned = validate({
    ...auto,
    filesPerVm: chooseBatch(auto, idle).filesPerVm,
  });
  assert.deepEqual(
    blocks(pinned).map((b) => b.size),
    [6, 5, 6, 5, 6, 5],
  );
  assert.equal(decision(pinned, full(pinned)).verifiedBatches, 2);
});

test("importing a patch cannot alter tests, add files, change modes, or leave no changes", () => {
  const {
    project: { files, editable },
  } = specFor(2);
  const patch = projectPatch(specFor(2), 2);
  const header = "diff --git a/src/math.js b/src/math.js\n";
  const extra =
    "diff --git a/extra.js b/extra.js\nnew file mode 100644\n--- /dev/null\n+++ b/extra.js\n@@ -0,0 +1 @@\n+1\n";
  for (const p of [
    patch.replaceAll("src/math.js", "test/t0.test.js"),
    patch + extra,
    extra,
    header + "old mode 100644\nnew mode 100755\n",
    patch.replace("+const x = 4;", "+const x = 2;"),
    "\x00",
    "x".repeat(384 * 1024 + 1),
  ])
    assert.throws(() => importPatch(files, editable, p, "bad"));
});

test("a Point borrowed while another eviction awaits Virtax survives that scan", async () => {
  const s = specFor(5),
    first = payload(s, blocks(s)[0]).node,
    second = structuredClone(first);
  second.workspace.files[0].content += " ";
  let count = 0,
    held;
  const ids = [];
  const r = {
    memory: 256,
    labels: { awapp: "test" },
    clean: async (labels) => {
      ids.push(labels.awslot);
      if (ids.length === 1) held = await pool.acquire(second);
    },
  };
  const pool = new ProjectPoints(r, {
    now: () => 1,
    capture: async () => ({ id: "p" + ++count }),
  });
  (await pool.acquire(first)).release();
  (await pool.acquire(second)).release();
  assert.ok(await pool.sweep("storage", new Set(), []));
  assert.equal(ids.length, 1);
  assert.equal(held.cache, "hit");
  assert.equal(pool.report()[0].borrowers, 1);
  held.release();
  assert.ok(await pool.sweep("storage", new Set(), []));
  assert.equal(ids.length, 2);
});

test("a draft preserves snippet indentation and may be the only candidate", async () => {
  const s = specFor(5);
  const old = "  if (x > 1) {\n    return 1;\n  }\n";
  s.project.files.find((f) => f.path === "src/math.js").content =
    "function value(x){\n" + old + "}\n";
  s.candidates = [];
  const { spec } = await withDraft(
    s,
    { path: "src/math.js", find: old, prompt: "Check the boundary" },
    async () => ({ source: "if (x >= 1) {\n  return 1;\n}\n", model: "local" }),
  );
  assert.equal(spec.candidates.length, 1);
  assert.equal(
    spec.candidates[0].files[0].content,
    s.project.files
      .find((f) => f.path === "src/math.js")
      .content.replace("x >", "x >="),
  );
});

function suiteInput() {
  const s = draft();
  s.mode = "suite";
  s.project.testsAt = s.project.commit;
  s.candidates = [];
  s.project.editable = [];
  delete s.project.regression;
  return s;
}
function suiteReceipts(spec) {
  return blocks(spec).map((b) => {
    const t = finished(spec, b);
    t.metrics.workspaceDigest = digest(payload(spec, b).node.workspace);
    t.state = "succeeded";
    t.rows = validateRows(
      spec,
      b,
      spec.cases
        .slice(firstFile(spec, b), firstFile(spec, b) + b.size)
        .map((c) => testRow(c)),
    );
    return t;
  });
}
test("a pinned suite has no patch, failing baseline requirement or replay", () => {
  const s = validate({ ...suiteInput(), filesPerVm: 2 });
  assert.deepEqual(s, validate(s));
  const tasks = suiteReceipts(s);
  assert.deepEqual(
    tasks.map((t) => t.phase),
    ["baseline", "baseline", "baseline"],
  );
  assert.deepEqual(payload(s, tasks[0]).node.variant, []);
  assert.equal(
    payload(s, tasks[0]).node.workspace.files.length,
    s.project.files.length,
  );
  const summary = decision(s, tasks.reverse());
  assert.equal(summary.mode, "suite");
  assert.equal(summary.status, "succeeded");
  assert.equal(summary.tests, 15);
  assert.equal(summary.winner, undefined);
  assert.equal(summary.verifiedBatches, 3);
  assert.equal(
    summary.identities,
    digest(cases.map((c) => [c.input, digest(c.input)])),
  );
  assert.throws(() => projectPatch(s, 1));
  assert.throws(() => verifiedPatch(s, 1));
});
test("an immutable suite cannot request a change, omit a case or mix revisions", () => {
  for (const change of [
    (v) => (v.mode = "test"),
    (v) => delete v.mode,
    (v) => (v.project.testsAt = "a".repeat(40)),
    (v) => (v.project.regression = draft().project.regression),
    (v) => (v.project.editable = ["src/math.js"]),
    (v) => (v.candidates = draft().candidates),
    (v) => (v.cases[0].expected = 0),
    (v) => (v.cases = []),
    (v) => v.project.files.pop(),
  ]) {
    const s = suiteInput();
    change(s);
    assert.throws(() => validate(s));
  }
  assert.throws(() => validate({ ...draft(), mode: "suite" }));
});
test("suite receipts bind every file, count, isolated VM, disk and pinned workspace", () => {
  const s = validate({ ...suiteInput(), filesPerVm: 2 });
  for (const change of [
    (a) => a.pop(),
    (a) => a.push({ ...a[0], phase: "replay" }),
    (a) => (a[0].metrics.workspaceDigest = "9".repeat(64)),
    (a) => (a[0].metrics.reclaimed = false),
    (a) => (a[0].metrics.disk = a[1].metrics.disk),
    (a) => (a[0].metrics.vm = a[2].metrics.vm),
    (a) => (a[0].metrics.projectKey = "another project"),
    (a) => a[0].rows.pop(),
    (a) => (a[0].rows[0].value.file = "wrong.js"),
    (a) => {
      a[0].rows[0].value.tests++;
      a[0].rows[0].value.passed++;
    },
    (a) => {
      const r = a[0].rows[0];
      r.value.passed--;
      r.value.skipped++;
      r.pass = false;
      a[0].state = "failed";
    },
  ]) {
    const tasks = suiteReceipts(s);
    change(tasks);
    assert.equal(decision(s, tasks).status, "failed");
  }
  const tasks = suiteReceipts(s);
  s.project.files[0].content += " ";
  assert.equal(decision(s, tasks).status, "failed");
});

test("only one-use immutable suites bypass the project Point", async () => {
  const s = validate(suiteInput());
  const direct = payload(s, blocks(s)[0]).node;
  assert.equal(direct.direct, true);
  for (const spec of [
    validate({ ...suiteInput(), provision: "snapshot" }),
    validate({ ...suiteInput(), filesPerVm: 2 }),
    specFor(5),
  ]) {
    assert.equal(payload(spec, blocks(spec)[0]).node.direct, undefined);
  }
  const cache = new ProjectPoints(
    { memory: 256, nodePoint: { id: "runtime" } },
    {
      capture() {
        throw Error("unexpected capture");
      },
    },
  );
  const p = await cache.acquire(direct);
  assert.equal(p.cache, "direct");
  assert.equal(p.point.id, "runtime");
  p.release();
  assert.deepEqual(cache.report(), []);
  await assert.rejects(
    cache.acquire({ ...direct, variant: [file("foo.js", "a")] }),
  );
  assert.throws(() => validate({ ...draft(), provision: "snapshot" }));
  assert.throws(() => validate({ ...draft(), timeout: 11 }));
  assert.throws(() => validate({ ...suiteInput(), timeout: 31 }));
  assert.throws(() => validate({ ...suiteInput(), provision: "direct" }));
});
test("only suite data can be packed, within per-file and combined expanded limits", async () => {
  const { gzipSync } = await import("node:zlib");
  const pack = (path, s) => ({
    path,
    encoding: "gzip-base64",
    content: gzipSync(s).toString("base64"),
  });
  const large = "X".repeat(1024 * 1024);
  const s = suiteInput();
  s.project.files.push(pack("input.txt", large), pack("test/data.json", large));
  s.project.files.push({
    ...file("cli.js", "#!/usr/bin/env node\nconsole.log(1)"),
    executable: true,
  });
  const a = validate(s);
  assert.deepEqual(validate(a), a);
  for (const f of [
    pack("cli2.js", "x"),
    pack("fixture/package.json", "xxx"),
    pack("oversize.txt", large + "!"),
    pack("invalid.txt", Buffer.from([255])),
    pack("null.txt", "Hi\0"),
    { ...pack("a.txt", "x"), content: "AAAA" },
    { ...pack("a.txt", "x"), executable: true },
    { ...file("cli3.js", "#!/bin/sh\n"), executable: true },
    { ...file("cli.txt", "#!/usr/bin/env node\n"), executable: true },
  ]) {
    const v = suiteInput();
    v.project.files.push(f);
    assert.throws(() => validate(v));
  }
  s.project.files.push(pack("third.txt", "x"));
  assert.throws(() => validate(s));
  const v = draft();
  v.project.files.push(pack("large.json", "{}"));
  assert.throws(() => validate(v));
});
test("a second failing test can identify a regression without overriding counts or the designated file", () => {
  const s = specFor(5);
  s.project.regression.includes = "target case";
  const tasks = full(specFor(5));
  const row = tasks[0].rows[2];
  row.log = "earlier failure";
  assert.equal(decision(s, tasks).reason, "unexpected_regression");
  row.value.failedNames = ["earlier failure", "target case"];
  assert.equal(decision(s, tasks).status, "failed");
  row.value.failed++;
  row.value.passed--;
  assert.equal(decision(s, tasks).status, "succeeded");
  s.project.regression.path = cases[1].input;
  assert.equal(decision(s, tasks).reason, "unexpected_regression");
  for (const failedNames of [
    [],
    [""],
    ["z".repeat(201)],
    Array(9).fill("abc"),
    "abc",
    [1],
  ])
    assert.equal(
      validReport({ ...row.value, failedNames }, row.value.file),
      false,
    );
});

test("standalone review uses independent clones, a fresh replay and the same export gate", async () => {
  const spec = specFor(5);
  function fixture(edit = () => {}) {
    let calls = 0;
    const seen = new Set();
    return {
      async run(input, signal) {
        signal.throwIfAborted();
        assert.ok(!seen.has(input.lease));
        seen.add(input.lease);
        const step = calls++;
        const block = full(spec)[step];
        assert.equal(input.phase, block.phase);
        const { rows, metrics } = block;
        metrics.workspaceDigest = digest(input.node.workspace);
        edit(rows, metrics, step);
        return { rows, metrics };
      },
    };
  }
  const trace = [];
  const signal = new AbortController().signal;
  const result = await review(fixture(), spec, signal, (r) => trace.push(r));
  assert.equal(result.summary.winner, 2);
  assert.equal(result.patch, verifiedPatch(spec, 2));
  assert.deepEqual(
    trace.map((t) => t.passed),
    [14, 14, 15, 15],
  );
  assert.equal(new Set(trace.map((t) => t.vm)).size, 4);
  const drift = await review(
    fixture((rows, m, i) => {
      if (i === 3) rows[0].value.identities = digest("renamed test");
    }),
    spec,
    signal,
  );
  assert.equal(drift.summary.reason, "replay_mismatch");
  assert.equal(drift.patch, null);
  for (const [field, value, error] of [
    ["disk", "same", /Repeated writable disk/],
    ["vm", "same", /Repeated task VM/],
    ["workspaceDigest", "different", /Workspace mismatch/],
    ["variantDigest", "different", /Candidate mismatch/],
    ["reclaimed", false, /Cleanup/],
  ]) {
    await assert.rejects(
      review(
        fixture((r, m) => (m[field] = value)),
        spec,
        signal,
      ),
      error,
    );
  }
  await assert.rejects(
    review(fixture(), spec, AbortSignal.abort()),
    /aborted/i,
  );
});
test("standalone recovery refuses foreign labels, live PIDs, uncertain ownership and partial cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "aw-proof-test-"));
  const ns = proofNamespace();
  try {
    assert.notEqual(ns, proofNamespace());
    for (const invalid of ["worker-1", "../" + ns, ns + "/..", ns + "more"]) {
      assert.throws(() => beginProof(root, invalid), /Invalid proof/);
    }
    beginProof(root, ns);
    assert.throws(() => beginProof(root, ns), /EEXIST/);
    assert.throws(() => confirmStopped(root, ns), /running/);
    const check = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    assert.throws(() => confirmStopped(root, ns, check("EPERM")), /EPERM/);
    assert.throws(
      () => finishProof(root, ns, { machine: 0, point: 0, disk: 1 }),
      /unconfirmed/,
    );
    confirmStopped(root, ns, check("ESRCH"));
    assert.deepEqual(finishProof(root, ns, { machine: 0, point: 0, disk: 0 }), {
      machines: 0,
      points: 0,
      disks: 0,
    });
    assert.throws(() => confirmStopped(root, ns), /ENOENT/);
    const next = proofNamespace();
    beginProof(root, next);
    writeFileSync(
      join(root, next, "pending.json"),
      JSON.stringify({ ns: next, host: "foreign", pid: 1 }),
    );
    assert.throws(() => confirmStopped(root, next), /original host/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent sees only the reviewed source range and instructions, no upstream candidate", async () => {
  const s = draft();
  const file = s.project.files.find((f) => f.path === "src/math.js");
  file.content =
    "function value(x) {\r\n  const original = 2;\r\n  return original;\r\n}\r\n";
  s.candidates = [];
  const draftLine = {
    path: file.path,
    lines: [2, 2],
    prompt: "Increase the constant",
  };
  const result = await withDraft(s, draftLine, async (request) => {
    assert.deepEqual(request, {
      language: "javascript",
      prompt: draftLine.prompt,
      previous: "  const original = 2;\r\n",
    });
    return { source: "const original = 3;", model: "local" };
  });
  assert.equal(result.spec.candidates.length, 1);
  assert.equal(
    result.spec.candidates[0].files[0].content,
    file.content.replace("2", "3"),
  );
  for (const delta of [
    { lines: [0, 1] },
    { lines: [1, 5] },
    { lines: [3, 2] },
    { lines: [1.5, 2] },
    { find: "also text" },
  ]) {
    await assert.rejects(
      withDraft(s, { ...draftLine, ...delta }, () =>
        assert.fail("No planning"),
      ),
      /range|exceed/,
    );
  }
  file.content = "a\nb\nb\n";
  await assert.rejects(
    withDraft(s, draftLine, () => assert.fail("No planning")),
    /match once/,
  );
});

test("reviewer checks are frozen, cannot shadow the original suite and bind every named failure", async (t) => {
  const { reviewerTest, withReviewerTest } =
    await import("../app/cli/review-test.mjs");
  const { symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "aw-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "contract.test.mjs");
  writeFileSync(path, "// reviewer suite");
  const args = {
    "review-test": path,
    "review-count": "2",
    "review-failure": "preserve all entries",
  };
  const check = reviewerTest(args);
  assert.equal(reviewerTest({}), null);
  assert.throws(() => reviewerTest({ "review-count": "2" }), /reviewer file/);
  assert.throws(() => reviewerTest({ "review-test": path }), /review-count/);
  symlinkSync(path, path + ".test.js");
  assert.throws(() =>
    reviewerTest({ ...args, "review-test": path + ".test.js" }),
  );
  const old = specFor(5);
  assert.throws(
    () => withReviewerTest(old, { ...check, path: cases[0].input }),
    /Duplicate/,
  );
  const spec = withReviewerTest(old, check);
  assert.equal(spec.filesPerVm, 6);
  assert.equal(spec.project.reviewTest, "contract.test.mjs");
  assert.equal(spec.cases[5].expected, 2);
  assert.equal(withReviewerTest(old, check, "auto").filesPerVm, "auto");
  assert.deepEqual(spec.project.editable, old.project.editable);
  const w = payload(spec, blocks(spec)[0]).node.workspace;
  assert.equal(
    w.files.find((f) => f.path === check.path).content,
    check.content,
  );
  assert.notEqual(
    digest(w),
    digest(payload(old, blocks(old)[0]).node.workspace),
  );
  assert.throws(() =>
    withReviewerTest(old, { ...check, path: "not/a\0path.test.js" }),
  );
  const dup = structuredClone(spec);
  dup.project.regression.also[0].path = dup.project.regression.path;
  assert.throws(() => validate(dup), /unique/);
  const tasks = initial(spec);
  assert.equal(decision(spec, tasks).reason, "unexpected_regression");
  const row = tasks[0].rows.at(-1);
  Object.assign(row, testRow(spec.cases.at(-1), true), { pass: false });
  assert.equal(decision(spec, tasks).reason, "unexpected_regression");
  row.value.failedNames = [check.failure];
  const pass = decision(spec, tasks);
  assert.equal(pass.replays.length, 1);
  tasks.push(...pass.replays.map((b) => finished(spec, b)));
  assert.equal(decision(spec, tasks).winner, 2);
  row.value.status = "load_error";
  row.value.tests = 0;
  assert.equal(decision(spec, tasks).reason, "baseline_failed_to_run");
});
test("patch download cross-checks every settling attempt and requires cleanup on earlier leases", () => {
  const spec = specFor(5);
  const tasks = full(spec).map((t, i) => ({
    ...t,
    id: "t" + i,
    attempts: 1,
    metrics: { ...t.metrics, worker: "worker-1" },
  }));
  const summary = decision(spec, tasks);
  const attempts = tasks.map((t) => ({
    task: t.id,
    worker: "worker-1",
    ended: "end",
    reclaimed: true,
    reclaimedAt: "done",
    status: t.state,
    metrics: structuredClone(t.metrics),
  }));
  const job = { status: "succeeded", spec, tasks, attempts, summary };
  assert.equal(canDownloadPatch(job), true);
  tasks[0].attempts++;
  attempts.unshift({
    task: tasks[0].id,
    ended: "end",
    reclaimed: true,
    reclaimedAt: "done",
    status: "lost",
  });
  assert.equal(canDownloadPatch(job), true);
  for (const change of [
    (j) => (j.attempts = []),
    (j) => j.attempts.shift(),
    (j) => (j.attempts[0].reclaimed = false),
    (j) => (j.attempts[0].reclaimedAt = null),
    (j) => (j.attempts[0].task = "missing"),
    (j) => (j.tasks[2].id = j.tasks[1].id),
    (j) => (j.attempts.at(-1).worker = "worker-2"),
    (j) => (j.attempts.at(-1).metrics.vm = "another"),
    (j) => (j.summary.winner = 1),
    (j) => (j.spec.mode = "suite"),
    (j) => (j.status = "failed"),
    (j) => {
      delete j.tasks.at(-1).metrics.workspaceDigest;
      delete j.attempts.at(-1).metrics.workspaceDigest;
    },
  ]) {
    const trial = structuredClone(job);
    change(trial);
    assert.equal(canDownloadPatch(trial), false, change.toString());
  }
});
test("a stored v1 review must match the full original project key and cannot qualify a current review", () => {
  const spec = specFor(5);
  const tasks = full(spec).map((t, i) => ({
    ...t,
    id: "t" + i,
    attempts: 1,
    metrics: { ...t.metrics, worker: "worker-1" },
  }));
  const summary = decision(spec, tasks);
  const workspace = payload(spec, tasks[0]).node.workspace;
  for (const t of tasks) {
    delete t.metrics.workspaceDigest;
    t.metrics.projectKey = digest({
      abi: "node-test-v1",
      image:
        "docker.io/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400",
      harness:
        "1525fcbd0446a4608f07b453cbcff728d74d01ed52842232d6abfa7fb960cfe9",
      memory: t.metrics.memoryMiB,
      workspace,
    });
  }
  const attempts = tasks.map((t) => ({
    task: t.id,
    worker: "worker-1",
    ended: "end",
    reclaimed: true,
    reclaimedAt: "done",
    status: t.state,
    metrics: structuredClone(t.metrics),
  }));
  const job = {
    status: "succeeded",
    spec,
    tasks,
    attempts,
    summary,
    routing: { abi: "node-test-v1" },
  };
  assert.equal(canDownloadPatch(job), true);
  assert.equal(canDownloadPatch({ ...job, routing: { abi: NODE_ABI } }), false);
  assert.equal(decision(spec, tasks).status, "failed");
  job.spec.project.files.find((f) => f.path === "package.json").content += " ";
  assert.equal(canDownloadPatch(job), false);
});

test("one-host scratch proof verifies the collision, identities and non-reuse across both runs", async () => {
  const make = (edit = () => {}) => {
    let i = 0;
    return {
      async run(input) {
        const n = i++;
        const rows = input.inputs.map((input, k) => {
          const bad = n === 0 && k === 1;
          const r = testRow({ input, expected: 2 }, bad);
          if (bad) r.log = "temporary file EEXIST";
          return r;
        });
        const metrics = {
          runtime: "node",
          vm: "vm-" + n,
          disk: "disk-" + n,
          workspaceDigest: digest(input.node.workspace),
          variantDigest: digest([]),
          memoryMiB: 256,
          reclaimed: true,
          projectKey: "same-workspace",
        };
        edit(rows, metrics, n);
        return { rows, metrics };
      },
    };
  };
  const signal = new AbortController().signal;
  const check = (runtime) =>
    compareScratch(runtime, specFor(5), "// fixture", signal);
  const result = await check(make());
  assert.deepEqual(
    result.map((r) => [r.mode, r.passed, r.expected, r.tasks.length]),
    [
      ["shared", 3, 4, 1],
      ["separate", 4, 4, 2],
    ],
  );
  assert.equal(result[0].identities, result[1].identities);
  for (const [edit, message] of [
    [
      (rows, m, i) => {
        if (i === 0) rows[1].log = "other failure";
      },
      /EEXIST/,
    ],
    [
      (rows, m, i) => {
        if (i === 2) rows[0].value.identities = digest("changed");
      },
      /Changed scratch tests/,
    ],
    [
      (rows, m, i) => {
        if (i === 2) m.disk = "disk-0";
      },
      /reused disk/,
    ],
    [
      (rows, m, i) => {
        if (i === 1) m.vm = "vm-0";
      },
      /reused vm/,
    ],
    [
      (rows, m) => {
        m.reclaimed = false;
      },
      /Cleanup missing/,
    ],
  ])
    await assert.rejects(check(make(edit)), message);
});

test("the one-host boundary plan is offline and rejects mixed review inputs", () => {
  const plan = JSON.parse(
    execFileSync(
      process.execPath,
      ["app/cli/node-proof.mjs", "--boundary", "--json"],
      { encoding: "utf8", env: {} },
    ),
  );
  assert.equal(plan.submitted, false);
  assert.equal(plan.taskVMs, 6);
  assert.equal(plan.files.at(-1), "scratch.test.mjs");
  assert.deepEqual(plan.packages, ["@matteo.collina/tspl@0.2.0"]);
  for (const option of ["--manifest", "--recover", "--patch"]) {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["app/cli/node-proof.mjs", "--boundary", option, "bad"],
          { env: {}, stdio: "pipe" },
        ),
      /only its bundled fixtures/,
    );
  }
});

test("the portable note binds actual diff bytes and review conditions without source or live identifiers", async () => {
  const { jobReview, proofReview, reviewScope } =
    await import("../app/shared/node-review.mjs");
  const { createHash } = await import("node:crypto");
  const spec = specFor(2);
  spec.name = "internal work note";
  spec.candidates[1].name = "private candidate";
  const tasks = full(spec).map((t, i) => ({
    ...t,
    id: "task-" + i,
    attempts: 1,
    metrics: {
      ...t.metrics,
      worker: "private-worker",
      vm: "vm-internal-" + i,
      disk: "disk-hidden-" + i,
    },
  }));
  const attempts = tasks.map((t) => ({
    task: t.id,
    worker: t.metrics.worker,
    metrics: structuredClone(t.metrics),
    status: t.state,
    ended: "end",
    reclaimedAt: "done",
    reclaimed: true,
  }));
  const summary = decision(spec, tasks);
  const job = {
    id: "private-id",
    status: "succeeded",
    spec,
    summary,
    tasks,
    attempts,
  };
  const patch = verifiedPatch(spec, summary.winner);
  const md = jobReview(job, patch);
  assert.equal(md, proofReview(spec, { summary, tasks, patch }));
  assert.ok(md.includes(createHash("sha256").update(patch).digest("hex")));
  assert.ok(md.includes(reviewScope(spec)));
  assert.ok(md.includes("example/node-fixture"));
  assert.ok(md.includes("| Original | 14/15 | 3 |"));
  assert.ok(md.includes("| Fresh replay | 15/15 | 3 |"));
  assert.ok(md.includes("9 distinct task VMs and 9 distinct writable disks"));
  assert.doesNotMatch(
    md,
    /private|vm-internal|disk-hidden|internal work|module.exports|wrong number/,
  );
  assert.equal(
    reviewScope(spec),
    reviewScope({
      ...spec,
      name: "updated",
      candidates: [],
      filesPerVm: 5,
      parallel: 4,
    }),
  );
  assert.notEqual(
    reviewScope(spec),
    reviewScope({ ...spec, timeout: spec.timeout + 1 }),
  );
  assert.throws(() => jobReview(job, patch + " "), /bytes differ/);
  const broken = structuredClone(job);
  broken.attempts.at(-1).reclaimedAt = null;
  assert.throws(
    () => jobReview(broken, patch),
    (e) => e.status === 409,
  );
  const changed = structuredClone(job);
  changed.tasks.at(-1).metrics.disk = changed.tasks[0].metrics.disk;
  assert.throws(() => proofReview(spec, { ...changed, patch }), /Unconfirmed/);
  assert.throws(
    () => jobReview({ ...job, status: "failed" }, patch),
    /Unconfirmed/,
  );
});

test("a note counts the reviewer checks without including their contents", async () => {
  const { proofReview, reviewScope } =
    await import("../app/shared/node-review.mjs");
  const { withReviewerTest } = await import("../app/cli/review-test.mjs");
  const original = specFor(5);
  const seen = new Set();
  for (const expected of [1, 2]) {
    const spec = withReviewerTest(original, {
      path: "extend.test.mjs",
      expected,
      content: "// hidden reviewer details",
    });
    const tasks = full(spec),
      summary = decision(spec, tasks);
    const patch = verifiedPatch(spec, summary.winner);
    const note = proofReview(spec, { summary, tasks, patch });
    assert.ok(
      note.includes(
        "Includes " +
          expected +
          (expected === 1 ? " check" : " checks") +
          " in the reviewer file `extend.test.mjs`",
      ),
    );
    assert.ok(
      note.includes(
        "| Fresh replay | " +
          (15 + expected) +
          "/" +
          (15 + expected) +
          " | 1 |",
      ),
    );
    assert.ok(!note.includes("hidden reviewer details"));
    seen.add(reviewScope(spec));
  }
  assert.equal(seen.size, 2);
  assert.ok(!seen.has(reviewScope(original)));
});

test("the three-review proof is a local plan until explicitly run", async () => {
  const { contractFixture, contractInputs, contractPlan } =
    await import("../app/cli/contract-proof.mjs");
  const { manifest, check } = contractFixture();
  const program = "app/cli/node-proof.mjs";
  const run = (...args) =>
    execFileSync(process.execPath, [program, "--contract", ...args], {
      encoding: "utf8",
      stdio: "pipe",
    });
  const plan = JSON.parse(run("--json"));
  assert.equal(plan.submitted, false);
  assert.equal(plan.taskVMs, 9);
  assert.equal(plan.revision, manifest.commit);
  assert.equal(plan.reviewDigest, digest(check.content));
  assert.deepEqual(plan.reviews, contractPlan);
  assert.equal(plan.export, "final correction only");
  for (const args of [
    ["--boundary"],
    ["--manifest", "other"],
    ["--patch", "other"],
    ["--recover", "other"],
    [
      "--review-test",
      "examples/node/abbrev/contract.test.mjs",
      "--review-count",
      "2",
    ],
  ]) {
    assert.throws(
      () => run(...args),
      (e) => e.status === 2 && e.stderr.includes("bundled fixtures"),
    );
  }
  const spec = validate({ ...draft(), filesPerVm: 5 });
  const before = digest(spec);
  const [upstream, extra, fixed] = contractInputs(spec, check);
  assert.equal(digest(spec), before);
  assert.deepEqual(
    [upstream, extra, fixed].map((r) => [r.candidates.length, r.filesPerVm]),
    [
      [1, 5],
      [1, 6],
      [2, 6],
    ],
  );
  assert.deepEqual(extra.project, fixed.project);
  assert.deepEqual(upstream.candidates[0], fixed.candidates[0]);
  assert.deepEqual(extra.candidates, upstream.candidates);
  assert.throws(() => contractInputs(extra, check));
});
