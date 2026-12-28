// Explicit, dedicated two-worker experiment. Never change per-VM memory.
// Ordinary runs do not call this program or alter the operator's limits.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { read, readMatrix } from "./matrix-reader.mjs";
import { measure, report } from "./node-pressure.mjs";

export const rounds = [
  [8, 6, 4],
  [6, 4, 8],
  [4, 8, 6],
  [8, 4, 6],
  [4, 6, 8],
  [6, 8, 4],
];
const workers = ["worker-1", "worker-2"];
const count = (n) => (n === "auto" ? 8 : n);
const shape = (t, n) =>
  t?.vmMiB === 256 &&
  t.budgetMiB === 256 * count(n) &&
  !!t.adaptive === (n === "auto");
async function snapshot() {
  const state = await api("status", undefined, { retryRead: true });
  const info = diagnose(state, { dual: true, node: true, idle: true });
  const targets = Object.fromEntries(
    state.worker.nodes.map((n) => [n.id, n.limits?.target]),
  );
  const ready =
    info.ok &&
    info.workers.length === 2 &&
    info.workers.every(
      (w) =>
        w.vmMiB === 256 &&
        w.budgetMiB === 256 * (w.slotCeiling ?? w.slots) &&
        shape(targets[w.id], w.adaptive ? "auto" : w.slots) &&
        (!w.adaptive || w.cpuWait !== null),
    );
  return { ready, targets };
}
const update = (id, value) => api("workers/" + id + "/limits", value);

export async function sweep({
  inspect = snapshot,
  change = update,
  pause = wait,
  record,
  run,
  stopping = () => false,
  orders = rounds,
  initial = 8,
}) {
  assert.ok(
    [8, "auto"].includes(initial) &&
      orders.length > 0 &&
      orders.flat().every((n) => [4, 6, 8, "auto"].includes(n)),
  );
  const first = await inspect();
  const baseline = first.targets;
  assert.ok(
    first.ready &&
      workers.every(
        (id) =>
          shape(baseline[id], initial) &&
          Number.isSafeInteger(baseline[id].revision),
      ),
    "Use " +
      (initial === "auto" ? "adaptive" : "fixed") +
      " mode on two dedicated idle Node workers with eight 256 MiB slots each",
  );
  const owned = structuredClone(baseline);
  const pending = {};
  const ids = [];
  record({ baseline, rounds: orders });
  async function settled() {
    for (let i = 0; i < 70; i++) {
      const { targets, ready } = await inspect();
      assert.deepEqual(
        targets,
        owned,
        "Worker limits changed outside this experiment",
      );
      if (ready) return;
      await pause(1000);
    }
    throw Error("Worker limits or queue did not settle");
  }
  const original = (id, current) =>
    shape(current, initial) && !!current.learned === !!baseline[id].learned;
  async function restore(id) {
    // A timed-out write may already have committed. Restore only revisions
    // requested by this process. A newer operator decision wins.
    for (let i = 0; i <= 5; i++) {
      try {
        const current = (await inspect()).targets[id];
        if (original(id, current)) return;
        if (i === 5) break;
        if (
          !isDeepStrictEqual(current, owned[id]) &&
          !(pending[id] && isDeepStrictEqual(current, pending[id]))
        )
          break;
        await change(id, { ...baseline[id], revision: current.revision });
      } catch {
        /* Re-read after a lost acknowledgement. */
      }
      await pause(750);
    }
    throw Error("Check the current budget on " + id + " before resuming");
  }
  try {
    for (const n of orders.flat()) {
      await settled();
      if (stopping()) throw Error("Stopped before the next run");
      for (const id of workers) {
        const previous = owned[id];
        if (shape(previous, n) && !previous.learned) continue;
        const request = {
          ...previous,
          budgetMiB: count(n) * 256,
          ...(previous.learned !== undefined ? { learned: false } : {}),
          ...(previous.adaptive !== undefined || n === "auto"
            ? { adaptive: n === "auto" }
            : {}),
        };
        record({ id, request });
        pending[id] = { ...request, revision: previous.revision + 1 };
        let applied;
        try {
          applied = await change(id, request);
        } catch (e) {
          // A rejected write gives us no ownership of that revision, even
          // if a second operator happened to request the same number.
          if (e.status >= 400 && e.status < 500 && e.status !== 408)
            delete pending[id];
          throw e;
        }
        assert.equal(applied.maxVMs, count(n));
        assert.equal(applied.revision, pending[id].revision);
        owned[id] = pending[id];
        delete pending[id];
      }
      await settled();
      if (stopping()) throw Error("Stopped before submission");
      const wave = await run(n, structuredClone(owned));
      record({ slots: n, wave });
      ids.push(wave);
    }
  } finally {
    const restored = await Promise.allSettled(workers.map(restore));
    const errors = restored
      .filter((r) => r.status === "rejected")
      .map((r) => r.reason.message);
    assert.ok(!errors.length, errors.join(". "));
    for (let i = 0; i < 70; i++) {
      const { ready, targets } = await inspect();
      if (ready && workers.every((id) => original(id, targets[id]))) {
        record({ restored: targets });
        break;
      }
      if (i === 69)
        throw Error("Verify idle status and both budgets before resuming");
      await pause(1000);
    }
  }
  return ids;
}

