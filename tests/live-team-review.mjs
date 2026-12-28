// Explicit two-host integration. An automated decision is not field evidence.
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { workspaceLab, people } from "./workspace-transport.mjs";
import { api } from "../app/cli/node-runs.mjs";
import { diagnose } from "../app/cli/doctor.mjs";
import { meterJob } from "../app/shared/usage.mjs";
import { digest } from "../app/shared/spec.mjs";

if (process.argv.length !== 3 || process.argv[2] !== "--run")
  throw Error(
    "Use --run with the idle development pair and Playwright Chromium",
  );
async function idle() {
  const result = diagnose(
    { ...(await api("status")), managed: await api("services") },
    { managed: true, idle: true, dual: true, node: true },
  );
  assert.equal(result.ok, true);
}
await idle();
const tag = randomUUID().slice(0, 8);
const identities = Object.fromEntries(
  Object.entries(people).map(([name, p]) => [
    name,
    { ...p, workspace: "browser-" + p.workspace + "-" + tag },
  ]),
);
const lab = await workspaceLab(Number(process.env.AW_PORT ?? 8787), identities);
let browser;
try {
  browser = await chromium.launch(
    process.env.AW_CHANNEL ? { channel: process.env.AW_CHANNEL } : {},
  );
  const errors = [];
  async function open(id, width = 1280) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      locale: "en-US",
    });
    page.setDefaultTimeout(16000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(lab.addresses[id] + "/");
    return page;
  }
  const reviewer = await open("reviewer");
  await reviewer.locator("#record .empty h1").waitFor();
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "app/cli/node-verify.mjs",
      "--manifest",
      "examples/node/abbrev/project.json",
      "--fallback",
      "--review-test",
      "examples/node/abbrev/contract.test.mjs",
      "--review-count",
      "2",
      "--review-failure",
      "multiple arguments keep later entries",
      "--json",
      "--run",
    ],
    {
      timeout: 180000,
      env: { ...process.env, AW_PORT: new URL(lab.addresses.writer).port },
    },
  );
  const result = JSON.parse(stdout);
  const passed = [4, 6, 7, 7];
  assert.deepEqual(
    result.byVariant.map((v) => v.testsPassed),
    passed,
  );
  assert.equal(result.taskVMs, 4);
  assert.equal(result.reclaimed, 4);
  const path = "jobs/" + result.id;
  const patch = readFileSync(result.reviewPatch, "utf8");
  const owner = await open("writer", 390);
  await owner.locator("#download").waitFor();
  assert.equal(await owner.locator("#begin").count(), 0);
  for (const id of ["peer", "other", "outsider"]) {
    const page = await open(id);
    await page.locator("#record .empty h1").waitFor();
    assert.equal(await page.locator("#download").count(), 0);
    await page.close();
  }
  await reviewer.locator("#reload").click();
  await reviewer.locator("#download").waitFor();
  assert.equal(new URL(reviewer.url()).hash, "#" + result.id);
  for (const page of [owner, reviewer]) {
    assert.deepEqual(
      (await page.locator(".flow .result").allTextContents()).map((s) =>
        s.trim(),
      ),
      passed.map((n) => n + "/7"),
    );
    const download = page.waitForEvent("download");
    await page.locator("#download").click();
    assert.equal(readFileSync(await (await download).path(), "utf8"), patch);
  }
  await reviewer.locator("#begin").click();
  await reviewer.locator("#choose input[value=unsure]").check();
  await reviewer.locator("#choose button").click();
  await reviewer.locator("#confirm #cancel").click();
  assert.ok(
    !(await lab.read("writer", path)).data.events.some(
      (e) => e.event === "review_feedback",
    ),
  );
  await reviewer.locator("#choose button").click();
  await reviewer.locator("#confirm #save").click();
  await reviewer.locator(".decision-done").waitFor();
  await reviewer.reload();
  await reviewer.locator(".decision-done").waitFor();
  const { data: receipt } = await lab.read("writer", path);
  const { data: usage } = await lab.read("reviewer", path + "/usage");
  assert.deepEqual(meterJob(receipt), usage);
  const votes = receipt.events.filter((e) => e.event === "review_feedback");
  assert.equal(votes.length, 1);
  assert.equal(votes[0].data.decision, "unsure");
  assert.equal(votes[0].data.member, identities.reviewer.member);
  await owner.locator("#reload").click();
  await owner.locator("#judgment b").waitFor();
  lab.hub.replaceMembers(
    lab.config.grants.filter(
      (g) =>
        g.workspace !== identities.reviewer.workspace ||
        g.member !== identities.reviewer.member,
    ),
  );
  await reviewer.locator("#reload").click();
  await reviewer.locator("#problem:not(:empty)").waitFor();
  assert.equal(
    await reviewer.locator("#download, .diff, .decision-done").count(),
    0,
  );
  assert.equal((await lab.read("reviewer", path)).status, 403);
  assert.deepEqual(errors, []);
  await idle();
  const record = {
    version: 1,
    operator: "test harness",
    fieldReviews: 0,
    engine: "chromium",
    project: "npm/abbrev-js",
    job: digest(result.id),
    patch: digest(patch),
    passed,
    checks: 7,
    attempts: result.taskVMs,
    reclaimed: result.reclaimed,
    verifiedDownloads: 2,
    emptyInboxes: 3,
    cancelBeforeSave: true,
    decision: "unsure",
    persistedVotes: votes.length,
    revoked: 403,
    clearedOnRefresh: true,
    idle: true,
  };
  console.log(JSON.stringify({ ...record, digest: digest(record) }, null, 2));
} finally {
  await browser?.close();
  await lab.close();
}
