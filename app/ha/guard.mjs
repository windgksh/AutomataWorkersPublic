import { same, monotonic, useMs } from "./lease.mjs";
import { uuid } from "../shared/wire.mjs";

// The child uses the same kernel clock as its local supervisor. A delayed
// IPC notification must not turn into a new lease when a process resumes.
export function guard(first, now = monotonic, wall = Date.now) {
  const { lease } = first;
  if (
    !uuid(lease?.boot) ||
    ![1, 2].includes(lease.node) ||
    !Number.isSafeInteger(lease.term) ||
    lease.term <= 0
  )
    throw Error("Invalid controller authority");
  let deadline = null,
    wallEnd = null,
    closed = false;
  const open = () => {
    if (deadline === null || now() >= deadline || wall() >= wallEnd)
      closed = true;
    return !closed;
  };
  function extend(proof) {
    if (
      closed ||
      (deadline !== null && !open()) ||
      !same(lease, proof?.lease) ||
      !Number.isSafeInteger(proof.deadline) ||
      !Number.isSafeInteger(proof.wallEnd) ||
      proof.deadline > now() + useMs ||
      proof.wallEnd > wall() + useMs ||
      (deadline !== null && proof.deadline < deadline)
    )
      return false;
    deadline = proof.deadline;
    wallEnd = proof.wallEnd;
    return open();
  }
  if (!extend(first)) throw Error("Expired controller authority");
  return {
    open,
    extend,
    revoke: () => {
      closed = true;
    },
  };
}

let permission;
export function watchAuthority() {
  if (process.env.AW_WRITER_PROOF === undefined) return;
  if (!process.connected) throw Error("Missing lease supervisor");
  permission = guard(JSON.parse(process.env.AW_WRITER_PROOF));
  process.on("message", (proof) => {
    if (!permission.extend(proof)) permission.revoke();
  });
  process.on("disconnect", permission.revoke);
  setInterval(() => {
    if (!permission.open()) process.exit(75);
  }, 100).unref();
}

export function assertAuthority() {
  if (permission && !permission.open()) throw Error("Writer lease expired");
}
