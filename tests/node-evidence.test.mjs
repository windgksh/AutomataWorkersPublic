import assert from "node:assert/strict";
import test from "node:test";
import { median } from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/input.mjs";
import { packagePins } from "../app/shared/node-packages.mjs";
import { json, read, sum, uniqueHashes } from "./evidence-helpers.mjs";

test("the temporary-file control and patch reviews describe distinct, reclaimed resources", () => {
  const r = json("results/node-boundary.json");
  const fixture = json("examples/node/pino.json");
  for (const key of ["repository", "commit", "testsAt"])
    assert.equal(r[key], fixture[key]);
  assert.equal(r.probe, digest(read("examples/node/scratch.test.mjs")));
  assert.deepEqual(
    r.packages,
    packagePins(fixture.packages).map(({ include, ...pin }) => pin),
  );
  const [shared, separate, ...reviews] = r.runs;
  assert.equal(shared.workspace, separate.workspace);
  assert.equal(shared.error, "EEXIST");
  const n = sum(Object.values(fixture.tests)) + 2;
  assert.equal(n, 75);
  assert.deepEqual(
    r.runs.map(({ mode, filesPerVm, passed, expected, download, status }) => [
      mode,
      filesPerVm,
      passed,
      expected,
      download,
      status,
    ]),
    [
      ["shared", 2, [3], [4], 409, "failed"],
      ["separate", 1, [4], [4], 409, "succeeded"],
      ...Array.from({ length: 3 }, () => [
        "review",
        5,
        [n - 1, n, n],
        [n, n, n],
        200,
        "succeeded",
      ]),
    ],
  );
  assert.equal(new Set(reviews.map((r) => r.workspace)).size, 1);
  assert.notEqual(shared.workspace, reviews[0].workspace);
  uniqueHashes(
    r.runs.map((r) => r.job),
    5,
  );
  const tasks = r.runs.flatMap((r) => r.tasks);
  for (const key of ["vm", "disk"])
    uniqueHashes(
      tasks.map((t) => t[key]),
      12,
    );
  assert.equal(r.taskVMs, tasks.length);
  assert.deepEqual(
    r.runs.map((r) => r.reclaimed),
    [1, 2, 3, 3, 3],
  );
  for (const run of r.runs) assert.equal(run.reclaimed, run.tasks.length);
  assert.ok(
    reviews.slice(1).every((r) => r.tasks.every((t) => t.cache === "hit")),
  );
  assert.deepEqual(
    new Set(tasks.map((t) => t.worker)),
    new Set(["worker-1", "worker-2"]),
  );
});

function checkPairs(r, slots) {
  const manifests = json("examples/node/dependencies.json");
  assert.equal(r.version, 2);
  assert.equal(r.manifest, digest(manifests));
  assert.deepEqual(
    r.hosts,
    ["worker-1", "worker-2"].map((id) => ({
      id,
      slots,
      budgetMiB: slots * 256,
      vmMiB: 256,
    })),
  );
  assert.equal(manifests.length, 6);
  assert.equal(r.corpus.length, manifests.length);
  for (const [i, m] of manifests.entries()) {
    const { input, identities, ...c } = r.corpus[i];
    assert.deepEqual(c, {
      repo: m.repository
        .replace("https://github.com/", "")
        .replace(/\.git$/, ""),
      commit: m.commit,
      tests: sum(Object.values(m.tests)),
      files: Object.keys(m.tests).length,
      packages: packagePins(m.packages).map((p) => p.name + "@" + p.version),
    });
  }
  for (const key of ["input", "identities"])
    uniqueHashes(
      r.corpus.map((c) => c[key]),
      6,
    );
  const total = sum(r.corpus.map((c) => c.tests)),
    files = sum(r.corpus.map((c) => c.files));
  assert.deepEqual([total, files], [185, 12]);
  uniqueHashes(
    r.runs.map((r) => r.receipt),
    12,
  );
  for (const [i, run] of r.runs.entries()) {
    assert.equal(run.pair, 1 + Math.floor(i / 2));
    const whole = i % 4 === 0 || i % 4 === 3;
    assert.equal(run.mode, whole ? "whole" : "per-file");
    assert.equal(run.taskVMs, whole ? manifests.length : files);
    assert.equal(run.tasks.length, run.taskVMs);
    assert.equal(
      run.builders,
      run.tasks.filter((t) => t.cache === "built").length,
    );
    assert.equal(
      run.direct,
      run.tasks.filter((t) => t.cache === "direct").length,
    );
    assert.deepEqual(
      run.workers,
      r.hosts.map((h) => run.tasks.filter((t) => t.worker === h.id).length),
    );
    assert.equal(sum(run.workers), run.taskVMs);
    assert.ok(run.peak <= slots * 2);
    assert.equal(run.reclaimed, run.taskVMs);
    assert.equal(run.tests, total);
    assert.equal(run.passed, total);
    assert.ok(run.elapsedMs > 0 && run.peak > 0 && run.peak <= run.taskVMs);
  }
  assert.equal(sum(r.runs.map((r) => r.reclaimed)), r.taskVMs);
  assert.equal(r.taskVMs, 108);
  const middle = (mode) =>
    median(r.runs.filter((r) => r.mode === mode).map((r) => r.elapsedMs));
  assert.deepEqual(r.medianMs, {
    whole: middle("whole"),
    perFile: middle("per-file"),
  });
  return r.runs.flatMap((r) => r.tasks);
}

