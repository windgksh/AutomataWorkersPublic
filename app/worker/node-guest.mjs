// Executed inside the immutable Node Linux guest. The only code that runs
// before capture is this harness and Node built-ins. Never import a project
// module into the listener or preload user data as JavaScript.
import { gunzipSync } from "node:zlib";
import { createServer } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { run } from "node:test";
import { pathToFileURL } from "node:url";

const tidy = (s, n = 800) =>
  String(s ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .slice(0, n)
    .toWellFormed();
const empty = () => ({
  tests: 0,
  passed: 0,
  failed: 0,
  cancelled: 0,
  skipped: 0,
  todo: 0,
});

export async function runFile(root, file, ms) {
  const start = performance.now(),
    cpu = process.cpuUsage();
  const path = join(root, file);
  let counts,
    ok = false,
    failed = false,
    load = false,
    diagnostic = "",
    stderr = "",
    timedOut = false,
    summary;
  const names = new Set();
  const ids = createHash("sha256");
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  try {
    // One fresh process per file, one VM per batch. The fixed parent observes
    // runner events, not TAP-looking strings printed by the program under test.
    for await (const { type, data: d } of run({
      files: [path],
      concurrency: 1,
      isolation: "process",
      signal: controller.signal,
      timeout: ms,
    })) {
      if (type === "test:stderr") stderr = tidy(stderr + d.message, 900);
      if (type === "test:summary") {
        if (d.file === path) {
          counts = d.counts;
          ok = d.success === true;
        } else if (!d.file) summary = d.success;
      }
      if (type === "test:pass" || type === "test:fail") {
        ids.update(
          JSON.stringify([d.file, d.name, d.line, d.column, d.nesting]) + "\n",
        );
        if (type === "test:fail") {
          failed = true;
          const e = d.details?.error;
          if (e?.failureType === "testTimeoutFailure") timedOut = true;
          if (
            e?.exitCode === 1 &&
            ["testCodeFailure", "subtestsFailed"].includes(e?.failureType)
          )
            load = true;
          // Multiple leaf tests can fail before the target regression runs.
          // Store runner names separately from arbitrary stdout/stderr.
          if (e?.failureType !== "subtestsFailed" && names.size < 8) {
            const name = tidy(d.name, 200).trim();
            if (name) names.add(name);
          }
          if (!diagnostic)
            diagnostic = tidy(
              d.name +
                " · " +
                (e?.cause?.message ?? e?.message ?? "test failure"),
              650,
            );
        }
      }
    }
  } catch (e) {
    diagnostic = tidy(e.message);
    failed = true;
  } finally {
    clearTimeout(timer);
  }
  const values = empty();
  for (const k of Object.keys(values)) values[k] = counts?.[k] ?? 0;
  const finished = counts && values.tests > 0 && typeof summary === "boolean";
  const status = timedOut
    ? "timeout"
    : !finished
      ? load && /\b\w*Error: /.test(stderr)
        ? "load_error"
        : "invalid"
      : ok &&
          summary &&
          !failed &&
          !values.skipped &&
          !values.todo &&
          !values.cancelled
        ? "passed"
        : values.failed
          ? "failed"
          : "invalid";
  const log =
    status === "passed"
      ? ""
      : tidy(
          status === "timeout"
            ? "File deadline exceeded"
            : !counts
              ? stderr + "\n" + diagnostic
              : diagnostic + "\n" + stderr,
          1000,
        ).trim();
  const used = process.cpuUsage(cpu);
  return {
    ok: true,
    value: {
      file,
      ...values,
      status,
      identities: ids.digest("hex"),
      ...(status === "failed" && names.size
        ? { failedNames: [...names].slice(0, values.failed) }
        : {}),
    },
    log,
    pid: process.pid,
    durationMs: Math.round(performance.now() - start),
    cpuMs: Math.round((used.user + used.system) / 1000),
    peakKiB: process.resourceUsage().maxRSS,
  };
}
// A private operator umask must not leave 0600/0400 files that the
// unprivileged test process cannot read. The writes below are synchronous.
// Restore the caller's umask even when the workspace cannot be built.
function asGuestInput(fn) {
  const mask = process.umask(0o022);
  try {
    return fn();
  } finally {
    process.umask(mask);
  }
}
export function materialize(root, workspace) {
  const write = asGuestInput(() => prepareFiles(root, workspace));
  return (file) => asGuestInput(() => write(file));
}
function prepareFiles(root, { files, editable, packages = [] }) {
  const filename = (path, base = root) => {
    if (
      typeof path !== "string" ||
      !path
        .split("/")
        .every(
          (p) =>
            /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,78}$/.test(p) &&
            p.toLowerCase() !== "node_modules",
        )
    )
      throw Error("Invalid path");
    return join(base, path);
  };
  mkdirSync(root, { recursive: true, mode: 0o755 });
  for (const path of [...files.map((f) => f.path), ...editable])
    mkdirSync(dirname(filename(path)), { recursive: true, mode: 0o755 });
  let expanded = 0;
  const write = (f) => {
    const content =
      f.encoding === "gzip-base64"
        ? gunzipSync(Buffer.from(f.content, "base64"), {
            maxOutputLength: 1024 * 1024,
          })
        : f.content;
    if (f.encoding && (expanded += content.length) > 2 * 1024 * 1024)
      throw Error("Invalid fixture size");
    writeFileSync(filename(f.path), content, {
      mode: f.executable === true ? 0o555 : 0o444,
      flag: "wx",
    });
  };
  for (const f of files) write(f);
  // This is the only writer allowed to enter node_modules. Bytes are data
  // until after the VM has been cloned and the launcher has dropped to nobody.
  for (const pkg of packages) {
    if (
      typeof pkg.name !== "string" ||
      !/^(?:@[a-z0-9][a-z0-9_.-]{0,78}\/)?[a-z0-9][a-z0-9_.-]{0,78}$/.test(
        pkg.name,
      ) ||
      pkg.name.split("/").includes("node_modules")
    )
      throw Error("Invalid package name");
    const base = join(root, "node_modules", pkg.name);
    for (const f of pkg.files) {
      const path = filename(f.path, base);
      mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
      writeFileSync(path, f.content, { mode: 0o444, flag: "wx" });
    }
  }
  return write;
}
function prepareTree(workspace) {
  const { editable, tests } = workspace;
  const root = "/work",
    write = materialize(root, workspace);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
  });
  process.chdir(root);
  return { root, editable, tests, write };
}

