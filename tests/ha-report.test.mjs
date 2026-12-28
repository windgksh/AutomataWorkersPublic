import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renewalStats } from "../bench/voter-report.mjs";
import { grantMs } from "../app/ha/lease.mjs";
import { experiment } from "../examples/point-isolation.mjs";
const load = (name) =>
  JSON.parse(
    readFileSync(new URL("../results/" + name + ".json", import.meta.url)),
  );

const paused = ["-trace", "-links", "-reuse", "-reuse-repeat"];
const observations = ["-observed", ...paused];
for (const suffix of ["", "-repeat", "-queue", "-review", ...observations]) {
  test(
    "two real controllers restore the same receipts and fence an unsafe standby " +
      (suffix || "first run"),
    () => {
      const report = load("controller-failover" + suffix);
      assert.equal(report.dataNodes, 2);
      assert.equal(report.voters, 3);
      assert.equal(report.supervisor, "Automata Workers");
      assert.equal(report.thirdVoter, "operator laptop");
      assert.equal(report.dualPrimariesObserved, 0);
      assert.equal(report.atCrash.jobs, 5);
      assert.ok(report.atCrash.active > 0 && report.atCrash.waiting > 0);
      assert.equal(
        report.atCrash.active +
          report.atCrash.waiting +
          report.atCrash.finished,
        20,
      );
      assert.deepEqual(
        report.history.map((h) => [h.fault, h.from, h.to]),
        [
          ["main-crash", 1, 2],
          ["control-partition", 2, 1],
          ["quorum-restored", 1, 2],
        ],
      );
      assert.equal(report.rejoins.length, 4);
      // The third rejoin is a deliberately restarted stale replica. It has
      // no preceding handoff and must not stand in for a different event.
      const paired = [report.rejoins[0], report.rejoins[1], report.rejoins[3]];
      const changes = [];
      let previous = 0;
      for (const [index, h] of report.history.entries()) {
        assert.ok(
          h.term > previous &&
            h.samples > 0 &&
            h.controllerMs > 0 &&
            h.workerMs >= h.controllerMs &&
            h.oldEndpointClosed,
        );
        const sync = paired[index];
        assert.equal(sync.primary, h.to);
        assert.ok(sync.elapsedMs > 0 && sync.term >= h.term);
        if (sync.term !== h.term)
          changes.push([h.fault, h.to, h.term, sync.term]);
        previous = h.term;
      }
      // The negative observations are exact. A new term in a later trial
      // is a regression, including when the next writer has the same ID.
      const interruptions = {
        "-review": [["main-crash", 2, 2, 3]],
        "-observed": [["quorum-restored", 2, 5, 6]],
      };
      assert.deepEqual(changes, interruptions[suffix] ?? []);
      if (observations.includes(suffix)) {
        const elected = [
          report.history[0].term,
          report.history[1].term,
          null,
          report.history[2].term,
        ];
        for (const [index, r] of report.rejoins.entries()) {
          const o = r.observation;
          assert.equal(o.electedTerm, elected[index]);
          assert.equal(o.termChanged, suffix === "-observed" && index === 3);
          assert.ok(
            o.samples > o.unavailableSamples && o.unavailableSamples >= 0,
          );
          assert.equal(o.transitions.at(-1).term, r.term);
          assert.equal(
            o.transitions.some((row) => row.term === null),
            o.unavailableSamples > 0,
          );
          let last = 0,
            term = elected[index] ?? 0;
          for (const row of o.transitions) {
            assert.ok(row.ms >= last && row.ms <= r.elapsedMs);
            last = row.ms;
            if (row.term !== null) {
              assert.ok(row.term >= term);
              term = row.term;
            }
          }
        }
        for (const host of ["1", "2"]) {
          const rows = report.controllerEvents[host];
          assert.equal(rows[0].event, "boot");
          assert.equal(rows[0].ms, 0);
          for (let i = 1; i < rows.length; i++)
            assert.ok(rows[i].ms >= rows[i - 1].ms);
        }
      }
      if (paused.includes(suffix)) {
        assert.ok(report.pausedWitness && report.withoutWitness.monitor);
        assert.deepEqual(
          report.history.map((e) => e.term),
          [2, 3, 5],
        );
        assert.equal(report.rejoins[2].term, 4);
        assert.deepEqual(report.machinePointDiskCounts.before, [0, 0, 0]);
        const afterReturn = report.rejoins[2].term;
        assert.equal(report.pausedWitness.term, afterReturn);
        assert.equal(report.pausedWitness.read, true);
        assert.equal(report.withoutWitness.term, afterReturn);
        assert.ok(
          report.withoutWitness.observedMs >=
            report.withoutWitness.monitor.observedMs,
        );
        for (const [window, minimum] of [
          [report.pausedWitness, 12000],
          [report.withoutWitness.monitor, 10500],
          [report.returningVoter, 11500],
        ]) {
          assert.ok(
            window.observedMs >= minimum &&
              window.samples > 1 &&
              window.renewals > 0,
          );
        }
        for (const [index, h] of report.history.entries()) {
          const monitor = paired[index].observation;
          assert.equal(monitor.electedTerm, h.term);
          assert.equal(monitor.unavailableSamples, 0);
          assert.deepEqual(
            monitor.transitions.map((e) => e.term),
            [h.term],
          );
        }
      }
      if (suffix === "-observed") {
        const observed = paired.at(-1).observation;
        assert.equal(observed.unavailableSamples, 14);
        assert.deepEqual(observed.transitions, [
          { ms: 700, term: 5 },
          { ms: 18946, term: null },
          { ms: 32794, term: 6 },
        ]);
        const inTerm = report.controllerEvents["2"].filter((e) => e.term === 5);
        assert.deepEqual(
          inTerm.map((e) => e.event),
          [
            "elected",
            "primary",
            "renew-missed",
            "renew-missed",
            "fenced",
            "lease-expired",
          ],
        );
      }
      assert.deepEqual(report.receipts, {
        restored: 5,
        duplicateReturnedOriginal: true,
        conflict: 409,
      });
      for (const block of [report.staleReplica, report.lostQuorum]) {
        assert.ok(
          block.observedMs > grantMs && block.refused && block.samples > 1,
        );
      }
      assert.ok(
        report.withoutWitness.committed &&
          report.withoutWitness.observedMs > grantMs,
      );
      if (suffix) {
        assert.equal(report.returningVoter.term, paired.at(-1).term);
        assert.ok(
          report.returningVoter.observedMs > grantMs &&
            report.returningVoter.samples > 1,
        );
      }
      const jobs = report.workloads;
      assert.deepEqual(
        jobs.slice(0, 5).map((job) => job.name.split(" ")[1]),
        ["orders", "http", "shipping", "sensors", "support"],
      );
      assert.equal(jobs.length, 7);
      let attempts = 0,
        inputs = 0;
      for (const job of jobs) {
        attempts += job.attempts;
        inputs += job.inputs;
        assert.equal(job.outcomes.succeeded, job.inputs);
        assert.equal(job.reclaimed, job.attempts);
        assert.equal(
          Object.values(job.outcomes).reduce((a, b) => a + b, 0),
          job.attempts,
        );
        assert.equal(
          (job.runtimes.rust || 0) + (job.runtimes.python || 0),
          job.inputs,
        );
      }
      assert.equal(inputs, 22);
      assert.equal(report.final.finished, inputs);
      assert.equal(report.final.reclaimed, attempts);
      assert.equal(report.final.jobs, jobs.length);
      for (const name of [
        "active",
        "waiting",
        "retained",
        "draining",
        "unresolved",
      ])
        assert.equal(report.final[name], 0);
      assert.deepEqual(report.machinePointDiskCounts.after, [0, 0, 0]);
      assert.doesNotMatch(
        JSON.stringify(report),
        /BEGIN [A-Z]|mch_|dsk_|pnt_|password|DEV_SERVER|\/Users\/|https?:\/\//i,
      );
    },
  );
}
test("the file experiment changes only the block size and tests both paths in both orders", () => {
  const { name, blockSize, ...common } = experiment(2);
  assert.deepEqual({ ...experiment(1), name, blockSize }, experiment(2));
  assert.equal(common.parallel, 1);
  const report = load("point-isolation");
  assert.equal(report.parallel, 1);
  assert.deepEqual(
    report.rounds.map((r) => r.blockSize),
    [2, 1, 1, 2, 2, 1],
  );
  assert.equal(report.distinctVMs, 9);
  assert.equal(report.distinctDisks, 9);
  assert.ok(report.allReclaimed);
  for (const key of ["vm", "disk"])
    assert.equal(
      new Set(report.rounds.flatMap((r) => r.inputs.map((e) => e[key]))).size,
      9,
    );
  for (const r of report.rounds) {
    const [a, b] = r.inputs,
      same = r.blockSize === 2;
    assert.deepEqual([a.order, b.order], ["A", "B"]);
    assert.equal(r.reclaimed, same ? 1 : 2);
    assert.equal(a.vm === b.vm, same);
    assert.equal(a.disk === b.disk, same);
    assert.equal(a.point, b.point);
    assert.equal(a.worker, b.worker);
    if (same) assert.notEqual(a.pid, b.pid);
    for (const key of ["tmpBefore", "diskBefore"]) {
      assert.equal(a[key], null);
      assert.equal(b[key], same ? "A" : null);
    }
  }
});

