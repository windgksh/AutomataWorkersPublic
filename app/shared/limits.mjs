import { isObject, requireThat } from "./spec.mjs";

// A Point restores the guest with the exact shape captured at boot.
export const sizes = Object.freeze([96, 128, 192, 256]);
export const countVMs = (budgetMiB, vmMiB) => Math.floor(budgetMiB / vmMiB);
export function validateLimits(data, ceilingMiB) {
  requireThat(
    isObject(data) &&
      Object.keys(data).every((k) =>
        ["budgetMiB", "vmMiB", "revision", "adaptive", "learned"].includes(k),
      ),
    "Expected budgetMiB, vmMiB and revision",
  );
  const { budgetMiB, vmMiB, revision } = data;
  requireThat(sizes.includes(vmMiB), "Unsupported VM memory size");
  requireThat(
    Number.isSafeInteger(ceilingMiB) &&
      Number.isSafeInteger(budgetMiB) &&
      budgetMiB >= vmMiB &&
      budgetMiB <= ceilingMiB,
    "Budget must fit one VM and stay within this worker's ceiling",
  );
  requireThat(
    Number.isSafeInteger(revision) && revision >= 0 && revision < 2147483647,
    "Invalid revision",
  );
  if (Object.hasOwn(data, "learned")) {
    requireThat(
      typeof data.learned === "boolean" &&
        (!data.learned || data.adaptive === true),
      "Learned starts require adaptive scheduling",
    );
  }
  if (Object.hasOwn(data, "adaptive")) {
    requireThat(
      typeof data.adaptive === "boolean",
      "Expected adaptive to be a boolean",
    );
    return {
      budgetMiB,
      vmMiB,
      revision,
      adaptive: data.adaptive,
      ...(Object.hasOwn(data, "learned") ? { learned: data.learned } : {}),
    };
  }
  return {
    budgetMiB,
    vmMiB,
    revision,
    ...(data.learned === false ? { learned: false } : {}),
  };
}
export function sameLimits(current, target) {
  return (
    !target ||
    (target.vmMiB === current?.vmMiB && target.budgetMiB === current?.budgetMiB)
  );
}
