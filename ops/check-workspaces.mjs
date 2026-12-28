// Called only at the end of the disposable PG concurrency test.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { validate } from "../app/shared/spec.mjs";
import { routeJob } from "../app/main/router.mjs";
import { serveWorkspace } from "../app/main/workspaces.mjs";
import { workspaceLimits } from "../app/shared/workspace.mjs";
export async function checkWorkspaces(store) {
  assert.match(
    process.env.PGHOST ?? "",
    /^\/tmp\/aw-concurrency\.[a-zA-Z0-9]+$/,
  );
  const cases = Array.from({ length: 3 }, (_, i) => ({
    input: "test/" + i + ".js",
    expected: 1,
  }));
  const spec = validate({
    kind: "verify",
    runtime: "node",
    filesPerVm: 3,
    project: {
      repository: "https://github.com/example/test.git",
      commit: "0".repeat(40),
      testsAt: "1".repeat(40),
      files: [
        { path: "package.json", content: "{}" },
        { path: "index.js", content: "module.exports=1" },
        ...cases.map((c) => ({ path: c.input, content: "// test" })),
      ],
      editable: ["index.js"],
      regression: { path: cases[0].input, includes: "failed" },
    },
    cases,
    candidates: [
      {
        name: "candidate",
        files: [{ path: "index.js", content: "module.exports=2" }],
      },
    ],
  });
  const route = await routeJob(spec, false);
  const actors = ["alpha", "beta"].map((workspace) => ({
    workspace,
    member: "tester",
    role: "builder",
  }));
  const post = (principal, key) => store.create(spec, key, route, principal);
  const { jobs, leases } = workspaceLimits;
  const same = await Promise.all(
    actors.flatMap((a) => Array.from({ length: 5 }, () => post(a, "common"))),
  );
  assert.equal(new Set(same.map((j) => j.id)).size, 2);
  assert.equal(same.filter((j) => !j.duplicate).length, 2);
  const queued = await Promise.allSettled(
    actors.flatMap((a) =>
      Array.from({ length: 7 }, () => post(a, randomUUID())),
    ),
  );
  assert.equal(
    queued.filter((r) => r.status === "fulfilled").length,
    2 * (jobs - 1),
  );
  assert.ok(
    queued.every((r) => r.status === "fulfilled" || r.reason.status === 429),
  );
  const request = async (a, path, body) =>
    (
      await serveWorkspace({
        store,
        method: body ? "POST" : "GET",
        raw:
          "/v1/team/" +
          a.workspace +
          "/" +
          a.member +
          "/" +
          a.role +
          "/" +
          path,
        input: () => body,
        key: () => "common",
        kick: () => {},
        choose: () => route,
      })
    ).value;
  const [first, second] = await Promise.all(
    actors.map((a) => request(a, "jobs")),
  );
  assert.deepEqual([first.length, second.length], [jobs, jobs]);
  for (const job of first) {
    for (const actor of [actors[1], { ...actors[0], member: "other" }]) {
      for (const [tail, data] of [
        [""],
        ["/patch"],
        ["/results"],
        ["/review"],
        ["/retry", {}],
        ["/cancel", {}],
      ])
        await assert.rejects(
          request(actor, "jobs/" + job.id + tail, data),
          (e) => e.status === 404,
        );
    }
  }
  assert.equal((await request(actors[0], "receipt")).id, same[0].id);
  await assert.rejects(
    request(actors[1], "receipt", { ...spec, name: "different" }),
    (e) => e.status === 409,
  );
  const claimed = await Promise.all(
    [...first, ...second].map(async (j, i) => {
      const tasks = (await store.detail(j.id)).tasks;
      return store.claimMany(
        tasks.map((t) => t.id),
        randomUUID(),
        false,
        "worker-" + (1 + (i % 2)),
      );
    }),
  );
  const caches = new Set();
  for (const group of [first, second]) {
    const ids = new Set(group.map((j) => j.id));
    const grants = claimed.flat().filter((t) => ids.has(t.job));
    assert.equal(grants.length, leases);
    const scopes = new Set(grants.map((t) => t.cacheScope));
    assert.equal(scopes.size, 1);
    assert.match(grants[0].cacheScope, /^[a-f0-9]{64}$/);
    caches.add(grants[0].cacheScope);
  }
  assert.equal(caches.size, 2);
  assert.equal((await store.delivery()).ids.length, 0);
  const disconnected = await store.allocation();
  assert.equal(disconnected.active, 2 * leases);
  assert.equal(disconnected.order.length, 0);
  // Outstanding leases remain charged when the original client reconnects.
  const repeat = await post(actors[0], "common");
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.id, same[0].id);
  console.info(
    "Two workspaces admitted eight jobs, held four leases and isolated concurrent receipts.",
  );
}
