// Re-open local journals, rederive each row and compare it with the live
// capture before exporting. This command never touches the running cluster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { digest } from "../app/shared/input.mjs";
import { uuid } from "../app/shared/wire.mjs";
import { read, readMatrix } from "./matrix-reader.mjs";
import { measure } from "./node-pressure.mjs";
import { checkMap, workers, windows } from "./adaptive-work.mjs";
import { orders, summarize } from "./compare-admission.mjs";

function requireShape(policy, n) {
  assert.deepEqual(Object.keys(policy).sort(), workers);
  for (const id of workers) {
    const p = policy[id];
    assert.equal(p.adaptive, n === "auto");
    assert.equal(p.vmMiB, 256);
    assert.equal(p.budgetMiB, n === 4 ? 1024 : 2048);
    assert.ok(Number.isSafeInteger(p.revision) && p.revision > 0);
  }
}

export function rebuild(id, root = ".aw") {
  assert.ok(uuid(id), "Supply a local study UUID");
  const parent = join(root, "comparisons", id);
  const load = (file) => read(join(parent, file));
  const log = readFileSync(join(parent, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  const { kind, source } = log[0];
  assert.ok(["github", "mixed"].includes(kind));
  const { baseline, rounds } = log[1],
    { restored } = log.at(-1);
  assert.deepEqual(rounds, orders);
  requireShape(baseline, "auto");
  requireShape(restored, "auto");
  const seeds = read(
    new URL("../results/node-matrix.json", import.meta.url),
  ).inputs;
  const recover = (key) => readMatrix(key, join(root, "matrices"));
  if (kind === "github") measure(recover(source), seeds);
  const checkpoints = log.filter((row) => row.index !== undefined);
  const completed = log.filter((row) => row.wave !== undefined);
  assert.equal(checkpoints.length, 18);
  assert.equal(completed.length, 18);
  const keys = new Set();
  let previous = baseline;
  const runs = orders.flat().map((n, index) => {
    const i = index + 1;
    const get = (file) => load(join(String(i), file + ".json"));
    const { targets } = checkpoints[index];
    assert.equal(checkpoints[index].index, i);
    assert.deepEqual(completed[index], { slots: n, wave: i });
    requireShape(targets, n);
    for (const id of workers)
      assert.ok(targets[id].revision >= previous[id].revision);
    previous = targets;
    const policy = workers.map((id) => targets[id]);
    let begin, checked, key;
    if (kind === "github") {
      const wave = get("wave");
      assert.deepEqual(wave.targets, targets);
      key = wave.id;
      const original = recover(key);
      const data = measure(original, seeds, n === "auto");
      assert.equal(data.slots, n === 4 ? 8 : 16);
      begin = Math.min(...original.jobs.map((j) => Date.parse(j.created)));
      checked = {
        input: digest(seeds),
        elapsedMs: data.elapsedMs,
        peak: data.peakLeases,
        rows: data.rows,
        failures: data.failures,
      };
    } else {
      const job = get("job");
      key = get("receipt").id;
      assert.ok(uuid(key) && job.id === key);
      assert.deepEqual(get("request").policy, policy);
      begin = Date.parse(job.created);
      checked = {
        ...checkMap(job),
        policy: policy.map(({ vmMiB, budgetMiB, adaptive }) => ({
          vmMiB,
          budgetMiB,
          adaptive,
        })),
      };
    }
    assert.ok(!keys.has(key));
    keys.add(key);
    const measured = {
      ...checked,
      windows: windows(get("hosts"), begin, checked.elapsedMs, policy),
      idle: true,
    };
    assert.ok(
      digest(get("report")) === digest(measured),
      "Trial " + i + " changed",
    );
    return {
      mode: n === "auto" ? "adaptive" : n === 4 ? "fixed8" : "fixed16",
      ...measured,
    };
  });
  for (const id of workers)
    assert.ok(restored[id].revision >= previous[id].revision);
  const report = { version: 1, kind, groups: summarize(runs), runs };
  assert.ok(digest(report) === digest(load("report.json")), "Summary changed");
  return report;
}

// One line per lease and host reading so a diff identifies the exact sample.
export function serialize(report) {
  const result =
    JSON.stringify(report, null, 2).replace(
      /\{\n +"(?:job|group|ms)": [^{}]+?\n +\}/g,
      (s) => JSON.stringify(JSON.parse(s)),
    ) + "\n";
  assert.deepEqual(JSON.parse(result), report);
  assert.doesNotMatch(
    result,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-|\/Users\/|(?:\d{1,3}\.){3}\d+|root@|\/home\/|mch_|dsk_|pnt_|password|DEV_SERVER|api.?key|https?:\/\/|\/var\/|\/private\//i,
  );
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { values } = parseArgs({ options: { study: { type: "string" } } });
  process.stdout.write(serialize(rebuild(values.study)));
}
