// A job, its request receipt and the first wave of tasks commit together.
import { randomUUID } from "node:crypto";
import { chooseBatch } from "../shared/node-project.mjs";
import { submissionDigest } from "../shared/node-isolation.mjs";
import { blocks, requireThat } from "../shared/spec.mjs";
import { one } from "./job-queries.mjs";
import { checkedLinks } from "./memory.mjs";
import { publicRoute } from "./router.mjs";
import { workspaceLimits, workspaceKey } from "../shared/workspace.mjs";

const sqlJSON = JSON.stringify;
export const record = (c, job, task, event, data = {}) =>
  c.query("INSERT INTO aw_events(job,task,event,data) VALUES($1,$2,$3,$4)", [
    job,
    task,
    event,
    sqlJSON(data),
  ]);
export async function addTasks(c, id, list) {
  await c.query(
    `INSERT INTO aw_tasks(job,ordinal,phase,first_item,size)
 SELECT $1, (v->>'ordinal')::int, v->>'phase',(v->>'offset')::int,(v->>'size')::int
 FROM jsonb_array_elements($2::jsonb) v`,
    [id, sqlJSON(list)],
  );
}

export async function admitJob(store, spec, key, routing, principal) {
  if (principal) {
    requireThat(
      principal.role === "builder" &&
        spec.kind === "verify" &&
        spec.runtime === "node" &&
        !spec.memory &&
        !routing?.isolation,
      "Workspace submissions require a self-contained Node review or suite",
      403,
    );
    key = workspaceKey(principal, key);
  }
  const fingerprint = submissionDigest(spec, routing?.isolation);
  const signature =
    !principal && (await store.workloads?.identify(spec, routing));
  const result = await store.transaction(async (c) => {
    // Concurrent submissions with the same idempotency key serialize at the unique index.
    const job = await one(
      c,
      `INSERT INTO aw_jobs (id,name,kind,spec,request_key,fingerprint,routing,workspace,submitted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT(request_key) DO NOTHING RETURNING id,status`,
      [
        randomUUID(),
        spec.name,
        spec.kind,
        sqlJSON(spec),
        key,
        fingerprint,
        routing ? sqlJSON(routing) : null,
        principal?.workspace ?? null,
        principal?.member ?? null,
      ],
    );
    if (!job) return store.receipt(key, fingerprint, c);
    // Serialize admission only for new jobs. Waiting in a separate
    // statement gives COUNT a fresh READ COMMITTED snapshot after the
    // previous submitter commits. Duplicate keys never consume capacity.
    await c.query("SELECT pg_advisory_xact_lock('aw_jobs'::regclass::int, 1)");
    const eligible =
      spec.runtime === "node" && store.capacity
        ? await store.nodeWorkers(c)
        : null;
    if (eligible)
      requireThat(eligible.length, "No compatible Node worker is ready", 503);
    const pending = await one(
      c,
      "SELECT count(*)::int n FROM aw_jobs WHERE ended IS NULL",
    );
    requireThat(pending.n <= 64, "Too many unfinished jobs", 429);
    if (principal) {
      const pendingTeam = await one(
        c,
        "SELECT count(*)::int n FROM aw_jobs WHERE workspace=$1 AND ended IS NULL",
        [principal.workspace],
      );
      requireThat(
        pendingTeam.n <= workspaceLimits.jobs,
        "Workspace job limit reached",
        429,
      );
    }
    const context = spec.memory ? await checkedLinks(c, spec) : null;
    let jobSpec = spec,
      route = routing;
    if (spec.runtime === "node" && spec.filesPerVm === "auto") {
      const slotsByWorker = store.capacity?.().nodeSlots ?? {};
      const batch = chooseBatch(spec, {
        otherJobs: pending.n - 1,
        hosts: eligible?.length ?? 0,
        slots: (eligible ?? []).reduce(
          (n, id) => n + (slotsByWorker[id] ?? 0),
          0,
        ),
      });
      jobSpec = { ...spec, filesPerVm: batch.filesPerVm };
      route = { ...routing, batch };
      // Preserve the original fingerprint for duplicate POSTs. Subsequent
      // retries, replays and reruns use the exact persisted partition.
      await c.query("UPDATE aw_jobs SET spec=$2,routing=$3 WHERE id=$1", [
        job.id,
        sqlJSON(jobSpec),
        sqlJSON(route),
      ]);
    }
    const list = blocks(jobSpec);
    if (signature) {
      const work = await store.workloads.prepare(
        c,
        signature,
        jobSpec,
        list.length,
        pending.n === 1,
      );
      await c.query("UPDATE aw_jobs SET workload=$2 WHERE id=$1", [
        job.id,
        sqlJSON(work),
      ]);
    }
    await addTasks(c, job.id, list);
    await record(c, job.id, null, "queued", {
      blocks: list.length,
      routing: publicRoute(route),
    });
    if (context) await record(c, job.id, null, "memory_linked", context);
    return { ...job, duplicate: false, routing: publicRoute(route) };
  });
  store.change(result.id);
  return result;
}
