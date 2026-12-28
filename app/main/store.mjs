import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { assertAuthority } from "../ha/guard.mjs";
import { dispatch } from "./router.mjs";
import { NODE_MIN_MIB } from "../shared/node-project.mjs";
import {
  taskSelect,
  one,
  live,
  findReceipt,
  listJobs,
  readJob,
  jobStats,
  projectCatalog,
} from "./job-queries.mjs";
import { acceptsNode } from "./scheduler.mjs";
import { allocateJobs } from "./job-allocation.mjs";
import { addTasks, admitJob, record } from "./job-admission.mjs";
import { remember, recall, patchForReview } from "./memory.mjs";
import {
  decision,
  digest,
  requireThat,
  finalStates,
  validateRows,
} from "../shared/spec.mjs";
const sqlJSON = (x) => JSON.stringify(x);
const leaseSeconds = 18;
export class Store {
  constructor(onChange = () => {}) {
    this.change = onChange;
    this.conflicts = {
      deadlocks: 0,
      serializationFailures: 0,
      retries: 0,
      exhausted: 0,
    };
    this.pool = new pg.Pool({
      host: process.env.PGHOST ?? "/var/run/postgresql",
      database: process.env.PGDATABASE ?? "automata_workers",
      max: 12,
      connectionTimeoutMillis: 3500,
      statement_timeout: 8000,
      application_name: "automata-main",
    });
    this.pool.on("error", () =>
      console.warn("PostgreSQL connection interrupted"),
    );
  }
  async init() {
    assertAuthority();
    await this.pool.query(
      readFileSync(new URL("schema.sql", import.meta.url), "utf8"),
    );
    // Recover opted-in evidence from runs settled before deferred cleanup
    // triggered indexing. Keep the original result timestamp and expiry.
    await this.transaction(async (c) => {
      const missing = await c.query(
        `SELECT j.id FROM aw_jobs j WHERE j.kind='verify' AND j.spec ? 'memory'
           AND j.ended >= now()-interval '30 days' AND j.status IN ('succeeded','failed')
           AND NOT EXISTS (SELECT 1 FROM aw_memory m WHERE m.job=j.id)
           AND EXISTS (SELECT 1 FROM aw_tasks t WHERE t.job=j.id
             AND t.metrics->>'disposition'='deleting' AND t.metrics->>'reclaimed'='true')`,
      );
      await this.indexVerified(
        c,
        missing.rows.map((j) => j.id),
      );
    });
  }
  async transaction(run) {
    // Callbacks do only database work. Never replay a network call, a VM
    // execution or an ambiguous COMMIT after a lost connection.
    for (let attempt = 0; ; attempt++) {
      const c = await this.pool.connect();
      let discard = false;
      try {
        assertAuthority();
        await c.query("BEGIN");
        const v = await run(c);
        assertAuthority();
        await c.query("COMMIT");
        return v;
      } catch (e) {
        try {
          await c.query("ROLLBACK");
        } catch {
          discard = true;
        }
        if (e.code === "40P01") this.conflicts.deadlocks++;
        else if (e.code === "40001") this.conflicts.serializationFailures++;
        else throw e;
        if (discard || attempt >= 2) {
          this.conflicts.exhausted++;
          throw e;
        }
        this.conflicts.retries++;
      } finally {
        c.release(discard);
      }
      const backoff = 10 * 2 ** attempt;
      await delay(backoff + Math.floor(Math.random() * backoff));
    }
  }
  async workerLimits() {
    return (
      await this.pool.query(
        'SELECT worker,vm_mib AS "vmMiB",budget_mib AS "budgetMiB",revision,adaptive,learned FROM aw_worker_limits',
      )
    ).rows;
  }
  async nodeWorkers(c) {
    const live = this.capacity?.().nodeWorkers ?? [];
    if (!live.length) return [];
    // A committed resize may be newer than the worker's last published
    // profile. Serialize this check with job admission and both limit edits.
    const { rows } = await c.query(
      "SELECT worker FROM aw_worker_limits WHERE vm_mib < $1",
      [NODE_MIN_MIB],
    );
    return live.filter((id) => !rows.some((row) => row.worker === id));
  }
  async setLimits(worker, { vmMiB, budgetMiB, revision, adaptive, learned }) {
    assertAuthority();
    const query =
      revision === 0
        ? "INSERT INTO aw_worker_limits(worker,vm_mib,budget_mib,adaptive,learned,revision) VALUES($1,$2,$3,coalesce($4,false),coalesce($4,false) AND coalesce($5,false),1) ON CONFLICT DO NOTHING"
        : "UPDATE aw_worker_limits SET vm_mib=$2,budget_mib=$3,adaptive=coalesce($4,adaptive),learned=coalesce($4,adaptive) AND coalesce($5,learned),revision=revision+1,updated=clock_timestamp() WHERE worker=$1 AND revision=$6";
    // A memory-only edit from an older client preserves the current CPU policy.
    const params = [
      worker,
      vmMiB,
      budgetMiB,
      adaptive ?? null,
      learned ?? null,
    ];
    if (revision) params.push(revision);
    const result = await this.transaction(async (c) => {
      await this.services?.reserveJobs(c, worker, budgetMiB);
      if (vmMiB < NODE_MIN_MIB && this.capacity) {
        await c.query(
          "SELECT pg_advisory_xact_lock('aw_jobs'::regclass::int, 1)",
        );
        const active = await one(
          c,
          "SELECT id FROM aw_jobs WHERE ended IS NULL AND routing->>'runtime'='node' LIMIT 1",
        );
        if (active)
          requireThat(
            (await this.nodeWorkers(c)).some((id) => id !== worker),
            "Keep one Node worker until pending verifications finish",
            409,
          );
      }
      const saved = await one(
        c,
        query +
          ' RETURNING vm_mib AS "vmMiB",budget_mib AS "budgetMiB",revision,adaptive,learned',
        params,
      );
      requireThat(saved, "Worker limits changed. Refresh before editing.", 409);
      return saved;
    });
    this.change();
    return result;
  }
  async receipt(key, expected = null, c = this.pool) {
    return findReceipt(c, key, expected);
  }
  async create(spec, key = null, routing = null, principal = null) {
    return admitJob(this, spec, key, routing, principal);
  }
  // Read counters, the schedule and job progress from one committed snapshot.
  // A fast pooled call can otherwise finish between two adjacent SELECTs.
  async snapshot(read) {
    return this.transaction(async (c) => {
      await c.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      return read(c);
    });
  }
  async list(c = this.pool, page = null) {
    return listJobs(c, page);
  }
  async history(query, before) {
    const rows = await this.list(this.pool, { query, before });
    const jobs = rows.slice(0, 50);
    return { jobs, next: rows.length > jobs.length ? jobs.at(-1).id : null };
  }
  async detail(id, c = null) {
    return c ? readJob(c, id) : this.snapshot((client) => readJob(client, id));
  }
  async recall(query, priorCode) {
    return recall(this.pool, query, null, priorCode);
  }
  async review(query, id) {
    return this.snapshot((c) => patchForReview(c, query, id));
  }
  async setMemory(id, enabled) {
    requireThat(typeof enabled === "boolean", "Expected enabled flag");
    const updated = await this.transaction(async (c) => {
      const old = await one(
        c,
        "SELECT enabled FROM aw_memory WHERE job=$1 FOR UPDATE",
        [id],
      );
      requireThat(old, "Memory not found", 404);
      if (enabled !== old.enabled) {
        await c.query("UPDATE aw_memory SET enabled=$2 WHERE job=$1", [
          id,
          enabled,
        ]);
        await record(
          c,
          id,
          null,
          enabled ? "memory_restored" : "memory_excluded",
        );
      }
      return { id, enabled };
    });
    this.change(id);
    return updated;
  }
  async cancel(id, principal = null) {
    const state = await this.transaction(async (c) => {
      const job = await one(
        c,
        "SELECT * FROM aw_jobs WHERE id=$1 AND ($2::text IS NULL OR (workspace=$2 AND submitted_by=$3)) FOR NO KEY UPDATE",
        [id, principal?.workspace ?? null, principal?.member ?? null],
      );
      requireThat(job, "Job not found", 404);
      if (finalStates.includes(job.status) || job.status === "cancelling")
        return job.status;
      await c.query(
        "UPDATE aw_tasks SET state='cancelled',ended=clock_timestamp() WHERE job=$1 AND state='queued'",
        [id],
      );
      await c.query("UPDATE aw_jobs SET status='cancelling' WHERE id=$1", [id]);
      await record(c, id, null, "cancel_requested");
      return this.settle(c, { ...job, status: "cancelling" });
    });
    this.change(id);
    return { id, status: state };
  }
  async nodeProjects() {
    return projectCatalog(this.pool);
  }
  async settle(c, job) {
    const active = await one(
      c,
      "SELECT id FROM aw_tasks WHERE job=$1 AND ended IS NULL LIMIT 1",
      [job.id],
    );
    if (active) return job.status;
    const tasks = (
      await c.query(
        `SELECT ${taskSelect} FROM aw_tasks WHERE job=$1 ORDER BY ordinal`,
        [job.id],
      )
    ).rows;
    const answer =
      job.status === "cancelling"
        ? { status: "cancelled" }
        : decision(job.spec, tasks);
    if (!answer) throw Error("unsettled tasks");
    // This transaction already holds the job lock. Commit the rejection
    // and its successor together, including on a redelivered worker reply.
    if (answer.fallback) {
      await addTasks(c, job.id, answer.fallback);
      await record(c, job.id, null, "fallback_queued", {
        rejected: answer.rejected,
        next: answer.fallback[0].offset,
        batches: answer.fallback.length,
      });
      return "running";
    }
    if (answer.replay || answer.replays) {
      const replays = answer.replays ?? [answer.replay];
      await addTasks(c, job.id, replays);
      await record(c, job.id, null, "replay_queued", {
        winner: replays[0].offset,
        ...(answer.replays ? { batches: replays.length } : {}),
      });
      return "running";
    }
    const completed = await one(
      c,
      'UPDATE aw_jobs SET status=$2,summary=$3,ended=clock_timestamp() WHERE id=$1 RETURNING (extract(epoch FROM (ended-created))*1000)::float8 AS "elapsedMs"',
      [job.id, answer.status, sqlJSON(answer)],
    );
    if (job.workload) {
      const observation = this.workloads?.observed(
        job,
        tasks,
        answer.status,
        completed.elapsedMs,
      );
      if (observation)
        await c.query(
          // Save actual first-lease limits, never the tentative forecasts.
          // A missing, bounded or busy host leaves an incomplete combination,
          // which cannot be used as a completion-time comparison.
          `UPDATE aw_jobs SET workload=(workload-'periods')||$2::jsonb||
             CASE WHEN workload ? 'cohort' THEN jsonb_build_object('initial',(
               SELECT jsonb_object_agg(data->>'worker',data#>'{start,target}')
               FROM aw_events WHERE job=$1 AND event='leased' AND data ? 'start'
                 AND data#>>'{start,reason}' IN ('unseen','baseline','conflict','history')
             )) ELSE '{}'::jsonb END WHERE id=$1`,
          [job.id, sqlJSON({ observed: observation })],
        );
    }
    if (job.spec.memory) await this.indexVerified(c, [job.id]);
    await record(c, job.id, null, "job_" + answer.status, answer);
    return answer.status;
  }
  async indexVerified(c, ids) {
    if (!ids.length) return;
    // Receipts on two workers can arrive concurrently. Serialize on each
    // job, then read the attempts in a *new* statement after taking the lock.
    // Otherwise two last receipts could each miss the other one's commit.
    const { rows } = await c.query(
      `SELECT id,spec,ended,summary FROM aw_jobs
        WHERE id=ANY($1::uuid[]) AND kind='verify' AND spec ? 'memory'
        ORDER BY id FOR NO KEY UPDATE`,
      [ids],
    );
    for (const job of rows) {
      if (!job.ended || !job.summary) continue;
      const pending = await one(
        c,
        `SELECT 1 FROM aw_tasks t JOIN aw_attempts a ON a.task=t.id
           WHERE t.job=$1 AND NOT a.reclaimed LIMIT 1`,
        [job.id],
      );
      if (pending) continue;
      const tasks = await c.query(
        `SELECT ${taskSelect} FROM aw_tasks WHERE job=$1 ORDER BY ordinal`,
        [job.id],
      );
      await remember(c, job, tasks.rows, job.summary);
    }
  }
  async allocation(c = this.pool, publish = false, claim = false) {
    return allocateJobs(this, c, publish, claim);
  }
  async delivery() {
    return this.allocation(this.pool, true);
  }
  async ready() {
    return (await this.delivery()).ids;
  }
  async mark(ids) {
    assertAuthority();
    if (ids.length)
      await this.pool.query(
        "UPDATE aw_tasks SET queued_at=clock_timestamp() WHERE id=ANY($1::uuid[]) AND state='queued'",
        [ids],
      );
  }
  async unmark() {
    assertAuthority();
    await this.pool.query(
      "UPDATE aw_tasks SET queued_at=NULL WHERE state='queued'",
    );
  }
  async claim(id, boot, rustReady = false, worker = "worker-2") {
    return (await this.claimMany([id], boot, rustReady, worker))[0] ?? null;
  }
  async claimMany(ids, boot, rustReady, worker, normalRoom = ids.length) {
    if (!ids.length) return [];
    const batch = await this.transaction(async (c) => {
      // Acquire job locks in a stable order across both consumers, then
      // honor stream order and re-check per-job parallelism for every ID.
      const locked = await c.query(
        `SELECT j.id,j.workspace FROM aw_jobs j
        WHERE j.id IN (SELECT job FROM aw_tasks WHERE id=ANY($1::uuid[]))
        ORDER BY j.id FOR NO KEY UPDATE`,
        [ids],
      );
      // Workers can be claiming different jobs belonging to one workspace.
      // Serialize only those claims before re-reading the shared lease budget.
      if (locked.rows.some((j) => j.workspace))
        await c.query(
          "SELECT pg_advisory_xact_lock('aw_jobs'::regclass::int, 2)",
        );
      if (this.capacity && !this.capacity().workers.includes(worker)) {
        await c.query(
          "UPDATE aw_tasks SET queued_at=NULL WHERE state='queued' AND id=ANY($1::uuid[])",
          [ids],
        );
        return [];
      }
      // Redis may still contain IDs published for a previous fair share.
      // Recalculate under the job locks before creating a single lease.
      const { plan, offers } = await this.allocation(c, false, true);
      const permits = new Map(plan.jobs.map((j) => [j.id, j]));
      const offer = offers[worker];
      const room = offer?.target ?? normalRoom;
      const tasks = [];
      const held = [];
      for (const id of ids) {
        if (tasks.length >= room) {
          held.push(id);
          continue;
        }
        const task = await this.claimIn(
          c,
          id,
          boot,
          rustReady,
          worker,
          permits,
          tasks.length ? null : offer,
        );
        if (task) tasks.push(task);
      }
      if (held.length)
        await c.query(
          "UPDATE aw_tasks SET queued_at=NULL WHERE id=ANY($1::uuid[]) AND state='queued'",
          [held],
        );
      return tasks;
    });
    if (batch.length) this.change(batch[0].job);
    return batch;
  }
  async claimIn(c, id, boot, rustReady, worker, permits, start) {
    const job = await one(
      c,
      `SELECT j.*,t.ordinal,t.phase,t.first_item,t.attempts,
      EXTRACT(EPOCH FROM clock_timestamp())*1000 AS now_ms,t.metrics->>'preferSince' AS prefer_since,t.metrics->>'worker' AS previous_worker
      FROM aw_jobs j JOIN aw_tasks t ON j.id=t.job WHERE t.id=$1 AND t.state='queued' AND j.status IN ('queued','running') FOR NO KEY UPDATE OF j`,
      [id],
    );
    if (!job) return null;
    const limit = permits.get(job.id);
    if (
      !limit?.grants ||
      limit.active >= limit.target ||
      (job.spec.parallel !== "auto" &&
        limit.active + limit.away >= job.spec.parallel)
    ) {
      await c.query(
        "UPDATE aw_tasks SET queued_at=NULL WHERE id=$1 AND state='queued'",
        [id],
      );
      return null;
    }
    let nodeHostCount;
    if (job.spec.runtime === "node" && this.capacity) {
      const ready = this.capacity().nodeWorkers ?? [];
      nodeHostCount = ready.length;
      if (!acceptsNode(job, worker, ready)) {
        await c.query(
          `UPDATE aw_tasks SET queued_at=NULL, metrics=metrics||
          jsonb_build_object('preferSince',coalesce((metrics->>'preferSince')::numeric,$2::numeric))
          WHERE id=$1 AND state='queued'`,
          [id, job.now_ms],
        );
        return null;
      }
    }
    const lease = randomUUID();
    const block = await one(
      c,
      `UPDATE aw_tasks SET state='leased',lease=$2,attempts=attempts+1,
      expires=clock_timestamp()+interval '${leaseSeconds} seconds',started=clock_timestamp(),progress=0,metrics='{}',error=NULL
      WHERE id=$1 AND state='queued' RETURNING ${taskSelect}`,
      [id, lease],
    );
    if (!block) return null;
    const assignment = dispatch(job, block, rustReady, nodeHostCount);
    const { runtime, routeReason, kernel } = assignment;
    const selected = {
      worker,
      runtime,
      routeReason,
      ...(kernel ? { kernel } : {}),
    };
    await c.query("UPDATE aw_tasks SET metrics=$2 WHERE id=$1", [
      id,
      sqlJSON(selected),
    ]);
    await c.query(
      "INSERT INTO aw_attempts (lease,task,boot,metrics,worker) VALUES ($1,$2,$3,$4,$5)",
      [lease, id, boot, sqlJSON(selected), worker],
    );
    if (job.status === "queued")
      await c.query(
        // A fallback on the first host invalidates the joint plan for a
        // later claimant, even if the fleet looks healthy by then.
        `UPDATE aw_jobs SET status='running',started=clock_timestamp(),
           workload=CASE WHEN $2 THEN workload ELSE workload-'timing' END
          WHERE id=$1`,
        [job.id, !!start?.timing],
      );
    await record(c, job.id, id, "leased", {
      attempt: block.attempts,
      ordinal: block.ordinal,
      target: limit.target,
      activeBefore: limit.active,
      ...(start ? { start } : {}),
      ...selected,
    });
    limit.active++;
    limit.grants--;
    return {
      job: job.id,
      lease,
      phase: block.phase,
      // Keep identical immutable source trees owned by different members
      // in separate caches. This tag never travels into the guest.
      ...(job.workspace
        ? { cacheScope: digest([job.workspace, job.submitted_by]) }
        : {}),
      ...assignment,
      ...(start ? { start } : {}),
    };
  }
  async heartbeat(leases, owner = null) {
    assertAuthority();
    if (!leases.length) return [];
    const liveJobs = await this.pool.query(
      `UPDATE aw_tasks t SET expires=clock_timestamp()+interval '${leaseSeconds} seconds' FROM aw_jobs j, aw_attempts a
   WHERE t.lease=ANY($1::uuid[]) AND t.state IN ${live} AND t.expires>clock_timestamp()
     AND a.lease=t.lease AND ($2::text IS NULL OR (a.worker=$2 AND a.boot=$3))
     AND j.id=t.job AND j.status='running' RETURNING t.lease`,
      [leases, owner?.worker, owner?.boot],
    );
    const ids = new Set(liveJobs.rows.map((v) => v.lease));
    return leases.filter((x) => !ids.has(x));
  }
  async progress(lease, event, data, owner = null) {
    return this.applyEvents([{ lease, event, data }], owner);
  }
  async finish(lease, reply, why, owner = null) {
    return this.applyEvents([{ lease, event: "done", reply, why }], owner);
  }
  async confirmCleanup(lease, data, owner) {
    return this.applyEvents([{ lease, event: "disposed", data }], owner);
  }
  async applyEvents(events, owner) {
    if (!events.length) return 0;
    // Preserve wire order, including running -> result -> cleanup for the
    // same lease. One commit per poll. A dropped reply may replay the batch.
    const changed = await this.transaction(async (c) => {
      const ids = [...new Set(events.map((e) => e.lease))];
      // Even one lease can report progress and completion in the same
      // poll. Lock parent jobs before touching task rows or inserting
      // foreign-key event records. Both writers use the same UUID order.
      await c.query(
        `SELECT j.id FROM aw_jobs j
        WHERE j.id IN (SELECT t.job FROM aw_tasks t JOIN aw_attempts a ON a.task=t.id
          WHERE a.lease=ANY($1::uuid[])) ORDER BY j.id FOR NO KEY UPDATE`,
        [ids],
      );
      let n = 0;
      for (const { event, lease, reply, why, data } of events) {
        if (event === "disposed")
          n += await this.cleanupIn(c, lease, data, owner);
        else if (event === "done")
          n += Number(!!(await this.finishIn(c, lease, reply, why, owner)));
        else
          n += Number(!!(await this.progressIn(c, lease, event, data, owner)));
      }
      return n;
    });
    if (changed) this.change();
    return changed;
  }
  async progressIn(c, lease, event, data, owner) {
    const t = await one(
      c,
      `UPDATE aw_tasks SET state=CASE WHEN $2='step' THEN state ELSE $2 END,
    progress=GREATEST(progress,COALESCE(($3::jsonb->>'completed')::int,0)), metrics=metrics||$3::jsonb
    WHERE lease=$1 AND ended IS NULL AND expires>clock_timestamp()
    AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM aw_attempts WHERE lease=$1 AND worker=$4 AND boot=$5))
    RETURNING id,job`,
      [
        lease,
        event,
        sqlJSON(owner ? { ...data, worker: owner.worker } : data),
        owner?.worker,
        owner?.boot,
      ],
    );
    if (t)
      await record(
        c,
        t.job,
        t.id,
        event,
        owner ? { ...data, worker: owner.worker } : data,
      );
    return t;
  }
  async finishIn(c, lease, reply, why, owner) {
    const lateCleanup = async () => {
      if (reply?.metrics?.reclaimed !== true) return;
      // A reconnect can confirm disposal of a previous attempt. Never let
      // the expired worker rewrite the block, its result or its active lease.
      const attempt = await one(
        c,
        `UPDATE aw_attempts a SET reclaimed=true,reclaimed_at=clock_timestamp(),
          metrics=a.metrics||'{"reclaimed":true}'::jsonb FROM aw_tasks t
          WHERE a.lease=$1 AND a.task=t.id AND a.status='lease_expired'
          AND a.ended IS NOT NULL AND NOT a.reclaimed
          AND ($2::text IS NULL OR (a.worker=$2 AND a.boot=$3)) RETURNING t.job,t.phase`,
        [lease, owner?.worker, owner?.boot],
      );
      if (attempt && attempt.phase !== "map")
        await this.indexVerified(c, [attempt.job]);
      return attempt?.job;
    };
    const job = await one(
      c,
      "SELECT j.* FROM aw_jobs j JOIN aw_tasks t ON j.id=t.job JOIN aw_attempts a ON a.lease=t.lease WHERE t.lease=$1 AND ($2::text IS NULL OR (a.worker=$2 AND a.boot=$3)) FOR NO KEY UPDATE OF j",
      [lease, owner?.worker, owner?.boot],
    );
    if (!job) return lateCleanup();
    const t = await one(
      c,
      `SELECT ${taskSelect},expires,expires<=clock_timestamp() AS expired FROM aw_tasks WHERE lease=$1 AND ended IS NULL FOR UPDATE`,
      [lease],
    );
    if (!t) return lateCleanup();
    if (why === "lease_expired" && !t.expired) return;
    if (t.expired && why !== "worker_restarted") why = "lease_expired";
    const stopped = job.status === "cancelling";
    const retry = !!why && !stopped && t.attempts < 3;
    const metrics = { ...t.metrics, ...reply?.metrics };
    if (owner) metrics.worker = owner.worker;
    if (why === "worker_restarted") metrics.reclaimed = true;
    let rows = null,
      state;
    if (stopped) state = "cancelled";
    else if (why) state = retry ? "queued" : "failed";
    else {
      rows = validateRows(job.spec, t, reply.rows);
      state = rows.every((row) => row.ok && row.pass !== false)
        ? "succeeded"
        : "failed";
    }
    const outcome = why ?? state;
    await c.query(
      `UPDATE aw_attempts SET ended=clock_timestamp(),status=$2,reclaimed=$3,metrics=$4,
          reclaimed_at=CASE WHEN $3 THEN clock_timestamp() END WHERE lease=$1`,
      [lease, outcome, metrics.reclaimed === true, sqlJSON(metrics)],
    );
    await c.query(
      `UPDATE aw_tasks SET state=$2, lease=NULL,expires=NULL,queued_at=NULL,
    ended=CASE WHEN $2='queued' THEN NULL ELSE clock_timestamp() END,metrics=$3,result=$4,error=$5,
    progress=CASE WHEN $2='queued' THEN 0 ELSE COALESCE($6,progress) END WHERE id=$1`,
      [
        t.id,
        state,
        sqlJSON(metrics),
        rows ? sqlJSON(rows) : null,
        why ?? null,
        rows?.length ?? null,
      ],
    );
    await record(c, job.id, t.id, retry ? "retry" : state, {
      ordinal: t.ordinal,
      worker: metrics.worker ?? "worker-2",
      runtime: metrics.runtime ?? "python",
      reason: why ?? null,
      reclaimed: !!metrics.reclaimed,
      disposition: metrics.disposition,
      poolHit: metrics.poolHit,
      totalMs: metrics.totalMs ?? null,
    });
    await this.settle(c, job);
    return job.id;
  }
  async cleanupIn(c, lease, receipt, owner) {
    // A VM may serve several successful leases. A disposal receipt is scoped
    // to one physical slot, worker AND boot. It cannot change an output.
    requireThat(owner?.boot && owner?.worker, "Cleanup owner missing");
    const { poolId, cleanupMs, totalMs, reason } = receipt;
    const patch = poolId
      ? { disposalMs: cleanupMs, disposalReason: reason }
      : { cleanupMs, totalMs, disposalReason: reason };
    const confirmed = await c.query(
      `WITH disposed AS (
        UPDATE aw_attempts a SET reclaimed=true,reclaimed_at=clock_timestamp(),
          metrics=metrics || $5::jsonb || '{"reclaimed":true}'::jsonb
        WHERE a.worker=$1 AND a.boot=$2 AND a.ended IS NOT NULL AND NOT a.reclaimed
        AND (($3::text IS NOT NULL AND a.metrics->>'poolId'=$3)
          OR ($3::text IS NULL AND a.lease=$4 AND NOT (a.metrics ? 'poolId')))
        RETURNING a.task,a.status,a.metrics
      ), updated AS (
        UPDATE aw_tasks t SET metrics=d.metrics FROM disposed d
        WHERE t.id=d.task AND t.ended IS NOT NULL AND t.state=d.status
          AND t.metrics->>'vm'=d.metrics->>'vm'
      ) SELECT count(*)::int AS n,
          array_agg(DISTINCT t.job) FILTER (WHERE t.phase <> 'map') AS verification
        FROM disposed d JOIN aw_tasks t ON t.id=d.task`,
      [owner.worker, owner.boot, poolId ?? null, lease, sqlJSON(patch)],
    );
    const { n, verification } = confirmed.rows[0];
    if (verification) await this.indexVerified(c, verification);
    return n;
  }
  async recover(boot = null, worker = "worker-2") {
    const q = boot
      ? "a.boot<>$1 AND a.worker=$2"
      : "t.expires<clock_timestamp()";
    const tasks = (
      await this.pool.query(
        `SELECT t.lease FROM aw_tasks t JOIN aw_attempts a ON t.lease=a.lease WHERE ${q}`,
        boot ? [boot, worker] : [],
      )
    ).rows;
    for (const { lease } of tasks)
      await this.finish(
        lease,
        null,
        boot ? "worker_restarted" : "lease_expired",
      );
    if (boot) {
      const swept = await this.transaction(async (c) => {
        const result = await c.query(
          `WITH disposed AS (
          UPDATE aw_attempts SET reclaimed=true,reclaimed_at=clock_timestamp(),
            metrics=metrics||'{"reclaimed":true,"disposalReason":"restart"}'::jsonb
            WHERE boot<>$1 AND worker=$2 AND ended IS NOT NULL AND NOT reclaimed
            RETURNING task,status,metrics
        ), updated AS (
          UPDATE aw_tasks t SET metrics=d.metrics FROM disposed d
          WHERE t.id=d.task AND t.ended IS NOT NULL AND t.state=d.status
            AND t.metrics->>'vm'=d.metrics->>'vm'
        ) SELECT t.job,t.phase FROM disposed d JOIN aw_tasks t ON t.id=d.task`,
          [boot, worker],
        );
        await this.indexVerified(
          c,
          result.rows.filter((t) => t.phase !== "map").map((t) => t.job),
        );
        return result.rowCount;
      });
      if (swept) this.change();
    }
  }
  async stats(c = this.pool) {
    return jobStats(c);
  }
}
