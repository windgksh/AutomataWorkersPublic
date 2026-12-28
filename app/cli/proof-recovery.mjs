import assert from "node:assert/strict";
import { hostname } from "node:os";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../shared/spec.mjs";

// Only the standalone runner creates these namespaces. Recovery is local,
// explicitly requested, and cannot select an arbitrary Virtax label.
function marker(root, ns) {
  assert.match(ns, /^aw-proof-[0-9a-f]{22}$/, "Invalid proof identifier");
  return join(root, ns, "pending.json");
}
function localHost() {
  return digest([hostname(), process.env.VIRTAX_API ?? "127.0.0.1"]);
}
export function beginProof(root, ns) {
  const path = marker(root, ns);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, ns), { mode: 0o700 });
  writeFileSync(
    path,
    JSON.stringify({ ns, pid: process.pid, host: localHost() }),
    {
      flag: "wx",
      mode: 0o600,
    },
  );
}
export function finishProof(root, ns, counts) {
  assert.deepEqual(
    counts,
    { machine: 0, point: 0, disk: 0 },
    "Proof cleanup unconfirmed",
  );
  unlinkSync(marker(root, ns));
  return { machines: counts.machine, points: counts.point, disks: counts.disk };
}
export function confirmStopped(
  root,
  ns,
  check = (pid) => process.kill(pid, 0),
) {
  const entry = JSON.parse(readFileSync(marker(root, ns), "utf8"));
  assert.ok(
    entry.ns === ns &&
      entry.host === localHost() &&
      Number.isSafeInteger(entry.pid) &&
      entry.pid > 0,
    "Check the original host and proof journal",
  );
  try {
    check(entry.pid);
  } catch (error) {
    if (error.code === "ESRCH") return;
    throw error;
  }
  throw Error("Proof process may still be running");
}
