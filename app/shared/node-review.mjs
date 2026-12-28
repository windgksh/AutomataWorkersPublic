// GitHub-ready review text. Do not forward source, diagnostics, custom
// names, host addresses or live resource identifiers to a reviewer.
import { createHash } from "node:crypto";
import { requireThat, digest } from "./input.mjs";
import { canDownloadPatch, projectPatch } from "./node-patch.mjs";
import {
  gitRevision,
  projectDecision,
  projectPath,
  repositoryUrl,
} from "./node-project.mjs";

const bytes = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const code = (text) => "`" + text + "`";

// Hash immutable review inputs in the same canonical order for an API
// response, a CLI review and a direct proof, regardless of batch width.
export const reviewScope = ({ project, cases, timeout }) =>
  digest([project, cases, timeout]);

export function jobReview(job, patch) {
  requireThat(canDownloadPatch(job), "Unconfirmed Node review", 409);
  return markdown(job, patch);
}

// Called after the proof owner has confirmed its runtime inventory is empty.
// The direct proof has no distributed lease ledger.
export function proofReview(spec, { summary, tasks, patch }) {
  requireThat(
    spec.runtime === "node" &&
      spec.mode !== "suite" &&
      summary?.status === "succeeded" &&
      digest(projectDecision(spec, tasks)) === digest(summary),
    "Unconfirmed proof",
  );
  return markdown({ spec, summary, tasks }, patch);
}

function markdown({ spec, summary, tasks }, patch) {
  const { project: p, cases } = spec;
  const { winner, tests } = summary;
  requireThat(patch === projectPatch(spec, winner), "Patch bytes differ", 409);
  const repo = repositoryUrl(p.repository).slice(
    "https://github.com/".length,
    -4,
  );
  const reviewer = p.reviewTest && cases.find((c) => c.input === p.reviewTest);
  const selected = tasks.filter(
    (t) => t.phase === "baseline" || t.offset === winner,
  );
  const stages = ["baseline", "candidate", "replay"].map((phase, i) => {
    const batch = selected
      .filter((t) => t.phase === phase)
      .sort((a, b) => a.ordinal - b.ordinal);
    const rows = batch.flatMap((t) => t.rows);
    const passed = rows.reduce((n, r) => n + r.value.passed, 0);
    const load = rows.some((r) => r.value.status === "load_error");
    const label = ["Original", "Selected patch", "Fresh replay"][i];
    return (
      "| " +
      label +
      " | " +
      passed +
      "/" +
      tests +
      (load ? " (load error)" : "") +
      " | " +
      batch.length +
      " |"
    );
  });
  const vmCount = new Set(selected.map((t) => t.metrics.vm)).size;
  const diskCount = new Set(selected.map((t) => t.metrics.disk)).size;
  const scope = reviewScope(spec);
  const extra = reviewer
    ? "Includes " +
      reviewer.expected +
      (reviewer.expected === 1 ? " check" : " checks") +
      " in the reviewer file " +
      code(projectPath(reviewer.input)) +
      "."
    : "No extra reviewer file was supplied.";
  return [
    "## Automata Workers · Node.js patch review",
    "",
    code(repo) +
      " · " +
      tests +
      (tests === 1 ? " check" : " checks") +
      " passed on the selected patch and on a fresh Virtax replay.",
    "",
    "| Stage | Checks passed | Task VMs |",
    "|---|---:|---:|",
    ...stages,
    "",
    "These three stages used " +
      vmCount +
      " distinct task VMs and " +
      diskCount +
      " distinct writable disks. Cleanup was confirmed.",
    "",
    "### Review scope",
    "",
    "- Base commit " + code(gitRevision(p.commit)),
    "- Test commit " + code(gitRevision(p.testsAt)),
    "- " +
      cases.length +
      " test file" +
      (cases.length === 1 ? "" : "s") +
      " with a " +
      spec.timeout +
      " s limit per file. " +
      extra,
    "- Pinned npm packages · " + (p.packages?.length ?? 0),
    "- Review inputs SHA-256 " + code(scope),
    "- Patch SHA-256 " + code(bytes(patch)),
    "",
    "Compare the patch hash with " +
      code("shasum -a 256 fix.patch") +
      " (use the downloaded filename) before applying it. This is an application report. A passing replay covers only the selected checks.",
    "",
  ].join("\n");
}
