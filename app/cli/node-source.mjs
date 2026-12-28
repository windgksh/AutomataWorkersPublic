import { gzipSync } from "node:zlib";
import { importPackages } from "./npm-source.mjs";
import { projectPatch } from "../shared/node-patch.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitRevision,
  canPack,
  fixtureMax,
  projectPath,
  repositoryUrl,
} from "../shared/node-project.mjs";
import {
  validate,
  requireThat,
  digest,
  isObject,
  safe,
} from "../shared/spec.mjs";
import { integer, keys } from "../shared/input.mjs";

// The operator names the files. Never check out the repository or run Git
// filters, hooks, npm lifecycle scripts or the project's code on this host.
function scratch(run) {
  const cwd = mkdtempSync(join(tmpdir(), "aw-github-"));
  const git = (args, input) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        "-c",
        "credential.helper=",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "fetch.fsckObjects=true",
        ...args,
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_LITERAL_PATHSPECS: "1",
        },
        input,
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  try {
    git(["init", "--bare", "--quiet", "--template="]);
    return run(git);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function fetchFiles(m) {
  const url = repositoryUrl(m.repository);
  const revisions = new Set([
    gitRevision(m.commit),
    gitRevision(m.testsAt),
    ...m.changes
      .filter((c) => c.commit !== undefined)
      .map((c) => gitRevision(c.commit)),
  ]);
  const paths = [...m.editable, ...m.include, ...Object.keys(m.tests)].map(
    (p) => projectPath(p, m.mode === "suite"),
  );
  requireThat(
    paths.length <= 96 && new Set(paths).size === paths.length,
    "Check the project file list",
  );
  return scratch((git) => {
    git([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--depth=1",
      "--quiet",
      url,
      ...revisions,
    ]);
    for (const sha of revisions)
      requireThat(
        git(["rev-parse", "--verify", sha + "^{commit}"])
          .toString()
          .trim() === sha,
        "Git revision mismatch",
      );
    const read = (sha, path) => {
      const meta = git(["ls-tree", "-z", sha, "--", path])
        .toString()
        .match(/^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)\0$/);
      requireThat(meta && meta[3] === path, "Missing regular file " + path);
      const [, mode, oid] = meta;
      const suite = m.mode === "suite";
      const size = Number(git(["cat-file", "-s", oid]));
      requireThat(
        size <= (suite && canPack(path) ? fixtureMax : 128 * 1024),
        "Oversized file " + path,
      );
      const bytes = git(["cat-file", "blob", oid]);
      const content = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      if (size > 128 * 1024)
        return {
          path,
          content: gzipSync(bytes).toString("base64"),
          encoding: "gzip-base64",
        };
      return {
        path,
        content,
        ...(suite &&
        mode === "100755" &&
        /^#!\/usr\/bin\/env node\r?\n/.test(content)
          ? { executable: true }
          : {}),
      };
    };
    const files = paths.map((p) =>
      read(Object.hasOwn(m.tests, p) ? m.testsAt : m.commit, p),
    );
    const candidates = m.changes.map((c) => {
      if (c.commit !== undefined) {
        keys(c, ["name", "commit"]);
        return {
          name: c.name,
          commit: c.commit,
          files: m.editable
            .map((p) => read(c.commit, p))
            .filter(
              (f) => files.find((o) => o.path === f.path).content !== f.content,
            ),
        };
      }
      keys(c, ["name", "path", "find", "replace"]);
      return replaceSnippet(files, c);
    });
    return { files, candidates };
  });
}
export function replaceSnippet(files, c) {
  const old = files.find((f) => f.path === c.path)?.content;
  requireThat(
    typeof c.find === "string" &&
      c.find.trim() &&
      old?.split(c.find).length === 2 &&
      typeof c.replace === "string",
    "The snippet must match once",
  );
  return {
    name: c.name,
    files: [{ path: c.path, content: old.replace(c.find, () => c.replace) }],
  };
}
export function loadProject(manifest, options) {
  if (manifest?.mode === "suite") {
    requireThat(
      options?.replayWindowMs === undefined,
      "Replay windows only apply to patch reviews",
    );
    return loadSuite(manifest, options);
  }
  return validate(readProject(manifest, options));
}
function loadSuite(m, { filesPerVm, parallel, patches } = {}) {
  safe(m);
  keys(m, [
    "mode",
    "repository",
    "commit",
    "name",
    "include",
    "packages",
    "tests",
    "filesPerVm",
    "parallel",
    "timeout",
  ]);
  requireThat(
    !patches?.length &&
      Array.isArray(m.include) &&
      isObject(m.tests) &&
      Object.keys(m.tests).length >= 1 &&
      Object.keys(m.tests).length <= 32,
    "A suite needs 1–32 pinned test files and no patches",
  );
  const { repository, commit } = m;
  const { files } = fetchFiles({
    ...m,
    testsAt: commit,
    editable: [],
    changes: [],
  });
  return validate({
    kind: "verify",
    runtime: "node",
    mode: "suite",
    name: m.name ?? repository.slice("https://github.com/".length, -4),
    project: {
      repository,
      commit,
      testsAt: commit,
      files,
      editable: [],
      ...importPackages(m.packages),
    },
    candidates: [],
    cases: Object.entries(m.tests).map(([input, expected]) => ({
      input,
      expected,
    })),
    timeout: m.timeout ?? 8,
    parallel: parallel ?? m.parallel ?? "auto",
    filesPerVm: filesPerVm ?? m.filesPerVm ?? "auto",
  });
}
// In draft-only mode the Git reader receives no reference revisions or edits.
// No reference can be selected if the model declines or proposes a bad fix.
export async function loadDraftProject(manifest, options, plan) {
  requireThat(
    !options?.patches?.length,
    "Choose either draft-only or local patches",
  );
  const spec = readProject(manifest, options, true);
  const result = await withDraft(spec, manifest.draft, plan);
  requireThat(
    !result.report.unchanged,
    "The local draft did not change the snippet",
  );
  return result;
}
function readProject(
  manifest,
  { filesPerVm, parallel, replayWindowMs, patches = [] } = {},
  draftOnly = false,
) {
  safe(manifest);
  requireThat(
    Array.isArray(patches) && patches.length <= 8,
    "Supply at most 8 local patches",
  );
  const m =
    draftOnly || patches.length ? { ...manifest, changes: [] } : manifest;
  requireThat(isObject(m), "Expected a project manifest");
  keys(m, [
    "name",
    "repository",
    "commit",
    "testsAt",
    "include",
    "packages",
    "editable",
    "tests",
    "regression",
    "changes",
    "draft",
    "replayWindowMs",
    "timeout",
    "parallel",
    "filesPerVm",
  ]);
  requireThat(
    Array.isArray(m.editable) &&
      m.editable.length >= 1 &&
      m.editable.length <= 8 &&
      Array.isArray(m.include) &&
      isObject(m.tests) &&
      Array.isArray(m.changes) &&
      (draftOnly || patches.length > 0 || m.changes.length > 0) &&
      m.changes.length <= 8 &&
      m.changes.every(isObject),
    "Invalid manifest file list or changes",
  );
  if (m.draft !== undefined) {
    requireThat(
      isObject(m.draft) && m.editable.includes(m.draft.path),
      "Invalid draft target",
    );
    keys(m.draft, ["path", "find", "lines", "prompt"]);
  }
  const windowMs =
    replayWindowMs === undefined ? m.replayWindowMs : replayWindowMs;
  if (windowMs !== undefined) integer(windowMs, 0, 15000, "replayWindowMs");
  const { files, candidates } = fetchFiles(m);
  const { repository, commit, testsAt, editable, regression } = m;
  const body = {
    kind: "verify",
    runtime: "node",
    name: m.name ?? "GitHub project",
    project: {
      repository,
      commit,
      testsAt,
      files,
      editable,
      regression,
      ...importPackages(m.packages),
    },
    cases: Object.entries(m.tests).map(([input, expected]) => ({
      input,
      expected,
    })),
    candidates: patches.length
      ? patches.map((p, i) =>
          importPatch(files, editable, p, "Local patch " + (i + 1)),
        )
      : candidates,
    timeout: m.timeout ?? 5,
    parallel: parallel ?? m.parallel ?? "auto",
    filesPerVm: filesPerVm ?? m.filesPerVm ?? Object.keys(m.tests).length,
    ...(windowMs === undefined ? {} : { replayWindowMs: windowMs }),
  };
  return body;
}
export async function withDraft(spec, draft, plan) {
  requireThat(
    draft && spec.project.editable.includes(draft.path),
    "No draft target",
  );
  const { path, prompt } = draft;
  let { find } = draft;
  if (draft.lines !== undefined) {
    const range = draft.lines;
    requireThat(
      find === undefined &&
        Array.isArray(range) &&
        range.length === 2 &&
        range.every(Number.isSafeInteger) &&
        range[0] >= 1 &&
        range[0] <= range[1],
      "Choose one original line range or a literal snippet",
    );
    const source = spec.project.files.find((f) => f.path === path).content;
    const parts = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    requireThat(
      range[1] <= parts.length,
      "Draft lines exceed the original file",
    );
    find = parts.slice(range[0] - 1, range[1]).join("");
  }
  const make = (replace) =>
    replaceSnippet(spec.project.files, {
      name: "Local AI",
      path,
      find,
      replace,
    });
  make(find);
  const { source, model, elapsedMs, tokens } = await plan({
    language: "javascript",
    prompt,
    previous: find,
  });
  requireThat(typeof source === "string" && source.trim(), "Empty local draft");
  // The model endpoint trims the outer whitespace of a code block. Keep
  // the indentation of the original extract and its final newline convention.
  const indent = find.match(/^[ \t]*/)[0];
  const lines = source.trim().split(/\r?\n/);
  const indented =
    indent && lines.slice(1).some((line) => line && !line.startsWith(indent));
  const replacement =
    lines
      .map((line, i) => (line && (!i || indented) ? indent : "") + line)
      .join(find.includes("\r\n") ? "\r\n" : "\n") +
    (find.match(/\r?\n$/)?.[0] ?? "");
  const change = make(replacement);
  const duplicate = spec.candidates.find(
    (c) => digest(c.files) === digest(change.files),
  );
  const unchanged =
    change.files[0].content ===
    spec.project.files.find((f) => f.path === path).content;
  const report = {
    model,
    elapsedMs,
    tokens,
    duplicate: duplicate?.name ?? null,
    unchanged,
  };
  if (duplicate || unchanged) return { spec, report };
  return {
    spec: validate({ ...spec, candidates: [change, ...spec.candidates] }),
    report,
  };
}

