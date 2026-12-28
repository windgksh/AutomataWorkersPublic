// Render from a single immutable job response. Live selection and modal
// ownership remain in the console so changing views cannot change a receipt.
import {
  t,
  esc,
  icon,
  label,
  statusIcon,
  number,
  letter,
  taskName,
  workerName,
} from "./strings.mjs";
import { fileIndex } from "./node-project.mjs";

function digest(j) {
  const s = j.summary;
  if (j.status === "cancelled")
    return "Cancelled. Completed results are preserved below.";
  if (!s) return "Results appear in input order.";
  if (s.reason) return esc(label(s.reason));
  if (s.mode === "suite")
    return (
      icon("CheckCheck", 17) + ("All " + s.tests + " pinned tests passed.")
    );
  if (j.kind === "verify")
    return (
      icon("CheckCheck", 17) +
      "Patch " +
      letter(s.winner) +
      " passed every case again on a fresh VM."
    );
  if (Object.hasOwn(s, "value"))
    return esc(label(j.spec.reduce)) + " <b>" + number(s.value) + "</b>";
  return "";
}
const codeCell = (value) =>
  "<code>" +
  esc(typeof value === "string" ? value : JSON.stringify(value)) +
  "</code>";
function timingComparison(timing) {
  if (!timing) return "";
  const line = (limits, ms, runs) => {
    const slots = Object.keys(limits)
      .sort()
      .map((id) => number(limits[id]))
      .join(" + ");
    return (
      "<span><b>" +
      esc(slots) +
      "</b> · " +
      number(ms / 1000) +
      " s · " +
      number(runs) +
      " runs" +
      "</span>"
    );
  };
  return (
    '<article class="startTiming"><strong>' +
    "Median completion by starting limits" +
    "</strong>" +
    line(timing.limits, timing.medianMs, timing.runs) +
    line(timing.nextLimits, timing.nextMedianMs, timing.nextRuns) +
    "</article>"
  );
}
function workSummary(j) {
  if (!j.workload) return "";
  const { starts, observed } = j.workload;
  const ids = [
    ...new Set([...Object.keys(starts), ...Object.keys(observed)]),
  ].sort();
  if (!ids.length) return "";
  const reasons = {
    unseen: "No prior match",
    history: "History applied",
    baseline: "Baseline retained",
    conflict: "Variable load · baseline retained",
    busy: "Live load took priority",
    bounded: "Limited by demand or capacity",
  };
  const row = (label, value) =>
    "<div><dt>" + label + "</dt><dd>" + value + "</dd></div>";
  const pct = (n) => (n == null ? "—" : number(n) + "%");
  const wait = (n) => (n == null ? "—" : number(n / 1000) + " s");
  return (
    '<section class="workSummary" aria-label="' +
    "Worker starts and measurements" +
    '">' +
    timingComparison(ids.map((id) => starts[id]?.timing).find(Boolean)) +
    ids
      .map((id) => {
        const a = starts[id],
          s = observed[id];
        const count = a
          ? (a.before !== a.target ? number(a.before) + " → " : "") +
            number(a.target) +
            " slots"
          : "—";
        const note = a?.timing
          ? "Selected by completion time"
          : a
            ? reasons[a.reason]
            : "Live adjustment";
        const prior = a?.runs
          ? number(a.runs) +
            (a.runs === 1 ? " load sample" : " load samples") +
            " · CPU " +
            pct(a.busy) +
            " · " +
            "CPU wait " +
            pct(a.wait) +
            " · " +
            "Queue p95 " +
            wait(a.queueP95Ms)
          : "";
        return (
          "<article><header><b>" +
          workerName(id) +
          "</b><span>" +
          "Initial limit " +
          count +
          "</span></header><p>" +
          esc(note) +
          "</p>" +
          (prior ? "<p>" + prior + "</p>" : "") +
          (s
            ? "<dl>" +
              row("Host CPU", pct(s.busy)) +
              row("CPU wait", pct(s.wait)) +
              row("Queue p95", wait(s.queueP95Ms)) +
              "</dl>"
            : "") +
          (s?.guestCpuPct != null
            ? '<p class="guestShare">' +
              "Python CPU time " +
              wait(s.guestCpuMs) +
              " / " +
              wait(s.guestElapsedMs) +
              " · " +
              pct(s.guestCpuPct) +
              "</p>"
            : "") +
          (s?.basis === "shared"
            ? "<p>" +
              "Excluded from future estimates after shared work or reconnection." +
              "</p>"
            : s?.basis === "partial"
              ? "<p>" +
                "Excluded from future estimates. Exclusive samples cover less than half the run." +
                "</p>"
              : s && !s.samples
                ? "<p>" + "No exclusive host samples." + "</p>"
                : "") +
          "</article>"
        );
      })
      .join("") +
    "</section>"
  );
}
export function rowsTable(j, idx = null) {
  const verify = j.kind === "verify";
  const node = j.spec.runtime === "node";
  const source =
    idx == null ? j.tasks : j.tasks.filter((t) => t.ordinal === idx);
  const data = source
    .flatMap((task) =>
      Array.from({ length: task.size }, (_, n) => {
        const row = task.rows?.[n];
        const pos = verify ? fileIndex(j.spec, task, n) : n + task.offset;
        const input = verify ? j.spec.cases[pos].input : j.spec.items[pos];
        const val = row?.ok
          ? node
            ? String(row.value.passed) +
              (row.pass ? "" : " · " + row.value.status)
            : JSON.stringify(row.value)
          : (row?.error ?? task.error ?? "—");
        const state = row
          ? row.ok && row.pass !== false
            ? "succeeded"
            : "failed"
          : task.state;
        const ok = state === "succeeded";
        const message = ok ? "Pass" : label(state);
        const human =
          row?.log ||
          row?.error ||
          val.length > 80 ||
          JSON.stringify(input).length > 90;
        const output =
          codeCell(val) +
          (row?.log ? '<small class="log">' + esc(row.log) + "</small>" : "") +
          (node && row?.value?.failedNames?.length > 1
            ? '<small class="log">' +
              esc(row.value.failedNames.join(" · ")) +
              "</small>"
            : "");
        const title = verify
          ? taskName(task)
          : String(pos + 1).padStart(2, "0");
        return (
          '<tr><td class="serial">' +
          esc(title) +
          '</td><td class="json">' +
          codeCell(input) +
          '</td><td class="json value">' +
          output +
          "</td>" +
          (verify
            ? '<td class="json">' +
              codeCell(j.spec.cases[pos].expected) +
              "</td>"
            : "") +
          '<td class="num narrow">' +
          (task.ordinal + 1) +
          " <small>/</small> " +
          (row?.pid ?? "—") +
          "</td>" +
          '<td class="num">' +
          (row?.durationMs != null ? number(row.durationMs) + " ms" : "—") +
          "</td>" +
          '<td class="num">' +
          (row?.peakKiB != null ? number(row.peakKiB / 1024) + " MiB" : "—") +
          "</td>" +
          '<td><span class="state ' +
          state +
          '">' +
          icon(statusIcon(state), 14) +
          esc(message) +
          "</span></td>" +
          '<td><button class="icon-btn info" data-detail="' +
          task.ordinal +
          "-" +
          n +
          '" aria-label="' +
          "Details" +
          '">' +
          icon(human ? "SquareTerminal" : "ChevronRight", 15) +
          "</button></td></tr>"
        );
      }),
    )
    .join("");
  const columns = [
    verify ? "Variant" : "#",
    node ? "Test file" : "Input",
    node ? "Passed" : "Output",
    ...(verify ? [node ? "Tests" : "Expected"] : []),
    "Block / PID",
    "Runtime",
    node ? "Runner RSS" : "Peak RSS",
    "State",
    "",
  ];
  const filter =
    idx == null
      ? ""
      : '<button class="filter" data-action="clear">' +
        esc(taskName(j.tasks[idx])) +
        icon("X", 13) +
        "</button>";
  const text = digest(j);
  return (
    (text || filter ? '<div class="summary">' + filter + text + "</div>" : "") +
    (idx == null ? workSummary(j) : "") +
    '<div class="tablewrap"><table><thead><tr>' +
    columns.map((v) => "<th>" + v + "</th>").join("") +
    "</tr></thead><tbody>" +
    data +
    "</tbody></table></div>"
  );
}
function startupDetails(metrics) {
  if (!metrics) return "";
  if (metrics.poolHit)
    return (
      '<p class="note">' +
      "An idle Rust VM handled this call. It used its existing disk." +
      "</p>"
    );
  const m = metrics.startup;
  if (!m) return "";
  const rows = [
    ["Reserve memory", m.reserveMs],
    ...(m.projectMs !== undefined
      ? [["Project Point" + " · " + esc(metrics.projectCache), m.projectMs]]
      : []),
    ["Copy boot disk", m.diskMs],
    ["Attach Point", m.pointMs],
    ["Create VM", m.createMs],
    ["Wait for running", m.runningMs],
  ];
  if (!rows.every(([, ms]) => Number.isSafeInteger(ms) && ms >= 0)) return "";
  const total = rows.reduce((sum, [, ms]) => sum + ms, 0);
  if (total !== metrics.startMs) return "";
  return `<section class="bootProfile"><h3>${"VM startup"}<strong>${number(total)} ms</strong></h3>
    <dl>${rows.map(([name, ms]) => `<div><dt>${name}</dt><dd><progress aria-hidden="true" max="${Math.max(total, 1)}" value="${ms}"></progress>${number(ms)} ms</dd></div>`).join("")}</dl></section>`;
}
export function rowInfo(job, key, popup) {
  if (!job || !/^\d+-\d+$/.test(key)) return;
  const [i, n] = key.split("-").map(Number);
  const task = job.tasks[i],
    r = task?.rows?.[n];
  if (!task || !Number.isSafeInteger(n) || n < 0 || n >= task.size) return;
  const parts = [
    [
      "Input",
      job.kind === "map"
        ? job.spec.items[task.offset + n]
        : job.spec.cases[fileIndex(job.spec, task, n)].input,
    ],
    ["Output", r?.ok ? r.value : (r?.error ?? task.error ?? label(task.state))],
    ...(job.kind === "verify"
      ? [["Expected", job.spec.cases[fileIndex(job.spec, task, n)].expected]]
      : []),
    ["stdout / stderr", r?.log || "—"],
    [
      "Guest process",
      {
        pid: r?.pid,
        elapsedMs: r?.durationMs,
        cpuMs: r?.cpuMs,
        peakKiB: r?.peakKiB,
      },
    ],
    ["MicroVM", task.metrics],
  ];
  popup(
    taskName(task) +
      " · #" +
      (1 +
        (job.kind === "map" ? task.offset + n : fileIndex(job.spec, task, n))),
    parts
      .map(
        ([name, v], index) =>
          (index === 2 ? startupDetails(task.metrics) : "") +
          '<h3 class="group">' +
          esc(name) +
          '</h3><pre class="raw">' +
          esc(typeof v === "string" ? v : JSON.stringify(v, null, 2)) +
          "</pre>",
      )
      .join(""),
  );
}
