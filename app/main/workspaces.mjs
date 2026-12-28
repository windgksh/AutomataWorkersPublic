// The operator socket is privileged. Only the mTLS gateway may expose the
// following restricted projection to workspace members.
import {
  workspaceAction,
  workspaceLimits,
  principal,
  workspaceKey,
} from "../shared/workspace.mjs";
import { validate, requireThat, digest } from "../shared/spec.mjs";
import { uuid } from "../shared/wire.mjs";
import { exportedResults } from "../shared/job-results.mjs";
import { jobReview } from "../shared/node-review.mjs";
import { projectPatch } from "../shared/node-patch.mjs";
import { one, readJob, live } from "./job-queries.mjs";
import { reviewEvent } from "./workspace-reviews.mjs";
import { meterJob } from "../shared/usage.mjs";

const filter = "workspace=$1 AND ($2::text IS NULL OR submitted_by=$2)";
const scope = (a) => [a.workspace, a.role === "builder" ? a.member : null];
async function memberJob(store, a, id) {
  return store.snapshot(async (c) => {
    const found = await one(
      c,
      "SELECT submitted_by FROM aw_jobs WHERE " + filter + " AND id=$3",
      [...scope(a), id],
    );
    requireThat(found, "Job not found", 404);
    const job = await readJob(c, id);
    // Do not reveal the global sequence, including how much unrelated
    // activity occurred before or between this job's events.
    job.events.forEach((e, i) => (e.seq = String(i + 1)));
    job.submittedBy = found.submitted_by;
    return job;
  });
}
export function parseWorkspacePath(method, raw) {
  const parts = /^\/v1\/team\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(raw);
  requireThat(parts, "Not found", 404);
  const [, workspace, member, role, path] = parts;
  const actor = principal({ workspace, member, role });
  return { actor, ...workspaceAction(actor, method, path) };
}
export async function serveWorkspace({
  store,
  choose,
  kick,
  method,
  raw,
  input,
  key,
}) {
  const { actor, action, id } = parseWorkspacePath(method, raw);
  const json = (value, status = 200) => ({ value, status });
  const submit = async (spec) => {
    requireThat(
      spec.runtime === "node" && spec.kind === "verify" && !spec.memory,
      "Only self-contained Node projects are supported",
      403,
    );
    const receipt = await store.create(spec, key(), await choose(spec), actor);
    kick();
    return json(receipt, receipt.duplicate ? 200 : 202);
  };
  if (action === "workspace") {
    const counters = await one(
      store.pool,
      `SELECT count(*)::int AS pending,
      coalesce(sum((SELECT count(*) FROM aw_tasks t WHERE t.job=j.id AND t.state IN ${live})),0)::int AS active
      FROM aw_jobs j WHERE workspace=$1 AND ended IS NULL`,
      [actor.workspace],
    );
    return json({ ...actor, limits: workspaceLimits, ...counters });
  }
  if (action === "jobs") {
    const { rows } = await store.pool.query(
      `SELECT id,name,submitted_by AS "submittedBy",status,created,ended
      FROM aw_jobs WHERE ${filter} ORDER BY created DESC,id DESC LIMIT 100`,
      scope(actor),
    );
    return json(rows);
  }
  if (action === "create") return submit(validate(await input()));
  if (action === "receipt" || action === "verify-receipt") {
    const k = workspaceKey(actor, key());
    if (action === "receipt") return json(await store.receipt(k));
    const body = await input();
    const spec =
      uuid(body?.retry) && Object.keys(body).length === 1
        ? (await memberJob(store, actor, body.retry)).spec
        : validate(body);
    return json(await store.receipt(k, digest(spec)));
  }
  if (action === "begin-review" || action === "feedback")
    return json(await reviewEvent(store, actor, id, action, await input()));
  if (action === "cancel") return json(await store.cancel(id, actor));
  const job = await memberJob(store, actor, id);
  if (action === "detail") return json(job);
  if (action === "usage") return json(meterJob(job));
  if (action === "retry") {
    requireThat(job.ended, "Job is still active", 409);
    return submit(validate(job.spec));
  }
  if (action === "results")
    return json({
      id,
      name: job.name,
      status: job.status,
      summary: job.summary,
      agent: job.agent,
      reviewScope: job.reviewScope,
      rows: exportedResults(job),
    });
  requireThat(
    job.patchReady === true,
    "A replayed and fully reclaimed Node job is required",
    409,
  );
  const patch = projectPatch(job.spec, job.summary.winner);
  const note = action === "review";
  return {
    status: 200,
    value: Buffer.from(note ? jobReview(job, patch) : patch),
    type: note ? "text/markdown" : "text/x-diff",
    file: "automata-" + id + (note ? "-review.md" : ".patch"),
  };
}
