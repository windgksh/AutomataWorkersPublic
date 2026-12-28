import http from "node:http";
import { randomUUID } from "node:crypto";
import { assertAuthority, watchAuthority } from "../ha/guard.mjs";

import { respond, localRequest, assetRevision } from "../shared/http.mjs";
import { webAssets } from "./assets.mjs";
import { BufferQueue } from "./buffer.mjs";
import { Store } from "./store.mjs";
import { Planner, planWithMemory } from "./planner.mjs";
import { WorkerFleet } from "./hub.mjs";
import { changeHold } from "./lease-hold.mjs";
import { Services } from "./services.mjs";
import { serveWorkspace } from "./workspaces.mjs";
import { consult } from "./service-advice.mjs";
import {
  publicRoute,
  routeJob,
  supportsRust,
  supportsNode,
} from "./router.mjs";
import {
  RequestError,
  requireThat,
  digest,
  validate,
  memoryQuery,
} from "../shared/spec.mjs";
import { projectPatch } from "../shared/node-patch.mjs";
import { jobReview } from "../shared/node-review.mjs";
import {
  isolationRequest,
  submissionDigest,
} from "../shared/node-isolation.mjs";
import { exportedResults } from "../shared/job-results.mjs";
import { meterJob } from "../shared/usage.mjs";
import { localSocket, uuid } from "../shared/wire.mjs";

watchAuthority();
const start = Date.now().toString(36);
let revision = 0;
const store = new Store(() => revision++);
// A fast Redis connection starts republishing as soon as it is ready.
// Finish the initial schema and evidence recovery first.
await store.init();
const queue = new BufferQueue(store);
const planner = new Planner();
const hub = new WorkerFleet(store, queue);
const services = new Services(store, hub);
await services.init();
store.capacity = () => {
  const nodes = hub.status().nodes.filter((n) => n.accepting);
  return {
    slots: nodes.reduce((s, n) => s + n.slots, 0),
    workers: nodes.map((n) => n.id),
    nodeWorkers: nodes.filter(supportsNode).map((n) => n.id),
    nodeSlots: Object.fromEntries(
      nodes.filter(supportsNode).map((n) => [n.id, n.slots]),
    ),
    nodeBusy: Object.fromEntries(
      nodes.filter(supportsNode).map((n) => [n.id, n.active + n.draining]),
    ),
  };
};
const choose = (spec) => routeJob(spec, supportsRust(hub.status()));
const enqueue = async (spec, idempotencyKey) =>
  store.create(spec, idempotencyKey, await choose(spec));
const assets = webAssets();
const uiRevision = assetRevision(assets);
const health = async (client) => ({
  now: new Date(),
  postgres: { online: true, conflicts: { ...store.conflicts } },
  redis: queue.status(),
  worker: hub.status(),
  planner: planner.status(),
  schedule: await store.allocation(client),
  stats: await store.stats(client),
});
let recovering = false;
async function reconcile() {
  if (recovering) return;
  recovering = true;
  try {
    await store.recover();
    await queue.fill();
  } catch (e) {
    console.warn("Recovery delayed", e.code ?? e.name);
  } finally {
    recovering = false;
  }
}
setInterval(reconcile, 1800).unref();
setInterval(
  () => services.expire().catch(() => console.warn("Service expiry pending")),
  1000,
).unref();
setInterval(() => planner.check(), 15000).unref();
planner.check();
await reconcile();