test("the same locked corpus runs in both orders at two capacity limits", () => {
  const large = json("results/node-dependencies.json");
  const small = json("results/node-capacity.json");
  const balanced = json("results/node-balanced.json");
  const tasks = [
    ...checkPairs(large, 8),
    ...checkPairs(small, 3),
    ...checkPairs(balanced, 8),
  ];
  assert.deepEqual(balanced.corpus, large.corpus);
  assert.equal(Math.max(...tasks.map((t) => t.runningMs)), 5411);
  assert.equal(tasks.filter((t) => t.runningMs > 2000).length, 1);
  for (const t of tasks) {
    assert.ok(t.startMs >= t.runningMs && t.runningMs >= 0 && t.cleanupMs >= 0);
    assert.ok(large.corpus.some((p) => p.repo === t.repo));
  }
  assert.deepEqual(balanced.medianMs, { whole: 2558.5, perFile: 3524 });
  for (const r of balanced.runs.filter((r) => r.mode === "whole"))
    assert.deepEqual(r.workers, [3, 3]);
  assert.deepEqual(small.corpus, large.corpus);
  for (const key of ["vm", "disk"])
    uniqueHashes(
      tasks.map((t) => t[key]),
      324,
    );
  assert.deepEqual(large.medianMs, { whole: 3697, perFile: 3545 });
  assert.deepEqual(small.medianMs, { whole: 2628, perFile: 4401 });
  for (const r of large.runs.filter((r) => r.mode === "whole"))
    assert.deepEqual(r.workers, [6, 0]);
  for (const r of small.runs.filter((r) => r.mode === "whole"))
    assert.deepEqual(r.workers, [3, 3]);
});

test("the standalone proof reproduces the two-host control on either host", () => {
  const { hosts } = json("results/node-boundary-proof.json");
  const dist = json("results/node-boundary.json");
  assert.equal(hosts.length, 2);
  assert.equal(hosts[0].sourceDigest, hosts[1].sourceDigest);
  const inventory = [];
  for (const h of hosts) {
    assert.equal(h.reviewDigest, dist.probe);
    for (const key of ["repository", "commit", "testsAt"])
      assert.equal(h[key], dist[key]);
    assert.deepEqual(h.remaining, { machines: 0, points: 0, disks: 0 });
    assert.equal(h.control[0].error, "EEXIST");
    assert.equal(h.control[0].identities, h.control[1].identities);
    for (const control of h.control)
      assert.equal(control.workspace, dist.runs[0].workspace);
    assert.deepEqual(
      h.control.map((c) => [c.mode, c.passed, c.expected, c.tasks.length]),
      [
        ["shared", 3, 4, 1],
        ["separate", 4, 4, 2],
      ],
    );
    assert.deepEqual(
      h.steps.map((t) => [t.phase, t.passed, t.expected]),
      [
        ["baseline", 74, 75],
        ["candidate", 75, 75],
        ["replay", 75, 75],
      ],
    );
    inventory.push(...h.control.flatMap((c) => c.tasks), ...h.steps);
  }
  for (const key of ["vm", "disk"]) {
    const labels = inventory.map((t) => t[key]);
    for (const v of labels) assert.match(v, /^[a-f0-9]{12}$/);
    assert.equal(new Set(labels).size, 12);
  }
});

