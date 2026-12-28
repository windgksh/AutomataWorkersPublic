import { isObject, keys, requireThat, text, digest } from "../shared/input.mjs";
import { sizes } from "../shared/limits.mjs";

// Specialists calculate feasible layouts. Two independent readings of the
// operator's objective are checked against each other by the coordinator.
// A vote never constitutes an approval or a job for the worker.
export function alternatives(services, change) {
  const original = services.plan({ changes: [change] });
  if (original.approved) return { original, options: [] };
  const options = [];
  const capacity = original.review.find(
    (r) => r.role === "capacity" && r.decision === "revise",
  );
  if (capacity?.placed > 0) options.push({ ...change, count: capacity.placed });
  for (const vmMiB of [...sizes].reverse()) {
    if (vmMiB >= change.vmMiB) continue;
    const candidate = { ...change, vmMiB };
    if (services.plan({ changes: [candidate] }).approved) {
      options.push(candidate);
      break;
    }
  }
  return {
    original,
    options: options.filter((c) => services.plan({ changes: [c] }).approved),
  };
}
export function ballot(role, objective) {
  const instructions = {
    interpreter:
      "Classify the most important constraint of the request as MEMORY, REPLICAS or HOLD. Examples: '256 MiB each even if we get fewer VMs' -> MEMORY. 'Keep the replica count, smaller VMs are fine' -> REPLICAS. 'Both are critical' -> HOLD. Output one word.",
    reviewer:
      "Which constraint must the operator preserve? Output REPLICAS, MEMORY or HOLD. Examples: 'Same VM count, less RAM' -> REPLICAS. 'Same RAM, fewer machines' -> MEMORY. 'Both are critical' -> HOLD. No explanation.",
  };
  return [
    { role: "system", content: instructions[role] },
    { role: "user", content: objective },
  ];
}
export async function consult(services, planner, input) {
  requireThat(isObject(input), "Supply one change and an objective");
  keys(input, ["change", "objective"]);
  const { change, objective } = input;
  requireThat(
    ["create", "scale"].includes(change?.op),
    "Only capacity changes can be compared",
  );
  text(objective, 320, "objective");
  const { original, options } = alternatives(services, change);
  const result = {
    revision: original.revision,
    approved: false,
    options,
    opinions: [],
    recommendation: null,
    requireNewPlan: true,
  };
  if (options.length < 2)
    return {
      ...result,
      reason: original.approved
        ? "already_fits"
        : options.length
          ? "one_option"
          : "no_fit",
    };
  // The second role does not see the first answer. Disagreement and unclear
  // intent require an operator choice regardless of the model's confidence.
  for (const role of ["interpreter", "reviewer"]) {
    const outcome = await planner.vote(ballot(role, objective));
    result.opinions.push({ role, ...outcome });
    if (!["MEMORY", "REPLICAS"].includes(outcome.choice))
      return { ...result, reason: "abstained" };
  }
  const choice = result.opinions[0].choice;
  if (choice !== result.opinions[1].choice)
    return { ...result, reason: "disagreement" };
  const current = alternatives(services, change);
  if (digest(current) !== digest({ original, options }))
    return { ...result, reason: "stale" };
  return {
    ...result,
    reason: "review_required",
    recommendation: options[choice === "MEMORY" ? 0 : 1],
  };
}
