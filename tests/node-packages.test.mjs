import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  statSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSync } from "tar";
import { inspectArchive, importPackages } from "../app/cli/npm-source.mjs";
import { packagePins, lockedPackages } from "../app/shared/node-packages.mjs";
import { validate, blocks, payload, digest } from "../app/shared/spec.mjs";
import { materialize } from "../app/worker/node-guest.mjs";
import { projectKey } from "../app/worker/node-projects.mjs";

const integrity = (b) =>
  "sha512-" + createHash("sha512").update(b).digest("base64");
const pin = {
  name: "@studio/fixture",
  version: "1.2.3",
  integrity: integrity("fixture"),
  include: ["lib/run.js", "package.json"],
};
const fixture = (name = pin.name, dependencies = {}) => ({
  name,
  version: pin.version,
  integrity: pin.integrity,
  files: [
    { path: "lib/run.js", content: "module.exports = 3\n" },
    {
      path: "package.json",
      content: JSON.stringify({
        name,
        version: pin.version,
        dependencies,
        scripts: { install: "unused" },
      }),
    },
  ],
});
const root = { dependencies: { [pin.name]: "^1.0.0" } };
const work = () => ({
  kind: "verify",
  runtime: "node",
  project: {
    repository: "https://github.com/example/demo.git",
    commit: "a".repeat(40),
    testsAt: "b".repeat(40),
    files: [
      { path: "package.json", content: JSON.stringify(root) },
      { path: "index.js", content: "module.exports=1" },
      { path: "test.js", content: "// test\n" },
    ],
    packages: [fixture()],
    editable: ["index.js"],
    regression: { path: "test.js", includes: "expected 3" },
  },
  cases: [{ input: "test.js", expected: 1 }],
  candidates: [
    {
      name: "proposal",
      files: [{ path: "index.js", content: "module.exports=3" }],
    },
  ],
});
function temp(t) {
  const path = mkdtempSync(join(tmpdir(), "aw-npm-fixture-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("npm pins accept exact versions, paths and SHA-512 digests only", () => {
  assert.deepEqual(packagePins([pin]), [pin]);
  assert.deepEqual(importPackages(), {});
  for (const change of [
    { name: "@missing" },
    { name: "node_modules" },
    { version: "^1" },
    { integrity: "sha512-invalid" },
    { registry: "other" },
    { include: ["index.js"] },
    { include: ["package.json", "node_modules/x.js"] },
    { include: ["package.json", "test.node"] },
    { include: ["package.json", "package.json"] },
    { include: Array(33).fill("a.js") },
  ]) {
    assert.throws(() => packagePins([{ ...pin, ...change }]));
  }
  assert.throws(() => packagePins([pin, pin]), /duplicate/);
  assert.throws(() => packagePins([]));
  assert.throws(() => packagePins(Array(13).fill(pin)));
});
test("a tarball is authenticated before decoding and only selected regular files enter the job", (t) => {
  const cwd = temp(t);
  const files = fixture().files;
  mkdirSync(join(cwd, "package/lib"), { recursive: true });
  for (const f of files) writeFileSync(join(cwd, "package", f.path), f.content);
  writeFileSync(join(cwd, "package", "unselected.js"), "omitted");
  const bytes = Buffer.concat([
    ...createSync({ cwd, gzip: true }, ["package"]),
  ]);
  const sealed = { ...pin, integrity: integrity(bytes) };
  const pkg = inspectArchive(sealed, bytes);
  assert.deepEqual(
    pkg.files.sort((a, b) => a.path.localeCompare(b.path)),
    files,
  );
  assert.throws(() => inspectArchive(pin, bytes), /integrity mismatch/);
  assert.throws(
    () =>
      inspectArchive(
        { ...sealed, include: ["package.json", "absent.js"] },
        bytes,
      ),
    /Missing npm/,
  );
  assert.throws(
    () => inspectArchive(pin, Buffer.alloc(1024 * 1024 + 1)),
    /too large/,
  );
  const repeated = Buffer.concat([
    ...createSync({ cwd, gzip: true }, ["package", "package/package.json"]),
  ]);
  assert.throws(
    () => inspectArchive({ ...pin, integrity: integrity(repeated) }, repeated),
    /unique regular/,
  );
});
test("a flat package set resolves a second level or rejects the entire submission", () => {
  const a = fixture(pin.name, { helper: "~1.2.0" }),
    b = fixture("helper");
  assert.deepEqual(lockedPackages([b, a], root), [a, b]);
  assert.throws(() => lockedPackages([a], root), /Missing or incompatible/);
  assert.throws(
    () => lockedPackages([b, a], { dependencies: { [pin.name]: "2.x" } }),
    /incompatible/,
  );
  assert.throws(() => lockedPackages([fixture(), b], root), /Unused/);
  assert.throws(
    () => lockedPackages([{ ...a, name: "other" }, b], root),
    /mismatch/,
  );
  assert.throws(
    () => lockedPackages([{ ...a, files: [a.files[0]] }], root),
    /mismatch/,
  );
  assert.throws(
    () => lockedPackages([a, b], { dependencies: [] }),
    /Invalid package/,
  );
  assert.deepEqual(
    lockedPackages([fixture()], { devDependencies: root.dependencies }),
    [fixture()],
  );
  assert.throws(
    () =>
      lockedPackages(
        [
          {
            ...b,
            files: [...b.files, { path: "lib/run.js/inner.js", content: "ok" }],
          },
        ],
        root,
      ),
    /collision/,
  );
});
test("the prepared Point is shared across edits and invalidated by any change to package contents or integrity", () => {
  const spec = validate(work());
  assert.deepEqual(validate(spec), spec);
  const [baseline, candidate] = blocks(spec).map((b) => payload(spec, b).node);
  assert.equal(digest(baseline.workspace), digest(candidate.workspace));
  assert.notEqual(digest(baseline.variant), digest(candidate.variant));
  assert.deepEqual(baseline.workspace.packages, [fixture()]);
  const key = projectKey(baseline.workspace, 256);
  for (const change of [
    (p) => (p.integrity = integrity("other")),
    (p) => (p.files[0].content = "module.exports=8"),
  ]) {
    const draft = work();
    change(draft.project.packages[0]);
    const v = validate(draft);
    const current = payload(v, blocks(v)[0]).node.workspace;
    assert.notEqual(projectKey(current, 256), key);
  }
});
test("the guest writes read-only scoped package data, without creating script outputs", (t) => {
  const dir = join(temp(t), "workspace");
  const mask = process.umask(0o077);
  t.after(() => process.umask(mask));
  const spec = validate(work()),
    { workspace, variant } = payload(spec, blocks(spec)[0]).node;
  const write = materialize(dir, workspace);
  write(variant[0]);
  const base = join(dir, "node_modules", pin.name);
  assert.deepEqual(readdirSync(base).sort(), ["lib", "package.json"]);
  assert.equal(
    readFileSync(join(base, "lib/run.js"), "utf8"),
    fixture().files[0].content,
  );
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, "index.js")).mode & 0o777, 0o444);
  assert.equal(statSync(join(base, "lib/run.js")).mode & 0o777, 0o444);
  assert.equal(process.umask(), 0o077);
  assert.throws(
    () => write({ path: "node_modules/extra.js", content: "unused" }),
    /Invalid path/,
  );
  const variantChange = work();
  variantChange.candidates[0].files[0].path = "node_modules/extra.js";
  assert.throws(() => validate(variantChange), /Invalid project path/);
  assert.throws(
    () =>
      materialize(temp(t), {
        ...workspace,
        packages: [{ ...fixture(), name: "bad name" }],
      }),
    /Invalid package/,
  );
  assert.equal(process.umask(), 0o077);
});
test("all shipped dependency manifests name explicit versions and file selections", () => {
  const read = (name) =>
    JSON.parse(
      readFileSync(
        new URL("../examples/node/" + name + ".json", import.meta.url),
      ),
    );
  const all = [read("pino"), ...read("dependencies")];
  assert.equal(new Set(all.map((m) => m.repository)).size, 7);
  for (const m of all) assert.ok(packagePins(m.packages).length);
});