// The pristine runtime already listens on loopback. For a read-only single
// batch the workspace and request arrive together over the Virtax tunnel.
// A reusable capture materializes the files first and keeps this socket idle.
async function serve() {
  let tree;
  let taken = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (taken) {
      socket.destroy();
      return;
    }
    taken = true;
    server.close();
    socket.on("error", () => socket.destroy());
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (part) => {
      data += part;
      if (data.length > 512 * 1024) socket.destroy();
    });
    socket.on("end", async () => {
      try {
        const { workspace, variant, inputs, timeout } = JSON.parse(data);
        if (tree ? workspace !== undefined : workspace?.editable?.length !== 0)
          throw Error("Unexpected workspace");
        const { root, editable, tests, write } = tree ?? prepareTree(workspace);
        if (
          !Array.isArray(variant) ||
          variant.length !== editable.length ||
          !editable.every((p) => variant.some((f) => f.path === p)) ||
          !Array.isArray(inputs) ||
          !inputs.length ||
          inputs.length > tests.length ||
          !inputs.every((path) => tests.includes(path)) ||
          !Number.isInteger(timeout) ||
          timeout < 1 ||
          timeout > (editable.length ? 10 : 30) ||
          timeout * inputs.length > 320
        )
          throw Error("Invalid batch");
        for (const f of variant) write(f);
        process.setgroups([]);
        process.setgid(65534);
        process.setuid(65534);
        if (process.getuid() !== 65534 || process.getgid() !== 65534)
          throw Error("Guest user");
        for (const path of inputs) {
          if (socket.destroyed) break;
          const row = await runFile(root, path, timeout * 1000);
          socket.write(JSON.stringify(row) + "\n");
        }
        socket.end();
      } catch {
        socket.destroy();
      }
    });
  });
  server.listen(17777, "127.0.0.1", () =>
    writeFileSync("/tmp/aw-loaded", process.version, { flag: "wx" }),
  );
  while (!taken) {
    if (existsSync("/tmp/aw-mount")) {
      tree = prepareTree(JSON.parse(readFileSync("/tmp/aw-tree.json", "utf8")));
      unlinkSync("/tmp/aw-tree.json");
      writeFileSync("/tmp/aw-ready", process.version, { flag: "wx" });
      break;
    }
    await pause(30);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // Exercise the bundled framework and executable before capturing the
  // shared runtime. Only our fixed smoke test is present in this image.
  const probe = "aw-selftest.mjs";
  writeFileSync(
    "/tmp/" + probe,
    "import {test} from 'node:test';test('Node ready',t=>t.assert.equal(2+2,4));",
    { flag: "wx" },
  );
  const row = await runFile("/tmp", probe, 9000);
  unlinkSync("/tmp/" + probe);
  if (row.value.status !== "passed" || row.value.passed !== 1)
    throw Error("Node probe failed");
  await serve();
}
