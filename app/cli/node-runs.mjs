import { requestJSON } from "../shared/request.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  finalStates,
  validate,
  decision,
  requireThat,
  digest,
} from "../shared/spec.mjs";
import { uuid } from "../shared/wire.mjs";

export const consoleUrl =
  "http://127.0.0.1:" + Number(process.env.AW_PORT ?? 8787);
export const api = (path, data, options) =>
  requestJSON(consoleUrl + "/v1/" + path, data, options);
export async function runProject(
  input,
  {
    key = randomUUID(),
    isolateFrom,
    onSubmit = () => {},
    onUpdate = () => {},
    timeout = 900000,
  } = {},
) {
  const spec = validate(input);
  requireThat(spec.runtime === "node", "Expected a Node project");
  if (isolateFrom !== undefined)
    requireThat(
      uuid(isolateFrom) && spec.mode === "suite" && spec.filesPerVm === 1,
      "Expected a file isolation comparison",
    );
  const { id, routing } = await api(
    isolateFrom ? "jobs/" + isolateFrom + "/isolate" : "jobs",
    isolateFrom ? {} : spec,
    { key, timeout: 30000 },
  );
  if (spec.filesPerVm === "auto")
    requireThat(
      ["split_idle", "whole"].includes(routing?.batch?.policy) &&
        routing.batch.filesPerVm ===
          (routing.batch.policy === "whole"
            ? spec.cases.length
            : Math.ceil(spec.cases.length / 2)),
      "Missing or inconsistent batch assignment",
    );
  const resolved =
    spec.filesPerVm === "auto"
      ? validate({ ...spec, filesPerVm: routing?.batch?.filesPerVm })
      : spec;
  requireThat(uuid(id), "Invalid submission");
  onSubmit(id, key);
  const start = performance.now();
  do {
    const job = await api("jobs/" + id, undefined, {
      retryRead: true,
      timeout: 20000,
    });
    onUpdate(job);
    if (finalStates.includes(job.status)) {
      if (isolateFrom)
        requireThat(
          job.isolation?.source === isolateFrom,
          "Wrong isolation source",
        );
      requireThat(
        job.id === id && digest(job.spec) === digest(resolved),
        "Unexpected verified source",
      );
      if (job.status === "succeeded")
        requireThat(
          digest(decision(resolved, job.tasks)) === digest(job.summary) &&
            job.summary.status === "succeeded",
          "Inconsistent replay receipt",
        );
      return job;
    }
    await wait(250);
  } while (performance.now() - start < timeout);
  throw Error("Still pending at " + consoleUrl + "/#" + id);
}

export function summarize(job) {
  const { spec, tasks, attempts } = job;
  const byVariant = [
    { name: "Baseline" },
    ...spec.candidates,
    ...(tasks.some((t) => t.phase === "replay") ? [{ name: "Replay" }] : []),
  ].map((item, i) => {
    const group = tasks.filter((t) =>
      i > spec.candidates.length
        ? t.phase === "replay"
        : t.phase !== "replay" && t.offset === i,
    );
    const rows = group.flatMap((t) => t.rows ?? []);
    return {
      name: item.name,
      workers: [...new Set(group.map((t) => t.metrics?.worker))]
        .sort()
        .join(", "),
      batches: group.length,
      filesPassed: rows.filter((r) => r.pass).length,
      testsPassed: rows.reduce((n, r) => n + (r.value?.passed ?? 0), 0),
      testsExpected: spec.cases.reduce((n, c) => n + c.expected, 0),
      incomplete: group.filter((t) => t.error || t.rows?.length !== t.size)
        .length,
    };
  });
  return {
    id: job.id,
    repository: spec.project.repository,
    commit: spec.project.commit,
    testsAt: spec.project.testsAt,
    status: job.status,
    summary: job.summary,
    filesPerVm: spec.filesPerVm,
    ...(job.routing?.batch ? { batchPolicy: job.routing.batch.policy } : {}),
    elapsedMs: Date.parse(job.ended) - Date.parse(job.created),
    byVariant,
    batches: tasks.length,
    attempts: attempts.length,
    taskVMs: new Set(attempts.map((a) => a.metrics.vm).filter(Boolean)).size,
    builds: attempts.filter((a) => a.metrics.projectCache === "built").length,
    workers: [...new Set(attempts.map((a) => a.worker))].sort(),
    vmMs: attempts.reduce((n, a) => n + (a.metrics.totalMs ?? 0), 0),
    reclaimed: attempts.filter((a) => a.reclaimed).length,
  };
}
