import assert from "node:assert/strict";
import { peak } from "../app/cli/matrix-receipts.mjs";
export function verifyWorkspaceUse(log) {
  const { reviews, notes } = log;
  assert.equal(log.operator, "test harness");
  assert.equal(log.fieldReviews, 0);
  assert.deepEqual(log.quota, { jobs: 4, leases: 2 });
  assert.equal(log.clients, 5);
  assert.equal(log.teams, 2);
  assert.ok(log.idle && log.enforced && log.commonKeySeparated);
  assert.deepEqual(log.activePeak, [2, 2]);
  assert.equal(log.checks[429], 2);
  for (const k of [200, 403, 404, 409]) assert.ok(log.checks[k] > 1);
  assert.equal(reviews.length, 8);
  assert.equal(notes.length, 8);
  const used = reviews.flatMap((j) => j.attempts);
  const unique = (keys) => {
    assert.equal(new Set(keys).size, keys.length);
    for (const k of keys) assert.match(k, /^[0-9a-f]{64}$/);
  };
  unique(reviews.map((j) => j.id));
  for (const field of ["vm", "disk"]) unique(used.map((a) => a[field]));
  assert.equal(used.length, 26);
  assert.equal(log.version, 2);
  {
    const owners = new Map();
    for (const j of reviews)
      for (const a of j.attempts) {
        assert.match(a.point, /^[a-f0-9]{64}$/);
        assert.match(a.source, /^[a-f0-9]{64}$/);
        if (owners.has(a.point)) assert.equal(owners.get(a.point), j.team);
        owners.set(a.point, j.team);
      }
    // Identical base input is the strongest check of independent lookup.
    assert.equal(new Set(used.map((a) => a.source)).size, 1);
    assert.ok(owners.size >= 2 && owners.size < used.length);
  }
  assert.deepEqual(
    new Set(used.map((a) => a.worker)),
    new Set(["worker-1", "worker-2"]),
  );
  for (const team of [1, 2]) {
    const jobs = reviews.filter((j) => j.team === team);
    assert.deepEqual(
      jobs.map((j) => j.case),
      [0, 1, 2, 3],
    );
    assert.deepEqual(
      jobs.map((j) => j.attempts.length),
      [4, 3, 3, 3],
    );
    assert.equal(
      peak(jobs.flatMap((j) => j.attempts.map((a) => [a.from, a.to]))),
      2,
    );
    for (const j of jobs) {
      const matches = notes.filter((n) => n.team === team && n.case === j.case);
      assert.equal(matches.length, 1);
      const [note] = matches;
      assert.equal(note.duplicatePrevented, true);
      assert.equal(note.decision, j.case === 2 ? "correct_block" : "unsure");
      assert.equal(j.export, j.case === 2 ? 409 : 200);
      if (j.export === 409) assert.equal(note.patch, null);
      else assert.match(note.patch, /^[a-f0-9]{64}$/);
      for (const a of j.attempts)
        assert.ok(
          a.reclaimed === true &&
            a.from >= j.created &&
            a.from < a.to &&
            a.to <= j.ended &&
            a.mb >= 1,
        );
    }
  }
  assert.equal(
    new Set(notes.filter((n) => n.patch).map((n) => n.patch)).size,
    1,
  );
  return { attempts: used.length, peak: peak(used.map((a) => [a.from, a.to])) };
}
