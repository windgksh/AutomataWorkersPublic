// Dev-only. Connect to a pair with an empty service inventory. All writes go
// through the real stdio server and a narrowly scoped confirmation fixture.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { connect } from "./test-client.mjs";
import { api } from "../app/cli/node-runs.mjs";
import { digest } from "../app/shared/input.mjs";

if (process.argv.length !== 4 || process.argv[2] !== "--stop-test-replica")
  throw Error("Usage: node mcp/live.mjs --stop-test-replica OUTPUT.json");
const fixture = randomBytes(6).toString("hex");
const orders = "aw-orders-" + fixture,
  checks = "aw-checks-" + fixture;
const names = [orders, checks],
  ttlSeconds = 60;
const tasks = [
  {
    op: "create",
    name: orders,
    profile: "orders",
    count: 2,
    vmMiB: 256,
    lifetime: "persistent",
  },
  {
    op: "create",
    name: checks,
    profile: "checks",
    count: 4,
    vmMiB: 128,
    lifetime: "temporary",
    ttlSeconds,
  },
];
const start = performance.now(),
  ms = () => Math.round(performance.now() - start);
let client = await connect(names),
  created = false,
  first,
  approvals = 0;
const observations = [],
  controls = {};
const ids = (state) =>
  state.workers.flatMap((w) =>
    w.inventory.instances.map((s) => ({ ...s, worker: w.worker })),
  );
function snapshot(stage, state) {
  assert.equal(state.settled, true);
  const guests = ids(state);
  for (const guest of guests) {
    assert.ok(guest.ready && guest.system.os && guest.system.python);
    assert.equal(guest.probe, guest.profile === "orders" ? 69 : true);
    assert.ok(guest.requests > 0);
  }
  assert.equal(new Set(guests.map((g) => g.vm)).size, guests.length);
  assert.equal(new Set(guests.map((g) => g.disk)).size, guests.length);
  const snapshot = {
    stage,
    ms: ms(),
    revision: state.revision - first,
    workers: state.workers.map((w) => ({
      worker: w.worker,
      machines: w.inventory.machines,
      writableDisks: w.inventory.writableDisks,
      points: w.inventory.templates.points,
      pending: w.inventory.templates.pending,
    })),
    guests: guests.map(
      ({
        worker,
        profile,
        slot,
        vmMiB,
        vm,
        disk,
        point,
        build,
        probe,
        requests,
      }) => ({
        worker,
        profile,
        slot,
        vmMiB,
        vm: digest(vm),
        disk: digest(disk),
        point: digest(point),
        build,
        probe,
        requests,
      }),
    ),
  };
  observations.push(snapshot);
  for (const w of state.workers) {
    const { instances, templates } = w.inventory;
    assert.equal(templates.pending, 0);
    assert.equal(templates.points, new Set(instances.map((i) => i.vmMiB)).size);
    assert.equal(templates.points, new Set(instances.map((i) => i.point)).size);
  }
  console.log(ms(), stage, guests.length, "healthy");
}
async function until(predicate, max = 38000) {
  const deadline = ms() + max;
  let state;
  do {
    state = await client.status();
    if (state.settled && predicate(state)) return state;
    await wait(330);
  } while (ms() < deadline);
  console.warn(
    state.workers.map((w) => [
      w.worker,
      w.settled,
      w.inventory?.machines,
      w.inventory?.writableDisks,
      w.inventory?.error,
    ]),
  );
  throw Error("Timed out waiting for the managed inventory");
}
const byProfile = (state, profile) =>
  ids(state)
    .filter((i) => i.profile === profile)
    .sort((a, b) => a.slot - b.slot);
