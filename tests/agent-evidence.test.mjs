import assert from "node:assert/strict";
import test from "node:test";
import { agentReport } from "./agent-report.mjs";
import { json, uniqueHashes } from "./evidence-helpers.mjs";
import { digest } from "../app/shared/input.mjs";
import { replay } from "../app/web/playback-state.mjs";
import { allowedFeedback } from "../app/cli/node-revise.mjs";
const logs = ["agent-recovery", "agent-recovery-repeat"].map((name) =>
  json("results/" + name + ".json"),
);
const privateTokens =
  /(?:mch_|dsk_|pnt_|\/Users\/|\/home\/|\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b)/;
function verified(name) {
  const { digest: hash, ...data } = json("results/" + name + ".json");
  assert.equal(hash, digest(data));
  assert.doesNotMatch(JSON.stringify(data), privateTokens);
  return data;
}
test("a second model call requires one exact reviewer failure with complete reports and reclaimed leases", () => {
  const rule = json("examples/node/abbrev/revision.json").feedback;
  const spec = {
    cases: [
      { input: "upstream.test.mjs", expected: 5 },
      { input: rule.file, expected: 2 },
    ],
  };
  const tasks = ["baseline", "candidate"].map((phase, i) => ({
    id: phase,
    phase,
    state: "failed",
    attempts: 1,
    metrics: { worker: "worker-1" },
    rows: spec.cases.map(({ input, expected }, n) => {
      const failed = i === 0 || n === 1 ? 1 : 0;
      return {
        ok: true,
        pass: !failed,
        value: {
          file: input,
          tests: expected,
          passed: expected - failed,
          failed,
          identities: digest(input),
          cancelled: 0,
          skipped: 0,
          todo: 0,
          status: failed ? "failed" : "passed",
          ...(failed ? { failedNames: [rule.test] } : {}),
        },
      };
    }),
  }));
  const job = {
    spec,
    tasks,
    status: "failed",
    summary: { reason: "no_match" },
    attempts: tasks.map((t) => ({
      task: t.id,
      ended: true,
      reclaimed: true,
      reclaimedAt: "now",
      status: t.state,
      worker: t.metrics.worker,
      metrics: t.metrics,
    })),
  };
  assert.equal(allowedFeedback(job, rule), true);
  assert.equal(allowedFeedback(job, undefined), false);
  for (const mutate of [
    (j) => (j.attempts[0].reclaimed = false),
    (j) => (j.summary.reason = "candidate_incomplete"),
    (j) => (j.tasks[0].rows[1].value = null),
    (j) => (j.tasks[0].rows[1].value.identities = digest("changed")),
    (j) => (j.tasks[1].rows[0].value.status = "timeout"),
    (j) => j.tasks[1].rows.pop(),
    (j, v) => (v.failedNames = [rule.test + " (other)"]),
    (j, v) => (v.failedNames = []),
    (j, v) => (v.status = "load_error"),
    (j, v) => (v.skipped = 1),
    (j, v) => (v.cancelled = 1),
    (j, v) => (v.todo = 1),
    (j, v) => (v.tests = 1),
    (j, v) => (v.file = "other.mjs"),
    (j, v) => Object.assign(v, { failed: 2, passed: 0 }),
    (j) => (j.tasks[1].rows[0] = j.tasks[0].rows[0]),
  ]) {
    const copy = structuredClone(job);
    mutate(copy, copy.tasks[1].rows[1].value);
    assert.equal(allowedFeedback(copy, rule), false);
  }
});
test("two live six-job runs prove bounded retries, no duplicate resources, early exit and withheld exports", () => {
  const attempts = logs.flatMap((l) => l.runs.flatMap((r) => r.attempts));
  for (const l of logs) {
    assert.deepEqual(agentReport(l.runs), l);
    assert.doesNotMatch(JSON.stringify(l), privateTokens);
  }
  for (const key of ["vm", "disk"])
    uniqueHashes(
      attempts.map((a) => a[key]),
      50,
    );
  uniqueHashes(
    logs.flatMap((l) => l.runs.map((r) => r.job)),
    12,
  );
  for (const mutate of [
    (runs) => (runs[1].attempts[0].reclaimed = false),
    (runs) => (runs[1].attempts[1].vm = runs[0].attempts[0].vm),
    (runs) => (runs[2].retries[0].recovered = false),
    (runs) => (runs[3].beforeRelease[0] = 200),
    (runs) => runs[4].stages.push(runs[4].stages[0]),
    (runs) => (runs[5].patch = 200),
  ]) {
    const copy = structuredClone(logs[0].runs);
    mutate(copy);
    assert.throws(() => agentReport(copy));
  }
});
test("the guided local model generated two new edits each time and only exported after replay", () => {
  const policy = json("examples/node/abbrev/revision.json");
  const parent = logs[0].runs.at(-1);
  const runs = ["agent-revision", "agent-revision-repeat"].map(verified);
  for (const r of runs) {
    assert.equal(r.scope, policy.scope);
    assert.equal(r.scope, parent.scope);
    assert.equal(r.parent, parent.job);
    assert.equal(r.policy, digest(policy));
    assert.deepEqual(
      r.previous,
      parent.attempts.map(({ worker, reclaimed, vm, disk }) => ({
        worker,
        reclaimed,
        vm,
        disk,
      })),
    );
    assert.deepEqual(
      r.rounds.map((s) => [s.action, s.http, s.stages.map((t) => t.passed)]),
      [
        ["revise", 409, [4, 6]],
        ["review_patch", 200, [4, 7, 7]],
      ],
    );
    assert.equal(r.rounds[0].patchHash, undefined);
    assert.match(r.rounds[1].patchHash, /^[a-f0-9]{64}$/);
    uniqueHashes(
      r.rounds.map((t) => t.change),
      2,
    );
    for (const s of r.rounds) {
      assert.match(s.model, /Qwen2.5-Coder-1.5B/);
      assert.ok(s.modelMs > 0 && s.tokens > 0);
      assert.ok(s.stages.every((t) => t.tests === 7));
      assert.equal(s.stages.length, s.attempts.length);
      assert.deepEqual([...new Set(s.stages.map((t) => t.worker))].sort(), [
        "worker-1",
        "worker-2",
      ]);
    }
  }
  assert.deepEqual(
    runs[0].rounds.map((s) => s.change),
    runs[1].rounds.map((s) => s.change),
  );
  const attempts = parent.attempts.concat(
    runs.flatMap((r) => r.rounds.flatMap((s) => s.attempts)),
  );
  assert.ok(attempts.every((a) => a.reclaimed));
  for (const key of ["vm", "disk"])
    uniqueHashes(
      attempts.map((a) => a[key]),
      13,
    );
});
test("two advisor interpretations can agree, abstain or disagree without provisioning", () => {
  const report = verified("service-advice");
  assert.equal(report.unchanged, true);
  assert.deepEqual(
    report.cases.map((c) => [
      c.reason,
      c.recommendation?.count,
      c.recommendation?.vmMiB,
    ]),
    [
      ["review_required", 8, 192],
      ["review_required", 6, 256],
      ["abstained", undefined, undefined],
      ["disagreement", undefined, undefined],
    ],
  );
  for (const c of report.cases) {
    const decisions = new Set(c.opinions.map((o) => o.choice));
    assert.ok(c.opinions.every((o) => o.elapsedMs > 0));
    if (c.reason === "disagreement") assert.equal(decisions.size, 2);
    else if (c.reason === "abstained") assert.ok(decisions.has("HOLD"));
    else assert.equal(decisions.size, 1);
  }
});
test("all service lifecycles isolate temporary work, recover exactly one VM and release every owned resource", () => {
  for (const name of [
    "services-cold",
    "services-points",
    "services-managed",
    "services-managed-repeat",
  ]) {
    const {
      version,
      ttlSeconds,
      controls: c,
      observations: o,
    } = verified(name);
    assert.deepEqual(c.capacity, {
      role: "capacity",
      decision: "revise",
      requested: 8,
      placed: 6,
    });
    assert.equal(c.idempotent, true);
    assert.ok(c.stale && c.declined);
    assert.equal(c.approvals, 7);
    assert.deepEqual(c.audit, [
      "create",
      "expired",
      "scale",
      "scale",
      "stop",
      "resume",
      "delete",
    ]);
    assert.equal(ttlSeconds, 60);
    assert.ok(c.expiryObservedMs >= ttlSeconds * 1000 && c.disconnectedMs > 0);
    assert.deepEqual(
      o.map((row) => row.guests.length),
      [0, 6, 6, 2, 3, 2, 0, 2, 0],
    );
    assert.deepEqual(
      o.map((row) => row.stage),
      [
        "empty",
        "ready",
        "repaired",
        "expired",
        "scaled",
        "resized",
        "stopped",
        "resumed",
        "deleted",
      ],
    );
    assert.deepEqual(
      o.map((row) => row.revision),
      [0, 1, 1, 2, 3, 4, 5, 6, 7],
    );
    assert.ok(c.stopConfirmedAtMs > o[1].ms && c.stopConfirmedAtMs <= o[2].ms);
    assert.ok(
      Math.abs(o[2].ms - c.stopConfirmedAtMs - c.observedAfterStopMs) < 100,
    );
    const vms = new Map();
    const diskIds = new Set();
    for (const [i, row] of o.entries()) {
      if (i) assert.ok(row.ms > o[i - 1].ms);
      assert.deepEqual(row.workers.map((w) => w.worker).sort(), [
        "worker-1",
        "worker-2",
      ]);
      for (const w of row.workers) {
        const guests = row.guests.filter((g) => g.worker === w.worker);
        assert.equal(w.machines, guests.length);
        assert.equal(w.writableDisks, guests.length);
        if (version >= 2) {
          assert.equal(w.pending, 0);
          assert.equal(w.points, new Set(guests.map((g) => g.point)).size);
          assert.equal(w.points, new Set(guests.map((g) => g.vmMiB)).size);
        }
        assert.ok(guests.reduce((s, g) => s + g.vmMiB, 0) <= 768);
      }
      uniqueHashes(
        row.guests.map((g) => g.vm),
        row.guests.length,
      );
      for (const { requests, ...g } of row.guests) {
        assert.ok(requests > 0);
        assert.equal(g.probe, g.profile === "orders" ? 69 : true);
        if (vms.has(g.vm)) assert.deepEqual(vms.get(g.vm), g);
        else if (version >= 3) {
          assert.match(g.disk, /^[a-f0-9]{64}$/);
          assert.ok(!diskIds.has(g.disk));
          diskIds.add(g.disk);
        }
        vms.set(g.vm, g);
      }
    }
    assert.equal(vms.size, 12);
    const orders = (i) =>
      o[i].guests
        .filter((g) => g.profile === "orders")
        .sort((a, b) => a.slot - b.slot);
    const changed = o[2].guests.filter(
      (g) => !o[1].guests.some((old) => old.vm === g.vm),
    );
    assert.deepEqual(changed, [orders(2)[0]]);
    if (version >= 2) assert.equal(changed[0].point, orders(1)[0].point);
    assert.deepEqual(
      orders(3).map((g) => g.vm),
      orders(2).map((g) => g.vm),
    );
    assert.deepEqual(
      orders(4)
        .slice(0, 2)
        .map((g) => g.vm),
      orders(2).map((g) => g.vm),
    );
    assert.ok(orders(5).every((g) => g.vmMiB === 192));
    if (version >= 3) {
      assert.deepEqual(
        c.calls.map((r) => r.result),
        [true, false, 26370, 1000],
      );
      assert.match(c.expiredRead, /no ready replicas/);
      for (const call of [...c.calls, c.afterExpiry]) {
        const guest = vms.get(call.vm);
        assert.equal(guest.worker, call.worker);
        assert.equal(guest.profile, call.profile);
        assert.equal(
          call.result,
          call.profile === "orders"
            ? call.priceMinor * call.quantity
            : Math.min(call.quantity, call.priceMinor) >= 0,
        );
      }
    }
  }
});
test("persistent replicas are adopted after restarting the controller and then the remote worker", () => {
  const { snapshots, clean } = verified("services-adoption");
  assert.equal(clean, true);
  assert.deepEqual(
    snapshots.map((s) => s.event),
    ["ready", "controller", "worker"],
  );
  const identity = ({ requests, ...record }) => record;
  const original = snapshots[0].measurements;
  assert.deepEqual(original.map((s) => s.worker).sort(), [
    "worker-1",
    "worker-2",
  ]);
  for (const key of ["vm", "disk", "point"])
    uniqueHashes(
      original.map((s) => s[key]),
      2,
    );
  for (const [i, s] of snapshots.entries()) {
    assert.ok(s.observedMs > 0);
    assert.deepEqual(s.answers, [151, 302]);
    assert.deepEqual(s.measurements.map(identity), original.map(identity));
    if (i)
      assert.ok(
        s.measurements.every(
          (m, n) => m.requests > snapshots[i - 1].measurements[n].requests,
        ),
      );
  }
});
test("console replay avoids revealing a later decision, cleanup, attempt or patch before it occurred", () => {
  const when = (ms) => new Date(100000 + ms).toISOString();
  const job = {
    created: when(0),
    ended: when(90),
    spec: { strategy: "fallback" },
    patchReady: true,
    agent: { action: "review_patch" },
    tasks: ["baseline", "candidate", "candidate", "replay"].map((phase, i) => ({
      phase,
      id: i + 1,
      ordinal: i,
      offset: Math.min(i, 2),
      size: 1,
      attempts: 1,
    })),
    attempts: [
      {
        task: 2,
        started: when(10),
        ended: when(20),
        reclaimedAt: when(25),
        reclaimed: true,
        status: "failed",
        metrics: { vm: "first" },
      },
      {
        task: 3,
        started: when(42),
        ended: when(65),
        reclaimedAt: when(65),
        reclaimed: true,
        status: "succeeded",
        metrics: { vm: "second" },
      },
    ],
    events: [
      {
        at: when(40),
        event: "fallback_queued",
        data: { next: 2, rejected: { candidate: 1, passed: 2, tests: 3 } },
      },
      { at: when(70), event: "replay_queued", data: { winner: 2 } },
    ],
  };
  const early = replay(job, 15);
  assert.equal(early.agent.action, "wait");
  assert.equal(early.agent.rejected.length, 0);
  assert.equal(early.agent.reclaimed, 0);
  assert.equal(early.agent.attempts, 1);
  assert.equal(early.patchReady, false);
  assert.equal(early.tasks.length, 2);
  assert.equal(replay(job, 40).tasks.length, 3);
  assert.equal(replay(job, 40).agent.rejected[0].next, 2);
  assert.equal(replay(job, 70).tasks.length, 4);
  assert.equal(replay(job, 90), job);
});