async function main() {
  const { values: o } = parseArgs({
    options: { reuse: { type: "string" }, run: { type: "boolean" } },
  });
  if (!o.run) {
    console.log(
      JSON.stringify(
        {
          submitted: false,
          slotsPerHost: rounds,
          vmMiB: 256,
          taskVMs: 1152,
          usage:
            "On dedicated, idle development hosts only. Changes both worker budgets. Run node bench/node-sweep.mjs --reuse WAVE_ID --run",
        },
        null,
        2,
      ),
    );
    return;
  }
  assert.ok(o.reuse, "Specify a complete --whole suite wave with --reuse");
  const corpus = read(
    new URL("../results/node-matrix.json", import.meta.url),
  ).inputs;
  measure(readMatrix(o.reuse), corpus);
  const dir = join(".aw", "sweeps", randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  console.error("Study directory", dir);
  const record = (entry) =>
    appendFileSync(join(dir, "journal.jsonl"), JSON.stringify(entry) + "\n", {
      mode: 0o600,
    });
  record({ source: o.reuse });
  let cancelled = false;
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => {
      cancelled = true;
    });
  const script = fileURLToPath(
    new URL("../app/cli/node-matrix.mjs", import.meta.url),
  );
  async function run(slots) {
    const args = [script, "--whole", "--reuse", o.reuse, "--run", "--json"];
    const { stdout } = await promisify(execFile)(process.execPath, args, {
      timeout: 600000,
    }).catch((error) => {
      // A complete wave with a failed project returns 1. Incomplete or
      // interrupted waves are errors even if stdout contains a partial report.
      if (error.code === 1 && error.stdout) return error;
      throw Error(
        "Matrix command interrupted. Check the queue and local journals",
      );
    });
    const { id } = JSON.parse(stdout);
    const result = measure(readMatrix(id), corpus);
    assert.equal(result.slots, slots * 2);
    console.error(
      "Fleet slots",
      result.slots,
      "elapsed ms",
      result.elapsedMs,
      "tests passed",
      result.passed,
      "wave",
      id,
    );
    return id;
  }
  const ids = await sweep({ run, record, stopping: () => cancelled });
  const result = report(ids);
  const output = join(dir, "report.json");
  writeFileSync(output, JSON.stringify(result, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    JSON.stringify(
      { output, taskVMs: result.taskVMs, groups: result.groups },
      null,
      2,
    ),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((e) => {
    console.error(e.message.slice(0, 300));
    process.exitCode = 2;
  });
}