function indexBlob(git, f) {
  const oid = git(["hash-object", "-w", "--no-filters", "--stdin"], f.content)
    .toString()
    .trim();
  git([
    "update-index",
    "--add",
    "--cacheinfo",
    "100644," + oid + "," + projectPath(f.path),
  ]);
}
// Import only modifications to existing approved blobs. No checkout or
// working tree is involved. A failed apply never falls back to a reference fix.
export function importPatch(files, editable, patch, name) {
  requireThat(
    typeof patch === "string" &&
      patch.trim() &&
      !patch.includes("\0") &&
      Buffer.byteLength(patch) <= 384 * 1024,
    "Expected a bounded UTF-8 patch",
  );
  return scratch((git) => {
    for (const path of editable) {
      const file = files.find((f) => f.path === path);
      requireThat(file, "Missing editable source");
      indexBlob(git, file);
    }
    const base = git(["write-tree"]).toString().trim();
    try {
      git(["apply", "--cached", "--check", "-"], patch);
      git(["apply", "--cached", "-"], patch);
    } catch {
      throw Error(
        "Patch must apply cleanly to the approved implementation files",
      );
    }
    const changed = git([
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      "--",
    ])
      .toString()
      .split("\0")
      .filter(Boolean);
    requireThat(
      changed.length > 0 && changed.every((path) => editable.includes(path)),
      "Unexpected patch paths",
    );
    const edits = changed.map((path) => {
      const item = git(["ls-files", "--stage", "-z", "--", path])
        .toString()
        .match(/^100644 ([0-9a-f]{40}) 0\t([^\0]+)\0$/);
      requireThat(
        item && item[2] === path,
        "A patch must preserve regular files",
      );
      requireThat(
        Number(git(["cat-file", "-s", item[1]])) <= 128 * 1024,
        "Oversized patch output",
      );
      const content = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(git(["cat-file", "blob", item[1]]));
      return { path, content };
    });
    return { name, files: edits };
  });
}

