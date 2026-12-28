// Integration driver, never imported into the operator server. The development
// test can acknowledge only an exact expected plan for its own random names.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { confirmation } from "./server.mjs";

export async function connect(names = []) {
  const mutable = names.length > 0;
  for (const name of names)
    assert.match(name, /^aw-(?:orders|checks)-[0-9a-f]{12}$/);
  const client = new Client(
    { name: "automata-integration", version: "1" },
    { capabilities: { elicitation: { form: {} } } },
  );
  let pending,
    confirmed = 0;
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    if (!pending || params.message !== confirmation(pending))
      return { action: "decline" };
    assert.ok(pending.requested.every((c) => names.includes(c.name)));
    confirmed++;
    pending = null;
    return { action: "accept", content: { approve: true } };
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("server.mjs", import.meta.url)),
      ...(mutable ? ["--allow-changes"] : []),
    ],
    env: {
      PATH: process.env.PATH,
      AW_PORT: String(Number(process.env.AW_PORT ?? 8787)),
    },
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(
    tools.some((t) => t.name === "services_apply"),
    mutable,
  );
  const call = async (name, args = {}, expectError = false) => {
    const r = await client.callTool({ name, arguments: args });
    if (expectError) {
      assert.ok(r.isError);
      return JSON.parse(r.content[0].text).error;
    }
    if (r.isError) throw Error(r.content[0].text);
    return r.structuredContent;
  };
  const plan = async (changes) => {
    const p = await call("services_plan", { changes });
    assert.deepEqual(p.requested, changes);
    return p;
  };
  const apply = async (p, expectError = false) => {
    assert.ok(mutable && p.approved && p.plan);
    assert.ok(p.requested.every((c) => names.includes(c.name)));
    const before = confirmed;
    pending = p;
    try {
      const result = await call(
        "services_apply",
        { plan: p.plan },
        expectError,
      );
      assert.equal(confirmed, before + 1);
      return result;
    } finally {
      pending = null;
    }
  };
  return {
    call,
    plan,
    apply,
    confirmed: () => confirmed,
    status: () => call("services_status"),
    logs: () => call("services_logs"),
    close: () => client.close(),
  };
}
