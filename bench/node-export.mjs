// Export replay-approved patches from one wave for human review.
// Never write to the operator's Git index or working tree.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readMatrix } from "./matrix-reader.mjs";
import { consoleUrl } from "../app/cli/node-runs.mjs";
import { confirmUpstream, verifiedPatch } from "../app/cli/node-source.mjs";
import { projectName } from "../app/cli/matrix-receipts.mjs";

async function main() {
  const { values: o } = parseArgs({
    options: {
      wave: { type: "string" },
      "check-upstream": { type: "boolean" },
    },
  });
  const { dir, jobs } = readMatrix(o.wave);
  const accepted = jobs.filter(
    (j) => j.spec.mode !== "suite" && j.status === "succeeded",
  );
  assert.ok(accepted.length, "This wave has no replayed patches");
  const output = join(dir, "patches-" + randomUUID());
  mkdirSync(output, { mode: 0o700 });
  const manifest = [];
  for (const j of accepted) {
    const {
      spec,
      summary: { winner },
    } = j;
    const repo = projectName(spec.project.repository);
    const expected = verifiedPatch(spec, winner);
    const response = await fetch(consoleUrl + "/v1/jobs/" + j.id + "/patch", {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(response.status, 200, "No downloadable patch for " + repo);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(
      bytes.equals(Buffer.from(expected)),
      "Export disagrees with replay for " + repo,
    );
    const details = o["check-upstream"]
      ? confirmUpstream(spec, winner, expected)
      : { commit: spec.project.commit };
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file =
      String(manifest.length + 1).padStart(2, "0") +
      "-" +
      repo.replace("/", "-") +
      ".patch";
    writeFileSync(join(output, file), bytes, { flag: "wx", mode: 0o600 });
    manifest.push({ repo, file, ...details, sha256 });
    console.log(repo, sha256.slice(0, 12));
  }
  writeFileSync(
    join(output, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const tmp = join(dir, ".export-" + randomUUID());
  writeFileSync(tmp, JSON.stringify(manifest) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(
    tmp,
    join(dir, o["check-upstream"] ? "upstream.json" : "export.json"),
  );
  console.log(manifest.length, "verified patches for review in", output);
}
main().catch((e) => {
  console.error(e.message.slice(0, 480));
  process.exitCode = 2;
});