async function input(req) {
  requireThat(
    /^application\/json(?:\s*;.*)?$/i.test(req.headers["content-type"] || ""),
    "Send application/json",
    415,
  );
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    requireThat(size <= 400 * 1024, "Request too large", 413);
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError("Invalid JSON");
  }
}
function key(req) {
  const value = req.headers["idempotency-key"];
  if (value === undefined) return null;
  requireThat(/^[A-Za-z0-9_.:-]{1,96}$/.test(value), "Invalid Idempotency-Key");
  return value;
}
function kick() {
  queue.fill().catch(() => {});
}
async function rerunSpec(id) {
  const job = await store.detail(id);
  requireThat(job.ended, "Job is still active", 409);
  // Copy the original sources and tests without claiming to have consulted
  // old evidence or depending on references a user may have excluded.
  const spec = validate(job.spec);
  if (spec.memory) {
    delete spec.memory.refs;
    delete spec.memory.parent;
  }
  return spec;
}
async function route(req, res) {
  assertAuthority();
  requireThat(localRequest(req, res), "Use the local SSH console.", 403);
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  const get = req.method === "GET",
    post = req.method === "POST";
  const ok = (body, status = 200) => {
    assertAuthority();
    respond(req, res, status, body);
  };
  if (req.url.startsWith("/v1/team/")) {
    const result = await serveWorkspace({
      store,
      choose,
      kick,
      method: req.method,
      raw: req.url,
      input: () => input(req),
      key: () => key(req),
    });
    assertAuthority();
    if (result.file)
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="' + result.file + '"',
      );
    return respond(req, res, result.status, result.value, result.type);
  }
  if (get && assets.has(path)) {
    if (path === "/") res.setHeader("X-Automata-UI", uiRevision);
    const [type, body] = assets.get(path);
    return respond(req, res, 200, body, type);
  }
  if (get && path === "/v1/status") return ok(await store.snapshot(health));
  if (get && path === "/v1/services") return ok(services.status());
  if (get && path === "/v1/services/logs") return ok(await services.logs());
  if (post && path === "/v1/services/call")
    return ok(await services.calls.invoke(await input(req)));
  if (post && path === "/v1/services/plan")
    return ok(services.plan(await input(req)));
  if (post && path === "/v1/services/consult")
    return ok(await consult(services, planner, await input(req)));
  if (post && path === "/v1/services/apply") {
    const change = await services.apply(await input(req));
    return ok(change, change.duplicate ? 200 : 202);
  }
  if (get && path === "/v1/schedule") return ok(await store.allocation());
  if (get && path === "/v1/registry") return ok(hub.status().registry);
  const hold = path.match(/^\/v1\/workers\/(worker-[12])\/hold$/);
  if (post && hold) {
    const state = await changeHold(hub.nodes, hold[1], await input(req));
    kick();
    return ok(state);
  }
  const scaling = path.match(/^\/v1\/workers\/(worker-[12])\/scaling$/);
  if (get && scaling) return ok(hub.history(scaling[1]));
  const limits = path.match(/^\/v1\/workers\/(worker-[12])\/limits$/);
  if (post && limits)
    return ok(await hub.configure(limits[1], await input(req)), 202);
  if (get && path === "/v1/overview") {
    const token = start + "-" + revision;
    return ok(
      await store.snapshot(async (c) => {
        const result = { health: await health(c), revision: token };
        if (token !== url.searchParams.get("revision")) {
          result.jobs = await store.list(c);
          const focus = url.searchParams.get("job") || result.jobs[0]?.id;
          if (uuid(focus) && url.searchParams.get("compact") !== "1")
            result.job = await store.detail(focus, c);
        }
        return result;
      }),
    );
  }
  if (get && path === "/v1/node-projects")
    return ok(await store.nodeProjects());
  if (get && path === "/v1/jobs") return ok(await store.list());
  if (path === "/v1/receipt" && (get || post)) {
    const requestKey = key(req);
    requireThat(requestKey, "Idempotency-Key required");
    if (get) return ok(await store.receipt(requestKey));
    // Match the exact normalized submission or full rerun. A key alone
    // cannot prove a caller submitted the same inputs. Never enqueue here.
    const body = await input(req);
    if (uuid(body?.isolate) && Object.keys(body).length === 1) {
      const { spec, source } = isolationRequest(
        await store.detail(body.isolate),
      );
      return ok(
        await store.receipt(requestKey, submissionDigest(spec, source)),
      );
    }
    const spec =
      uuid(body?.retry) && Object.keys(body).length === 1
        ? await rerunSpec(body.retry)
        : validate(body);
    return ok(await store.receipt(requestKey, digest(spec)));
  }
  if (get && path === "/v1/history") {
    const q = url.searchParams.get("q") ?? "";
    const before = url.searchParams.get("before");
    requireThat(q.length <= 160 && !q.includes("\0"), "Invalid job search");
    requireThat(before === null || uuid(before), "Invalid history cursor");
    return ok(await store.history(q.trim(), before));
  }
  if (post && path === "/v1/route") {
    const spec = validate(await input(req));
    return ok(publicRoute(await choose(spec)));
  }
  if (post && path === "/v1/jobs") {
    const job = await enqueue(validate(await input(req)), key(req));
    kick();
    return ok(job, job.duplicate ? 200 : 202);
  }
  if (post && path === "/v1/plan")
    return ok(await planWithMemory(await input(req), store, planner));
  if (post && path === "/v1/memory/recall")
    return ok(await store.recall(memoryQuery(await input(req))));
  if (post && path === "/v1/memory/patch") {
    const { id, ...query } = (await input(req)) ?? {};
    requireThat(uuid(id), "Invalid job ID");
    return ok(await store.review(memoryQuery(query), id.toLowerCase()));
  }
  const parts = path.match(
    /^\/v1\/jobs\/([a-f0-9-]+)(?:\/(cancel|retry|isolate|results|memory|patch|review|usage))?$/,
  );
  if (parts && uuid(parts[1])) {
    const [, id, op] = parts;
    if (get && !op) return ok(await store.detail(id));
    if (get && op === "usage") return ok(meterJob(await store.detail(id)));
    if (get && (op === "patch" || op === "review")) {
      const job = await store.detail(id);
      requireThat(
        job.patchReady === true,
        "A replayed and fully reclaimed Node job is required",
        409,
      );
      const patch = projectPatch(job.spec, job.summary.winner);
      const note = op === "review" ? jobReview(job, patch) : null;
      assertAuthority();
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="automata-' +
          id +
          (note ? '-review.md"' : '.patch"'),
      );
      return respond(
        req,
        res,
        200,
        Buffer.from(note ?? patch),
        note ? "text/markdown" : "text/x-diff",
      );
    }
    if (get && op === "results") {
      const job = await store.detail(id);
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="automata-' + id + '.json"',
      );
      return ok({
        id,
        name: job.name,
        status: job.status,
        summary: job.summary,
        ...(job.agent
          ? { agent: job.agent, reviewScope: job.reviewScope }
          : {}),
        routing: job.routing,
        rows: exportedResults(job),
      });
    }
    if (post && op) {
      const data = await input(req);
      if (op === "memory") return ok(await store.setMemory(id, data?.enabled));
      if (op === "cancel") return ok(await store.cancel(id));
      if (op === "isolate") {
        requireThat(
          data &&
            !Array.isArray(data) &&
            typeof data === "object" &&
            Object.keys(data).length === 0,
          "No overrides allowed for file isolation",
        );
        const { spec, source } = isolationRequest(await store.detail(id));
        const next = await store.create(spec, key(req), {
          ...(await choose(spec)),
          isolation: source,
        });
        kick();
        return ok(next, next.duplicate ? 200 : 202);
      }
      if (op === "retry") {
        const next = await enqueue(await rerunSpec(id), key(req));
        kick();
        return ok(next, next.duplicate ? 200 : 202);
      }
    }
  }
  throw new RequestError("Not found", 404);
}
const server = http.createServer(
  { requestTimeout: 18000, headersTimeout: 12000, keepAliveTimeout: 70000 },
  (req, res) => {
    route(req, res).catch((e) => {
      if (!(e instanceof RequestError))
        console.warn("HTTP request failed", e.code || e.name);
      if (!res.headersSent) {
        if (
          !(e instanceof RequestError) ||
          e.status === 429 ||
          e.status === 503
        )
          res.setHeader("Retry-After", "1");
        respond(req, res, e instanceof RequestError ? e.status : 503, {
          error:
            e instanceof RequestError ? e.message : "Control plane unavailable",
          request: randomUUID(),
        });
      } else res.destroy();
    });
  },
);
await hub.listen();
await localSocket(server, "http");
console.info("Main ready. HTTP and worker channel are Unix sockets.");
let stopped = false;
async function shutdown() {
  if (stopped) return;
  stopped = true;
  server.close();
  hub.close();
  queue.close();
  setTimeout(() => process.exit(1), 5000).unref();
  await store.pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
