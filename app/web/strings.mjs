import icons from "./icons.mjs";

export const english = true;
export const t = (ko, en) => en;
export const workerName = (id) => "Worker " + (id === "worker-1" ? "01" : "02");
export const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
export const icon = (key, size = 16) =>
  '<svg width="' +
  size +
  '" height="' +
  size +
  '" class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">' +
  icons[key] +
  "</svg>";
export const pad = (n) => String(n).padStart(2, "0");
export const number = (n) =>
  n == null ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
export const seconds = (ms) =>
  ms == null ? "—" : (Math.max(0, ms) / 1000).toFixed(2) + " s";
export const time = (stamp) =>
  stamp ? new Date(stamp).toLocaleTimeString("en-GB", { hour12: false }) : "—";
export const date = (stamp) =>
  stamp
    ? new Date(stamp).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      })
    : "";
export const duration = (j) => Date.parse(j.ended) - Date.parse(j.created);
export const letter = (n) => String.fromCharCode(n + 64);
export const short = (id) => id?.slice(-8) ?? "—";
export const label = (s) =>
  ({
    queued: "Queued",
    leased: "Starting",
    running: "Running",
    cleaning: "Reclaiming",
    succeeded: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    cancelling: "Cancelling",
    job_succeeded: "Job completed",
    job_failed: "Job failed",
    job_cancelled: "Job cancelled",
    retry: "Retry queued",
    cancel_requested: "Cancel requested",
    replay_queued: "Replay queued",
    fallback_queued: "Tests failed. Next patch queued",
    candidate_incomplete:
      "Patch checks are incomplete. Inspect the attempts and test setup.",
    memory_linked: "Prior checks referenced",
    memory_excluded: "Excluded from recall",
    memory_restored: "Restored to recall",
    step: "Input processed",
    baseline: "Original",
    candidate: "Patch",
    replay: "Retest",
    map: "Map",
    verify: "Verify",
    list: "List",
    sum: "Sum",
    count: "Truthy count",
    item_error: "One or more inputs failed.",
    numeric_output_required: "A safe numeric output is required.",
    baseline_passed: "The original passed all cases. Add a failing case.",
    no_match: "No patch passed every case.",
    unexpected_regression:
      "The baseline did not match the expected regression. Check the files and diagnostics.",
    isolation_unconfirmed: "Could not verify separate VMs and disks.",
    suite_failed: "The suite failed or the test count changed.",
    baseline_failed_to_run: "The original could not be executed.",
    replay_mismatch: "The patch did not pass on a fresh VM.",
    lease_expired: "Lease expired",
    worker_restarted: "Worker restarted",
    worker_error: "Worker interrupted",
    guest_incomplete: "Incomplete VM response",
    cleanup_pending: "Cleanup unconfirmed",
    deadline: "Block deadline exceeded",
    timeout: "Timeout",
  })[s] ?? s;
export const statusIcon = (s) =>
  ({
    succeeded: "CircleCheck",
    failed: "CircleX",
    cancelled: "CircleStop",
    queued: "Clock3",
    cancelling: "CircleStop",
  })[s] || "LoaderCircle";
export const badge = (s) =>
  '<span class="badge ' +
  s +
  '">' +
  icon(statusIcon(s), 14) +
  esc(label(s)) +
  "</span>";
export const taskName = (task) =>
  task.phase === "map"
    ? (task.metrics?.poolId ? "Block " : "VM ") + pad(task.ordinal + 1)
    : label(task.phase) + (task.offset ? " " + letter(task.offset) : "");
export const jobTitle = (j) => j.name || label(j.kind);
export function niceError(e) {
  if (e.unconfirmed)
    return "Acceptance is uncertain. Close this dialog and use Check receipts.";
  return e.message;
}
