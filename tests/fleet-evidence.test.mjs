import test from "node:test";
import assert from "node:assert/strict";
import { compareFleet } from "../bench/fleet-report.mjs";
import { automatic, crossover } from "../bench/fleet-crossover.mjs";
import { digest } from "../app/shared/input.mjs";
import { json, uniqueHashes } from "./evidence-helpers.mjs";

const [before, after, cross] = ["before", "after", "crossover"].map((n) =>
  json("results/fleet-" + n + ".json"),
);

test("all 40 waves agree on the eight inputs, outcomes and patches and use distinct resources", () => {
  const deployed = json("results/fleet-automatic.json");
  const historical = compareFleet(before, after);
  const policy = crossover(cross);
  const groups = [
    automatic(deployed),
    historical.before,
    historical.after,
    policy.before,
    policy.after,
  ];
  assert.equal(new Set(groups.map((g) => g.inputResults)).size, 1);
  assert.equal(new Set(groups.map((g) => g.node)).size, 1);
  for (const g of groups) {
    assert.equal(g.projects, 8);
    assert.equal(g.jobs, 64);
    assert.equal(g.vms, 192);
    assert.equal(g.disks, 192);
    assert.equal(g.pairs.length, 4);
    assert.ok(g.rows.every((r) => r.leaseMs * 256 === r.assignedMiBMs));
  }
  const trials = [before, after, cross, deployed].flatMap((x) => x.trials);
  const jobs = trials.flatMap((t) => t.receipt.projects);
  uniqueHashes(
    jobs.map((j) => j.id),
    320,
  );
  for (const k of ["vm", "disk"])
    uniqueHashes(
      jobs.flatMap((j) => j.rows.map((a) => a[k])),
      960,
    );
  for (const hosts of [1, 2]) {
    const rows = policy.pairs.filter((p) => p.hosts === hosts);
    assert.deepEqual(
      rows.map((r) => r.first).sort((a, b) => a - b),
      [0, 0, 15000, 15000],
    );
  }
  const projects = json("examples/node/patches.json").slice(0, 8);
  const expected = projects.flatMap((p) => Object.values(p.tests));
  assert.equal(expected.length, 22);
  assert.equal(
    expected.reduce((x, y) => x + y, 0),
    385,
  );
  for (const t of trials)
    assert.equal(
      t.receipt.projects.reduce((sum, p) => sum + p.fileRuns, 0),
      66,
    );
});

test("a manual override or the wrong number of serving hosts invalidates the default run", () => {
  for (const change of [
    (r) => {
      delete r.automatic;
    },
    (r) => {
      r.projects[0].submittedSpec = "f".repeat(64);
    },
    (r) => {
      r.projects[1].rows[1].windowMs = 0;
    },
    (r) => {
      r.windowMs = 0;
    },
  ]) {
    const { checksum, ...body } = json("results/fleet-automatic.json");
    const { checksum: old, ...r } = body.trials[0].receipt;
    change(r);
    body.trials[0].receipt = { ...r, checksum: digest(r) };
    assert.throws(() => automatic({ ...body, checksum: digest(body) }));
  }
});

test("tampered policy, receipts, resources, counters and comparison order fail validation even after resealing", () => {
  for (const change of [
    (t) => t.reverse(),
    (t) => {
      t[0].receipt.projects[0].rows[0].windowMs = 15000;
    },
    (t) => {
      t[0].receipt.projects[0].submittedSpec = "4".repeat(64);
    },
    (t) => {
      t[0].receipt.projects[2].patch = "a".repeat(64);
    },
    (t) => {
      t[0].receipt.projects[4].rows[1].vm = t[1].receipt.projects[4].rows[1].vm;
    },
    (t) => {
      t[0].receipt.projects[1].rows[2].reclaimedAt = 0;
    },
    (t) => {
      t[2].receipt.usage.leaseMs += 1;
    },
    (t) => {
      t[1].receipt.profile[0].version = "v9.0.1";
    },
    (t) => {
      delete t[0].measurements[0].txBytes;
    },
    (t) => {
      t[1].measurements[0].busyTicks = t[1].measurements[0].cpuTicks + 1;
    },
    (t) => {
      t[0].measurements[0].windowMs = 1;
    },
  ]) {
    const { checksum, ...body } = structuredClone(cross);
    change(body.trials);
    for (const t of body.trials) {
      const { checksum, ...receipt } = t.receipt;
      t.receipt.checksum = digest(receipt);
    }
    assert.throws(() => crossover({ ...body, checksum: digest(body) }));
  }
  assert.throws(() => crossover({ ...cross, checksum: "0".repeat(64) }));
});
