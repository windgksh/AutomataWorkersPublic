import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, confirmation } from "./server.mjs";
import { planServices } from "../app/shared/service-policy.mjs";

const create = {
  op: "create",
  name: "checkout",
  count: 2,
  vmMiB: 128,
  profile: "orders",
  lifetime: "persistent",
};
const changes = [create];
const hosts = ["worker-1", "worker-2"].map((id) => ({
  id,
  ready: true,
  limitMiB: 768,
}));
const preview = planServices(
  { revision: 0, services: [] },
  changes,
  hosts,
).preview;

async function connect(
  t,
  { allowChanges = true, forms = true, callback, request, now } = {},
) {
  const posted = [];
  const server = buildServer({
    allowChanges,
    now,
    request:
      request ??
      (async (path, args) => {
        if (path === "services/plan")
          return planServices(
            { revision: 0, services: [] },
            args.changes,
            hosts,
          ).preview;
        if (path === "services/apply") {
          posted.push(args);
          return { revision: 1, duplicate: false };
        }
        if (path.startsWith("jobs/"))
          return {
            status: "failed",
            agent: { action: "revise" },
            patchReady: false,
            source: "omitted",
            log: "private",
          };
        throw Error("unknown");
      }),
  });
  const client = new Client(
    { name: "local-test", version: "1" },
    { capabilities: forms ? { elicitation: { form: {} } } : {} },
  );
  if (forms)
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      assert.equal(params.message, confirmation(preview));
      assert.equal(params.requestedSchema.properties.approve.default, false);
      return callback
        ? callback()
        : { action: "accept", content: { approve: true } };
    });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  return {
    client,
    call,
    posted,
    plan: async () =>
      (await call("services_plan", { changes })).structuredContent.plan,
    apply: (plan) => call("services_apply", { plan }),
  };
}
test("default MCP capability is read-only, previews do not apply", async (t) => {
  const { client, plan, call, posted } = await connect(t, {
    allowChanges: false,
  });
  const { tools } = await client.listTools();
  assert.ok(tools.every((v) => v.annotations.readOnlyHint));
  assert.ok(!tools.some((t) => t.name === "services_apply"));
  assert.equal(await plan(), preview.plan);
  const r = await call("job_agent_receipt", {
    job: "85749ba7-31cc-4733-940a-7750a507766e",
  });
  assert.deepEqual(r.structuredContent, {
    status: "failed",
    agent: { action: "revise" },
    patchReady: false,
  });
  assert.equal(posted.length, 0);
});
test("only this session's exact confirmed plan can be applied once", async (t) => {
  const { plan, call, apply, posted } = await connect(t);
  const handle = await plan();
  assert.equal(handle, preview.plan);
  assert.ok((await (await connect(t)).apply(handle)).isError);
  assert.ok(
    (await call("services_apply", { plan: handle, changes: [] })).isError,
  );
  const a = await Promise.all([apply(handle), apply(handle)]);
  assert.equal(a.filter((x) => x.isError).length, 1);
  assert.deepEqual(posted, [{ plan: handle, changes }]);
  assert.ok((await apply(handle)).isError);
});
for (const response of [
  null,
  { action: "decline" },
  { action: "cancel" },
  { action: "accept", content: { approve: false } },
]) {
  test(
    "no mutation without approval " + JSON.stringify(response),
    async (t) => {
      const { plan, apply, posted } = await connect(t, {
        forms: !!response,
        callback: () => response,
      });
      assert.ok((await apply(await plan())).isError);
      assert.equal(posted.length, 0);
    },
  );
}
test("input schema, capacity, changed intent, expired review and stale server revision all fail closed", async (t) => {
  let now = 0;
  const { plan, apply, posted, call } = await connect(t, {
    now: () => now,
    callback: () => {
      now += 180001;
      return { action: "accept", content: { approve: true } };
    },
  });
  for (const c of [
    { ...create, command: "arbitrary" },
    { ...create, profile: "unknown" },
    { ...create, ttlSeconds: 16 },
    { ...create, count: 0 },
    { ...create, lifetime: "temporary" },
  ]) {
    assert.ok((await call("services_plan", { changes: [c] })).isError);
  }
  assert.equal(
    (
      await call("services_plan", {
        changes: [{ ...create, count: 8, vmMiB: 256 }],
      })
    ).structuredContent.plan,
    null,
  );
  let p = await plan();
  now += 180001;
  assert.ok((await apply(p)).isError);
  assert.ok((await apply(await plan())).isError);
  assert.equal(posted.length, 0);
  const bad = await connect(t, {
    request: async () => ({ ...preview, requested: [] }),
  });
  assert.ok((await bad.call("services_plan", { changes })).isError);
  const stale = await connect(t, {
    request: async (path) => {
      if (path === "services/plan") return preview;
      throw Object.assign(Error("Plan changed"), { status: 409 });
    },
  });
  assert.ok((await stale.apply(await stale.plan())).isError);
});