test("the paused voter trial first confirmed a write, then lost the serving term on the later restart", () => {
  const report = load("controller-failover-paused");
  assert.equal(report.complete, false);
  assert.equal(report.samples, 202);
  assert.equal(report.rejoins.length, 4);
  assert.equal(report.history.length, 3);
  assert.deepEqual(report.lastVerified, { inputs: 22, jobs: 7 });
  assert.deepEqual(report.pausedWitness, {
    term: 4,
    observedMs: 12721,
    samples: 13,
    renewals: 7,
    read: true,
  });
  assert.deepEqual(report.withoutWitness, {
    committed: true,
    observedMs: 20346,
    term: 4,
    monitor: { observedMs: 11247, samples: 11, renewals: 6 },
  });
  assert.ok(report.lostQuorum.refused && report.staleReplica.refused);
  assert.equal(report.rejoins[3].term, 5);
  assert.equal(report.recent.length, 12);
  const tail = report.recent.map((row) => row.roles["2"]);
  assert.equal(tail.at(-2).admitting, true);
  assert.deepEqual(tail.at(-1), {
    phase: "waiting",
    primary: false,
    admitting: false,
    sync: false,
    term: 5,
  });
  const events = report.controllerEvents["2"].map((r) => r.event);
  assert.deepEqual(events.slice(-5), [
    "renew-missed",
    "renew-missed",
    "app-exit",
    "fenced",
    "lease-expired",
  ]);
  assert.equal(report.final, null);
  assert.equal(report.machinePointDiskCounts, null);
});