// Construct the diff only from approved before/after blobs. Round-trip it
// through a separate Git index before offering it for manual review.
export function verifiedPatch(spec, winner) {
  const candidate = spec.candidates[winner - 1];
  requireThat(candidate && spec.runtime === "node", "Unknown patch");
  return scratch((git) => {
    const put = (f) => indexBlob(git, f);
    for (const f of candidate.files) {
      requireThat(
        spec.project.editable.includes(f.path),
        "Unexpected patch path",
      );
      put(spec.project.files.find((o) => o.path === f.path));
    }
    const base = git(["write-tree"]).toString().trim();
    for (const f of candidate.files) put(f);
    const result = git(["write-tree"]).toString().trim();
    const patch = projectPatch(spec, winner);
    git(["read-tree", base]);
    git(["apply", "--cached", "--check", "-"], patch);
    git(["apply", "--cached", "-"], patch);
    requireThat(
      git(["write-tree"]).toString().trim() === result && result !== base,
      "Patch does not match verified source",
    );
    return patch.toString();
  });
}

// Optional independent check for historical fixtures. Apply to the complete
// original tree in a disposable bare repository, then compare the actual
// blob IDs on approved paths with the cited upstream fix.
export function confirmUpstream(spec, winner, patch) {
  const target = gitRevision(spec.candidates[winner - 1]?.commit);
  return checkTree(spec, winner, patch, target);
}

