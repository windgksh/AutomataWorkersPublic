import assert from "node:assert/strict";
import test from "node:test";
import { json, read, sum, uniqueHashes } from "./evidence-helpers.mjs";

const handoffs = [
  "node-handoff",
  "node-handoff-repeat",
  "node-handoff-ack",
  "node-handoff-renew",
  "node-handoff-reuse",
  "workspace-handoff",
  "workspace-handoff-repeat",
];
for (const name of handoffs)
  test(
    name +
      " preserves all three reviews and both patch decisions after the switch",
    async () => {
      const { createHash } = await import("node:crypto");
      const report = json("results/" + name + ".json");
      const cases = json("results/node-contract.json");
      assert.equal(report.thirdVoter, "operator laptop");
      assert.ok(report.defaultServiceIdleAfter);
      const s = report.beforeStop;
      assert.ok(
        s.active > 0 && s.waiting > 0 && s.finished > 0 && s.jobs === 1,
      );
      assert.deepEqual(
        report.history.map((h) => [h.from, h.to]),
        [
          [1, 2],
          [2, 1],
        ],
      );
      assert.equal(report.history.length, report.rejoins.length);
      report.history.forEach((h, i) => {
        assert.ok(
          h.oldEndpointClosed &&
            h.workerMs >= h.controllerMs &&
            h.controllerMs > 0 &&
            h.samples > 0,
        );
        const j = report.rejoins[i];
        assert.equal(j.primary, h.to);
        assert.equal(j.term, h.term);
        assert.ok(j.elapsedMs > 0);
      });
      assert.ok(report.history[1].term > report.history[0].term);
      const team = name.startsWith("workspace-handoff");
      const rejoinSamples =
        team ||
        [
          "node-handoff-ack",
          "node-handoff-renew",
          "node-handoff-reuse",
        ].includes(name)
          ? sum(report.rejoins.map((r) => r.observation.samples))
          : 0;
      assert.equal(
        report.samples,
        sum(report.history.map((h) => h.samples)) + rejoinSamples,
      );
      assert.equal(report.observedDualPrimaries, 0);
      assert.ok(report.duplicateReturnedOriginal && report.receiptsUnchanged);
      if (!team) assert.ok(report.initialDownloadsBlocked);
      else {
        const w = report.workspace;
        assert.equal(w.fieldReviews, 0);
        assert.equal(w.transport, "mTLS");
        assert.equal(w.sameGatewayAndClients, true);
        assert.deepEqual(w.committedRepliesDropped, [
          [1, 202],
          [2, 200],
        ]);
        assert.deepEqual(w.memberErrors, [503, 503]);
        assert.deepEqual(
          report.history.map((h) => h.fault),
          ["test-controller-stopped", "test-links-separated"],
        );
        for (const r of report.rejoins) {
          assert.equal(r.observation.termChanged, false);
          assert.equal(r.observation.electedTerm, r.term);
          assert.ok(r.observation.samples > 0);
        }
        for (const k of ["foreignReceipt", "foreignPatch", "foreignUsage"])
          assert.equal(w[k], 404);
        uniqueHashes(
          report.reviews.map((r) => r.usage),
          3,
        );
        uniqueHashes(
          w.decisions.map((r) => r.review),
          3,
        );
        assert.deepEqual(
          w.decisions.map((r) => r.decision),
          ["unsure", "correct_block", "unsure"],
        );
        for (const d of w.decisions) {
          assert.equal(d.eventCount, 1);
          assert.equal(d.replacement, 409);
          assert.equal(d.recovered, true);
        }
        assert.deepEqual(report.machinePointDiskCounts.before, [0, 0, 0]);
      }
      assert.equal(report.changedRequest, 409);
      assert.equal(report.restoredReviews, 3);
      assert.deepEqual(
        report.reviews.map((r) => [
          r.name,
          r.status,
          r.tasks,
          r.download,
          ...r.passed,
        ]),
        [
          ["fastify", "succeeded", 20, 200, 24, 24, 25, 25],
          ["rejected", "failed", 2, 409, 4, 6],
          ["corrected", "succeeded", 4, 200, 4, 6, 7, 7],
        ],
      );
      for (const key of ["machines", "disks"])
        uniqueHashes(
          report.reviews.flatMap((r) => r[key]),
          26,
        );
      for (const key of ["id", "receipt"])
        uniqueHashes(
          report.reviews.map((r) => r[key]),
          3,
        );
      const [first, blocked, corrected] = report.reviews;
      assert.equal(blocked.scope, corrected.scope);
      assert.notEqual(first.scope, blocked.scope);
      assert.equal(blocked.noteHash, null);
      assert.equal(blocked.patchHash, null);
      assert.equal(corrected.patchHash, cases.rounds.at(-1).patchHash);
      assert.equal(
        corrected.noteHash,
        createHash("sha256")
          .update(read("results/node-review.md"))
          .digest("hex"),
      );
      assert.ok(read("results/node-review.md").includes(corrected.scope));
      for (const item of report.reviews) {
        assert.equal(item.reclaimed, item.attempts);
        assert.ok(item.attempts >= item.tasks);
        if (item.download === 200)
          uniqueHashes([item.noteHash, item.patchHash], 2);
      }
      assert.equal(
        report.final.reclaimed,
        sum(report.reviews.map((r) => r.attempts)),
      );
      assert.equal(report.final.finished, 26);
      assert.equal(report.final.jobs, 3);
      for (const field of [
        "unresolved",
        "waiting",
        "active",
        "draining",
        "retained",
      ])
        assert.equal(report.final[field], 0);
      assert.deepEqual(report.machinePointDiskCounts.after, [0, 0, 0]);
    },
  );

