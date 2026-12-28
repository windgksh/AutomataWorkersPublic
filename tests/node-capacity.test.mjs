import assert from "node:assert/strict";
import test from "node:test";
import { median } from "../app/cli/matrix-receipts.mjs";
import { digest } from "../app/shared/input.mjs";
import { json, sum, uniqueHashes } from "./evidence-helpers.mjs";

const studies = ["node-pressure", "node-pressure-repeat"];
for (const name of studies)
  test(
    name + " accounts for the exact lease intervals and all six testing orders",
    async () => {
      const { quantile, peak } = await import("../app/cli/matrix-receipts.mjs");
      const { summary } = await import("../bench/node-pressure.mjs");
      const data = json("results/" + name + ".json"),
        corpus = json("results/node-matrix.json").inputs;
      assert.equal(data.inputs, digest(corpus));
      assert.equal(data.taskVMs, 1152);
      assert.deepEqual(summary(data.runs), data.groups);
      const wrong = data.runs.slice();
      wrong.splice(0, 3, ...wrong.slice(3, 6));
      assert.throws(() => summary(wrong), /permutation/);
      const all = data.runs.flatMap((r) => r.rows);
      for (const key of ["vm", "disk", "job"])
        uniqueHashes(
          all.map((r) => r[key]),
          data.taskVMs,
        );
      for (const r of data.runs) {
        assert.equal(r.rows.length, 64);
        assert.equal(r.passed, sum(r.rows.map((p) => p.passed)));
        assert.equal(r.leaseMs, sum(r.rows.map((p) => p.end - p.start)));
        assert.equal(r.elapsedMs, Math.max(...r.rows.map((p) => p.ended)));
        assert.equal(
          r.p95Ms,
          quantile(
            r.rows.map((p) => p.ended - p.created),
            0.95,
          ),
        );
        assert.equal(r.medianBootMs, median(r.rows.map((p) => p.bootMs)));
        assert.equal(r.peakLeases, peak(r.rows.map((p) => [p.start, p.end])));
        for (const w of ["worker-1", "worker-2"]) {
          const local = r.rows.filter((p) => p.worker === w);
          assert.ok(
            local.length &&
              peak(local.map((p) => [p.start, p.end])) <= r.slots / 2,
          );
        }
        const missed = [];
        for (const [i, p] of r.rows.entries()) {
          assert.ok(["worker-1", "worker-2"].includes(p.worker));
          assert.ok(
            p.created <= p.start &&
              p.start < p.end &&
              p.end <= p.reclaimed &&
              p.reclaimed <= p.ended,
          );
          assert.ok(
            Number.isInteger(p.passed) &&
              p.passed >= 0 &&
              p.passed <= corpus[i].tests,
          );
          const misses = corpus[i].tests - p.passed;
          if (misses)
            missed.push({
              repo: corpus[i].repo,
              misses,
              performanceLabels:
                corpus[i].repo === "sindresorhus/p-some" ? 0 : misses,
            });
        }
        assert.deepEqual(r.failures, missed);
      }
    },
  );

test("the capacity repeat uses identical inputs and new VMs, disks and jobs", () => {
  const [first, repeat] = studies.map((name) =>
    json("results/" + name + ".json"),
  );
  assert.equal(first.inputs, repeat.inputs);
  assert.deepEqual(
    first.runs.map((r) => r.slots),
    repeat.runs.map((r) => r.slots),
  );
  const records = [...first.runs, ...repeat.runs].flatMap((r) => r.rows);
  for (const field of ["vm", "disk", "job"])
    uniqueHashes(
      records.map((p) => p[field]),
      2304,
    );
});

test("the two-host diagnostic preserves failed originals and measures actual lease overlap", () => {
  const data = json("results/node-paired.json"),
    corpus = json("results/node-matrix.json").inputs;
  const { wave, comparisons } = data;
  const pressure = json("results/node-pressure.json");
  const source = pressure.runs[14];
  assert.equal(wave.elapsedMs, source.elapsedMs);
  assert.equal(wave.passed, source.passed);
  assert.deepEqual(wave.slots, [8, 8]);
  assert.equal(wave.projects, 64);
  assert.equal(wave.reclaimed, wave.projects);
  assert.equal(wave.tests, 9246);
  assert.equal(
    wave.passed,
    wave.tests -
      sum(comparisons.map((c) => c.original.tests - c.original.passed)),
  );
  assert.deepEqual(
    comparisons.map((c) => c.repo),
    ["sindresorhus/p-some", "sindresorhus/decamelize", "wooorm/trim-lines"],
  );
  const all = [];
  for (const { repo, pairs, original, finding } of comparisons) {
    const input = corpus.find((c) => c.repo === repo);
    const task = source.rows[corpus.indexOf(input)];
    assert.equal(original.job, task.job);
    assert.equal(original.passed, task.passed);
    assert.equal(original.attempts[0].vm, task.vm);
    assert.equal(original.attempts[0].disk, task.disk);
    assert.equal(original.tests, input.tests);
    assert.equal(original.input, input.input);
    assert.ok(original.passed < original.tests);
    assert.equal(pairs.length, 3);
    all.push(original);
    for (const { state, workers, leasesMs, overlapMs, repeats } of pairs) {
      assert.equal(state, "paired");
      assert.deepEqual([...workers].sort(), ["worker-1", "worker-2"]);
      assert.equal(
        overlapMs,
        Math.min(...leasesMs.map((w) => w[1])) -
          Math.max(...leasesMs.map((w) => w[0])),
      );
      assert.ok(overlapMs > 0);
      assert.equal(repeats.length, 2);
      for (const [i, r] of repeats.entries()) {
        assert.equal(r.attempts.length, 1);
        const [a] = r.attempts;
        assert.equal(a.worker, workers[i]);
        assert.equal(a.end - a.start, leasesMs[i][1] - leasesMs[i][0]);
        assert.ok(a.reclaimed >= a.end);
        assert.equal(r.identities, original.identities);
        assert.equal(r.input, original.input);
        assert.equal(r.tests, original.tests);
        assert.equal(
          r.passed,
          finding === "not_reproduced" ? r.tests : original.passed,
        );
        all.push(r);
      }
    }
  }
  uniqueHashes(
    all.map((r) => r.job),
    21,
  );
  for (const k of ["vm", "disk"])
    uniqueHashes(
      all.map((r) => r.attempts[0][k]),
      21,
    );
});

