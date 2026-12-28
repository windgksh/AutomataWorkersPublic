import { topology } from "./cluster.mjs";
import { limitsPanel } from "./limits-panel.mjs";
import { jobRuntime } from "./routing.mjs";
import {
  t,
  icon,
  label,
  esc,
  statusIcon,
  time,
  date,
  seconds,
  number,
  duration,
  workerName,
} from "./strings.mjs";

const node = (live, name, sub, mini) =>
  '<button class="station" data-action="system"><strong><i class="signal ' +
  (live ? "" : "down") +
  '"></i>' +
  esc(name) +
  icon("ChevronRight", 14) +
  '</strong><span class="stationText">' +
  esc(sub) +
  '</span><span class="mini">' +
  esc(mini) +
  "</span></button>";
function clusterStats(h) {
  const s = h.stats;
  const metrics = [
    ["Layers3", "Total jobs", number(s.jobs)],
    ["CheckCheck", "Processed inputs", number(Number(s.inputs))],
    ["Clock3", "Queued blocks", number(s.waiting)],
    [
      "Boxes",
      "Confirmed cleanup",
      number(s.reclaimed),
      s.unresolved ? " / " + number(s.reclaimed + s.unresolved) : " runs",
    ],
  ];
  return metrics
    .map(
      ([symbol, name, value, unit]) =>
        "<div><span>" +
        icon(symbol, 16) +
        name +
        "</span><b>" +
        value +
        (unit ? "<small>" + unit + "</small>" : "") +
        "</b></div>",
    )
    .join("");
}
function equipment(h) {
  const workers = h.worker.nodes ?? [h.worker];
  return (
    node(
      h.postgres.online && h.planner.online,
      "Controller",
      "Qwen2.5-Coder · PostgreSQL",
      "Node 01",
    ) +
    node(
      h.redis.online,
      "Task queue",
      "Redis Streams · " + number(h.stats.waiting) + " waiting",
      "Redis",
    ) +
    workers
      .map((worker) =>
        node(
          worker.accepting,
          workerName(worker.id),
          !worker.online
            ? "Disconnected"
            : !worker.accepting
              ? "Dispatch paused · inventory check"
              : "Virtax · " +
                worker.active +
                " / " +
                worker.slots +
                " active" +
                (worker.pool ? " · " + (worker.pool.idle || 0) + " idle" : ""),
          !worker.online
            ? "Offline"
            : !worker.accepting
              ? "Paused"
              : worker.active + " / " + worker.slots + " VM",
        ),
      )
      .join("")
  );
}
function historyList(jobs) {
  if (!jobs.length) return '<div class="noJobs">' + "No jobs yet." + "</div>";
  return jobs
    .slice(0, 5)
    .map(
      (j) =>
        '<a class="recentJob ' +
        j.status +
        '" href="#' +
        j.id +
        '"><span class="recentIcon">' +
        icon(j.kind === "verify" ? "GitBranch" : "Box", 17) +
        "</span><div><b>" +
        esc(j.name) +
        "</b><small>" +
        (jobRuntime(j) ? esc(jobRuntime(j)) + " · " : "") +
        esc(date(j.created)) +
        " · " +
        time(j.created) +
        '</small></div><span class="state">' +
        icon(statusIcon(j.status), 15) +
        label(j.status) +
        "</span><code>" +
        (j.ended ? seconds(duration(j)) : j.finished + "/" + j.total) +
        "</code>" +
        icon("ChevronRight", 15) +
        "</a>",
    )
    .join("");
}
function series(jobs, mode) {
  return jobs
    .filter((j) => j.status === "succeeded" && duration(j) > 0)
    .slice(0, 24)
    .reverse()
    .map((j) => ({
      ...j,
      y:
        mode === "duration"
          ? duration(j) / 1000
          : (1000 * j.processed) / duration(j),
    }));
}
function chart(jobs, mode) {
  const data = series(jobs, mode);
  if (!data.length)
    return (
      '<div class="noJobs">' +
      "Run a job to see its performance here." +
      "</div>"
    );
  const highest = Math.max(1, ...data.map((j) => j.y));
  const magnitude = 10 ** Math.floor(Math.log10(highest));
  const tick = (Math.ceil(highest / ((4 * magnitude) / 5)) * magnitude) / 5;
  const max = tick * 4;
  const x = (i) =>
    data.length === 1 ? 295 : 5 + (i / (data.length - 1)) * 575;
  const y = (v) => 171 - (160 * v) / max;
  const graph = data
    .map((j, i) => (i ? "L" : "M") + x(i).toFixed(2) + " " + y(j.y).toFixed(2))
    .join(" ");
  const under =
    data.length > 1
      ? '<path d="' + graph + ' L580 171 H5Z" fill="url(#volume)"/>'
      : "";
  const axis = Array.from(
    { length: 5 },
    (_, i) =>
      '<path d="M5 ' +
      (11 + 40 * i) +
      ' H580" class="gridline"/><text class="axisText" x="594" y="' +
      (15 + 40 * i) +
      '">' +
      number(tick * (4 - i)) +
      "</text>",
  ).join("");
  const points = data
    .map((j, i) => {
      const value = number(j.y) + (mode === "duration" ? " s" : " items/s");
      const hint = esc(j.name + " · " + value + " · " + time(j.created));
      const width = 575 / Math.max(1, data.length - 1);
      return (
        '<a href="#' +
        j.id +
        '" data-point="' +
        i +
        '" aria-label="' +
        hint +
        '"><title>' +
        hint +
        '</title><path d="M' +
        x(i) +
        ' 11 V171" class="guide"/><circle cx="' +
        x(i) +
        '" cy="' +
        y(j.y) +
        '" r="4" class="vertex"/><rect fill="transparent" x="' +
        Math.max(0, x(i) - width / 2) +
        '" y="1" width="' +
        (i !== 0 || data.length === 1 ? width : width / 2 + 5) +
        '" height="181"/></a>'
      );
    })
    .join("");
  const last = data.at(-1);
  return (
    '<div class="chartmetric"><b id="plotValue">' +
    number(last.y) +
    "</b><small>" +
    (mode === "duration" ? "s" : "items/s") +
    '</small><span id="plotName">' +
    esc(last.name) +
    "</span></div>" +
    '<svg class="chart" viewBox="0 0 634 193" role="group" aria-label="' +
    "Per-job performance" +
    '"><defs><linearGradient id="volume" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".36"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>' +
    axis +
    under +
    '<path class="trend" d="' +
    graph +
    '"/>' +
    points +
    "</svg>" +
    '<div class="chartkey"><span>' +
    "Last " +
    data.length +
    " successful runs" +
    "</span><span>" +
    "By submission time" +
    icon("ArrowRight", 13) +
    "</span></div>"
  );
}
export function previewPoint(jobs, mode, index) {
  const data = series(jobs, mode);
  const j = data[index] || data.at(-1);
  if (!j || !document.getElementById("plotValue")) return;
  document.getElementById("plotValue").textContent = number(j.y);
  document.getElementById("plotName").textContent = j.name;
}
function shares(plan) {
  if (!plan?.jobs.length) return "";
  const intro = "Fair scheduling";
  const lines = plan.jobs
    .map((j) => {
      const state = j.cancelling
        ? label("cancelling")
        : j.draining
          ? "Releasing " + j.draining
          : j.away
            ? "Paused " + j.away
            : j.grants
              ? "Can start " + j.grants
              : j.waiting
                ? !j.target || j.active < j.target
                  ? "Waiting for a slot"
                  : "At target"
                : "Finishing";
      const cells = Array.from(
        { length: Math.max(j.active, plan.slots) },
        (_, i) =>
          '<i class="' +
          (i < j.active
            ? i >= j.target
              ? "excess"
              : "assigned"
            : i < j.target
              ? "target"
              : "") +
          '"></i>',
      ).join("");
      return `<a href="#${esc(j.id)}" class="shareRow" data-draining="${j.draining > 0}">
     <b title="${esc(j.name)}">${esc(j.name)}</b>
     <span class="shareMeter" aria-hidden="true">${cells}</span>
     <strong>${j.active} <em>/ ${j.target}</em></strong>
     <span>${number(j.waiting)}</span><small>${state}</small></a>`;
    })
    .join("");
  return `<section class="sharePanel" aria-label="${intro}">
  <header><h2>${icon("Layers3", 17)} ${intro}</h2><span>${number(plan.slots)} ${"slots"}</span></header>
  <div class="shareRow shareLegend"><span>${"Job"}</span><span>${"Slots"}</span>
    <span>${"Active / goal"}</span><span>${"Queued"}</span><span>${"Next step"}</span></div>
  ${lines}<p>${"Jobs above their target finish current work. Free slots go to jobs below their share first."}</p>
 </section>`;
}
function mixedProgress(group) {
  const ended = group.every((j) => j.ended);
  const completeGroup = group.length === 5;
  const first = Math.min(...group.map((j) => Date.parse(j.created)));
  const elapsed =
    ended && completeGroup
      ? seconds(Math.max(...group.map((j) => Date.parse(j.ended))) - first)
      : null;
  const processed = group.reduce((n, j) => n + j.processed, 0);
  const total = group.reduce((n, j) => n + j.total, 0);
  return `<section class="mixProgress">
    <div class="mixSummary">
      <strong>${completeGroup ? "Workload progress" : group.length + " of 5 jobs confirmed"}</strong>
      <span>${completeGroup ? processed + " / " + total : processed} ${"processed"}${elapsed ? " · " + elapsed : ""}</span>
      ${ended ? ' <button class="icon-btn" data-action="hideDemo" aria-label="' + "Dismiss" + '">' + icon("X", 16) + "</button>" : ""}
    </div>
    <div class="mixLinks">${group
      .map(
        (j) => `<a href="#${esc(j.id)}" class="mixJob ${j.status}">
      <b>${esc(j.name)} ${icon("ArrowUpRight", 13)}</b>
      <span>${esc(jobRuntime(j))} · ${j.processed}/${j.total}</span>
      <small>${icon(statusIcon(j.status), 13)} ${label(j.status)}${j.ended ? " · " + seconds(duration(j)) : ""}</small>
    </a>`,
      )
      .join("")}</div>
  </section>`;
}
export function renderOverview(
  root,
  jobs,
  h,
  mode,
  force = false,
  launching = false,
) {
  if (!root.querySelector("#home") || force) {
    root.innerHTML =
      '<div id="home"><div class="overviewHead"><h1>' +
      "Overview" +
      '</h1><div class="overviewActions"><div class="healthtime">' +
      icon("RefreshCw", 13) +
      '<span id="checked"></span></div><button id="nodeRun" class="ghost" data-action="project">' +
      icon("GitCompareArrows", 15) +
      "Verify Node.js" +
      '</button><button id="exampleRun" class="ghost" data-action="demo">' +
      icon("Play", 14) +
      "Run 128 inputs" +
      '</button><button id="mixRun" class="ghost" data-action="mix" title="' +
      "Run 20 inputs for each of five jobs on live workers." +
      '">' +
      icon("Layers3", 14) +
      "Run five jobs" +
      "</button></div></div>" +
      '<section class="cluster" aria-label="' +
      "Cluster topology" +
      '"><div id="diagram"></div><div class="stations" id="stations"></div><div id="inflight" hidden></div><div id="globalStats"></div></section>' +
      '<div id="shares"></div><div class="homeGrid"><section class="historyPanel"><div class="panelHead"><h2>' +
      "Performance" +
      '</h2><div class="switch"><button data-chart="rate">' +
      "Throughput" +
      '</button><button data-chart="duration">' +
      "Duration" +
      '</button></div></div><div id="plot"></div></section>' +
      '<section class="historyPanel"><div class="panelHead"><h2>' +
      "Recent jobs" +
      '</h2><a class="more" href="#jobs">' +
      "All jobs" +
      icon("ArrowRight", 15) +
      '</a></div><div id="recent"></div></section></div></div>';
  }
  const byId = (id) => root.querySelector("#" + id);
  const update = (id, token, fn) => {
    const box = byId(id);
    if (box.dataset.token !== token) {
      box.dataset.token = token;
      box.innerHTML = fn();
    }
  };
  const w = h.worker;
  byId("stations").classList.toggle("dual", w.nodes?.length === 2);
  const ready = [
    w.online,
    w.active,
    w.slots,
    ...(w.nodes ?? []).map((n) =>
      [
        n.id,
        n.online,
        n.accepting,
        n.active,
        n.slots,
        n.pool?.idle,
        n.draining,
      ].join(","),
    ),
    h.redis.online,
    h.postgres.online,
    h.planner.online,
    h.stats.active > 0,
  ].join("|");
  update("diagram", ready, () => topology(h));
  update("stations", ready + "|" + h.stats.waiting, () => equipment(h));
  update("globalStats", JSON.stringify(h.stats), () => clusterStats(h));
  update("shares", JSON.stringify(h.schedule ?? null), () =>
    h.schedule?.jobs.length > 1 ? shares(h.schedule) : "",
  );
  const selected = sessionStorage.getItem("aw.quick");
  const ids = (sessionStorage.getItem("aw.mix") || "")
    .split(",")
    .filter(Boolean);
  const group = ids.map((id) => jobs.find((j) => j.id === id)).filter(Boolean);
  const current = jobs.find((j) => j.id === selected);
  const pendingReceipt =
    selected?.startsWith("?") || ids.some((id) => id.startsWith("?"));
  const busy = jobs.find((j) => !j.ended);
  const run = busy ?? current;
  const inflight = byId("inflight");
  const showMix = group.length > 0 && (!busy || group.some((j) => !j.ended));
  inflight.hidden = !run && !showMix;
  const example = byId("exampleRun");
  example.disabled = byId("mixRun").disabled =
    !!busy || !w.accepting || !h.redis.online || launching || pendingReceipt;
  if (showMix) {
    const old = document.activeElement?.closest(".mixJob");
    const key = JSON.stringify(
      group.map((j) => [j.id, j.processed, j.status, jobRuntime(j)]),
    );
    update("inflight", key, () => mixedProgress(group));
    if (old && !old.isConnected)
      byId("inflight")
        .querySelector(`a[href="${old.hash}"]`)
        ?.focus({ preventScroll: true });
  } else if (run) {
    update(
      "inflight",
      [run.id, run.finished, run.processed, run.total, run.status].join("|"),
      () => {
        const title =
          run.ended && run.id === selected && run.status === "succeeded"
            ? "128 inputs processed"
            : run.name;
        const meter =
          '<progress max="' +
          run.total +
          '" value="' +
          run.finished +
          '"></progress>';
        const summary =
          (jobRuntime(run) ? esc(jobRuntime(run)) + " · " : "") +
          run.finished +
          " / " +
          run.total +
          " blocks" +
          (run.ended ? " · " + seconds(duration(run)) : "");
        return (
          '<a class="liveRun ' +
          run.status +
          '" href="#' +
          run.id +
          '"><span class="state">' +
          icon(statusIcon(run.status), 16) +
          esc(title) +
          "</span>" +
          meter +
          "<code>" +
          summary +
          '</code><span class="seeMore">' +
          "View run" +
          icon("ArrowRight", 14) +
          "</span></a>" +
          (run.ended
            ? '<button class="icon-btn" data-action="hideDemo" aria-label="' +
              "Dismiss" +
              '">' +
              icon("X", 16) +
              "</button>"
            : "")
        );
      },
    );
  }
  byId("checked").textContent = time(h.now) + " updated";
  const revision = jobs.map((j) => j.id + j.status + j.finished).join();
  update("recent", revision, () => historyList(jobs));
  update("plot", revision + mode, () => chart(jobs, mode));
  for (const button of root.querySelectorAll("[data-chart]"))
    button.setAttribute("aria-pressed", button.dataset.chart === mode);
}

