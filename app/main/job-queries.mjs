// Read-only snapshots of jobs and attempts. The caller supplies either a
// pool (one statement) or a repeatable-read transaction (a complete job).
import { publicWork } from "./starts.mjs";
import { publicRoute } from "./router.mjs";
import { reviewScope } from "../shared/node-review.mjs";
import { canDownloadPatch } from "../shared/node-patch.mjs";
import { agentReceipt } from "../shared/agent-receipt.mjs";
import {
  isolationSource,
  isolationComparison,
} from "../shared/node-isolation.mjs";
import { publicEvidence } from "./memory.mjs";
import { requireThat } from "../shared/spec.mjs";

export const taskSelect =
  'id,ordinal,phase,first_item AS "offset",size,state,attempts,progress,started,ended,metrics,result AS rows,error';
export const live = "('leased','running','cleaning')";
export const one = async (c, q, params) => (await c.query(q, params)).rows[0];
// A missing receipt only means no committed row was visible to this read.
// A concurrent submission can still commit later under the same key.
export async function findReceipt(c, key, expected) {
  requireThat(key, "Idempotency-Key required");
  const job = await one(
    c,
    "SELECT id,status,fingerprint,routing FROM aw_jobs WHERE request_key=$1",
    [key],
  );
  requireThat(job, "No committed job for this key", 404);
  requireThat(
    expected === null || job.fingerprint === expected,
    "Idempotency key used with different inputs",
    409,
  );
  return {
    id: job.id,
    status: job.status,
    duplicate: true,
    routing: publicRoute(job.routing),
  };
}
export async function listJobs(c, page) {
  // Let PostgreSQL compare the full timestamp. A date round-trip through
  // JS loses microseconds and can skip jobs when arrivals are concurrent.
  const archive = page
    ? `WHERE ($2::uuid IS NULL OR (created,id) <
      (SELECT created,id FROM aw_jobs WHERE id=$2))
      AND ($1::text='' OR strpos(lower(name),lower($1))>0 OR strpos(id::text,lower($1))>0
        OR (lower($1) IN ('rust','python','node') AND (
          lower($1)=coalesce(routing->>'runtime','python') OR EXISTS (
            SELECT 1 FROM aw_tasks x WHERE x.job=aw_jobs.id AND x.metrics->>'runtime'=lower($1)))))`
    : "";
  return (
    await c.query(
      `WITH recent AS (SELECT id,name,kind,status,created,started,ended,summary,routing - 'plan' AS routing FROM aw_jobs
    ${archive} ORDER BY created DESC,id DESC LIMIT ${page ? 51 : 100})
   SELECT j.*,stats.* FROM recent j CROSS JOIN LATERAL (SELECT count(*)::int AS total,
    array_agg(DISTINCT t.metrics->>'runtime') FILTER (WHERE t.metrics ? 'runtime') AS runtimes,
    count(*) FILTER(WHERE t.ended IS NOT NULL)::int AS finished, count(*) FILTER(WHERE state IN ${live})::int AS active,
    coalesce(sum(jsonb_array_length(t.result)),0)::int AS processed
    FROM aw_tasks t WHERE t.job=j.id) AS stats ORDER BY j.created DESC,j.id DESC`,
      page ? [page.query, page.before] : [],
    )
  ).rows;
}
export async function readJob(c, id) {
  const job = await one(
    c,
    "SELECT id,name,kind,spec,status,summary,created,started,ended,workload,routing - 'plan' AS routing FROM aw_jobs WHERE id=$1",
    [id],
  );
  requireThat(job, "Job not found", 404);
  job.routing = publicRoute(job.routing);
  job.tasks = (
    await c.query(
      `SELECT ${taskSelect} FROM aw_tasks WHERE job=$1 ORDER BY ordinal`,
      [id],
    )
  ).rows;
  job.events = (
    await c.query(
      "SELECT seq,task,event,at,data FROM aw_events WHERE job=$1 ORDER BY seq",
      [id],
    )
  ).rows;
  job.attempts = (
    await c.query(
      'SELECT a.task,a.worker,a.started,a.ended,a.status,a.reclaimed,a.reclaimed_at AS "reclaimedAt",a.metrics FROM aw_attempts a JOIN aw_tasks t ON a.task=t.id WHERE t.job=$1 ORDER BY a.started',
      [id],
    )
  ).rows;
  if (job.spec.runtime === "node") {
    job.patchReady = canDownloadPatch(job);
    if (job.spec.strategy === "fallback") job.agent = agentReceipt(job);
    if (job.spec.mode !== "suite") job.reviewScope = reviewScope(job.spec);
    if (job.spec.mode === "suite") {
      job.canIsolate = !!isolationSource(job);
      const comparison = isolationComparison(job);
      if (comparison) job.isolation = comparison;
    }
  }
  if (job.spec.memory) {
    const memory = await one(
      c,
      "SELECT enabled, remembered, evidence, remembered >= now()-interval '30 days' AS fresh FROM aw_memory WHERE job=$1",
      [id],
    );
    job.memory = {
      saved: !!memory,
      ...(memory
        ? {
            enabled: memory.enabled,
            remembered: memory.remembered,
            fresh: memory.fresh,
            ...publicEvidence(memory.evidence),
          }
        : {}),
      context:
        job.events.find((event) => event.event === "memory_linked")?.data ??
        null,
    };
  }
  if (job.workload) publicWork(job);
  else delete job.workload;
  return job;
}
export async function jobStats(c) {
  return one(
    c,
    `SELECT (SELECT count(*)::int FROM aw_jobs) AS jobs,
   coalesce(sum(CASE WHEN result IS NOT NULL THEN progress ELSE 0 END),0)::bigint::text AS inputs,
   count(*) FILTER(WHERE state='queued')::int AS waiting,
   count(*) FILTER(WHERE state IN ${live})::int AS active,
   count(*) FILTER(WHERE ended IS NOT NULL)::int AS finished,
   (SELECT count(*)::int FROM aw_attempts WHERE reclaimed) AS reclaimed,
   (SELECT count(*)::int FROM aw_attempts WHERE NOT reclaimed AND ended IS NOT NULL
      AND metrics->>'disposition'='pooled') AS retained,
   (SELECT count(*)::int FROM aw_attempts WHERE NOT reclaimed AND ended IS NOT NULL
      AND metrics->>'disposition'='deleting' AND ended>clock_timestamp()-interval '15 seconds') AS draining,
   (SELECT count(*)::int FROM aw_attempts WHERE NOT reclaimed AND ended IS NOT NULL
      AND metrics->>'disposition' IS DISTINCT FROM 'pooled'
      AND NOT (coalesce(metrics->>'disposition','')='deleting' AND ended>clock_timestamp()-interval '15 seconds')) AS unresolved
   FROM aw_tasks`,
  );
}

