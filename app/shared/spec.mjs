import { isDeepStrictEqual } from "node:util";
import { uuid } from "./wire.mjs";
import {
  RequestError,
  digest,
  integer,
  isObject,
  keys,
  requireThat,
  safe,
  text,
} from "./input.mjs";
export { RequestError, isObject, requireThat, safe, digest } from "./input.mjs";
import {
  validateProject,
  projectBlocks,
  projectPayload,
  projectDecision,
  projectRow,
} from "./node-project.mjs";

function scopeField(raw) {
  const id = typeof raw === "string" ? raw.normalize("NFC").trim() : "";
  requireThat(
    /^[\p{L}\p{N}][\p{L}\p{N}._:/@-]{0,95}$/u.test(id),
    "Invalid memory scope",
  );
  return id;
}
export function memoryScope(raw, linking = false) {
  requireThat(isObject(raw), "Invalid memory scope");
  keys(raw, [
    "project",
    "version",
    "target",
    "parent",
    ...(linking ? ["refs"] : []),
  ]);
  const scope = {
    project: scopeField(raw.project),
    version: scopeField(raw.version),
    target: scopeField(raw.target),
  };
  if (raw.parent !== undefined) {
    requireThat(uuid(raw.parent), "Invalid parent job");
    scope.parent = raw.parent.toLowerCase();
  }
  if (raw.refs !== undefined) {
    requireThat(
      Array.isArray(raw.refs) && raw.refs.length <= 3 && raw.refs.every(uuid),
      "Invalid memory links",
    );
    const refs = raw.refs.map((id) => id.toLowerCase());
    requireThat(refs.length === new Set(refs).size, "Invalid memory links");
    if (refs.length) scope.refs = refs;
  }
  return scope;
}
export function validateCases(cases, scoped) {
  requireThat(
    Array.isArray(cases) && cases.length >= 1 && cases.length <= 16,
    "Supply 1–16 cases",
  );
  const seen = new Map();
  return cases.map((c) => {
    requireThat(
      isObject(c) && Object.hasOwn(c, "input") && Object.hasOwn(c, "expected"),
      "Every test needs input and expected",
    );
    keys(c, ["input", "expected"]);
    if (scoped) {
      const key = digest(c.input),
        expected = digest(c.expected);
      requireThat(
        !seen.has(key) || seen.get(key) === expected,
        "Conflicting expected outputs",
      );
      seen.set(key, expected);
    }
    return c;
  });
}
export function memoryQuery(input) {
  requireThat(isObject(input), "Object required");
  safe(input);
  keys(input, ["memory", "source", "cases"]);
  return {
    memory: memoryScope(input.memory),
    source: text(input.source, 16384, "source"),
    cases: validateCases(input.cases, true),
  };
}
export function validate(input) {
  requireThat(isObject(input), "Object required");
  safe(input);
  requireThat(
    Buffer.byteLength(JSON.stringify(input)) <= 384 * 1024,
    "Payload too large",
    413,
  );
  const kind = input.kind ?? "map";
  requireThat(["map", "verify"].includes(kind), "Unknown kind");
  if (kind === "verify" && input.runtime === "node")
    return validateProject(input);
  const common = ["name", "kind", "source", "parallel", "timeout"];
  const base = {
    kind,
    name: text(
      input.name ?? (kind === "map" ? "Map" : "Verify"),
      160,
      "name",
    ).trim(),
    source: text(input.source, 16384, "source"),
    timeout: integer(input.timeout ?? 3, 1, 10, "timeout"),
    parallel:
      input.parallel === "auto"
        ? "auto"
        : integer(input.parallel ?? 4, 1, 16, "parallel"),
  };
  if (kind === "map") {
    keys(input, [
      ...common,
      "items",
      "blockSize",
      "reduce",
      "runtime",
      "reuse",
    ]);
    requireThat(
      input.reuse === undefined || typeof input.reuse === "boolean",
      "reuse must be a boolean",
    );
    requireThat(
      !input.reuse || input.runtime !== "python",
      "Reuse requires automatic Rust selection",
    );
    if (input.reuse) base.reuse = true;
    requireThat(
      input.runtime === undefined || ["auto", "python"].includes(input.runtime),
      "Runtime must be auto or python",
    );
    // Omitted and explicit auto share the original request fingerprint.
    if (input.runtime === "python") base.runtime = "python";
    const items = input.items;
    requireThat(
      Array.isArray(items) && items.length && items.length <= 256,
      "Send 1–256 inputs",
    );
    const reduce = input.reduce ?? "list";
    requireThat(["list", "sum", "count"].includes(reduce), "Invalid reduction");
    return {
      ...base,
      items,
      reduce,
      blockSize: integer(input.blockSize ?? 1, 1, 16, "blockSize"),
    };
  }
  keys(input, [...common, "candidates", "cases", "memory"]);
  requireThat(
    Array.isArray(input.candidates) &&
      input.candidates.length >= 1 &&
      input.candidates.length <= 8,
    "Supply 1–8 candidates",
  );
  const candidates = input.candidates.map((s, i) =>
    text(s, 16384, "candidate " + (i + 1)),
  );
  const cases = validateCases(input.cases, input.memory !== undefined);
  if (input.memory !== undefined) base.memory = memoryScope(input.memory, true);
  return { ...base, candidates, cases };
}
export function blocks(spec) {
  if (spec.runtime === "node") return projectBlocks(spec);
  if (spec.kind === "verify")
    return [spec.source, ...spec.candidates].map((_, ordinal) => ({
      ordinal,
      phase: ordinal === 0 ? "baseline" : "candidate",
      offset: ordinal,
      size: spec.cases.length,
    }));
  const list = [];
  for (let i = 0; i < spec.items.length; i += spec.blockSize)
    list.push({
      ordinal: list.length,
      phase: "map",
      offset: i,
      size: Math.min(spec.blockSize, spec.items.length - i),
    });
  return list;
}
export function payload(spec, block) {
  if (spec.runtime === "node") return projectPayload(spec, block);
  const map = spec.kind === "map";
  return {
    source:
      map || !block.offset ? spec.source : spec.candidates[block.offset - 1],
    inputs: map
      ? spec.items.slice(block.offset, block.offset + block.size)
      : spec.cases.map((t) => t.input),
    timeout: spec.timeout,
  };
}
export function validateRows(spec, block, rows) {
  requireThat(
    Array.isArray(rows) && rows.length === block.size,
    "Incomplete results",
  );
  return rows.map((row, i) => {
    requireThat(isObject(row) && typeof row.ok === "boolean", "Invalid result");
    safe(row);
    if (spec.runtime === "node") return projectRow(spec, block, row, i);
    const r = { ...row };
    if (row.ok && !Object.hasOwn(row, "value"))
      throw new RequestError("Missing result");
    if (spec.kind === "verify")
      r.pass = row.ok && isDeepStrictEqual(row.value, spec.cases[i].expected);
    return r;
  });
}
export const finalStates = ["succeeded", "failed", "cancelled"];
export function decision(spec, tasks) {
  if (tasks.some((t) => !finalStates.includes(t.state))) return null;
  if (spec.runtime === "node") return projectDecision(spec, tasks);
  if (spec.kind === "verify") {
    const baseline = tasks.find((t) => t.phase === "baseline");
    if (baseline.state === "succeeded")
      return { status: "failed", reason: "baseline_passed" };
    if (baseline.error)
      return { status: "failed", reason: "baseline_failed_to_run" };
    const winner = tasks.find(
      (t) => t.phase === "candidate" && t.state === "succeeded",
    );
    if (!winner) return { status: "failed", reason: "no_match" };
    const replay = tasks.find((t) => t.phase === "replay");
    if (!replay)
      return {
        replay: {
          ordinal: tasks.length,
          phase: "replay",
          offset: winner.offset,
          size: spec.cases.length,
        },
      };
    return replay.state === "succeeded"
      ? { status: "succeeded", winner: winner.offset }
      : { status: "failed", reason: "replay_mismatch" };
  }
  const rows = tasks.flatMap((t) => t.rows ?? []);
  const valid = rows.filter((r) => r.ok);
  const summary = {
    successful: valid.length,
    failed: spec.items.length - valid.length,
  };
  if (summary.failed)
    return { ...summary, status: "failed", reason: "item_error" };
  if (spec.reduce === "sum") {
    const total = valid.reduce(
      (v, r) => v + (typeof r.value === "number" ? r.value : NaN),
      0,
    );
    if (!Number.isFinite(total) || Math.abs(total) > Number.MAX_SAFE_INTEGER)
      return {
        ...summary,
        status: "failed",
        reason: "numeric_output_required",
      };
    summary.value = total;
  }
  if (spec.reduce === "count")
    summary.value = valid.filter((r) => Boolean(r.value)).length;
  return { ...summary, status: "succeeded" };
}