test("the last grant test keeps a same-host pair and all subsequent series", () => {
  const { wave, before, after } = json("results/node-pair-placement.json");
  const study = json("results/node-pressure-repeat.json").runs[0];
  const corpus = json("results/node-matrix.json").inputs;
  assert.equal(wave.passed, study.passed);
  assert.equal(wave.elapsedMs, study.elapsedMs);
  assert.equal(wave.reclaimed, study.rows.length);
  assert.equal(before.series, null);
  assert.deepEqual(
    after.map((r) => r.series),
    [1, 2, 3, 4, 5],
  );
  const pairs = [before, ...after];
  const receipts = [];
  for (const r of pairs) {
    let matched = 0,
      count = 0;
    assert.deepEqual(
      r.comparisons.map((c) => c.repo),
      ["sindresorhus/decamelize", "wooorm/trim-lines"],
    );
    for (const { repo, original, pairs, finding } of r.comparisons) {
      const index = corpus.findIndex((p) => p.repo === repo);
      const task = study.rows[index];
      assert.equal(original.job, task.job);
      assert.equal(original.passed, task.passed);
      assert.equal(original.input, corpus[index].input);
      assert.equal(original.tests, corpus[index].tests);
      assert.equal(pairs.length, 3);
      let eligible = true;
      for (const { state, workers, leasesMs, overlapMs, repeats } of pairs) {
        assert.equal(repeats.length, 2);
        assert.equal(workers.length, 2);
        assert.equal(leasesMs.length, 2);
        const earliest = Math.min(...leasesMs.map((p) => p[0]));
        assert.equal(earliest, 0);
        const overlap = Math.max(
          0,
          Math.min(...leasesMs.map((p) => p[1])) -
            Math.max(...leasesMs.map((p) => p[0])),
        );
        assert.equal(overlapMs, overlap);
        const place =
          workers[0] === workers[1]
            ? "same_host"
            : overlap
              ? "paired"
              : "sequential";
        assert.equal(state, place);
        if (place === "paired") matched++;
        else eligible = false;
        for (const [k, t] of repeats.entries()) {
          assert.equal(t.input, original.input);
          assert.equal(t.identities, original.identities);
          assert.equal(t.tests, original.tests);
          assert.equal(t.attempts.length, 1);
          const a = t.attempts[0];
          assert.ok(["worker-1", "worker-2"].includes(a.worker));
          assert.equal(a.worker, workers[k]);
          assert.equal(a.end - a.start, leasesMs[k][1] - leasesMs[k][0]);
          assert.ok(a.start < a.end && a.end <= a.reclaimed);
          receipts.push({ job: t.job, vm: a.vm, disk: a.disk });
          count++;
        }
      }
      if (r.series !== null)
        assert.equal(finding === "incomparable", !eligible);
    }
    assert.equal(matched, r.matched);
    assert.equal(count, r.attempts);
    assert.equal(count, 12);
  }
  const missed = before.comparisons[0].pairs[2];
  assert.equal(missed.state, "same_host");
  assert.deepEqual(missed.workers, ["worker-1", "worker-1"]);
  assert.equal(Math.abs(missed.leasesMs[1][0] - missed.leasesMs[0][0]), 114);
  assert.equal(before.matched, 5);
  assert.equal(sum(after.map((r) => r.matched)), 30);
  const all = [
    ...receipts,
    ...studies.flatMap((name) =>
      json("results/" + name + ".json").runs.flatMap((r) => r.rows),
    ),
  ];
  for (const key of ["job", "vm", "disk"])
    uniqueHashes(
      all.map((r) => r[key]),
      2304 + 72,
    );
});