test("the first successful overlap trial did not prevent the next silent-voter outage", () => {
  const first = load("controller-failover-trace"),
    interrupted = load("controller-failover-silent");
  assert.equal(first.final.finished, 22);
  assert.equal(interrupted.complete, false);
  assert.equal(interrupted.samples, 105);
  assert.deepEqual(
    interrupted.history.map((r) => r.to),
    [2, 1],
  );
  assert.deepEqual(
    interrupted.rejoins.map((r) => r.term),
    [2, 3, 4],
  );
  assert.deepEqual(interrupted.lastVerified, { inputs: 21, jobs: 6 });
  assert.equal(interrupted.pausedWitness, undefined);
  assert.equal(interrupted.withoutWitness, undefined);
  assert.equal(interrupted.final, null);
  assert.equal(interrupted.machinePointDiskCounts, null);
  const last = interrupted.recent.map((row) => row.roles[1]);
  assert.ok(last.at(-2).admitting);
  assert.deepEqual(last.at(-1), {
    phase: "waiting",
    primary: false,
    admitting: false,
    sync: false,
    term: 4,
  });
  assert.deepEqual(
    interrupted.controllerEvents[1].slice(-7).map((e) => e.event),
    [
      "renew-missed",
      "renew-overlap",
      "renew-missed",
      "renew-overlap",
      "app-exit",
      "fenced",
      "lease-expired",
    ],
  );
});

const timingCases = [
  ["links", 432, 0, 34, 32, 2, 1260.5],
  ["reuse", 410, 310, 36, 36, 0, 644],
  ["reuse-repeat", 390, 292, 36, 36, 0, 646.5],
];

for (const [
  name,
  recorded,
  reused,
  dataPeer,
  granted,
  timeout,
  medianMs,
] of timingCases) {
  test(
    "the recorded peer timings include timeouts and only approvals contribute to the median • " +
      name,
    () => {
      const report = load("controller-failover-" + name);
      const expected = {
        recorded,
        reused,
        dataPeer,
        granted,
        denied: 0,
        timeout,
        error: 0,
        medianMs,
      };
      assert.deepEqual(renewalStats(report), expected);
      const entry = report.controllerEvents[1].find(
        (r) =>
          r.event === "renew-link" &&
          r.term === 4 &&
          r.link.peer === 2 &&
          r.link.outcome === "granted",
      );
      const correct = entry.link;
      for (const change of [
        { peer: 1 },
        { reused: "true" },
        { tlsMs: -1 },
        { tlsMs: null },
        { elapsedMs: 0.1 },
        { outcome: "unknown" },
        { address: "private" },
      ]) {
        entry.link = { ...correct, ...change };
        assert.throws(() => renewalStats(report));
      }
      entry.link = correct;
      report.controllerEvents[2] = [];
      assert.throws(() => renewalStats(report), /Missing controller timings/);
    },
  );
}
