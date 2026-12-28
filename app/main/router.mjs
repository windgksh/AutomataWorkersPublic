// Runtime selection lives on the main host. Only source structure is cached.
// Every request is checked against its complete set of inputs before enqueue.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { digest, isObject, payload } from "../shared/spec.mjs";
import { NODE_ABI, NODE_MIN_MIB } from "../shared/node-project.mjs";
import { RUST_ABI } from "../shared/native.mjs";

const script = fileURLToPath(new URL("./analyze.py", import.meta.url));
const cache = new Map();
let busy = 0;
const waiting = [];

// Limit parser processes independently of guest concurrency. A short burst
// of distinct functions waits in FIFO order instead of changing its routing
// solely because four other sources are still being parsed.
async function analyze(source, shape = false) {
  if (shape && (busy >= 3 || waiting.length))
    throw Error("defer_workload_analysis");
  if (busy < 4) busy++;
  else {
    if (waiting.length >= 16) throw Error("analysis_busy");
    await new Promise((resolve, reject) => {
      const take = () => {
        clearTimeout(expire);
        resolve();
      };
      const expire = setTimeout(() => {
        waiting.splice(waiting.indexOf(take), 1);
        reject(Error("analysis_busy"));
      }, 1500);
      waiting.push(take);
    });
  }
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(
        "python3",
        ["-I", "-S", "-B", script, ...(shape ? ["--shape"] : [])],
        {
          timeout: 1500,
          killSignal: "SIGKILL",
          maxBuffer: 16384,
          env: { PATH: process.env.PATH || "/usr/bin:/bin", LANG: "C.UTF-8" },
        },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            resolve(JSON.parse(stdout));
          } catch (e) {
            reject(e);
          }
        },
      );
      child.stdin.on("error", () => {
        /* the child callback handles failure */
      });
      child.stdin.end(source);
    });
  } finally {
    // Hand the same permit directly to the oldest waiting source.
    const next = waiting.shift();
    if (next) next();
    else busy--;
  }
}
async function recognize(source, shape = false) {
  const key = (shape ? "work:" : "") + digest(source);
  if (cache.has(key)) return cache.get(key);
  const result = analyze(source, shape);
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  try {
    return await result;
  } catch (e) {
    if (cache.get(key) === result) cache.delete(key);
    throw e;
  }
}

