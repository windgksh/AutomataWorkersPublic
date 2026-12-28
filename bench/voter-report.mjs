// Compare outbound ballots in the instrumented drills. The voting path
// from data host 1 to 2 remains enabled for the entire fourth term.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { median } from "../app/cli/matrix-receipts.mjs";

const outcomes = ["granted", "denied", "timeout", "error"];
const count = (rows, field) => rows.filter((r) => r[field]).length;
export function renewalStats(report) {
  assert.equal(
    report.final?.finished,
    22,
    "Expected a complete mixed workload",
  );
  const recovery = report.rejoins[2];
  assert.equal(recovery.primary, 1);
  assert.equal(recovery.term, 4);
  assert.equal(report.pausedWitness?.term, recovery.term);
  assert.equal(report.withoutWitness?.term, recovery.term);
  const totals = [],
    pair = [];
  for (const source of [1, 2]) {
    let requests = 0;
    for (const row of report.controllerEvents[source]) {
      if (row.event !== "renew-link") continue;
      requests++;
      const r = row.link;
      assert.deepEqual(Object.keys(r).sort(), [
        "elapsedMs",
        "outcome",
        "peer",
        "reused",
        "tlsMs",
      ]);
      assert.ok([3 - source, 3].includes(r.peer));
      assert.ok(outcomes.includes(r.outcome));
      assert.equal(typeof r.reused, "boolean");
      assert.ok(Number.isSafeInteger(r.elapsedMs) && r.elapsedMs >= 0);
      if (r.reused) assert.equal(r.tlsMs, 0);
      if (r.tlsMs === null) assert.ok(["timeout", "error"].includes(r.outcome));
      else
        assert.ok(
          Number.isSafeInteger(r.tlsMs) &&
            r.tlsMs >= 0 &&
            r.tlsMs <= r.elapsedMs,
        );
      totals.push(r);
      if (source === 1 && row.term === recovery.term && r.peer === 2)
        pair.push(r);
    }
    assert.ok(requests > 0, "Missing controller timings");
  }
  const granted = pair.filter((r) => r.outcome === "granted");
  assert.ok(granted.length, "No data-peer approvals recorded");
  return {
    recorded: totals.length,
    reused: count(totals, "reused"),
    dataPeer: pair.length,
    ...Object.fromEntries(
      outcomes.map((k) => [k, pair.filter((r) => r.outcome === k).length]),
    ),
    medianMs: median(granted.map((r) => r.elapsedMs)),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const inputs = process.argv.slice(2);
  const files = inputs.length
    ? inputs
    : ["links", "reuse", "reuse-repeat"].map(
        (name) => "results/controller-failover-" + name + ".json",
      );
  console.log(
    "Recorded and reused count all observed remote renewal calls across both hosts.",
  );
  console.log(
    "The remaining columns refer to host 1 contacting host 2 during term 4. Median covers approvals only.",
  );
  console.table(
    files.map((file) => ({
      file,
      ...renewalStats(JSON.parse(readFileSync(file, "utf8"))),
    })),
  );
}