export function infrastructure(root, h) {
  const focused = root.contains(document.activeElement)
    ? document.activeElement.dataset.worker
    : null;
  const w = h.worker,
    s = h.stats,
    workers = w.nodes ?? [w];
  const state = (title, ok) =>
    '<span class="sysBadge ' +
    (ok ? "succeeded" : "failed") +
    '">' +
    icon(ok ? "CircleCheck" : "CircleAlert", 15) +
    title +
    "</span>";
  const group = (title, ic, online, parts) =>
    '<section class="nodeGroup"><header>' +
    icon(ic, 20) +
    "<h2>" +
    title +
    "</h2>" +
    state(online ? "Online" : "Needs attention", online) +
    "</header><dl>" +
    parts
      .map(
        ([k, v]) =>
          "<div><dt>" + esc(k) + "</dt><dd>" + esc(v ?? "—") + "</dd></div>",
      )
      .join("") +
    "</dl></section>";
  const run = h.planner;
  root.innerHTML =
    '<div id="infrastructure"><div class="overviewHead"><h1>' +
    "Infrastructure" +
    '</h1><span class="healthtime">' +
    esc(time(h.now)) +
    " updated" +
    "</span></div>" +
    limitsPanel(workers) +
    shares(h.schedule) +
    '<div class="nodeGrid">' +
    group("01 Control plane", "Server", h.postgres.online && run.online, [
      ["Code model", run.model],
      ["Inference", run.online ? (run.busy ? "Busy" : "Ready") : "Offline"],
      ["Job store", "PostgreSQL"],
      ["DB retries", number(h.postgres.conflicts?.retries ?? 0)],
      ["Retry limit reached", number(h.postgres.conflicts?.exhausted ?? 0)],
      ["Stored jobs", number(s.jobs)],
      ["Inputs processed", number(Number(s.inputs))],
    ]) +
    group("Redis Streams", "Layers3", h.redis.online, [
      ["Task IDs in stream", number(h.redis.stream)],
      ["Waiting blocks", number(s.waiting)],
      ["Active blocks", number(s.active)],
      ["Attempt limit", 3],
      ["Lease duration", "18 s"],
    ]) +
    workers
      .map((w) => {
        const p = w.online ? w.profile : null,
          inv = w.inventory;
        return (
          group(workerName(w.id), "Cpu", w.online, [
            ["Slots in use", w.online ? w.active + " / " + w.slots : "—"],
            ["Python", p?.python],
            ["Node.js", p?.node?.version ?? "—"],
            [
              "Project Points",
              inv?.projects?.filter((e) => e.point).length ?? 0,
            ],
            [
              "Idle Rust VMs",
              w.pool ? w.pool.idle + " / " + w.pool.limit : "—",
            ],
            ["Idle VM allocation", w.pool ? w.pool.idleMiB + " MiB" : "—"],
            [
              "Hits / misses",
              w.pool
                ? number(w.pool.hits) + " / " + number(w.pool.misses)
                : "—",
            ],
            ["Idle timeout", w.pool ? seconds(w.pool.idleMs) : "—"],
            [
              "Being removed",
              w.online ? (w.draining ?? 0) + (w.pool?.deleting ?? 0) : "—",
            ],
            ["Evictions", w.pool?.evicted],
            ["Rust", w.online && inv?.rustReady ? "Ready" : "Unavailable"],
            ["CPU / VM", p?.cpus ? p.cpus + " vCPU" : "—"],
            ["Memory / VM", p ? p.memoryMiB + " MiB" : "—"],
            ["Guest network", "Loopback only"],
          ]) +
          group("Virtax · " + workerName(w.id), "Boxes", w.accepting, [
            ["All machines", inv?.machines],
            [
              "Guest allocation",
              inv?.guestMiB != null ? number(inv.guestMiB) + " MiB" : "—",
            ],
            [
              "Host available",
              inv?.host ? number(inv.host.availableMiB) + " MiB" : "—",
            ],
            ["Peak reservations", w.online ? w.limits?.peak : "—"],
            ["Budget replacements", w.online ? w.limits?.replacements : "—"],
            ["Pool machines", inv?.poolMachines],
            [
              "VMs by runtime",
              inv?.byRuntime
                ? "Rust " +
                  inv.byRuntime.rust +
                  " · Python " +
                  inv.byRuntime.python +
                  " · Node " +
                  (inv.byRuntime.node ?? 0)
                : "—",
            ],
            ["Writable disks", inv?.writableDisks],
            ["Frozen disks", inv?.frozenDisks],
            ["Python Point", p?.point],
            ["Rust Point", p?.rust?.point ?? "—"],
            ["Orphaned leases", inv?.orphanedLeases],
            ["Untracked resources", inv?.untrackedResources],
            ["Extra leases reaped since boot", inv?.reapedLeases],
            ["New assignments", w.accepting ? "Enabled" : "Paused"],
          ])
        );
      })
      .join("") +
    "</div>" +
    '<p class="footnote">' +
    "Cleanup pending across workers · " +
    number(s.unresolved) +
    " · " +
    "Each worker holds a Point and frozen disk per runtime. Only matching Rust functions share a pool. Idle VMs are removed in least-recently-used order under pressure." +
    "</p></div>";
  if (focused)
    root
      .querySelector(`button[data-worker="${CSS.escape(focused)}"]`)
      ?.focus({ preventScroll: true });
}
