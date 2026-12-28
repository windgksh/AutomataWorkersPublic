import {
  t,
  esc,
  label,
  seconds,
  pad,
  icon,
  number,
  taskName,
  short,
  workerName,
} from "./strings.mjs";
import { cleanupCounts } from "./playback-state.mjs";
export { replay } from "./playback-state.mjs";

function stateText(state) {
  return state === "succeeded" ? "Passed" : label(state);
}
export function matrix(job, selected) {
  const verify = job.kind === "verify";
  const node = job.spec.runtime === "node";
  const width = node
    ? Math.ceil(job.spec.cases.length / job.spec.filesPerVm)
    : 1;
  const cells = job.tasks
    .map((task) => {
      const title =
        taskName(task) +
        (width > 1 ? " · " + ((task.ordinal % width) + 1) + "/" + width : "") +
        " · " +
        stateText(task.state) +
        (task.metrics?.worker ? " · " + workerName(task.metrics.worker) : "");
      const states = Array.from({ length: task.size }, (_, i) => {
        const row = task.rows?.[i];
        if (row) return row.ok && row.pass !== false ? "succeeded" : "failed";
        if (i < task.progress && task.state === "running") return "received";
        if (i > task.progress && task.state === "running") return "queued";
        return task.state;
      });
      const dots = states.map((s) => '<i class="' + s + '"></i>').join("");
      const passes = task.rows?.filter((r) => r.pass).length;
      const summary = verify
        ? '<span class="tests">' + (passes ?? "–") + "/" + task.size + "</span>"
        : "";
      return (
        '<button class="block ' +
        task.state +
        '" title="' +
        esc(title) +
        '" aria-label="' +
        esc(title) +
        '" aria-pressed="' +
        (selected === task.ordinal) +
        '" data-vm="' +
        task.ordinal +
        '"><span class="vmnum">' +
        (verify
          ? esc(taskName(task)) +
            (width > 1 ? " · " + ((task.ordinal % width) + 1) : "")
          : pad(task.ordinal + 1)) +
        '</span><span class="bits">' +
        dots +
        "</span>" +
        summary +
        "</button>"
      );
    })
    .join("");
  const mode = verify
    ? "verify"
    : job.spec.blockSize === 1
      ? "single"
      : job.spec.blockSize >= 10
        ? "wide"
        : "multi";
  return '<div class="blocks ' + mode + '">' + cells + "</div>";
}
export function inspect(task) {
  const m = task?.metrics || {};
  if (!task) return "";
  const reclaim = m.reclaimed
    ? "Reclaimed"
    : m.disposition === "pooled"
      ? "Returned to pool"
      : m.disposition === "deleting"
        ? "Reclaiming"
        : label(task.state);
  const steps = [
    [m.poolHit ? "Reuse" : "Start", m.startMs, "#72abff"],
    [
      "Run",
      m.resultMs != null ? Math.max(0, m.resultMs - m.startMs) : null,
      "#a3ed9d",
    ],
    ["Reap", m.cleanupMs, "#c2b4fe"],
  ];
  let x = 0;
  const width = steps.reduce((n, a) => n + (a[1] || 0), 0) || 100;
  const bar = steps
    .map(([, ms, color]) => {
      const w = (100 * (ms || 0)) / width;
      const el =
        '<rect x="' +
        x +
        '" width="' +
        w +
        '" height="8" fill="' +
        color +
        '"/>';
      x += w;
      return el;
    })
    .join("");
  return (
    '<div class="inspecttop"><b>' +
    esc(taskName(task)) +
    '</b><span class="reclaimed">' +
    icon(m.reclaimed ? "CheckCheck" : "Activity", 15) +
    esc(reclaim) +
    "</span></div>" +
    '<div class="vmid" title="' +
    esc(m.vm) +
    '">' +
    (m.vm ? "mch_" + esc(short(m.vm)) : "Waiting for VM") +
    " <span>·</span> " +
    (m.memoryMiB ? m.memoryMiB + " MiB" : "—") +
    (m.worker ? " <span>·</span> " + workerName(m.worker) : "") +
    (m.poolId ? "<br>" + "Use #" + number(m.use) : "") +
    "</div>" +
    '<svg class="life" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">' +
    bar +
    "</svg>" +
    '<div class="stepStats">' +
    steps
      .map(
        ([title, ms], i) =>
          '<div><span><i class="dot step' +
          i +
          '"></i>' +
          title +
          "</span><strong>" +
          (ms == null ? "—" : number(ms) + "<small> ms</small>") +
          "</strong></div>",
      )
      .join("") +
    "</div>"
  );
}
export function metrics(job, elapsed) {
  const valid = job.tasks.reduce(
    (n, v) => n + (v.rows?.filter((r) => r.ok && r.pass !== false).length || 0),
    0,
  );
  const done = job.tasks.reduce(
    (n, v) => n + Math.max(v.progress, v.rows?.length || 0),
    0,
  );
  const total = job.tasks.reduce((n, v) => n + v.size, 0);
  const [cleared, attempts] = cleanupCounts(job);
  const rate = done && elapsed ? number((done * 1000) / elapsed) : "—";
  const verify = job.kind === "verify";
  const node = job.spec.runtime === "node";
  const group = [
    [
      "Workflow",
      node ? "Files processed" : verify ? "Checks passed" : "Inputs processed",
      verify && !node ? valid : done,
      " / " + total,
    ],
    ["Timer", "Wall time", seconds(elapsed).split(" ")[0], " s"],
    ["Gauge", "Throughput", rate, node ? " files/s" : " items/s"],
    ["Boxes", "Confirmed cleanup", cleared, " / " + attempts],
  ];
  return group
    .map(
      ([ic, name, value, unit]) =>
        "<div><span>" +
        icon(ic, 16) +
        name +
        "</span><strong>" +
        value +
        "<small>" +
        unit +
        "</small></strong></div>",
    )
    .join("");
}
