import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MiB } from "virtax";
import { digest } from "../shared/input.mjs";
import { NODE_ABI, NODE_MIN_MIB } from "../shared/node-project.mjs";

export const nodeImage =
  "docker.io/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";
export const nodeVersion = "v22.24.0";
const runner = readFileSync(
  new URL("./node-guest.mjs", import.meta.url),
  "utf8",
);
const harness = digest(runner);
const timed = (ms) => ({ signal: AbortSignal.timeout(ms) });
export function projectKey(workspace, memory) {
  return digest({
    abi: NODE_ABI,
    image: nodeImage,
    harness,
    memory,
    workspace,
  });
}
export async function captureNode(r, labels) {
  const c = r.c;
  const image = await c.image.oci(nodeImage, {
    labels,
    architecture: "x86-64",
    ...timed(120000),
  });
  const base = await c.machine.create({
    labels,
    from: image,
    cpus: 1,
    memory: MiB(r.memory),
    command: ["/bin/sh"],
    args: [
      "-ec",
      "until test -e /tmp/aw-start; do sleep 0.03; done; ulimit -c 0; ulimit -n 192; ulimit -f 4096; exec /usr/local/bin/node /tmp/aw-node.mjs",
    ],
  });
  await c.machine.until(base, "running", timed(20000));
  for (const [path, value] of [
    ["/tmp/aw-node.mjs", runner],
    ["/tmp/aw-start", "ready"],
  ]) {
    const f = await c.machine.fs.write(base, path, Buffer.from(value), {
      mode: 0o600,
    });
    if (f.size !== Buffer.byteLength(value)) throw Error("node_upload");
  }
  const check = await c.machine.exec(
    base,
    [
      "/bin/sh",
      "-ec",
      'set -o pipefail; test -z "$(ip route show default)"; test -z "$(ip -6 route show default)"; ip link show | awk \'/^[0-9]+:/ && $2 != "lo:" && /[<,]UP[,>]/ {exit 1}\'; for i in $(seq 1 100); do if [ -s /tmp/aw-loaded ]; then sync; cat /tmp/aw-loaded; exit 0; fi; sleep 0.1; done; exit 55',
    ],
    { timeout: 14, ...timed(16000) },
  );
  if (
    check.code !== 0 ||
    new TextDecoder().decode(check.output).trim() !== nodeVersion
  )
    throw Error("node_setup");
  const point = await c.machine.capture(
    base,
    { labels },
    { wait: true, ...timed(45000) },
  );
  await r.remove(base);
  return point;
}

// A project is always a child of the local, preloaded runtime, never a
// descendant of another project or of a child that has executed user code.
export async function captureTree(r, labels, workspace) {
  const c = r.c;
  const disk = await c.disk.copy(r.nodePoint.disks.boot, {
    labels,
    wait: true,
    ...timed(18000),
  });
  const from = await c.image.point(r.nodePoint, { disk, ...timed(10000) });
  const vm = await c.machine.create({ from, labels });
  if (Number(vm.memory) !== r.memory * 1024 * 1024)
    throw Error("node_memory_mismatch");
  await c.machine.until(vm, "running", timed(20000));
  const tree = Buffer.from(JSON.stringify(workspace));
  const f = await c.machine.fs.write(vm, "/tmp/aw-tree.json", tree, {
    mode: 0o600,
  });
  if (f.size !== tree.length) throw Error("node_upload");
  await c.machine.fs.write(vm, "/tmp/aw-mount", "ready");
  const done = await c.machine.exec(
    vm,
    [
      "/bin/sh",
      "-ec",
      "for i in $(seq 1 100); do if test -s /tmp/aw-ready; then sync; cat /tmp/aw-ready; exit 0; fi; sleep 0.05; done; exit 55",
    ],
    { timeout: 8, ...timed(11000) },
  );
  if (
    done.code !== 0 ||
    new TextDecoder().decode(done.output).trim() !== nodeVersion
  )
    throw Error("node_project_setup");
  const point = await c.machine.capture(
    vm,
    { labels },
    { wait: true, ...timed(45000) },
  );
  await r.remove(vm);
  return point;
}

