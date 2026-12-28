import assert from "node:assert/strict";
import { digest } from "../app/shared/spec.mjs";
import { projectName, sum } from "../app/cli/matrix-receipts.mjs";

// Use trusted counts and a reviewer-selected regression label. No stdout,
// stderr, candidate instructions, test bodies or upstream edit in the prompt.
export function revision(m, plan, projects, hint) {
  const repo = projectName(m.repository);
  const prior = plan.drafts.find((d) => d.repo === repo);
  assert.ok(
    prior?.manifest === digest(m),
    "The draft manifest changed for " + repo,
  );
  const p = projects.find((row) => row.repo === repo);
  assert.equal(!!p, prior.status === "proposed");
  if (p?.status === "succeeded") return null;
  const candidate = p?.files.filter((f) => f.phase === "candidate") ?? [];
  const count = sum(candidate, (f) => f.passed);
  const expected = sum(candidate, (f) => f.expected);
  const feedback = p
    ? "The previous replacement failed in a clean VM. It passed " +
      count +
      " of " +
      expected +
      " tests."
    : "The last attempt produced no usable change. Do not repeat the original.";
  const request = [
    feedback,
    "Rewrite the snippet to fix this specific bug. Make a real logic change, not just a formatting change.",
    "Requirement: " + m.draft.prompt,
    "Regression label: " + m.regression.includes,
    hint && "Additional reviewer instruction: " + hint,
    "Keep all prior checks and existing return values unless they conflict with the requirement. Reply with only replacement code.",
  ]
    .filter(Boolean)
    .join("\n");
  assert.ok(request.length <= 1000, "Shorten the reviewer hint");
  return { ...m, draft: { ...m.draft, prompt: request } };
}

export function history(id, load) {
  const changes = new Set(),
    accepted = new Set(),
    seen = new Set();
  let previous;
  while (id) {
    assert.ok(!seen.has(id) && seen.size < 12, "Bad retry chain");
    seen.add(id);
    const frame = load(id);
    assert.ok(
      frame.plan.drafts?.length && frame.plan.id === id,
      "Expected an agent run",
    );
    previous ??= frame;
    for (const d of frame.plan.drafts)
      if (d.change) changes.add(d.repo + ":" + d.change);
    for (const p of frame.projects)
      if (p.status === "succeeded") accepted.add(p.repo);
    id = frame.plan.retry;
  }
  return { changes, accepted, previous };
}
