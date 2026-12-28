import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ResourceMonitor } from "../app/worker/reclamation.mjs";
import { Runtime } from "../app/worker/virtax.mjs";
import { WorkerHub } from "../app/main/hub.mjs";
import { supportsRust } from "../app/main/router.mjs";

function fixture() {
  const runtime = new Runtime("test-monitor");
  runtime.point = { id: "python", labels: runtime.labels };
  const items = { machine: [], disk: [], point: [runtime.point] };
  const active = new Set();
  const removed = [];
  let now = 0;
  runtime.c = Object.fromEntries(
    Object.keys(items).map((k) => [
      k,
      {
        list: async () => items[k].slice(), // Even if the API ignores the filter.
        get: async (x) => x,
        remove: async (x) => {
          removed.push(x.id);
          items[k] = items[k].filter((t) => t.id !== x.id);
        },
      },
    ]),
  );
  const add = (kind, lease, extra = {}) => {
    const x = {
      id: randomUUID(),
      phase: "stopped",
      wanted: "stopped",
      labels: { ...runtime.labels, awrole: "task", awlease: lease },
      ...extra,
    };
    items[kind].push(x);
    return x;
  };
  const monitor = new ResourceMonitor(runtime, active, () => now);
  return {
    runtime,
    active,
    removed,
    items,
    add,
    scan: (at = 0) => {
      now = at;
      return monitor.inspect();
    },
  };
}

test("a late VM and detached disk are removed by exact task lease only after repeated observations", async () => {
  const f = fixture();
  const live = randomUUID(),
    orphan = randomUUID();
  f.active.add(live);
  f.add("machine", live);
  f.add("disk", live);
  const vm = f.add("machine", orphan);
  const d = f.add("disk", orphan);
  const spare = f.add("disk", randomUUID());
  f.add("disk", randomUUID(), { frozen: true });
  f.add("disk", null, {
    labels: { awapp: "other", awrole: "task", awlease: orphan },
  });
  f.add("machine", null, {
    labels: { awapp: "other", awrole: "task", awlease: orphan },
  });
  assert.equal((await f.scan()).orphanedLeases, 2);
  assert.equal((await f.scan(4999)).reapedLeases, 0);
  assert.deepEqual(f.removed, []);
  const after = await f.scan(5000);
  assert.equal(after.orphanedLeases, 0);
  assert.equal(after.reapedLeases, 2);
  assert.deepEqual(f.removed, [vm.id, d.id, spare.id]);
  assert.equal(after.machines, 1);
  assert.equal(after.writableDisks, 1);
  assert.equal(after.frozenDisks, 1);
  assert.ok(after.templateReady);
  assert.equal((await f.scan(12000)).reapedLeases, 2);
  await assert.rejects(
    f.runtime.clean({ awapp: "other" }),
    /foreign_namespace/,
  );
});

test("a lease that starts or finishes during the inventory read is never reaped from a stale snapshot", async () => {
  for (const start of [true, false]) {
    const f = fixture(),
      lease = randomUUID();
    f.add("disk", lease);
    assert.equal((await f.scan()).orphanedLeases, 1);
    if (start) f.active.add(lease);
    const original = f.runtime.resources.bind(f.runtime);
    f.runtime.resources = async () => {
      const list = await original();
      if (start) f.active.delete(lease);
      else f.active.add(lease);
      return list;
    };
    assert.equal((await f.scan(9000)).orphanedLeases, 0);
    assert.deepEqual(f.removed, []);
  }
});

test("ambiguous labels are reported without live removal and disappearing candidates lose their timer", async () => {
  const f = fixture();
  f.add("machine", "not-a-lease");
  f.add("disk", null, {
    labels: { awapp: "test-monitor", awrole: "template" },
  });
  const late = f.add("disk", randomUUID());
  assert.equal((await f.scan()).untrackedResources, 2);
  f.items.disk.pop();
  assert.equal((await f.scan(6000)).orphanedLeases, 0);
  f.items.disk.push(late);
  assert.equal((await f.scan(11000)).reapedLeases, 0);
  assert.deepEqual(f.removed, []);
});

test("failed cleanup never increments the confirmed count", async () => {
  const f = fixture();
  f.add("disk", randomUUID());
  await f.scan();
  const clean = f.runtime.clean.bind(f.runtime);
  f.runtime.clean = async () => {
    throw Error("control offline");
  };
  await assert.rejects(f.scan(6000), /control offline/);
  f.runtime.clean = clean;
  assert.equal((await f.scan(7000)).reapedLeases, 1);
});

test("new assignments require current inventory while worker connectivity remains visible", () => {
  const hub = new WorkerHub(null, null);
  hub.socket = {};
  hub.profile = { point: "py", rust: { abi: 1, point: "rs" } };
  hub.last = hub.observed = Date.now();
  const ready = {
    templateReady: true,
    rustReady: true,
    orphanedLeases: 0,
    untrackedResources: 0,
  };
  for (const inv of [
    null,
    { ...ready, templateReady: false },
    { ...ready, orphanedLeases: 1 },
    { ...ready, untrackedResources: 1 },
  ]) {
    hub.inventory = inv;
    assert.equal(hub.status().online, true);
    assert.equal(hub.status().accepting, false);
    assert.equal(supportsRust(hub.status()), false);
  }
  hub.inventory = ready;
  assert.ok(hub.status().accepting);
  assert.ok(supportsRust(hub.status()));
  hub.observed -= 12001;
  assert.equal(hub.status().inventory, null);
  assert.equal(hub.status().accepting, false);
  hub.socket = null;
});

test("only abandoned project Points are reaped after the grace period", async () => {
  const f = fixture();
  const live = randomUUID(),
    late = randomUUID();
  const scopes = new Set([live]);
  f.runtime.projects = { scopes, report: () => [], sweep: async () => false };
  const point = (awslot) =>
    f.add("point", null, {
      labels: { ...f.runtime.labels, awrole: "project", awslot },
    });
  const held = point(live);
  const abandoned = point(late);
  assert.equal((await f.scan()).orphanedLeases, 1);
  assert.equal((await f.scan(4999)).reapedLeases, 0);
  scopes.add(late);
  assert.equal((await f.scan(5000)).reapedLeases, 0);
  scopes.delete(late);
  assert.equal((await f.scan(5100)).orphanedLeases, 1);
  assert.equal((await f.scan(10100)).reapedLeases, 1);
  assert.deepEqual(f.removed, [abandoned.id]);
  assert.ok(f.items.point.includes(held));
});