for (const [source, wall, tests] of [
  ["node-placement", 23462, [9245, 9243, 9245]],
  ["node-placement-tail", 23799, [9243, 9243, 9244]],
])
  test(
    source + " keeps every failed run and records the quiet checks separately",
    () => {
      const { inputs, waves } = json("results/node-matrix.json");
      const p = json("results/" + source + ".json");
      assert.equal(p.inputs, digest(inputs));
      assert.equal(p.runs.length, 3);
      assert.equal(p.medianMs, median(p.runs.map((r) => r.elapsedMs)));
      assert.equal(p.medianMs, wall);
      assert.equal(
        median(
          waves
            .filter((w) => w.cohort === "ready")
            .map((w) => w.summary.elapsedMs),
        ),
        23319,
      );
      const tasks = [];
      for (const run of p.runs) {
        assert.deepEqual(
          run.rows.map((r) => r.index),
          inputs.map((v, i) => i),
        );
        assert.equal(run.passed, sum(run.rows.map((r) => r.passed)));
        assert.equal(
          run.succeeded,
          run.rows.filter((r) => r.passed === inputs[r.index].tests).length,
        );
        assert.equal(run.reclaimed, 64);
        assert.equal(run.tests, 9246);
        assert.equal(run.peak, 16);
        assert.deepEqual(
          run.workers,
          ["worker-1", "worker-2"].map(
            (w) => run.rows.filter((r) => r.worker === w).length,
          ),
        );
        tasks.push(...run.rows);
      }
      assert.deepEqual(
        p.runs.map((r) => r.passed),
        tests,
      );
      const run = p.runs[p.checkedRun - 1];
      const failed = run.rows.filter((r) => r.passed < inputs[r.index].tests);
      assert.deepEqual(
        p.checks.map((c) => c.repo),
        failed.map((f) => inputs[f.index].repo),
      );
      assert.deepEqual(
        p.checks.map((c) => c.finding),
        ["not_reproduced", "same_counts"],
      );
      for (const [i, c] of p.checks.entries()) {
        assert.equal(c.repeats.length, 3);
        for (const row of c.repeats) {
          assert.equal(row.index, failed[i].index);
          assert.equal(
            row.passed,
            i === 0 ? inputs[row.index].tests : failed[i].passed,
          );
          tasks.push(row);
        }
      }
      assert.equal(p.taskVMs, 198);
      for (const key of ["vm", "disk"])
        uniqueHashes(
          tasks.map((t) => t[key]),
          p.taskVMs,
        );
    },
  );

test("the sample note describes the final contract review and its exact downloadable bytes", () => {
  const record = json("results/node-contract.json");
  const note = read("results/node-review.md");
  const last = record.rounds.at(-1);
  assert.equal(last.download, 200);
  for (const value of [
    record.repo,
    record.commit,
    record.testsAt,
    last.patchHash,
    "contract.test.mjs",
  ])
    assert.ok(note.includes(value));
  assert.ok(!note.includes(record.rounds[0].patchHash));
  assert.doesNotMatch(
    note,
    /diff --git|worker-[12]|\b[\da-f]{8}-[\da-f]{4}-|@/,
  );
  assert.match(note, /Review inputs SHA-256 .[0-9a-f]{64}./);
  for (const [name, index] of [
    ["Original", 0],
    ["Selected patch", last.winner],
    ["Fresh replay", last.phases.length - 1],
  ]) {
    const row = last.phases[index];
    assert.ok(
      note.includes(
        "| " + name + " | " + row.passed + "/" + row.tests + " | 1 |",
      ),
    );
  }
});

test("one-host review replay rejects changed arguments, tests, patch, or reused resources", async () => {
  const { checkContractProof } = await import("../app/cli/contract-proof.mjs");
  const ref = json("results/node-contract.json");
  const rounds = ref.rounds.map(
    (
      {
        workspace,
        change,
        status,
        reason,
        winner,
        patchHash,
        reclaimed,
        phases,
      },
      i,
    ) => ({
      workspace,
      change,
      status,
      reason,
      winner,
      patchHash: patchHash ?? null,
      reclaimed,
      phases: structuredClone(phases),
      scope: digest(i === 0 ? "five" : "seven"),
    }),
  );
  checkContractProof(rounds, ref);
  for (const mutate of [
    (r) => (r[2].phases[3].vm = r[0].phases[1].vm),
    (r) => (r[2].phases[0].disk = r[1].phases[1].disk),
    (r) => (r[1].patchHash = r[0].patchHash),
    (r) => (r[1].reason = "baseline_failed_to_run"),
    (r) => (r[2].scope = r[0].scope),
    (r) => (r[1].workspace = r[0].workspace),
    (r) => (r[2].change = digest("different draft")),
    (r) => (r[2].phases[1].identities[0] = digest("another test")),
    (r) => (r[1].phases[1].passed = 7),
    (r) => r[0].phases.pop(),
    (r) => (r[2].reclaimed = 3),
    (r) => (r[2].patchHash = r[0].patchHash),
    (r) => (r[2].winner = 1),
    (r) => (r[2].status = "failed"),
  ]) {
    const edited = structuredClone(rounds);
    mutate(edited);
    assert.throws(() => checkContractProof(edited, ref));
  }
});

