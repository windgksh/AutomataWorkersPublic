// A bounded, controller-local pause on *new task leases*. Worker heartbeats,
// running tasks, service reconciliation and cleanup keep flowing. This is
// reversible load steering. It is never authority to turn off a machine.
import { performance } from "node:perf_hooks";
import { requireThat, keys, integer, isObject } from "../shared/input.mjs";
import { uuid } from "../shared/wire.mjs";
import { supportsRust, supportsNode } from "./router.mjs";

export function remainingHold(node, now = performance.now()) {
  return node.hold ? Math.max(0, Math.ceil(node.hold.until - now)) : 0;
}
export async function takeTracked(node, ...args) {
  const pending = (node.pendingTakes ??= new Set());
  const call = node.queue.take(...args);
  pending.add(call);
  try {
    return await call;
  } finally {
    pending.delete(call);
  }
}
export async function changeHold(
  nodes,
  worker,
  body,
  clock = () => performance.now(),
) {
  const node = nodes.find((n) => n.worker === worker);
  requireThat(node, "Unknown worker", 404);
  requireThat(
    isObject(body) && uuid(body.token),
    "A unique hold token is required",
  );
  keys(body, ["seconds", "token"]);
  const { token, seconds } = body;
  integer(seconds, 0, 900, "seconds");
  const now = clock();
  const existing = remainingHold(node, now) > 0;
  requireThat(
    !existing || node.hold.token === token,
    "Another hold is active",
    409,
  );
  if (seconds === 0) {
    node.hold = null;
    return { worker, remainingMs: 0 };
  }
  if (existing)
    requireThat(
      node.hold.seconds === seconds,
      "Hold duration cannot change",
      409,
    );
  else {
    const target = node.status();
    requireThat(target.accepting, "Worker is not ready", 409);
    const others = nodes
      .filter((n) => n !== node)
      .map((n) => n.status())
      .filter((w) => w.accepting);
    requireThat(
      others.length &&
        (!supportsNode(target) || others.some(supportsNode)) &&
        (!supportsRust(target) || others.some(supportsRust)),
      "Keep another compatible worker ready",
      409,
    );
    // There is no await between reading capacity and closing this gate.
    node.hold = { token, seconds, until: now + seconds * 1000 };
  }
  const hold = node.hold;
  await Promise.allSettled([...(node.pendingTakes ?? [])]);
  const remainingMs = remainingHold(node, clock());
  requireThat(hold === node.hold && remainingMs > 0, "Hold has ended", 409);
  return { worker, remainingMs };
}