const persistent = (state) => byProfile(state, "orders").map((g) => g.vm);
const apply = async (changes) => {
  const proposed = await client.plan(changes);
  const result = await client.apply(proposed);
  assert.equal(result.duplicate, false);
  return result;
};
const remove = async () => {
  const state = await client.status();
  const owned = state.services.filter((s) => names.includes(s.name));
  if (owned.length)
    await apply(owned.map((s) => ({ op: "delete", name: s.name })));
  return until((s) => s.services.length === 0);
};
try {
  const before = await until((s) => s.services.length === 0, 6000);
  first = before.revision;
  assert.equal(before.workers.length, 2);
  snapshot("empty", before);
  const denied = await client.plan([{ ...tasks[0], count: 8 }]);
  assert.equal(denied.approved, false);
  assert.equal(denied.plan, null);
  const { role, decision, requested, placed } = denied.review.find(
    (r) => r.role === "capacity",
  );
  controls.capacity = { role, decision, requested, placed };
  assert.equal(placed, 6);
  const stale = await client.plan([tasks[0]]);
  let p = await client.plan(tasks);
  assert.ok(p.approved);
  controls.review = p.review.map(({ role, decision }) => ({ role, decision }));
  controls.declined = await client.call(
    "services_apply",
    { plan: p.plan },
    true,
  );
  assert.match(controls.declined, /approval/);
  assert.equal((await client.status()).revision, first);
  p = await client.plan(tasks);
  created = true;
  const applied = await client.apply(p);
  const appliedAt = ms();
  assert.equal(applied.revision, first + 1);
  assert.equal(applied.duplicate, false);
  controls.stale = await client.apply(stale, true);
  assert.match(controls.stale, /Service already exists|Placement changed/);
  assert.equal((await client.status()).revision, first + 1);
  // Replay only the pre-approved identical envelope at the controller.
  const duplicate = await api("services/apply", {
    plan: p.plan,
    changes: tasks,
  });
  assert.deepEqual(duplicate, { revision: first + 1, duplicate: true });
  controls.idempotent = duplicate.duplicate;
  const provisioned = await until((s) => ids(s).length === 6);
  snapshot("ready", provisioned);
  assert.deepEqual(
    provisioned.workers.map((w) => w.desired),
    [3, 3],
  );
  assert.ok(
    provisioned.workers.every(
      (w) =>
        w.inventory.instances.filter((i) => i.profile === "orders").length ===
        1,
    ),
  );
  async function invoke(state, name, priceMinor, quantity, expected) {
    const value = await client.call("services_call", {
      name,
      priceMinor,
      quantity,
    });
    assert.equal(value.result, expected);
    const v = ids(state).find((g) => g.vm === value.vm);
    assert.ok(
      v &&
        v.name === name &&
        v.slot === value.slot &&
        v.worker === value.worker,
    );
    const { worker, slot, profile, result } = value;
    return {
      worker,
      slot,
      profile,
      vm: digest(value.vm),
      priceMinor,
      quantity,
      result,
    };
  }
  const old = persistent(provisioned);
  assert.equal(old.length, 2);
  controls.system = ids(provisioned)[0].system;
  const cmd = execFileSync(
    "uv",
    [
      "run",
      fileURLToPath(new URL("../tests/managed-stop.py", import.meta.url)),
    ],
    {
      input: JSON.stringify({
        fixture,
        revision: applied.revision,
        vm: old[0],
      }),
      encoding: "utf8",
      timeout: 39000,
    },
  );
  assert.equal(cmd.trim(), "stopped");
  const stoppedAt = ms();
  const repaired = await until(
    (s) => ids(s).length === 6 && persistent(s)[0] !== old[0],
  );
  const replacement = persistent(repaired);
  snapshot("repaired", repaired);
  assert.deepEqual(
    byProfile(repaired, "orders").map((g) => g.point),
    byProfile(provisioned, "orders").map((g) => g.point),
  );
  assert.equal(replacement[1], old[1]);
  assert.deepEqual(
    byProfile(repaired, "checks").map((g) => g.vm),
    byProfile(provisioned, "checks").map((g) => g.vm),
  );
  controls.stopConfirmedAtMs = stoppedAt;
  controls.observedAfterStopMs = ms() - stoppedAt;
  controls.initialReadyMs = observations[1].ms - appliedAt;
  controls.calls = await Promise.all([
    invoke(repaired, checks, 2930, 9, true),
    invoke(repaired, checks, 2930, -3, false),
    invoke(repaired, orders, 2930, 9, 26370),
    invoke(repaired, orders, 200, 5, 1000),
  ]);
  assert.equal(
    new Set(
      controls.calls.filter((c) => c.profile === "orders").map((c) => c.worker),
    ).size,
    2,
  );
  const expiry = provisioned.services.find((s) => s.name === checks).expiresAt;
  approvals += client.confirmed();
  await client.close();
  client = null;
  const disconnected = ms();
  console.log(ms(), "closed client, awaiting independent expiry");
  await wait(Math.max(0, expiry - Date.now() + 1800));
  controls.disconnectedMs = ms() - disconnected;
  client = await connect(names);
  const expired = await until(
    (s) => s.services.length === 1 && s.services[0].name === orders,
  );
  controls.expiryObservedMs = ms() - appliedAt;
  snapshot("expired", expired);
  controls.expiredRead = await client.call(
    "services_call",
    { name: checks, priceMinor: 100, quantity: 2 },
    true,
  );
  assert.match(controls.expiredRead, /no ready replicas/);
  controls.afterExpiry = await invoke(expired, orders, 4200, 3, 12600);
  assert.deepEqual(persistent(expired), replacement);
  await apply([{ op: "scale", name: orders, count: 3, vmMiB: 256 }]);
  const scaled = await until((s) => persistent(s).length === 3);
  snapshot("scaled", scaled);
  assert.deepEqual(persistent(scaled).slice(0, 2), replacement);
  await apply([{ op: "scale", name: orders, count: 2, vmMiB: 192 }]);
  const resized = await until((s) => persistent(s).length === 2);
  snapshot("resized", resized);
  assert.ok(
    ids(resized).every(
      (g) => g.vmMiB === 192 && !persistent(scaled).includes(g.vm),
    ),
  );
  await apply([{ op: "stop", name: orders }]);
  const stopped = await until(
    (s) => s.services[0].state === "stopped" && ids(s).length === 0,
  );
  snapshot("stopped", stopped);
  await apply([{ op: "resume", name: orders }]);
  const resumed = await until((s) => persistent(s).length === 2);
  snapshot("resumed", resumed);
  assert.ok(persistent(resumed).every((v) => !persistent(resized).includes(v)));
  const final = await remove();
  created = false;
  snapshot("deleted", final);
  const { events } = await client.logs();
  const audits = events
    .filter((e) => e.revision > first && e.event !== "inventory")
    .reverse();
  controls.audit = audits.map((e) =>
    e.event === "expired" ? "expired" : e.details.changes[0].op,
  );
  assert.deepEqual(controls.audit, [
    "create",
    "expired",
    "scale",
    "scale",
    "stop",
    "resume",
    "delete",
  ]);
  controls.approvals = approvals + client.confirmed();
  assert.equal(controls.approvals, 7); // includes the rejected stale plan
  const data = { version: 3, ttlSeconds, controls, observations };
  writeFileSync(
    process.argv[3],
    JSON.stringify({ ...data, digest: digest(data) }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(ms(), "all lifecycle assertions passed");
} finally {
  try {
    if (created) {
      client ??= await connect(names);
      await remove();
    }
  } finally {
    await client?.close();
  }
}