test("lost acknowledgements are retried in term before the actual partition forces fencing", () => {
  const report = json("results/node-handoff-ack.json");
  assert.equal(report.dropSealReplies, true);
  const events = report.controllerEvents["2"];
  const relevant = events.filter(
    (e) => e.term === report.history[0].term && e.event !== "renew-missed",
  );
  assert.deepEqual(
    relevant.map((e) => e.event),
    [
      "elected",
      "primary",
      "ignored-seal-ack",
      "ignored-seal-ack",
      "seal-retry",
      "synchronous",
      "seal-retry",
      "seal-retry",
      "fenced",
      "seal-refused",
      "copy",
    ],
  );
  for (const [index, r] of report.rejoins.entries()) {
    const o = r.observation;
    assert.equal(o.electedTerm, r.term);
    assert.ok(!o.termChanged && o.unavailableSamples === 0);
    assert.equal(o.samples, [23, 24][index]);
    assert.deepEqual(
      o.transitions.map((t) => t.term),
      [r.term],
    );
    assert.ok(o.transitions[0].ms > 0 && o.transitions[0].ms <= r.elapsedMs);
  }
  for (const rows of Object.values(report.controllerEvents))
    for (let i = 1; i < rows.length; i++)
      assert.ok(rows[i].ms >= rows[i - 1].ms);
  assert.equal(relevant[5].ms - relevant[4].ms, 1261);
});

test("all handoff rehearsals use new resources and return the same patch and note bytes", () => {
  const trials = handoffs.map((n) => json("results/" + n + ".json").reviews);
  for (const key of ["machines", "disks"])
    uniqueHashes(
      trials.flatMap((run) => run.flatMap((r) => r[key])),
      26 * trials.length,
    );
  for (const key of ["scope", "passed", "patchHash", "noteHash", "download"]) {
    for (const other of trials.slice(1))
      assert.deepEqual(
        trials[0].map((r) => r[key]),
        other.map((r) => r[key]),
      );
  }
  for (const key of ["id", "receipt"])
    uniqueHashes(
      trials.flatMap((run) => run.map((r) => r[key])),
      3 * trials.length,
    );
});

for (const [name, renewMs, sealMs] of [
  ["node-handoff-renew", 2772, 830],
  ["node-handoff-reuse", 2646, 464],
])
  test(
    name +
      " masks two complete rounds, obtains an independent majority and still fences on partition",
    () => {
      const report = json("results/" + name + ".json");
      assert.equal(report.dropSealReplies, true);
      assert.equal(report.dropRenewReplies, true);
      const events = report.controllerEvents["2"].filter(
        (e) => e.term === report.history[0].term,
      );
      const at = (k) => events.findIndex((row) => row.event === k);
      const count = (k) => events.filter((row) => row.event === k).length;
      assert.equal(count("masked-renewal"), 2);
      assert.equal(count("renew-recovered"), 1);
      assert.equal(count("ignored-seal-ack"), 2);
      assert.equal(count("ignored-renew-ack"), 4);
      const order = [
        "ignored-seal-ack",
        "seal-retry",
        "synchronous",
        "masked-renewal",
        "renew-overlap",
        "renew-recovered",
        "fenced",
      ];
      let pos = -1;
      for (const name of order) {
        pos = events.findIndex((r, i) => i > pos && r.event === name);
        assert.ok(pos >= 0, "Missing or out-of-order event " + name);
      }
      const masked = events.findLastIndex((e) => e.event === "masked-renewal");
      const recovered = at("renew-recovered");
      assert.ok(
        events
          .slice(masked + 1, recovered)
          .some((e) => e.event === "renew-overlap"),
      );
      assert.equal(
        events
          .slice(at("masked-renewal"), recovered)
          .filter((e) => e.event === "ignored-renew-ack").length,
        4,
      );
      assert.ok(at("fenced") > recovered);
      assert.equal(
        events
          .slice(0, at("seal-retry"))
          .filter((e) => e.event === "ignored-seal-ack").length,
        2,
      );
      assert.equal(
        events[at("renew-recovered")].ms - events[at("masked-renewal")].ms,
        renewMs,
      );
      assert.equal(
        events[at("synchronous")].ms - events[at("seal-retry")].ms,
        sealMs,
      );
      for (const r of report.rejoins) {
        assert.equal(r.observation.termChanged, false);
        assert.equal(r.observation.unavailableSamples, 0);
        assert.deepEqual(
          r.observation.transitions.map((s) => s.term),
          [r.term],
        );
      }
    },
  );
