import { fileList, projectPath } from "./node-files.mjs";
import { lockedPackages } from "./node-packages.mjs";
export { projectPath, canPack, fixtureMax } from "./node-files.mjs";
import {
  digest,
  integer,
  isObject,
  keys,
  requireThat,
  text,
} from "./input.mjs";

// Each job pins a small, reviewed source tree and one independent test suite.
// No git, package manager, install script or shell command runs on a worker host.
export const NODE_ABI = "node-test-v4";
// Three concurrent Node processes in upstream spawnSync tests leave too
// little guest page cache with 128 MiB, even without npm dependencies.
export const NODE_MIN_MIB = 192;
export function gitRevision(s) {
  requireThat(
    typeof s === "string" && /^[0-9a-f]{40}$/.test(s),
    "Pin the full lowercase Git commit",
  );
  return s;
}
export function repositoryUrl(s) {
  requireThat(
    typeof s === "string" &&
      /^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}\.git$/.test(
        s,
      ),
    "Expected a public https://github.com/owner/repo.git URL",
  );
  return s;
}
export function validateProject(input) {
  keys(input, [
    "kind",
    "name",
    "runtime",
    "parallel",
    "timeout",
    "project",
    "candidates",
    "cases",
    "filesPerVm",
    "mode",
    "provision",
    "replayWindowMs",
    "strategy",
  ]);
  const suite = input.mode === "suite";
  requireThat(
    !suite || input.replayWindowMs === undefined,
    "A suite has no patch replay",
  );
  requireThat(input.mode === undefined || suite, "Unknown Node mode");
  requireThat(
    input.provision === undefined || (suite && input.provision === "snapshot"),
    "Only suites may force a project snapshot",
  );
  const p = input.project;
  requireThat(isObject(p), "Node project required");
  keys(p, [
    "repository",
    "commit",
    "testsAt",
    "files",
    "editable",
    "regression",
    "reviewTest",
    "packages",
  ]);
  const files = fileList(p.files, 96, suite);
  const sources = new Map(files.map((f) => [f.path, f.content]));
  requireThat(sources.has("package.json"), "Include package.json");
  let manifest;
  try {
    manifest = JSON.parse(sources.get("package.json"));
  } catch {}
  requireThat(isObject(manifest), "Invalid package.json");
  for (const path of sources.keys()) {
    const parts = path.split("/");
    while (parts.pop() && parts.length)
      requireThat(!sources.has(parts.join("/")), "Project path collision");
  }
  requireThat(
    Array.isArray(input.cases) &&
      input.cases.length > 0 &&
      input.cases.length <= 32,
    "Provide 1–32 Node test files",
  );
  const tests = new Set();
  const cases = input.cases.map((c) => {
    requireThat(isObject(c), "Expected a test path and test count");
    keys(c, ["input", "expected"]);
    const path = projectPath(c.input);
    requireThat(
      /\.[cm]?js$/.test(path) && sources.has(path) && !tests.has(path),
      "Unknown or duplicate Node test file",
    );
    tests.add(path);
    return {
      input: path,
      expected: integer(c.expected, 1, 10000, "test count"),
    };
  });
  // A read-only suite accepts exactly one immutable revision. It must
  // never yield a patch, and cannot be used to relax patch verification.
  let regression;
  if (suite) {
    requireThat(
      p.commit === p.testsAt &&
        p.regression === undefined &&
        p.editable?.length === 0 &&
        input.candidates?.length === 0,
      "A suite needs one revision and no edits or candidates",
    );
  } else {
    const err = p.regression;
    const named = new Set();
    const diagnostic = (d, first = false) => {
      requireThat(
        isObject(d) && tests.has(d.path) && !named.has(d.path),
        "Choose a unique failing test file",
      );
      keys(d, first ? ["path", "includes", "also"] : ["path", "includes"]);
      named.add(d.path);
      return {
        path: d.path,
        includes: text(d.includes, 200, "regression diagnostic"),
      };
    };
    regression = diagnostic(err, true);
    if (err.also !== undefined) {
      requireThat(
        Array.isArray(err.also) &&
          err.also.length > 0 &&
          err.also.length < tests.size,
        "Invalid additional regressions",
      );
      regression.also = err.also.map((d) => diagnostic(d));
    }
  }
  requireThat(
    Array.isArray(p.editable) &&
      p.editable.length >= (suite ? 0 : 1) &&
      p.editable.length <= 8 &&
      new Set(p.editable).size === p.editable.length,
    "Provide 1–8 unique editable paths",
  );
  const editable = p.editable
    .map((path) => {
      requireThat(
        sources.has(path) &&
          /\.[cm]?js$/.test(path) &&
          !tests.has(path) &&
          !/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(path),
        "Only implementation files may be edited",
      );
      return path;
    })
    .sort();
  if (p.reviewTest !== undefined)
    requireThat(!suite && tests.has(p.reviewTest), "Unknown reviewer test");
  const packages = lockedPackages(p.packages, manifest);
  const project = {
    ...(packages ? { packages } : {}),
    ...(p.reviewTest === undefined ? {} : { reviewTest: p.reviewTest }),
    repository: repositoryUrl(p.repository),
    commit: gitRevision(p.commit),
    testsAt: gitRevision(p.testsAt),
    files,
    editable,
    ...(suite ? {} : { regression }),
  };
  requireThat(
    Array.isArray(input.candidates) &&
      input.candidates.length >= (suite ? 0 : 1) &&
      input.candidates.length <= 8,
    "Supply 1–8 Node changes",
  );
  const names = new Set(),
    changes = new Set();
  const candidates = input.candidates.map((candidate) => {
    requireThat(isObject(candidate), "Expected a named Node change");
    keys(candidate, ["name", "commit", "files"]);
    const name = text(candidate.name, 80, "candidate name").trim();
    requireThat(!names.has(name), "Duplicate candidate name");
    names.add(name);
    const edits = fileList(candidate.files, 8);
    requireThat(
      edits.every(
        (f) => editable.includes(f.path) && sources.get(f.path) !== f.content,
      ),
      "Each edit must change an approved file",
    );
    const id = digest(edits);
    requireThat(!changes.has(id), "Duplicate candidate content");
    changes.add(id);
    return {
      name,
      ...(candidate.commit === undefined
        ? {}
        : { commit: gitRevision(candidate.commit) }),
      files: edits,
    };
  });
  requireThat(
    input.strategy === undefined ||
      (!suite && input.strategy === "fallback" && candidates.length >= 2),
    "Fallback requires at least two ordered Node patch candidates",
  );
  return {
    kind: "verify",
    runtime: "node",
    ...(input.strategy ? { strategy: input.strategy } : {}),
    ...(suite ? { mode: "suite" } : {}),
    ...(input.provision ? { provision: input.provision } : {}),
    ...(input.replayWindowMs === undefined
      ? {}
      : {
          replayWindowMs: integer(
            input.replayWindowMs,
            0,
            15000,
            "replayWindowMs",
          ),
        }),
    name: text(input.name ?? "Node project", 160, "name").trim(),
    timeout: integer(
      input.timeout ?? 5,
      1,
      suite ? Math.min(30, Math.floor(320 / cases.length)) : 10,
      "timeout",
    ),
    parallel:
      input.parallel === "auto" || input.parallel === undefined
        ? "auto"
        : integer(input.parallel, 1, 16, "parallel"),
    project,
    cases,
    candidates,
    filesPerVm:
      input.filesPerVm === "auto"
        ? "auto"
        : integer(
            input.filesPerVm ?? cases.length,
            1,
            cases.length,
            "filesPerVm",
          ),
  };
}
// This is a throughput/latency heuristic, not a schedule change in the
// middle of a run. Resolve it exactly once while holding admission's lock.
export function chooseBatch(
  spec,
  { otherJobs = 0, slots = 0, hosts = 0 } = {},
) {
  const count = spec.cases.length;
  const want =
    spec.strategy === "fallback" ? 4 : 2 * (spec.candidates.length + 1);
  const split =
    count >= 10 &&
    !otherJobs &&
    hosts >= 2 &&
    slots >= want &&
    (spec.parallel === "auto" || spec.parallel >= want);
  return {
    filesPerVm: split ? Math.ceil(count / 2) : count,
    policy: split ? "split_idle" : "whole",
  };
}
function batches(spec) {
  requireThat(
    Number.isSafeInteger(spec.filesPerVm),
    "Resolve the Node batch size before dispatch",
  );
  return Math.ceil(spec.cases.length / spec.filesPerVm);
}
export const firstFile = (spec, t) =>
  (t.ordinal % batches(spec)) * spec.filesPerVm;
