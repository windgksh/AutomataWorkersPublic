// One capacity snapshot drives the API, Redis advertisement and PG claims.
import { live } from "./job-queries.mjs";
import { schedule, publishable, singleSuiteDemand } from "./scheduler.mjs";
export async function allocateJobs(store, c, publish, claim) {
  const learning = (publish || claim) && store.workloads?.enabled;
  const { slots, workers } = store.capacity?.() ?? {
    slots: 16,
    workers: ["worker-1", "worker-2"],
  };
  const { rows } = await c.query(
    `
    SELECT j.id,j.name,j.workspace,j.spec->>'parallel' AS parallel,j.status='cancelling' AS cancelling,t.*
    ${publish ? ", (j.routing->>'runtime'='node' AND t.first_only) AS single_suite" : ""}
    ${learning ? ",j.workload->'advice' AS advice,j.workload->'timing' AS timing" : ""}
    FROM aw_jobs j CROSS JOIN LATERAL (
      SELECT count(*) FILTER(WHERE state='queued')::int AS waiting,
        count(*) FILTER(WHERE state IN ${live} AND coalesce(metrics->>'worker','worker-2')=ANY($1))::int AS active,
        count(*) FILTER(WHERE state IN ${live} AND NOT (coalesce(metrics->>'worker','worker-2')=ANY($1)))::int AS away,
        coalesce(extract(epoch FROM max(started))*1000000,0)::bigint AS last
        ${
          publish
            ? `,(count(*)=1 AND max(attempts)=0) AS first_only,
             array_agg(id ORDER BY ordinal) FILTER (WHERE state='queued') AS ids,
             array_agg(id) FILTER (WHERE state='queued' AND
               (queued_at IS NULL OR queued_at < now()-interval '12 seconds')) AS fresh`
            : ""
        }
      ${
        learning
          ? `,array_agg(DISTINCT metrics->>'worker') FILTER (WHERE attempts>0) AS owners,
         bool_or(attempts>1 OR (state='queued' AND attempts>0)) AS retrying`
          : ""
      }
      FROM aw_tasks WHERE job=j.id
    ) t WHERE j.ended IS NULL AND j.status IN ('queued','running','cancelling') ORDER BY j.created,j.id`,
    [workers],
  );
  const offers = learning ? store.workloads.offers(rows) : {};
  // Publish enough work for both hosts. Re-evaluate under the claim lock
  // before granting a single additional lease to a particular worker.
  const extra = Object.entries(offers).reduce(
    (sum, [worker, a]) =>
      workers.includes(worker) ? sum + a.target - a.before : sum,
    0,
  );
  const plan = schedule(Math.max(0, slots + extra), rows);
  if (claim) return { plan, offers };
  if (!publish) return plan;
  return {
    ...(learning ? { offers } : {}),
    ids: publishable(plan, rows),
    singles: singleSuiteDemand(plan, rows),
    // An already advertised ID is still waiting. Redis stream length alone
    // hides the queue precisely when all of the current slots are full.
    demand: plan.jobs.some(
      (j) =>
        !j.cancelling &&
        j.waiting > 0 &&
        (j.parallel === "auto" || j.active + j.away < Number(j.parallel)),
    ),
  };
}
