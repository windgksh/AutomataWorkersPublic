import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { api } from "../app/cli/node-runs.mjs";
import {
  serviceNames,
  profiles,
  changes,
} from "../app/shared/service-policy.mjs";
import { digest } from "../app/shared/input.mjs";
import { sizes } from "../app/shared/limits.mjs";

const name = z.string().regex(serviceNames);
const shape = {
  name,
  count: z.number().int().min(1).max(8),
  vmMiB: z.union(sizes.map((v) => z.literal(v))),
};
const change = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("create"),
    ...shape,
    profile: z.enum(profiles),
    lifetime: z.enum(["persistent", "temporary"]),
    ttlSeconds: z.number().int().min(15).max(86400).optional(),
  }),
  z.strictObject({ op: z.literal("scale"), ...shape }),
  ...["stop", "resume", "delete"].map((op) =>
    z.strictObject({ op: z.literal(op), name }),
  ),
]);
const planSchema = z.string().regex(/^[a-f0-9]{64}$/);
const empty = z.strictObject({});
const reply = (object, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(object) }],
  ...(isError ? { isError } : { structuredContent: object }),
});
const refuse = (error) => reply({ error }, true);
const readOnly = { readOnlyHint: true, openWorldHint: false };
function tool(
  server,
  id,
  description,
  inputSchema,
  run,
  annotations = readOnly,
) {
  server.registerTool(
    id,
    { description, inputSchema, annotations },
    async (args, extra) => {
      try {
        return await run(args, extra);
      } catch (e) {
        if (e.status && [400, 404, 409, 413, 429].includes(e.status))
          return refuse(e.message);
        return refuse(
          "Controller unavailable or the operation was interrupted. Read status before retrying.",
        );
      }
    },
  );
}

export function confirmation(p) {
  return [
    "Apply these changes to the connected Automata Workers cluster?",
    "Only stateless managed services are affected. Stopping, resizing memory or deleting can discard guest data.",
    "Requested changes: " + JSON.stringify(p.requested),
    "Current settings: " + JSON.stringify(p.before),
    "Proposed placement: " + JSON.stringify(p.review[0].targets),
    "Revision " + p.revision + " / " + p.plan,
  ].join("\n");
}

// A separate process per MCP client. Plan handles are short-lived, session
// local and bound to the exact normalized request reviewed by the operator.
export function buildServer({
  allowChanges = false,
  request = api,
  now = Date.now,
} = {}) {
  const server = new McpServer({ name: "automata-workers", version: "0.1.0" });
  const plans = new Map();
  tool(
    server,
    "services_status",
    "Read desired and actual managed replicas, expiry, health, guest OS, Python and up to 16 Python distributions. A settled response requires a fresh inventory for every worker.",
    empty,
    async () => reply(await request("services")),
  );
  tool(
    server,
    "services_logs",
    "Read the latest 64 controller audit events including applied changes, expirations and changes to replica health. Does not expose guest text or credentials.",
    empty,
    async () => reply(await request("services/logs")),
  );
  tool(
    server,
    "job_agent_receipt",
    "Read the next action, counts and retry evidence for an ordered Node review. No code, logs or patch contents are returned.",
    z.strictObject({ job: z.uuid() }),
    async ({ job }) => {
      const result = await request("jobs/" + job);
      if (!result.agent)
        return refuse("This job does not use ordered fallback.");
      return reply({
        status: result.status,
        patchReady: result.patchReady,
        agent: result.agent,
      });
    },
  );
  tool(
    server,
    "services_plan",
    "Preview up to 8 changes without creating resources. Use orders (price × quantity) or checks (non-negative inputs). Temporary service creation requires ttlSeconds. Persistent means keep the desired count until explicitly stopped or deleted. Show the user any conflict, and request a fresh plan if needs change.",
    z.strictObject({ changes: z.array(change).min(1).max(8) }),
    async (args) => {
      const normalized = changes(args.changes);
      const p = await request("services/plan", { changes: normalized });
      if (digest(normalized) !== digest(p.requested))
        return refuse("Controller returned another request.");
      if (p.approved && allowChanges) {
        planSchema.parse(p.plan);
        if (!plans.has(p.plan) && plans.size >= 16)
          plans.delete(plans.keys().next().value);
        plans.set(p.plan, { preview: p, until: now() + 180000 });
      }
      return reply({ ...p, changesEnabled: allowChanges });
    },
  );
  tool(
    server,
    "services_consult",
    "For a blocked create or scale request, compare keeping replica count versus keeping memory. Two roles on the same local model read the objective independently. A policy checks that they agree. No plan is authorized. Show options and preview a new request.",
    z.strictObject({ change, objective: z.string().min(1).max(320) }),
    async (args) =>
      reply(await request("services/consult", args, { timeout: 23000 })),
  );
  tool(
    server,
    "services_call",
    "Ask a live managed guest to evaluate two bounded integers. orders returns priceMinor times quantity. checks returns whether both are nonnegative. This never places a real order.",
    z.strictObject({
      name,
      priceMinor: z.number().int().min(-100000).max(100000),
      quantity: z.number().int().min(-100000).max(100000),
    }),
    async (args) => reply(await request("services/call", args)),
  );
  if (allowChanges)
    tool(
      server,
      "services_apply",
      "Apply a reviewed services_plan from this session within 3 minutes. Each call opens an operator confirmation. Inspect services_status until settled. No automatic retry after an ambiguous failure.",
      z.strictObject({ plan: planSchema }),
      async ({ plan }, { signal }) => {
        const item = plans.get(plan);
        if (!item || item.until <= now())
          return refuse("Unknown or expired plan. Preview the changes again.");
        plans.delete(plan);
        if (!server.server.getClientCapabilities()?.elicitation?.form)
          return refuse(
            "A client supporting operator confirmation forms is required.",
          );
        const result = await server.server.elicitInput(
          {
            mode: "form",
            message: confirmation(item.preview),
            requestedSchema: {
              type: "object",
              properties: {
                approve: {
                  type: "boolean",
                  title: "Approve only these changes",
                  default: false,
                },
              },
              required: ["approve"],
            },
          },
          { signal, timeout: 90000 },
        );
        if (
          result.action !== "accept" ||
          result.content?.approve !== true ||
          signal.aborted
        )
          return refuse("No changes made. Operator approval was not received.");
        if (item.until <= now())
          return refuse("Plan expired during review. Preview again.");
        return reply(
          await request("services/apply", {
            plan,
            changes: item.preview.requested,
          }),
        );
      },
      {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    );
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === "--allow-changes"))
    throw Error("Usage: node mcp/server.mjs [--allow-changes]");
  await buildServer({ allowChanges: args.length === 1 }).connect(
    new StdioServerTransport(),
  );
}