// A Point can serve many independent variants. The first borrower owns one
// memory reservation for the build, then its clone, never both at once.
// Keep references until task disposal and collect only wholly idle Points.
export class ProjectPoints {
  constructor(
    runtime,
    {
      capture = captureTree,
      now = () => performance.now(),
      idleMs = 90000,
      keep = 2,
      replayMs = 15000,
    } = {},
  ) {
    this.runtime = runtime;
    this.capture = capture;
    this.now = now;
    this.idleMs = idleMs;
    this.keep = keep;
    this.replayMs = Math.min(replayMs, idleMs);
    this.entries = new Map();
    this.scopes = new Set();
  }
  async acquire(node, { scope, phase, job } = {}) {
    const r = this.runtime;
    if (node?.abi !== NODE_ABI || r.memory < NODE_MIN_MIB)
      throw Error("node_abi");
    const key = projectKey(node.workspace, r.memory);
    const retention = node.replayWindowMs ?? this.replayMs;
    if (!Number.isSafeInteger(retention) || retention < 0 || retention > 15000)
      throw Error("invalid_replay_window");
    if (node.direct) {
      if (node.workspace.editable.length || node.variant.length || !r.nodePoint)
        throw Error("node_direct_requires_suite");
      return { key, point: r.nodePoint, cache: "direct", release() {} };
    }
    // The content key stays reproducible from the input. The cache lookup
    // also includes the submission owner to avoid cross-member Point hits.
    const lookup = scope ? digest([scope, key]) : key;
    let entry = this.entries.get(lookup);
    const cache = entry ? (entry.point ? "hit" : "joined") : "built";
    if (!entry) {
      const id = randomUUID(),
        labels = {
          ...r.labels,
          awrole: "project",
          awruntime: "node",
          awslot: id,
        };
      entry = { key, lookup, id, labels, refs: 0, last: this.now() };
      this.entries.set(lookup, entry);
      this.scopes.add(id);
      entry.ready = Promise.resolve()
        .then(() => this.capture(r, labels, node.workspace))
        .then((point) => {
          entry.point = point;
          return point;
        })
        .catch(async (error) => {
          this.entries.delete(lookup);
          await this.remove(entry);
          throw error;
        });
    }
    entry.refs++;
    try {
      const point = await entry.ready;
      return {
        key,
        point,
        cache,
        release: () => {
          entry.refs--;
          entry.last = this.now();
          // Only the pristine source Point can wait for the next phase.
          // This runs *after* the borrower's VM and disk have been removed.
          if (
            job &&
            node.workspace.editable.length &&
            (phase === "baseline" || phase === "candidate")
          )
            entry.followup = {
              job,
              until: entry.last + Math.min(retention, this.idleMs),
            };
          else if (phase === "replay" && entry.followup?.job === job)
            entry.followup = null;
        },
      };
    } catch (error) {
      entry.refs--;
      throw error;
    }
  }
  async remove(entry) {
    try {
      await this.runtime.clean(entry.labels, true);
      this.scopes.delete(entry.id);
    } catch {
      this.failed = true;
      throw Error("cleanup_pending");
    }
  }
  async sweep(pressure, known, points) {
    if (this.failed) throw Error("cleanup_pending");
    const now = this.now();
    const ceiling = Math.max(
      this.keep,
      Math.min(8, this.runtime.budget?.capacity ?? this.keep),
    );
    let changed = false,
      held = 0;
    for (const e of [...this.entries.values()]
      .filter((e) => e.point && !e.refs)
      .sort((a, b) => b.last - a.last)) {
      // Deleting another Point yielded to the event loop. A new borrower
      // can now hold an entry that was idle at the start of this scan.
      if (e.refs || this.entries.get(e.lookup) !== e) continue;
      const missing =
        known.has(e.point.id) && !points.some((p) => p.id === e.point.id);
      if (
        !pressure &&
        !missing &&
        now - e.last < this.idleMs &&
        (held < this.keep || (held < ceiling && e.followup?.until > now))
      ) {
        held++;
        continue;
      }
      this.entries.delete(e.lookup);
      await this.remove(e);
      changed = true;
    }
    return changed;
  }
  report() {
    return [...this.entries.values()].map((e) => ({
      key: e.key,
      point: e.point?.id ?? null,
      borrowers: e.refs,
      idleMs: e.refs ? 0 : Math.round(this.now() - e.last),
      replayWindowMs: Math.max(
        0,
        Math.ceil((e.followup?.until ?? 0) - this.now()),
      ),
      ttlMs: this.idleMs,
      version: nodeVersion,
    }));
  }
}
