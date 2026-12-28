import assert from "node:assert/strict";
import { sum, projectName, distinct } from "../../app/cli/matrix-receipts.mjs";

export function verifyAgents(data, pins) {
  distinct(pins);
  assert.equal(data.version, 1);
  const vms = new Set(),
    disks = new Set(),
    jobs = new Set();
  function add(set, hash) {
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(!set.has(hash), "Reused identity");
    set.add(hash);
  }
  for (const result of data.results) {
    assert.equal(result.requested, pins.length);
    const done = new Set(),
      seen = new Set();
    for (const [index, s] of result.stages.entries()) {
      assert.equal(!!index, s.feedback);
      const expected = pins.filter((p) => !done.has(projectName(p.repository)));
      assert.equal(s.cases.length, expected.length);
      let verified = 0,
        proposals = 0,
        count = 0;
      for (const [i, r] of s.cases.entries()) {
        const m = expected[i];
        assert.equal(projectName(m.repository), r.repo);
        assert.match(r.request, /^[a-f0-9]{64}$/);
        if (r.draft !== "proposed") {
          assert.ok(["unchanged", "repeated", "draft_error"].includes(r.draft));
          assert.ok(!r.phases && !r.download && !r.patchHash);
          continue;
        }
        assert.ok(!seen.has(r.repo + r.change));
        seen.add(r.repo + r.change);
        add(jobs, r.job);
        proposals++;
        assert.equal(
          r.tests,
          sum(Object.values(m.tests), (v) => v),
        );
        assert.ok(r.phases[0].passed < r.tests);
        assert.equal(r.phases[0].tests, r.tests);
        assert.equal(r.phases[0].phase, "baseline");
        assert.equal(r.phases[1].phase, "candidate");
        for (const v of r.phases) {
          count++;
          add(vms, v.vm);
          add(disks, v.disk);
          assert.ok(v.passed <= v.tests && v.tests <= r.tests && v.passed >= 0);
        }
        if (r.status === "succeeded") {
          assert.equal(r.phases.length, 3);
          assert.equal(r.phases[2].phase, "replay");
          assert.ok(r.phases.slice(1).every((v) => v.passed === r.tests));
          assert.match(r.patchHash, /^[a-f0-9]{64}$/);
          assert.equal(r.download, 200);
          done.add(r.repo);
          verified++;
        } else {
          assert.equal(r.status, "failed");
          assert.equal(r.phases.length, 2);
          assert.ok(!r.patchHash);
          assert.equal(r.download, 409);
        }
      }
      assert.equal(count, s.reclaimed);
      assert.equal(s.proposed, proposals);
      assert.equal(s.accepted, verified);
    }
    assert.equal(result.accepted, done.size);
    assert.equal(result.proposed, seen.size);
  }
  assert.equal(vms.size, data.taskVMs);
  assert.equal(disks.size, data.taskVMs);
  return { vms: vms.size, jobs: jobs.size };
}