function versionBlocks(spec, offset, replay = false) {
  const n = batches(spec);
  const last = spec.strategy === "fallback" ? offset : spec.candidates.length;
  return Array.from({ length: n }, (_, i) => ({
    ordinal: (replay ? last + 1 : offset) * n + i,
    phase: replay ? "replay" : offset === 0 ? "baseline" : "candidate",
    offset,
    size: Math.min(spec.filesPerVm, spec.cases.length - i * spec.filesPerVm),
  }));
}
export function projectBlocks(spec, replay = null) {
  if (replay !== null) return versionBlocks(spec, replay, true);
  const count = spec.strategy === "fallback" ? 1 : spec.candidates.length;
  return Array.from({ length: count + 1 }, (_, i) =>
    versionBlocks(spec, i),
  ).flat();
}
export function projectPayload(spec, block) {
  const {
    project: { files, editable, repository, testsAt, commit },
    cases,
    timeout,
  } = spec;
  const edits = new Map(
    (spec.candidates[block.offset - 1]?.files ?? []).map((f) => [
      f.path,
      f.content,
    ]),
  );
  // Only the immutable tree enters a Point. A child receives exactly one
  // version of the editable files after restore, even for the baseline.
  const workspace = {
    repository,
    testsAt,
    commit,
    ...(spec.project.packages ? { packages: spec.project.packages } : {}),
    files: files.filter((f) => !editable.includes(f.path)),
    editable,
    tests: cases.map((c) => c.input),
  };
  const variant = files
    .filter((f) => editable.includes(f.path))
    .map((f) => ({ path: f.path, content: edits.get(f.path) ?? f.content }));
  const start = firstFile(spec, block);
  return {
    node: {
      abi: NODE_ABI,
      workspace,
      variant,
      ...(spec.replayWindowMs === undefined
        ? {}
        : { replayWindowMs: spec.replayWindowMs }),
      // A one-off, immutable suite has exactly one consumer. Mount into
      // that fresh runtime clone and avoid capturing a throwaway Point.
      ...(spec.mode === "suite" &&
      spec.provision !== "snapshot" &&
      batches(spec) === 1
        ? { direct: true }
        : {}),
    },
    inputs: workspace.tests.slice(start, start + block.size),
    timeout,
  };
}
const counts = ["tests", "passed", "failed", "cancelled", "skipped", "todo"];
export function validReport(v, path) {
  return (
    isObject(v) &&
    v.file === path &&
    ["passed", "failed", "load_error", "invalid", "timeout"].includes(
      v.status,
    ) &&
    counts.every(
      (k) => Number.isSafeInteger(v[k]) && v[k] >= 0 && v[k] <= 100000,
    ) &&
    v.tests === v.passed + v.failed + v.cancelled + v.skipped + v.todo &&
    (v.failedNames === undefined ||
      (v.status === "failed" &&
        Array.isArray(v.failedNames) &&
        v.failedNames.length > 0 &&
        v.failedNames.length <= Math.min(8, v.failed) &&
        v.failedNames.every(
          (n) =>
            typeof n === "string" && n.length <= 200 && n.trim().length > 0,
        ))) &&
    typeof v.identities === "string" &&
    /^[a-f0-9]{64}$/.test(v.identities)
  );
}
export function projectRow(spec, t, row, i) {
  const c = spec.cases[firstFile(spec, t) + i],
    v = row.value;
  requireThat(
    c && (!row.ok || validReport(v, c.input)),
    "Invalid Node test report",
  );
  const complete =
    row.ok && v.tests === c.expected && !v.skipped && !v.todo && !v.cancelled;
  return {
    ...row,
    pass: complete && v.status === "passed" && v.passed === c.expected,
    expectedTests: c.expected,
  };
}
function ordered(spec, tasks, blocks, archivedKey) {
  // Reconstruct authorized bytes once per version. Neither a successful
  // process exit nor a replay on a different implementation is proof.
  const { variant, workspace } = projectPayload(spec, blocks[0]).node;
  const variantDigest = digest(variant);
  const workspaceDigest = digest(workspace);
  const byId = new Map(tasks.map((t) => [t.ordinal, t]));
  if (tasks.length !== blocks.length) return null;
  const rows = [];
  for (const b of blocks) {
    const t = byId.get(b.ordinal);
    if (
      !t ||
      t.phase !== b.phase ||
      t.offset !== b.offset ||
      t.size !== b.size ||
      t.error ||
      !["succeeded", "failed"].includes(t.state) ||
      t.metrics?.reclaimed !== true ||
      t.metrics.runtime !== "node" ||
      t.metrics.variantDigest !== variantDigest ||
      (t.metrics.workspaceDigest !== workspaceDigest &&
        !(
          t.metrics.workspaceDigest === undefined &&
          archivedKey?.(t.metrics, workspace)
        )) ||
      !Array.isArray(t.rows) ||
      t.rows.length !== b.size
    )
      return null;
    for (const [i, row] of t.rows.entries()) {
      let checked;
      try {
        checked = projectRow(spec, b, row, i);
      } catch {
        return null;
      }
      if (
        checked.pass !== row.pass ||
        checked.expectedTests !== row.expectedTests
      )
        return null;
      rows.push(checked);
    }
    if ((t.state === "succeeded") !== t.rows.every((row) => row.pass))
      return null;
  }
  return rows;
}
function isolated(tasks, winner) {
  const used = new Set(),
    disks = new Set(),
    treeForShape = new Map();
  for (const t of tasks) {
    if (t.error && t.phase === "candidate" && t.offset !== winner) continue;
    const { vm, disk, memoryMiB, projectKey } = t.metrics ?? {};
    if (
      !projectKey ||
      !memoryMiB ||
      (treeForShape.has(memoryMiB) &&
        treeForShape.get(memoryMiB) !== projectKey)
    )
      return false;
    treeForShape.set(memoryMiB, projectKey);
    if (!vm || !disk || used.has(vm) || disks.has(disk)) return false;
    used.add(vm);
    disks.add(disk);
  }
  return true;
}
// A failed suite still needs proof of the exact inputs and separate VM
// disks before its failures can be compared with another batch width.
export function isolatedSuiteRows(spec, tasks) {
  if (
    spec.mode !== "suite" ||
    !Number.isSafeInteger(spec.filesPerVm) ||
    spec.filesPerVm < 1 ||
    spec.filesPerVm > spec.cases.length ||
    !isolated(tasks)
  )
    return null;
  return ordered(spec, tasks, projectBlocks(spec));
}
export function projectDecision(spec, tasks, archivedKey) {
  const fail = (reason) => ({ status: "failed", reason });
  const collect = (offset) =>
    ordered(
      spec,
      tasks.filter((t) => t.phase !== "replay" && t.offset === offset),
      versionBlocks(spec, offset),
      archivedKey,
    );
  const baseline = collect(0);
  if (!baseline || baseline.some((row) => !row.ok))
    return fail("baseline_failed_to_run");
  if (spec.mode === "suite") {
    const initial = projectBlocks(spec);
    if (tasks.length !== initial.length || !baseline.every((row) => row.pass))
      return fail("suite_failed");
    if (!isolated(tasks)) return fail("isolation_unconfirmed");
    return {
      status: "succeeded",
      mode: "suite",
      files: baseline.length,
      tests: baseline.reduce((n, r) => n + r.value.tests, 0),
      identities: digest(
        baseline.map((r) => [r.value.file, r.value.identities]),
      ),
      filesPerVm: spec.filesPerVm,
      verifiedBatches: initial.length,
    };
  }
  if (baseline.every((row) => row.pass)) return fail("baseline_passed");
  const regression = spec.project.regression;
  const bad = baseline.filter((row) => !row.pass);
  // Extra reviewer checks may reveal another baseline failure. Every
  // expected file must fail for the declared reason, with no extra misses.
  const required = [regression, ...(regression.also ?? [])];
  if (bad.length !== required.length) return fail("unexpected_regression");
  for (const rule of required) {
    const row = bad.find((r) => r.value.file === rule.path);
    if (
      !row ||
      !(
        row.log?.includes(rule.includes) ||
        row.value.failedNames?.some((name) => name.includes(rule.includes))
      )
    )
      return fail("unexpected_regression");
    const v = row.value;
    const completeFailure =
      v.status === "failed" &&
      v.failed > 0 &&
      v.tests === row.expectedTests &&
      v.passed + v.failed === v.tests &&
      !v.skipped &&
      !v.todo &&
      !v.cancelled;
    const missingModule =
      rule === regression && v.status === "load_error" && v.tests === 0;
    if (!(completeFailure || missingModule))
      return fail("baseline_failed_to_run");
  }
  const matches = (row, i) =>
    row.ok &&
    row.pass &&
    (baseline[i].value.status === "load_error" ||
      baseline[i].value.identities === row.value.identities);
  const fallback = spec.strategy === "fallback";
  const replay = tasks.filter((t) => t.phase === "replay");
  const work = tasks.filter((t) => t.phase !== "replay");
  // Fallback evidence must be a complete prefix. A missing version or an
  // exhausted infrastructure retry cannot serve as a negative test result.
  if (fallback && (!isolated(tasks) || work.some((t) => t.error)))
    return fail("candidate_incomplete");
  let winner = 0,
    chosen;
  for (let i = 1; i <= spec.candidates.length; i++) {
    const rows = collect(i);
    if (rows?.every(matches)) {
      if (fallback && work.length !== (i + 1) * batches(spec))
        return fail("candidate_incomplete");
      winner = i;
      chosen = rows;
      break;
    }
    if (fallback) {
      if (
        !rows ||
        !rows.every((row, n) => {
          const v = row.value;
          return (
            matches(row, n) ||
            (row.ok &&
              v.status === "failed" &&
              v.failed > 0 &&
              v.passed + v.failed === row.expectedTests &&
              (baseline[n].value.status === "load_error" ||
                v.identities === baseline[n].value.identities))
          );
        })
      )
        return fail("candidate_incomplete");
      if (work.length === (i + 1) * batches(spec)) {
        if (replay.length) return fail("replay_mismatch");
        const rejected = {
          candidate: i,
          passed: rows.reduce((s, r) => s + r.value.passed, 0),
          tests: rows.reduce((s, r) => s + r.expectedTests, 0),
          failedFiles: rows.filter((r) => !r.pass).map((r) => r.value.file),
        };
        return i === spec.candidates.length
          ? { ...fail("no_match"), rejected }
          : { fallback: versionBlocks(spec, i + 1), rejected };
      }
    }
  }
  if (!winner) return fail("no_match");
  const replays = projectBlocks(spec, winner);
  if (!replay.length) return { replays };
  const proof = ordered(spec, replay, replays, archivedKey);
  if (
    !proof?.every(
      (row, i) =>
        row.ok &&
        row.pass &&
        row.value.identities === chosen[i].value.identities,
    )
  )
    return fail("replay_mismatch");
  if (!isolated(tasks, winner)) return fail("isolation_unconfirmed");
  return {
    status: "succeeded",
    winner,
    files: spec.cases.length,
    tests: spec.cases.reduce((n, c) => n + c.expected, 0),
    filesPerVm: spec.filesPerVm,
    verifiedBatches: replays.length,
    changeDigest: digest(spec.candidates[winner - 1].files),
  };
}
