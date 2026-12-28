import { createHash } from "node:crypto";

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export const requireThat = (ok, why, status = 400) => {
  if (!ok) throw new RequestError(why, status);
};
export const isObject = (x) =>
  x !== null && typeof x === "object" && !Array.isArray(x);
export function text(x, n, key) {
  requireThat(
    typeof x === "string" &&
      x.trim().length > 0 &&
      !x.includes("\x00") &&
      Buffer.byteLength(x) <= n,
    "Invalid " + key,
  );
  return x;
}
export function integer(x, low, high, key) {
  requireThat(
    Number.isSafeInteger(x) && x >= low && x <= high,
    key + " must be " + low + "–" + high,
  );
  return x;
}
export function safe(value, depth = 0) {
  requireThat(depth < 20, "Input too deeply nested");
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      requireThat(!k.includes("\x00") && k.isWellFormed(), "Unsupported key");
      safe(v, depth + 1);
    }
  } else if (typeof value === "string")
    requireThat(
      !value.includes("\x00") && value.isWellFormed(),
      "Unsupported text",
    );
  else if (typeof value === "number")
    requireThat(
      Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER,
      "Number exceeds JSON limit",
    );
  else
    requireThat(
      typeof value === "boolean" || value === null,
      "JSON values required",
    );
}
export const keys = (v, allowed) =>
  requireThat(
    Object.keys(v).every((k) => allowed.includes(k)),
    "Unknown field",
  );
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
export const digest = (x) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(x)))
    .digest("hex");