// This optional shape is a scheduling hint. It is deliberately separate
// from Rust dispatch, result fingerprints and reusable machine identities.
export async function syntaxShape(source) {
  try {
    const key = await recognize(source, true);
    if (typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
      return "ast:" + key;
  } catch {
    // A full parser queue must not prevent a submission.
  }
  return "source:" + digest(source);
}

const python = (reason) => ({ runtime: "python", reason });
export function supportsNode(worker) {
  return !!(
    worker?.accepting &&
    worker.profile?.node?.abi === NODE_ABI &&
    worker.profile.node.point &&
    worker.inventory?.nodeReady === true &&
    worker.profile.memoryMiB >= NODE_MIN_MIB
  );
}
export function supportsRust(worker) {
  if (worker?.nodes) return worker.nodes.some(supportsRust);
  return !!(
    worker?.online &&
    worker.accepting !== false &&
    worker.inventory?.templateReady === true &&
    worker.profile?.point &&
    worker.profile?.rust?.abi === RUST_ABI &&
    worker.profile.rust.point &&
    worker.profile.rust.point !== worker.profile.point &&
    worker.inventory?.rustReady === true
  );
}

const integer = Number.isSafeInteger;
const magnitude = (n) => BigInt(Math.abs(n));
const LIMIT = BigInt(Number.MAX_SAFE_INTEGER);

// Prove a conservative upper bound on every intermediate magnitude. This
// never evaluates the submitted handler and does not assume positive inputs.
function bounded(program, row) {
  const stack = [];
  for (const code of program) {
    let limit;
    if (/^v\d+$/.test(code)) limit = magnitude(row[Number(code.slice(1))]);
    else if (/^c\d+$/.test(code)) limit = BigInt(code.slice(1));
    else {
      const b = stack.pop();
      if (code === "sq") limit = b * b;
      else if (code === "neg" || code === "abs") limit = b;
      else {
        const a = stack.pop();
        switch (code) {
          case "add":
          case "sub":
            limit = a + b;
            break;
          case "mul":
            limit = a * b;
            break;
          case "min":
          case "max":
            limit = a > b ? a : b;
            break;
          // Positive literal divisor only, as established by the recognizer.
          case "div":
            limit = (a + b - 1n) / b;
            break;
          case "mod":
            limit = b - 1n;
            break;
          default:
            return false;
        }
      }
    }
    if (limit > LIMIT) return false;
    stack.push(limit);
  }
  return stack.length === 1;
}

function pack(plan, input) {
  switch (plan.kernel) {
    case "integer": {
      const row = plan.fields.map((key) =>
        key === null
          ? input
          : isObject(input) && Object.hasOwn(input, key)
            ? input[key]
            : undefined,
      );
      return row.every(integer) && bounded(plan.program, row) ? row : null;
    }
    case "sum":
    case "squares":
    case "len":
    case "min":
    case "max": {
      if (!Array.isArray(input) || input.length > 4096 || !input.every(integer))
        return null;
      if (!input.length && ["min", "max"].includes(plan.kernel)) return null;
      if (["squares", "sum"].includes(plan.kernel)) {
        let bound = 0n;
        for (const value of input) {
          const n = magnitude(value);
          bound += plan.kernel === "squares" ? n * n : n;
          if (bound > LIMIT) return null;
        }
      }
      return input;
    }
    case "range_sum":
    case "range_squares":
      return integer(input) &&
        input >= 0 &&
        input <= (plan.kernel === "range_sum" ? 5000000 : 300000)
        ? [input]
        : null;
    case "checkout": {
      if (
        !isObject(input) ||
        !integer(input.discount) ||
        input.discount < 0 ||
        input.discount > 100 ||
        !Array.isArray(input.lines) ||
        input.lines.length > 1024 ||
        !input.lines.every(
          (pair) =>
            Array.isArray(pair) &&
            pair.length === 2 &&
            pair.every((x) => integer(x) && x >= 0 && x <= 100000),
        )
      )
        return null;
      return [input.discount, ...input.lines.flat()];
    }
    case "price_sweep":
      return Array.isArray(input) &&
        input.length === 8 &&
        input.every((x) => integer(x) && x >= 0) &&
        input[0] <= 100 &&
        input[7] <= 1000000 &&
        input.slice(1, 7).every((x, i) => x <= (i % 2 ? 10 : 25000))
        ? input
        : null;
    default:
      return null;
  }
}

export async function routeJob(spec, available, inspect = recognize) {
  if (spec.runtime === "node")
    return { runtime: "node", reason: "node_project", abi: NODE_ABI };
  if (spec.kind === "verify") return python("verification");
  if (spec.runtime === "python") return python("pinned");
  if (!available) return python("rust_unavailable");
  try {
    const plan = await inspect(spec.source);
    if (!plan) return python("python_source");
    if (!spec.items.every((input) => pack(plan, input) !== null))
      return python("input_domain");
    return {
      runtime: "rust",
      reason: "supported",
      kernel: plan.kernel,
      abi: RUST_ABI,
      plan,
    };
  } catch {
    return python("analysis_unavailable");
  }
}

export function publicRoute(route) {
  if (!route) return python("legacy");
  const { plan, ...visible } = route;
  return visible;
}

// Called after the lease is acquired. A later retry can run the original
// Python only for a statically pure job. The first attempt keeps its own audit.
export function dispatch(job, block, available, nodeHostCount) {
  const { spec, routing } = job;
  const task = payload(spec, block);
  if (spec.runtime === "node") {
    // A follow-up on the same host can reuse its untouched input. On two
    // hosts the paired trials found no consistent latency benefit from
    // retaining more idle Points. Keep this hint outside the guest and do
    // not change the submitted job, its identity or the test selection.
    if (spec.mode !== "suite" && nodeHostCount > 0)
      task.node.replayWindowMs ??= nodeHostCount === 1 ? 15000 : 0;
    return { ...task, runtime: "node", routeReason: "node_project" };
  }
  if (
    routing?.runtime !== "rust" ||
    spec.kind !== "map" ||
    spec.runtime === "python"
  )
    return {
      ...task,
      runtime: "python",
      routeReason: publicRoute(routing).reason,
    };
  let reason;
  if (block.attempts > 1) reason = "rust_retry";
  else if (!available || routing.abi !== RUST_ABI) reason = "rust_unavailable";
  else {
    const { kernel, plan } = routing;
    const inputs = task.inputs.map((input) => pack(plan, input));
    if (inputs.every(Boolean) && plan.kernel === kernel) {
      return {
        runtime: "rust",
        routeReason: "supported",
        kernel,
        // Only the controller can issue a reuse key. Different functions,
        // plans, and ABIs never share a cache entry, even for identical rows.
        ...(spec.reuse === true
          ? {
              reuseKey: digest({
                source: spec.source,
                abi: RUST_ABI,
                kernel,
                plan,
              }),
            }
          : {}),
        program: plan.program ?? [],
        abi: RUST_ABI,
        inputs,
        timeout: task.timeout,
      };
    }
    reason = "input_domain";
  }
  return { ...task, runtime: "python", routeReason: reason };
}