test("two independent single-host runs match the three console reviews and export only the correction", async () => {
  const { createHash } = await import("node:crypto");
  const { checkContractProof } = await import("../app/cli/contract-proof.mjs");
  const ref = json("results/node-contract.json");
  const { hosts } = json("results/node-contract-proof.json");
  const note = read("results/node-review.md");
  assert.deepEqual(
    hosts.map((h) => h.host),
    [1, 2],
  );
  for (const h of hosts) {
    assert.equal(h.repository, "https://github.com/" + ref.repo + ".git");
    assert.equal(h.commit, ref.commit);
    assert.equal(h.testsAt, ref.testsAt);
    assert.equal(h.reviewDigest, ref.check);
    assert.equal(h.status, "succeeded");
    assert.equal(h.patchHash, ref.rounds.at(-1).patchHash);
    assert.equal(h.noteHash, createHash("sha256").update(note).digest("hex"));
    assert.equal(h.exportedPatches, 1);
    assert.equal(h.contract.taskVMs, 9);
    assert.deepEqual(h.remaining, { machines: 0, points: 0, disks: 0 });
    assert.equal(
      h.contract.rounds[2].scope,
      json("results/node-handoff-ack.json").reviews[2].scope,
    );
    assert.ok(note.includes(h.contract.rounds[2].scope));
    checkContractProof(h.contract.rounds, ref);
  }
  for (const k of ["sourceDigest", "image", "node", "noteHash", "patchHash"])
    assert.equal(hosts[0][k], hosts[1][k]);
  const phases = [
    ...ref.rounds,
    ...hosts.flatMap((h) => h.contract.rounds),
  ].flatMap((r) => r.phases);
  for (const k of ["vm", "disk"])
    uniqueHashes(
      phases.map((r) => r[k]),
      27,
    );
  for (const change of [
    ([a, b]) => (b.patchHash = a.patchHash),
    ([a, b]) => (b.scope = a.scope),
    ([a, b, c]) => (a.phases[0].disk = c.phases[2].disk),
    ([a, b, c]) => (b.phases[1].vm = c.phases[0].vm),
    ([a, b]) => (b.phases[1].identities = a.phases[1].identities),
    ([a, b, c]) => (c.phases[3].passed = 6),
    ([a, b, c]) => (c.reclaimed = 3),
    ([a, b, c]) => (c.winner = 1),
    ([a, b, c]) => (c.patchHash = a.patchHash),
  ]) {
    const copy = structuredClone(hosts[0].contract.rounds);
    change(copy);
    assert.throws(() => checkContractProof(copy, ref), {
      code: "ERR_ASSERTION",
    });
  }
});

test("the downloadable sample is the exact third-review diff and tampering fails before Git or a live submission", async (t) => {
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { spawnSync } = await import("node:child_process");
  const record = json("results/node-contract.json");
  const patch = read("results/fix.patch");
  const note = read("results/node-review.md");
  const sha = createHash("sha256").update(patch).digest("hex");
  assert.equal(sha, record.rounds[2].patchHash);
  assert.ok(note.includes(sha));
  assert.notEqual(sha, record.rounds[0].patchHash);
  const change = json("examples/node/abbrev/project.json").changes[1];
  assert.equal(patch.split("diff --git ").length, 2);
  assert.ok(patch.includes("+" + change.replace + "\n"));
  assert.ok(patch.includes("-" + change.find + "\n"));
  const root = mkdtempSync(join(tmpdir(), "aw-sample-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "results"));
  const write = (name, data) =>
    writeFileSync(join(root, "results", name), data);
  for (const file of [
    "node-agents.json",
    "node-contract.json",
    "node-contract-proof.json",
    "node-review.md",
  ])
    write(file, read("results/" + file));
  const script = fileURLToPath(
    new URL("../bench/node-contract.mjs", import.meta.url),
  );
  const reject = (args, reason) => {
    const res = spawnSync(
      process.execPath,
      [script, "--check-patch", ...args],
      { cwd: root, encoding: "utf8", env: { PATH: root }, timeout: 9000 },
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, reason);
    assert.doesNotMatch(res.stderr, /ENOENT|fetch failed/);
  };
  write("fix.patch", patch + "\n");
  reject([], /Correction differs/);
  write("fix.patch", patch);
  write("node-review.md", note + "\n");
  reject([], /Review note differs/);
  reject(["--run"], /never submits/);
});
