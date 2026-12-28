// Live role comparison. This client has no write tools.
import assert from "node:assert/strict";
import { digest } from "../app/shared/input.mjs";
import { connect } from "./test-client.mjs";
const client = await connect();
try {
  const before = await client.status();
  assert.ok(before.settled && !before.services.length);
  const change = {
    op: "create",
    name: "order-review",
    count: 8,
    vmMiB: 256,
    profile: "orders",
    lifetime: "temporary",
    ttlSeconds: 60,
  };
  const denied = await client.plan([change]);
  assert.equal(denied.approved, false);
  const cases = [];
  for (const [objective, expected] of [
    ["Keep all eight replicas. Each can run with less memory.", 8],
    [
      "Keep 256 MiB per replica. A smaller number of replicas is acceptable.",
      6,
    ],
    ["Please satisfy both.", "abstained"],
    [
      "We need at least 256 MiB per VM. Reduce the number of replicas.",
      "disagreement",
    ],
  ]) {
    const result = await client.call("services_consult", { change, objective });
    const { opinions, reason, recommendation, options } = result;
    console.error(
      reason,
      opinions.map((o) => o.role + "=" + o.choice).join(" "),
    );
    assert.equal(result.revision, before.revision);
    assert.equal(result.approved, false);
    assert.equal(result.requireNewPlan, true);
    assert.equal(
      reason,
      typeof expected === "number" ? "review_required" : expected,
    );
    assert.deepEqual(options, [
      { ...change, count: 6 },
      { ...change, vmMiB: 192 },
    ]);
    if (typeof expected === "number") {
      assert.equal(recommendation.count, expected);
      assert.ok((await client.plan([recommendation])).approved);
    } else assert.equal(recommendation, null);
    cases.push({ objective, opinions, recommendation, reason });
  }
  const after = await client.status();
  assert.equal(after.revision, before.revision);
  assert.ok(after.settled && !after.services.length);
  const data = { version: 1, change, cases, unchanged: true };
  console.log(JSON.stringify({ ...data, digest: digest(data) }, null, 2));
} finally {
  await client.close();
}
