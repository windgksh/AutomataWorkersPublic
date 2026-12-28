// Each matched pair runs the same eight pinned repositories on the same
// serving hosts. Alternate the order within each host count. Profile, raw
// leases and host-wide counters are retained, including slower trials.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareFleet, verifyFleet } from "./fleet-report.mjs";
import { digest } from "../app/shared/input.mjs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const seal = (body) => ({ ...body, checksum: digest(body) });
export function crossover(record) {
  const { checksum, ...body } = record;
  assert.equal(checksum, digest(body));
  assert.equal(body.version, 1);
  assert.equal(body.trials.length, 16);
  const submitted = new Map();
  for (const [i, trial] of body.trials.entries()) {
    const r = trial.receipt;
    const step = Math.floor(i / 2);
    const shortFirst = step % 4 < 2;
    const ms = shortFirst === (i % 2 === 0) ? 0 : 15000;
    assert.equal(r.automatic, undefined);
    assert.equal(r.windowMs, ms);
    for (const p of r.projects) {
      const key = ms + "/" + p.repository;
      assert.match(p.submittedSpec, /^[a-f0-9]{64}$/);
      if (submitted.has(key)) assert.equal(p.submittedSpec, submitted.get(key));
      submitted.set(key, p.submittedSpec);
      for (const a of p.rows) assert.equal(a.windowMs, ms);
    }
  }
  assert.equal(new Set(submitted.values()).size, 16);
  const cohort = (ms) =>
    seal({
      version: 1,
      trials: body.trials.filter((x) => x.receipt.windowMs === ms),
    });
  const summary = compareFleet(cohort(0), cohort(15000));
  const pairs = summary.before.rows.map((base, i) => {
    const enhanced = summary.after.rows[i];
    assert.equal(base.hosts, enhanced.hosts);
    const delta = (key) => enhanced[key] - base[key];
    return {
      hosts: base.hosts,
      first: body.trials[i * 2].receipt.windowMs,
      elapsedDeltaMs: delta("elapsedMs"),
      leaseDeltaMs: delta("leaseMs"),
      buildDelta: delta("builds"),
    };
  });
  return { ...summary, pairs };
}
// A separate run after the choice of defaults. This is a deployment check,
// not another randomized comparison. Do not mix it into the policy pairs.
export function automatic(record) {
  const summary = verifyFleet(record);
  for (const { receipt: r } of record.trials) {
    assert.equal(r.automatic, true);
    const ms = r.hosts === 1 ? 15000 : 0;
    assert.equal(r.windowMs, ms);
    for (const p of r.projects) {
      assert.equal(p.submittedSpec, p.spec);
      for (const a of p.rows) assert.equal(a.windowMs, ms);
    }
  }
  return summary;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, path, ...extra] = process.argv.slice(2);
  assert.equal(extra.length, 0);
  if (mode === "--pack") {
    const files = readdirSync(path)
      .filter((f) => f.endsWith(".json"))
      .sort();
    assert.deepEqual(
      files,
      Array.from(
        { length: 16 },
        (_, i) => String(i + 1).padStart(2, "0") + ".json",
      ),
    );
    const body = seal({
      version: 1,
      trials: files.map((name) => read(join(path, name))),
    });
    crossover(body);
    console.log(JSON.stringify(body));
  } else if (mode === "--summary" && !path) {
    console.log(
      JSON.stringify(
        crossover(
          read(new URL("../results/fleet-crossover.json", import.meta.url)),
        ),
        null,
        2,
      ),
    );
  } else if (mode === "--automatic" && !path) {
    console.log(
      JSON.stringify(
        automatic(
          read(new URL("../results/fleet-automatic.json", import.meta.url)),
        ),
        null,
        2,
      ),
    );
  } else throw Error("Use --pack RAW_DIRECTORY, --summary or --automatic");
}
