import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { schedule } from "../app/main/scheduler.mjs";
import {
  workspaceKey,
  workspaceAction,
  controllerPath,
} from "../app/shared/workspace.mjs";
import { checkFeedback } from "../app/main/workspace-reviews.mjs";
import { memberMap } from "../app/cli/workspace-gateway.mjs";
import { parseWorkspacePath } from "../app/main/workspaces.mjs";
import { workspaceLab, listenLocal, people } from "./workspace-transport.mjs";
test("the team transport assigns a fixed workspace and identity to every operation", () => {
  const id = randomUUID(),
    a = people.writer;
  const targets = [
    "jobs",
    "jobs/" + id,
    "jobs/" + id + "/patch",
    "jobs/" + id + "/review",
    "receipt",
    "workspace",
  ];
  for (const path of targets) {
    const call = parseWorkspacePath(
      "GET",
      controllerPath(a, "GET", "/v1/" + path),
    );
    assert.deepEqual(call.actor, a);
  }
  for (const path of [
    "plan",
    "status",
    "history",
    "services",
    "workers",
    "registry",
    "memory/recall",
    "jobs/" + id + "/memory",
    "node-projects",
    "team/alpha/kim/reviewer/jobs",
  ]) {
    for (const method of ["GET", "POST"])
      assert.throws(
        () => workspaceAction(a, method, path),
        (e) => e.status === 404,
      );
  }
  for (const subject of [people.reviewer, people.outsider]) {
    for (const target of [
      "jobs",
      "jobs/" + id + "/cancel",
      "jobs/" + id + "/retry",
    ])
      assert.throws(
        () => workspaceAction(subject, "POST", target),
        (e) => e.status === 403,
      );
  }
  const perMember = [people.writer, people.other, people.peer].map((m) =>
    workspaceKey(m, "same-key"),
  );
  assert.equal(new Set(perMember).size, 3);
  assert.ok(perMember.every((k) => k.includes("/")));
  assert.throws(() => workspaceKey(a, null));
  assert.throws(() => workspaceKey(a, "raw/key"));
});
test("a reviewer records one decision tied to a specific result", () => {
  const accepted = { review: "sample", patch: "ok" },
    blocked = { review: "blocked", patch: null };
  const body = { review: "sample", decision: "adopted" };
  assert.equal(checkFeedback(body, accepted), "adopted");
  assert.throws(() => checkFeedback({ ...body, member: "unknown" }, accepted));
  assert.throws(
    () => checkFeedback(body, blocked),
    (e) => e.status === 409,
  );
  assert.throws(() => checkFeedback({ ...body, review: "blocked" }, blocked));
  assert.equal(
    checkFeedback({ review: "blocked", decision: "incorrect_block" }, blocked),
    "incorrect_block",
  );
});
test("workspace targets and new grants stay within a shared ceiling under concurrent demand and disconnections", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: "job-" + i,
    workspace: i < 4 ? "alpha" : "beta",
    active: 0,
    away: 0,
    waiting: 5,
    parallel: "auto",
    last: i,
  }));
  const plan = schedule(12, [
    ...rows,
    { id: "operator", active: 0, waiting: 9, parallel: "auto" },
  ]);
  assert.deepEqual(
    plan.jobs.map((j) => j.target),
    [1, 1, 0, 0, 1, 1, 0, 0, 8],
  );
  for (let i = 0; i < 125; i++) {
    const demand = rows.map((row, k) => ({
      ...row,
      active: (i + k * 3) % 5 === 0 ? 1 : 0,
      away: (i + k) % 11 === 0 ? 1 : 0,
      waiting: (i * k) % 6,
      parallel: k % 2 ? "auto" : 1,
      cancelling: (i + k) % 7 === 0,
    }));
    const r = schedule(i % 17, demand);
    assert.equal(
      r.order.length,
      r.jobs.reduce((n, v) => n + v.grants, 0),
    );
    for (const team of ["alpha", "beta"]) {
      const members = demand.filter((d) => d.workspace === team);
      const held = members.reduce((n, d) => n + d.active + d.away, 0);
      const grants = r.order.filter((id) =>
        members.some((m) => m.id === id),
      ).length;
      assert.ok(grants <= Math.max(0, 2 - held));
    }
  }
});
const openssl =
  spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
test(
  "five independently verified client certificates reach only their allowed workspace paths, and revocation takes effect",
  { skip: !openssl },
  async () => {
    const requests = [];
    const op = http.createServer((req, res) => {
      requests.push(req.url);
      res.writeHead(200, { "Content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...parseWorkspacePath(req.method, req.url),
          key: req.headers["idempotency-key"],
          hasCookie: !!req.headers.cookie,
        }),
      );
    });
    const port = await listenLocal(op);
    let lab;
    try {
      lab = await workspaceLab(port);
      const { read, config, hub } = lab;
      const ids = Object.keys(people);
      const arrivals = await Promise.all(ids.map((k) => read(k, "workspace")));
      for (const [i, r] of arrivals.entries()) {
        assert.equal(r.status, 200);
        assert.deepEqual(r.data.actor, people[ids[i]]);
      }
      assert.equal((await read("unenrolled", "workspace")).status, 403);
      assert.equal((await read("writer", "services")).status, 404);
      assert.equal((await read("reviewer", "jobs", {}, "same")).status, 403);
      assert.equal(
        (
          await read("writer", "jobs", {}, "same", {
            Origin: "https://example.invalid",
          })
        ).status,
        403,
      );
      assert.equal(requests.length, ids.length);
      const r = await read("writer", "jobs", {}, "same", { cookie: "ignored" });
      assert.equal(r.data.key, "same");
      assert.equal(r.data.hasCookie, false);
      assert.deepEqual(r.data.actor, people.writer);
      assert.throws(() => memberMap([config.grants[0], config.grants[0]]));
      hub.replaceMembers(config.grants.slice(1));
      assert.equal((await read("writer", "workspace")).status, 403);
      assert.equal((await read("peer", "workspace")).status, 200);
    } finally {
      await lab?.close();
      op.closeAllConnections();
      op.close();
    }
  },
);
