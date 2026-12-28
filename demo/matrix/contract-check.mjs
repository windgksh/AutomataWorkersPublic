import assert from "node:assert/strict";
import { digest } from "../../app/shared/spec.mjs";
export function verifyContract(data, agent, manifest, check) {
  const hash = (v) => assert.match(v, /^[0-9a-f]{64}$/);
  const source = agent.results
    .find((m) => m.model.includes("-7B-"))
    ?.stages[0].cases.find((r) => r.repo === data.repo);
  assert.equal(source?.status, "succeeded");
  assert.equal(data.version, 1);
  assert.equal(data.repo, "npm/abbrev-js");
  assert.equal(data.commit, manifest.commit);
  assert.equal(data.testsAt, manifest.testsAt);
  assert.equal(data.check, digest(check));
  assert.equal(data.rounds.length, 3);
  const jobs = new Set(),
    disks = new Set(),
    vms = new Set();
  const [one, two, three] = data.rounds;
  assert.notEqual(one.workspace, two.workspace);
  assert.equal(two.workspace, three.workspace);
  assert.equal(one.patchHash, source.patchHash);
  assert.notEqual(three.patchHash, one.patchHash);
  for (const [i, row] of data.rounds.entries()) {
    hash(row.job);
    hash(row.workspace);
    jobs.add(row.job);
    assert.equal(row.change, source.change);
    assert.equal(row.status, i === 1 ? "failed" : "succeeded");
    assert.equal(row.reason, i === 1 ? "no_match" : null);
    assert.equal(row.winner, [1, null, 2][i]);
    assert.equal(row.download, i === 1 ? 409 : 200);
    if (i === 1) assert.ok(!row.patchHash);
    else hash(row.patchHash);
    const passes = [
      [4, 5, 5],
      [4, 6],
      [4, 6, 7, 7],
    ][i];
    assert.equal(row.reclaimed, passes.length);
    assert.equal(row.phases.length, passes.length);
    for (const [k, p] of row.phases.entries()) {
      assert.equal(
        p.phase,
        k === 0
          ? "baseline"
          : k === passes.length - 1 && i !== 1
            ? "replay"
            : "candidate",
      );
      assert.equal(
        p.variant,
        [
          [0, 1, 1],
          [0, 1],
          [0, 1, 2, 2],
        ][i][k],
      );
      assert.equal(p.tests, i ? 7 : 5);
      assert.equal(p.passed, passes[k]);
      hash(p.vm);
      hash(p.disk);
      vms.add(p.vm);
      disks.add(p.disk);
      assert.ok(["worker-1", "worker-2"].includes(p.worker));
      assert.equal(p.identities.length, i ? 2 : 1);
      p.identities.forEach(hash);
      assert.deepEqual(
        p.identities,
        two.phases[0].identities.slice(0, p.identities.length),
      );
    }
  }
  assert.equal(jobs.size, 3);
  assert.equal(data.taskVMs, 9);
  assert.equal(vms.size, 9);
  assert.equal(disks.size, 9);
  return { jobs: 3, vms: 9 };
}