// Two reviews can use the same upstream Git revisions and different tests,
// package bytes or timeouts. Group by the immutable inputs. Candidate edits,
// the display name and the placement policy can change on the next review.
// Keep the query read-only, including on databases created before this view.
export async function projectCatalog(c) {
  const { rows } = await c.query(`
    WITH variants AS (
      SELECT id,created,
        sha256(convert_to(jsonb_build_array(spec->'project',spec->'cases',spec->'timeout')::text,'UTF8')) AS scope
        FROM aw_jobs
        WHERE kind='verify' AND status='succeeded' AND routing->>'runtime'='node'
          AND spec->>'mode' IS DISTINCT FROM 'suite'
    ), latest AS (
      SELECT DISTINCT ON (scope) id,created,scope FROM variants
        ORDER BY scope,created DESC,id DESC
    ), chosen AS (
      SELECT * FROM latest ORDER BY created DESC,id DESC LIMIT 64
    )
    SELECT x.id,x.created,spec->'project' AS project,spec->'cases' AS cases,
       (spec->>'timeout')::int AS timeout
    FROM chosen x JOIN aw_jobs j ON j.id=x.id
    ORDER BY x.created DESC,x.id DESC
  `);
  // JSONB text only groups equivalent rows within PostgreSQL. Compute
  // the portable input digest on the short list using the CLI serializer.
  return rows.map(({ id, created, project, cases, timeout }) => ({
    id,
    created,
    scope: reviewScope({ project, cases, timeout }),
    repository: project.repository,
    commit: project.commit,
    testsAt: project.testsAt,
    reviewTest: project.reviewTest ?? null,
    timeout,
    files: cases.length,
    packages: project.packages?.length ?? 0,
    tests: cases.reduce((n, c) => n + c.expected, 0),
  }));
}
