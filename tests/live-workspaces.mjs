// Two test teams on the real development fleet. Synthetic reviewer actions
// validate the protocol. They are never counted as independent adoptions.
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { contractFixture, contractInputs } from "../app/cli/contract-proof.mjs";
import { loadProject } from "../app/cli/node-source.mjs";
import { verifyWorkspaceUse } from "./workspace-use.mjs";
import { workspaceLab, people } from "./workspace-transport.mjs";
import { checkJob } from "../app/cli/matrix-receipts.mjs";
import { digest, validate } from "../app/shared/spec.mjs";
import { projectPatch } from "../app/shared/node-patch.mjs";
import { jobReview } from "../app/shared/node-review.mjs";
import { reclaimedLedger } from "../app/shared/node-ledger.mjs";
import { meterJob } from "../app/shared/usage.mjs";

if (process.argv.length !== 3 || process.argv[2] !== "--run")
  throw Error("Use --run on the idle two-host development deployment");
const { manifest, check } = contractFixture();
const base = loadProject(manifest);
const [, , both] = contractInputs(base, check);
const first = validate({ ...both, strategy: "fallback" });
const fast = validate({ ...first, candidates: first.candidates.toReversed() });
const blocked = structuredClone(first);
blocked.candidates[1].files[0].content =
  blocked.candidates[1].files[0].content.replace("[...args[0]]", "args[0]");
assert.notEqual(digest(first), digest(blocked));
const probes = [first, fast, validate(blocked), fast];
const tag = randomUUID().slice(0, 8);
const identities = Object.fromEntries(
  Object.entries(people).map(([name, p]) => [
    name,
    { ...p, workspace: "lab-" + p.workspace + "-" + tag },
  ]),
);
const state = async () =>
  diagnose(
    { ...(await api("status")), managed: await api("services") },
    { node: true, idle: true, dual: true, managed: true },
  );
