import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { digest } from "../app/shared/input.mjs";
import { verifyWorkspaceUse } from "./workspace-use.mjs";
import { json, read as text } from "./evidence-helpers.mjs";

function read(suffix) {
  const { digest: checksum, ...body } = JSON.parse(
    readFileSync(
      new URL("../results/workspaces" + suffix + ".json", import.meta.url),
    ),
  );
  assert.equal(checksum, digest(body));
  assert.equal(body.version, 2);
  return body;
}

test("two team trials bound keys, rights, review and VM leases on both hosts", () => {
  const logs = [read(""), read("-repeat")];
  const ids = [],
    vms = [],
    disks = [];
  for (const log of logs) {
    assert.deepEqual(verifyWorkspaceUse(log), { attempts: 26, peak: 4 });
    assert.deepEqual(log.checks, {
      200: 77,
      202: 8,
      403: 5,
      404: 29,
      409: 22,
      429: 2,
    });
    for (const job of log.reviews) {
      ids.push(job.id);
      for (const a of job.attempts) {
        vms.push(a.vm);
        disks.push(a.disk);
      }
    }
  }
  for (const list of [ids, vms, disks])
    assert.equal(new Set(list).size, list.length);
});

test("a stale vote, incomplete cleanup or overlapping grants invalidate the trial", () => {
  for (const change of [
    (l) => (l.notes[0].patch = "0".repeat(64)),
    (l) => (l.notes[0].duplicatePrevented = false),
    (l) => (l.notes.find((n) => n.case === 2).decision = "adopted"),
    (l) => (l.reviews[0].attempts[0].reclaimed = false),
    (l) => (l.reviews[0].attempts[0].to = l.reviews[0].ended),
    (l) => (l.fieldReviews = 1),
    (l) => (l.version = 1),
    (l) => (l.reviews[0].attempts[0].point = l.reviews[4].attempts[0].point),
    (l) => (l.reviews[0].attempts[0].source = "1".repeat(64)),
  ]) {
    const log = read("");
    change(log);
    assert.throws(() => verifyWorkspaceUse(log));
  }
});

test("browser and CLI used the same patch and persisted a single scripted choice", () => {
  const {
    digest: sum,
    job,
    ...observed
  } = json("results/workspace-browser.json");
  assert.match(job, /^[a-f0-9]{64}$/);
  assert.equal(sum, digest({ job, ...observed }));
  assert.deepEqual(observed, {
    version: 1,
    operator: "test harness",
    fieldReviews: 0,
    engine: "chromium",
    project: "npm/abbrev-js",
    patch: digest(text("results/fix.patch")),
    passed: [4, 6, 7, 7],
    checks: 7,
    attempts: 4,
    reclaimed: 4,
    verifiedDownloads: 2,
    emptyInboxes: 3,
    cancelBeforeSave: true,
    decision: "unsure",
    persistedVotes: 1,
    revoked: 403,
    clearedOnRefresh: true,
    idle: true,
  });
});