// The reviewer correction need not match an upstream fix. Compare the
// applied blobs with the reviewed files and prove the inverse restores the
// complete starting tree. Nothing is checked out or run on the operator.
export function confirmCorrection(spec, winner, patch) {
  return checkTree(spec, winner, patch, null);
}

function checkTree(spec, winner, patch, target) {
  const repo = repositoryUrl(spec.project.repository);
  const original = gitRevision(spec.project.commit);
  requireThat(
    patch === verifiedPatch(spec, winner),
    "Unexpected exported diff",
  );
  return scratch((git) => {
    git([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--depth=1",
      "--quiet",
      repo,
      original,
      ...(target ? [target] : []),
    ]);
    git(["read-tree", original]);
    git(["apply", "--cached", "--check", "-"], patch);
    git(["apply", "--cached", "-"], patch);
    const paths = git(["diff-index", "--cached", "--name-only", "-z", original])
      .toString()
      .split("\0")
      .filter(Boolean);
    requireThat(
      paths.length &&
        paths.every((path) => spec.project.editable.includes(path)),
      "A change escaped the editable files",
    );
    if (!target) {
      const reviewed = spec.candidates[winner - 1].files;
      for (const item of spec.project.editable) {
        const path = projectPath(item);
        const file =
          reviewed.find((f) => f.path === path) ??
          spec.project.files.find((f) => f.path === path);
        requireThat(
          file &&
            git(["cat-file", "blob", ":" + path]).equals(
              Buffer.from(file.content, "utf8"),
            ),
          "Different reviewed file " + path,
        );
      }
      git(["apply", "--cached", "--reverse", "--check", "-"], patch);
      git(["apply", "--cached", "--reverse", "-"], patch);
      requireThat(
        git(["write-tree"]).equals(
          git(["rev-parse", "--verify", original + "^{tree}"]),
        ),
        "Reverse patch did not restore the complete tree",
      );
      const files = git(["ls-files", "-z"])
        .toString()
        .split("\0")
        .filter(Boolean).length;
      return { commit: original, paths, files, restored: true };
    }
    for (const item of spec.project.editable) {
      const path = projectPath(item);
      const actual = git(["rev-parse", "--verify", ":" + path])
        .toString()
        .trim();
      const fixed = git(["rev-parse", "--verify", target + ":" + path])
        .toString()
        .trim();
      requireThat(actual === fixed, "Upstream mismatch for " + path);
    }
    return { commit: original, fix: target, paths };
  });
}