const before = await state();
assert.equal(before.ok, true);
const lab = await workspaceLab(Number(process.env.AW_PORT || 8787), identities);
const checks = {};
const jobs = [];
const accepted = [];
async function expect(status, user, path, body, key) {
  const resp = await lab.read(user, path, body, key);
  assert.equal(
    resp.status,
    status,
    [
      user,
      path.replace(/[a-f0-9-]{36}/g, "JOB"),
      resp.status,
      status,
      resp.data?.error,
    ].join(" "),
  );
  checks[status] = (checks[status] ?? 0) + 1;
  return resp.data;
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ids = ["writer", "other"];
const common = "review-0";
async function submit(tenant, idx) {
  const actor = ids[tenant];
  const spec = probes[idx];
  const found = await expect(202, actor, "jobs", spec, "review-" + idx);
  accepted.push([actor, found.id]);
  return { tenant, idx, actor, spec, id: found.id };
}
try {
  for (const [name, member] of Object.entries(identities)) {
    const profile = await expect(200, name, "workspace");
    for (const k of Object.keys(member)) assert.equal(profile[k], member[k]);
    assert.deepEqual(profile.limits, { jobs: 4, leases: 2 });
  }
  await expect(403, "unenrolled", "workspace");
  await expect(403, "reviewer", "jobs", first, common);
  await expect(404, "writer", "services");
  await expect(404, "writer", "registry");
  await expect(404, "writer", "history");
  const lead = await Promise.all(ids.map((_, i) => submit(i, 0)));
  assert.notEqual(lead[0].id, lead[1].id);
  jobs.push(...lead);
  jobs.push(
    ...(await Promise.all(
      ids.flatMap((_, i) => [1, 2, 3].map((k) => submit(i, k))),
    )),
  );
  for (const [i, actor] of ids.entries()) {
    const expected = jobs.filter((j) => j.tenant === i);
    assert.equal(
      (await expect(200, actor, "jobs", first, common)).id,
      lead[i].id,
    );
    assert.equal(
      (await expect(200, actor, "receipt", undefined, common)).id,
      lead[i].id,
    );
    assert.equal(
      (await expect(200, actor, "receipt", first, common)).id,
      lead[i].id,
    );
    await expect(409, actor, "receipt", fast, common);
    await expect(429, actor, "jobs", first, "one-over");
    const list = await expect(200, actor, "jobs");
    assert.deepEqual(
      new Set(list.map((j) => j.id)),
      new Set(expected.map((j) => j.id)),
    );
    const other = "jobs/" + lead[1 - i].id;
    for (const key of ["", "/results", "/patch", "/review", "/usage"])
      await expect(404, actor, other + key);
    for (const key of ["cancel", "retry"])
      await expect(404, actor, other + "/" + key, {}, randomUUID());
  }
  const mine = "jobs/" + lead[0].id;
  await expect(404, "peer", mine);
  await expect(404, "peer", "receipt", undefined, common);
  await expect(404, "peer", mine + "/cancel", {});
  await expect(404, "outsider", mine);
  await expect(403, "reviewer", mine + "/cancel", {});
  await expect(403, "writer", mine + "/begin-review", {});
  assert.equal((await expect(200, "peer", "jobs")).length, 0);
  const deadline = performance.now() + 160000;
  const waiting = new Set(jobs);
  let peak = [0, 0];
  while (waiting.size > 0) {
    assert.ok(performance.now() < deadline, "Review timeout");
    const activity = await Promise.all(
      ids.map((w) => lab.read(w, "workspace")),
    );
    activity.forEach(({ status, data }, i) => {
      assert.equal(status, 200);
      peak[i] = Math.max(peak[i], data.active);
      assert.ok(data.active <= 2);
    });
    await Promise.all(
      [...waiting].map(async (j) => {
        const { status, data } = await lab.read(j.actor, "jobs/" + j.id);
        assert.equal(status, 200);
        if (!data.ended || !reclaimedLedger(data)) return;
        checkJob(j.spec, data, j.id);
        assert.equal(data.patchReady, j.idx !== 2);
        j.data = data;
        waiting.delete(j);
      }),
    );
    if (waiting.size) await wait(450);
  }
  console.error(
    "Both teams completed",
    jobs.length,
    "jobs. Observed peaks",
    ...peak,
  );
  const notes = [];
  for (const [i, reviewer] of ["reviewer", "outsider"].entries()) {
    const other = "jobs/" + lead[1 - i].id;
    for (const op of ["patch", "review", "usage"])
      await expect(404, reviewer, other + "/" + op);
    await expect(404, reviewer, other + "/begin-review", {});
    const list = await expect(200, reviewer, "jobs");
    assert.equal(list.length, 4);
    for (const j of jobs.filter((j) => j.tenant === i)) {
      const path = "jobs/" + j.id;
      const ready = j.data.patchReady;
      const usage = await expect(200, reviewer, path + "/usage");
      assert.deepEqual(usage, meterJob(j.data));
      const [patch, review] = await Promise.all(
        ["patch", "review"].map((k) =>
          expect(ready ? 200 : 409, reviewer, path + "/" + k),
        ),
      );
      if (ready) {
        assert.equal(patch, projectPatch(j.spec, j.data.summary.winner));
        assert.equal(review, jobReview(j.data, patch));
      }
      const [open, reopened] = await Promise.all(
        [1, 2].map(() => expect(200, reviewer, path + "/begin-review", {})),
      );
      assert.equal(open.review, reopened.review);
      assert.notEqual(open.duplicate, reopened.duplicate);
      assert.equal(open.patch, ready ? sha(patch) : null);
      const vote = {
        review: open.review,
        decision: ready ? "unsure" : "correct_block",
      };
      await expect(409, reviewer, path + "/feedback", {
        ...vote,
        review: "0".repeat(64),
      });
      const [v, w] = await Promise.all(
        [1, 2].map(() => expect(200, reviewer, path + "/feedback", vote)),
      );
      assert.notEqual(v.duplicate, w.duplicate);
      assert.equal(v.elapsedMs, w.elapsedMs);
      await expect(409, reviewer, path + "/feedback", {
        ...vote,
        decision: ready ? "declined" : "unsure",
      });
      const receipt = await expect(200, j.actor, path);
      assert.equal(
        receipt.events.filter((e) => e.event === "review_feedback").length,
        1,
      );
      assert.equal(receipt.patchReady, ready);
      notes.push({
        team: i + 1,
        case: j.idx,
        decision: v.decision,
        duplicatePrevented: true,
        patch: open.patch,
      });
    }
  }
  const remaining = lab.config.grants.filter(
    (g) =>
      g.member !== identities.writer.member ||
      g.workspace !== identities.writer.workspace,
  );
  lab.hub.replaceMembers(remaining);
  await expect(403, "writer", mine);
  await expect(200, "reviewer", mine);
  const after = await state();
  assert.ok(after.ok);
  const start = Math.min(...jobs.map((j) => Date.parse(j.data.created)));
  const reviews = jobs
    .map(({ tenant, idx, id, data }) => ({
      id: digest(id),
      team: tenant + 1,
      case: idx,
      export: data.patchReady ? 200 : 409,
      created: Date.parse(data.created) - start,
      ended: Date.parse(data.ended) - start,
      attempts: data.attempts.map((a) => ({
        point: digest(a.metrics.point),
        source: digest(a.metrics.projectKey),
        vm: digest(a.metrics.vm),
        disk: digest(a.metrics.disk),
        worker: a.worker,
        from: Date.parse(a.started) - start,
        to: Date.parse(a.ended) - start,
        mb: a.metrics.memoryMiB,
        reclaimed: a.reclaimed,
      })),
    }))
    .sort((a, b) => a.team - b.team || a.case - b.case);
  const log = {
    version: 2,
    operator: "test harness",
    fieldReviews: 0,
    teams: 2,
    clients: 5,
    commonKeySeparated: true,
    enforced: true,
    quota: { jobs: 4, leases: 2 },
    activePeak: peak,
    checks,
    notes,
    reviews,
    idle: after.idle,
  };
  verifyWorkspaceUse(log);
  console.log(JSON.stringify({ ...log, digest: digest(log) }, null, 2));
} finally {
  // Only touch this trial's receipts. A test must not hide abandoned work.
  for (const [member, id] of accepted) {
    const j = await api("jobs/" + id).catch(() => null);
    if (j && !j.ended) await api("jobs/" + id + "/cancel", {}).catch(() => {});
  }
  await lab.close();
}
