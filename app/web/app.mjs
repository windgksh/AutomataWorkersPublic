import { renderOverview, infrastructure, previewPoint } from "./overview.mjs";
import { requestJSON } from "../shared/request.mjs";
import { receiptPanel } from "./receipts.mjs";
import { editLimits } from "./limits-panel.mjs";
import {
  t,
  english,
  esc,
  icon,
  label,
  statusIcon,
  badge,
  time,
  date,
  seconds,
  duration,
  taskName,
  letter,
  number,
  short,
  niceError,
  workerName,
} from "./strings.mjs";
import { matrix, replay, inspect, metrics } from "./timeline.mjs";
import { rowsTable, rowInfo } from "./results.mjs";
import { compose } from "./compose.mjs";
import { projectPanel, projectSources, nodeDialog } from "./node-project.mjs";
import { memoryBand } from "./memory.mjs";
import { examples, mixedExamples } from "./examples.mjs";
import { jobRoute, runtimeName, jobRuntime, recoveryNote } from "./routing.mjs";

const el = (id) => document.getElementById(id);
const receipts = receiptPanel(el("receipts"), () => {
  if (ui.view === "overview") showSection();
});
const urlJob = () =>
  location.hash
    .slice(1)
    .match(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)?.[0] || null;
const currentView = () =>
  location.hash === "#infrastructure"
    ? "nodes"
    : urlJob() || location.hash === "#jobs"
      ? "jobs"
      : "overview";
document.documentElement.dataset.theme =
  localStorage.getItem("aw.theme") === "light" ? "light" : "dark";
const ui = {
  view: currentView(),
  chart: "rate",
  jobs: [],
  job: null,
  health: null,
  focus: urlJob(),
  tab: "results",
  selected: 0,
  filter: null,
  playing: false,
  at: null,
  revision: null,
  launching: false,
  awaitingJobs: [],
  loading: false,
  queue: false,
  offset: 0,
};
let toastTimer,
  tick,
  clockOffset = 0;
const allTabs = ["results", "source", "events"];
function toast(text) {
  el("toast").textContent = text;
  el("toast").className = "visible";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el("toast").className = "";
  }, 3500);
}
async function api(path, body, key = crypto.randomUUID()) {
  const send = () =>
    requestJSON("/v1" + path, body, {
      key,
      timeout: path === "/plan" ? 125000 : 10000,
    });
  return body !== undefined &&
    (path === "/jobs" || path.endsWith("/retry") || path.endsWith("/isolate"))
    ? receipts.track(key, send)
    : send();
}
function navigation() {
  document.body.dataset.view = ui.view;
  const options = [
    ["overview", "LayoutDashboard", "Overview"],
    ["jobs", "History", "Jobs"],
    ["infrastructure", "Server", "Infrastructure"],
  ];
  el("nav").innerHTML =
    options
      .map(
        ([key, ic, text]) =>
          '<a href="#' +
          key +
          '" ' +
          ((key === "infrastructure" ? "nodes" : key) === ui.view
            ? 'aria-current="page"'
            : "") +
          ">" +
          icon(ic, 16) +
          text +
          "</a>",
      )
      .join("") +
    '<a href="/logs" id="logTimeline">' +
    icon("ListFilter", 16) +
    "Logs" +
    "</a>";
  const light = document.documentElement.dataset.theme === "light";
  el("theme").innerHTML = icon(light ? "Moon" : "Sun", 17);
  el("theme").setAttribute("aria-label", light ? "Dark mode" : "Light mode");
  el("theme").title = el("theme").getAttribute("aria-label");
}
function header() {
  receipts.render();
  navigation();
  if (!ui.health) el("system").textContent = "Connecting…";
  document.documentElement.lang = "en";
  document.querySelector(".skip").textContent = "Skip to content";
  document.querySelector(".menu").setAttribute("aria-label", "Open job list");
  el("shade").setAttribute("aria-label", "Close menu");
  el("nav").setAttribute("aria-label", "Workspace");
  el("jobs").setAttribute("aria-label", "Job history");
  el("new").innerHTML = icon("Plus", 17) + "New job";
  el("history").innerHTML = "Job history";
  el("glass").innerHTML = icon("Search", 16);
  el("search").placeholder = "Search name or ID";
  el("search").setAttribute("aria-label", el("search").placeholder);
  document.querySelector(".menu").innerHTML = icon("Menu", 21);
}
function health() {
  const h = ui.health;
  if (!h) return;
  el("system").disabled = false;
  const w = h.worker;
  const ok =
    w.accepting &&
    !w.degraded &&
    h.redis.online &&
    h.postgres.online &&
    h.planner.online &&
    !h.stats.unresolved;
  const text = ok ? "System online" : "Needs attention";
  el("system").innerHTML =
    '<i class="signal ' +
    (ok ? "" : "down") +
    '"></i><span>' +
    text +
    "</span>" +
    icon("ChevronDown", 14);
  el("system").setAttribute("aria-label", text);
  el("machine").innerHTML =
    '<span class="machine-icon">' +
    icon("Server", 18) +
    "</span><div><b>" +
    (w.nodes?.length > 1
      ? "Workers " +
        w.nodes.filter((n) => n.accepting).length +
        " / " +
        w.nodes.length
      : workerName(w.nodes?.[0]?.id)) +
    "</b><span>" +
    (w.accepting
      ? w.active + " / " + w.slots + " slots active"
      : w.online
        ? "Dispatch paused"
        : "Offline") +
    "</span></div>" +
    icon("ChevronRight", 15);
  const notes = [];
  if (!h.redis.online)
    notes.push("Redis is offline. PostgreSQL is holding new jobs.");
  if (!w.online) notes.push("Jobs will wait for the worker to reconnect.");
  else if (!w.accepting)
    notes.push("New blocks are paused until the worker inventory is verified.");
  else if (w.degraded)
    notes.push(
      "Some workers are unavailable. The remaining workers continue processing.",
    );
  if (h.stats.unresolved) notes.push("Some attempts await a cleanup check.");
  el("notice").textContent = notes.join(" ");
  if (el("sheet").open && el("sheet").className === "systemSheet") systemInfo();
}
let archive = { query: "", rows: [] };
let searchTimer;
function searchHistory(value) {
  clearTimeout(searchTimer);
  el("search").value = value;
  const query = value.trim();
  archive = { query, rows: [], pending: !!query };
  el("jobs").scrollTop = 0;
  if (query) searchTimer = setTimeout(loadHistory, 220);
  history();
}
async function loadHistory() {
  const a = archive;
  if (a.loading) return;
  const params = new URLSearchParams({ q: a.query });
  // Keep the first page stable when new submissions move the recent window.
  if (!a.query && !a.rows.length) {
    a.rows = [...ui.jobs];
    a.next = a.rows.at(-1)?.id;
  }
  if (a.next) params.set("before", a.next);
  a.loading = true;
  a.failed = false;
  history();
  try {
    const page = await api("/history?" + params);
    if (archive !== a) return;
    a.rows.push(...page.jobs);
    a.next = page.next;
  } catch {
    a.failed = true;
  } finally {
    a.loading = a.pending = false;
    if (archive === a) history();
  }
}
function history() {
  const a = archive;
  const recent = new Map(ui.jobs.map((j) => [j.id, j]));
  const matches = a.query
    ? a.rows.map((j) => recent.get(j.id) ?? j)
    : [...ui.jobs, ...a.rows.filter((j) => !recent.has(j.id))];
  const busy = a.loading || a.pending;
  const more =
    a.next ||
    (!a.query && !a.rows.length && ui.health?.stats.jobs > ui.jobs.length);
  const nav = el("jobs");
  const before = nav.scrollTop;
  const rows = matches
    .map((j) => {
      const meta = [jobRuntime(j), date(j.created), time(j.created)]
        .filter(Boolean)
        .join(" · ");
      const progress = j.ended
        ? seconds(duration(j))
        : j.finished + " / " + j.total;
      return (
        '<a href="#' +
        j.id +
        '" class="job ' +
        j.status +
        '" ' +
        (ui.job?.id === j.id ? 'aria-current="page"' : "") +
        ">" +
        '<span class="mark" title="' +
        esc(label(j.status)) +
        '">' +
        icon(statusIcon(j.status), 17) +
        "</span><div><b>" +
        esc(j.name) +
        '</b><span class="jobmeta"><span>' +
        esc(meta) +
        "</span><span>" +
        progress +
        "</span></span></div></a>"
      );
    })
    .join("");
  const empty =
    '<div class="emptylist">' +
    (a.query ? "No matching jobs" : "No history yet") +
    "</div>";
  const footer = busy
    ? '<div class="emptylist" role="status">' + "Loading jobs…" + "</div>"
    : a.failed || more
      ? '<button type="button" class="ghost historyMore" data-action="older">' +
        (a.failed ? "Retry loading jobs" : "Load older jobs") +
        "</button>"
      : "";
  nav.setAttribute("aria-busy", String(!!busy));
  nav.innerHTML = rows + footer || empty;
  nav.scrollTop = before;
}
function empty() {
  el("workspace").innerHTML =
    '<section class="empty">' +
    icon("Boxes", 40) +
    "<h1>" +
    "Run your first job" +
    "</h1><p>" +
    "Send a Python function and some inputs. Virtax provisions and reclaims each VM." +
    '</p><button class="primary" data-action="new">' +
    icon("Plus") +
    "New job" +
    "</button></section>";
}
function bar(j) {
  const active = !j.ended;
  const meta = [
    label(j.kind),
    j.id.slice(0, 8),
    date(j.created) + " " + time(j.created),
  ].map(esc);
  const buttons =
    (j.spec.mode === "suite"
      ? ""
      : '<button data-action="edit" class="ghost">' +
        icon("Pencil", 15) +
        "Edit & run" +
        "</button>") +
    (active
      ? '<button data-action="cancel" class="ghost stop" ' +
        (j.status === "cancelling" ? "disabled" : "") +
        ">" +
        icon("Square", 14) +
        "Cancel job" +
        "</button>"
      : '<button data-action="retry" class="ghost">' +
        icon("RotateCw", 15) +
        "Rerun all" +
        "</button>");
  return (
    '<div class="jobhead"><div><div class="crumb">' +
    meta.join("<i></i>") +
    '</div><div class="title"><h1>' +
    esc(j.name) +
    "</h1>" +
    badge(j.status) +
    "</div>" +
    jobRoute(j) +
    recoveryNote(j) +
    '</div><div class="buttons">' +
    buttons +
    "</div></div>"
  );
}
function board(job) {
  const config = job.spec;
  const vmInfo =
    config.runtime === "node"
      ? "Up to " + config.filesPerVm + " files / VM"
      : job.kind === "verify"
        ? "Fresh VM per variant"
        : "" + config.blockSize + " inputs / block";
  const detail = [
    vmInfo,
    config.parallel === "auto"
      ? "Fair share"
      : "Up to " + config.parallel + " VM",
    config.runtime === "node"
      ? "" + config.timeout + " s / file"
      : "" + config.timeout + " s / item",
  ].join("  ·  ");
  const control = job.ended
    ? '<button id="replay" data-action="play"></button>'
    : '<div class="live"><i></i>' + "Live" + "</div>";
  const legend = [
    "queued",
    "leased",
    "running",
    "cleaning",
    "succeeded",
    "failed",
  ]
    .map(
      (v) =>
        '<span><i class="dot ' +
        v +
        '"></i>' +
        esc(v === "succeeded" ? "Done" : label(v)) +
        "</span>",
    )
    .join("");
  return (
    '<section class="panel"><div class="paneltop"><div class="sectionname">' +
    icon("Grid2X2", 17) +
    "<h2>" +
    "Execution map" +
    '</h2><span class="config">' +
    esc(detail) +
    "</span></div>" +
    control +
    "</div>" +
    '<div class="panelbody"><div class="mapwrap"><div id="grid"></div><div class="legend">' +
    legend +
    '</div></div><aside class="inspector" id="inspect"></aside></div>' +
    (job.ended
      ? '<div class="scrub" id="scrub" hidden><span id="stamp"></span><input aria-label="' +
        "History position" +
        '" type="range" id="cursor" step="1" min="0" max="' +
        duration(job) +
        '"><button class="plain" data-action="exitReplay">' +
        icon("X", 14) +
        "Close replay" +
        "</button></div>"
      : "") +
    "</section>"
  );
}
function shell(job) {
  const tabs = ["Results", "Code", "Events"];
  const selected = document.activeElement?.dataset?.vm;
  const activeTab = document.activeElement?.dataset?.tab;
  const offset = el("grid")?.scrollTop ?? 0;
  const dataScroll = document.querySelector(".tablewrap")?.scrollTop ?? 0;
  el("workspace").innerHTML =
    bar(job) +
    memoryBand(job) +
    projectPanel(job) +
    '<section class="metrics" id="metrics"></section>' +
    board(job) +
    '<section class="detail"><div class="toolbar"><div class="tabs">' +
    allTabs
      .map(
        (key, i) =>
          '<button data-tab="' +
          key +
          '" aria-pressed="' +
          (ui.tab === key) +
          '">' +
          tabs[i] +
          "</button>",
      )
      .join("") +
    "</div>" +
    '<a class="download" href="/v1/jobs/' +
    job.id +
    '/results" download>' +
    icon("Download", 15) +
    "Export JSON" +
    "</a></div>" +
    '<div id="detail"></div></section>';
  paint();
  details();
  el("grid").scrollTop = offset;
  const table = document.querySelector(".tablewrap");
  if (table) table.scrollTop = dataScroll;
  if (selected !== undefined)
    document
      .querySelector('[data-vm="' + selected + '"]')
      ?.focus({ preventScroll: true });
  if (activeTab)
    document
      .querySelector('[data-tab="' + activeTab + '"]')
      ?.focus({ preventScroll: true });
}
function paint() {
  const job = ui.job;
  if (!job || !el("grid")) return;
  const sample = ui.at == null ? job : replay(job, ui.at);
  const elapsed =
    ui.at ??
    (job.ended
      ? duration(job)
      : Date.now() + clockOffset - Date.parse(job.created));
  const grid = el("grid");
  const top = grid.scrollTop;
  const focus = document.activeElement?.dataset?.vm;
  el("metrics").innerHTML = metrics(sample, Math.max(0, elapsed));
  grid.innerHTML = matrix(sample, ui.selected);
  grid.scrollTop = top;
  if (focus != null)
    grid
      .querySelector('[data-vm="' + focus + '"]')
      ?.focus({ preventScroll: true });
  el("inspect").innerHTML = inspect(
    sample.tasks[ui.selected] ?? sample.tasks[0],
  );
  const engine = runtimeName(
    (sample.tasks[ui.selected] ?? sample.tasks[0])?.metrics?.runtime,
  );
  const heading = el("inspect").querySelector(".inspecttop b");
  if (engine && heading) heading.append(" · " + engine);
  if (el("replay")) {
    el("replay").innerHTML = ui.playing
      ? icon("Pause", 13) + "Pause"
      : icon("Play", 13) + (ui.at != null ? "Resume" : "Replay");
    el("scrub").hidden = ui.at == null;
    if (ui.at != null) {
      el("stamp").textContent = seconds(ui.at) + " / " + seconds(duration(job));
      el("cursor").value = ui.at;
    }
  }
}
function stopReplay(reset = true) {
  if (tick) clearInterval(tick);
  ui.playing = false;
  if (reset) ui.at = null;
}
function play() {
  if (ui.playing) {
    stopReplay(false);
    paint();
    return;
  }
  const max = duration(ui.job);
  if (ui.at == null || ui.at >= max) {
    ui.at = 0;
    ui.selected = 0;
  }
  ui.playing = true;
  const start = performance.now() - ui.at;
  tick = setInterval(() => {
    ui.at = performance.now() - start;
    if (ui.at >= max) {
      stopReplay();
      paint();
      return;
    }
    paint();
  }, 75);
  paint();
}
function details() {
  const j = ui.job;
  if (!j) return;
  for (const el of document.querySelectorAll("[data-tab]"))
    el.setAttribute("aria-pressed", el.dataset.tab === ui.tab);
  if (ui.tab === "results") el("detail").innerHTML = rowsTable(j, ui.filter);
  else if (ui.tab === "source") {
    const files = j.spec.runtime === "node" ? projectSources(j.spec) : null;
    el("detail").innerHTML = (
      files
        ? files.map((f) => f.content)
        : [j.spec.source, ...(j.spec.candidates || [])]
    )
      .map(
        (src, i) =>
          '<div class="codeitem"><div><strong>' +
          (files
            ? esc(files[i].title)
            : j.kind === "map"
              ? "handler.py"
              : i
                ? label("candidate") + " " + letter(i)
                : label("baseline")) +
          '</strong><button class="plain" data-copy="' +
          i +
          '">' +
          icon("Copy", 14) +
          "Copy" +
          "</button></div><pre>" +
          esc(src) +
          "</pre></div>",
      )
      .join("");
  } else {
    const names = new Map(j.tasks.map((task) => [task.id, taskName(task)]));
    const list = [...j.events]
      .reverse()
      .map((v) => {
        const message = v.data.reason
          ? label(v.data.reason)
          : v.data.totalMs != null
            ? v.data.totalMs + " ms"
            : v.data.vm
              ? "mch_" + short(v.data.vm)
              : v.data.attempt
                ? "#" + v.data.attempt
                : v.data.completed
                  ? v.data.completed + " items"
                  : "";
        return (
          "<li><time>" +
          time(v.at) +
          "." +
          v.at.slice(20, 23) +
          "</time><b>" +
          esc(names.get(v.task) || "Job") +
          "</b><span>" +
          esc(label(v.event)) +
          "</span><code>" +
          esc(
            [runtimeName(v.data.runtime ?? v.data.routing?.runtime), message]
              .filter(Boolean)
              .join(" · "),
          ) +
          "</code></li>"
        );
      })
      .join("");
    el("detail").innerHTML = '<ol class="events">' + list + "</ol>";
  }
}

function popup(title, inner, kind = "infoSheet") {
  const sheet = el("sheet");
  sheet.className = kind;
  el("modal").innerHTML =
    '<header class="dialoghead"><h2>' +
    esc(title) +
    '</h2><button type="button" class="icon-btn" data-action="close" aria-label="' +
    "Close" +
    '">' +
    icon("X", 20) +
    '</button></header><div class="dialogbody">' +
    inner +
    "</div>";
  if (!sheet.open) sheet.showModal();
}
function systemInfo() {
  const h = ui.health;
  if (!h) return;
  const w = h.worker,
    s = h.stats,
    inv = w.inventory;
  const lines = [
    ["Database", "PostgreSQL", "Jobs and results", h.postgres.online],
    ["Layers3", "Redis Streams", s.waiting + " blocks waiting", h.redis.online],
    [
      "Sparkles",
      "Local AI",
      h.planner.model + (h.planner.busy ? " · " + "Generating" : ""),
      h.planner.online,
    ],
    ...(w.nodes ?? [w]).map((n) => [
      "Cpu",
      workerName(n.id) + " · Virtax",
      !n.online
        ? "Disconnected"
        : !n.accepting
          ? "Checking inventory"
          : n.active +
            " / " +
            n.slots +
            " VM · " +
            (n.inventory?.rustReady ? "Rust + Python" : "Python") +
            (n.inventory?.nodeReady ? " + Node.js" : "") +
            (n.profile?.memoryMiB
              ? " · " + n.profile.memoryMiB + " MiB / VM"
              : ""),
      n.accepting,
    ]),
    [
      "Layers3",
      "Rust VM pool",
      "Idle " +
        (w.idle ?? 0) +
        " · Evicting " +
        (w.retiring ?? 0) +
        " · Disposing single-use " +
        (w.draining ?? 0) +
        "",
      !!inv && !w.degraded,
    ],
    [
      "HardDrive",
      "Virtax inventory",
      inv
        ? inv.machines +
          " VM · " +
          inv.writableDisks +
          " task disks · " +
          inv.frozenDisks +
          " frozen disks"
        : "—",
      !!inv && !w.degraded,
    ],
    [
      "ShieldCheck",
      "Orphan check",
      !inv
        ? "Waiting for all worker inventories"
        : w.degraded || !w.accepting
          ? "Dispatch paused · orphaned leases " +
            (inv.orphanedLeases ?? 0) +
            " · untracked resources " +
            (inv.untrackedResources ?? 0)
          : "Monitoring · extra leases reaped since boot " +
            (inv.reapedLeases ?? 0) +
            "",
      !!inv && !w.degraded && w.accepting,
    ],
    [
      "CheckCheck",
      "Cleanup",
      s.reclaimed + " verified · pending " + s.unresolved,
      !s.unresolved,
    ],
  ];
  const markup =
    lines
      .map(
        ([ic, k, v, ok], i) =>
          (i === 0 || i === 3
            ? '<h3 class="group">' +
              (i === 0 ? "01  Control plane" : "Workers and resources") +
              "</h3>"
            : "") +
          '<div class="systemline">' +
          icon(ic, 18) +
          "<div><b>" +
          esc(k) +
          "</b><small>" +
          esc(v) +
          '</small></div><i class="signal ' +
          (ok ? "" : "down") +
          '"></i></div>',
      )
      .join("") +
    '<p class="note">' +
    "A dedicated SSH key authenticates the worker. Each function runs inside a VM without an external network interface." +
    "</p>";
  if (el("sheet").open && el("sheet").className === "systemSheet")
    el("modal").querySelector(".dialogbody").innerHTML = markup;
  else popup("System status", markup, "systemSheet");
}
function select(id) {
  const view = currentView();
  if (
    view === ui.view &&
    ui.focus === id &&
    (view !== "jobs" || ui.job?.id === id)
  )
    return;
  ui.view = view;
  ui.job = null;
  navigation();
  if (ui.health && ui.view !== "jobs") showSection(true);
  else el("workspace").innerHTML = '<div class="loading"><span></span></div>';
  stopReplay();
  ui.focus = id;
  ui.selected = 0;
  ui.filter = null;
  ui.tab = "results";
  ui.revision = null;
  document.body.classList.remove("open");
  document.querySelector("main").scrollTop = 0;
  window.scrollTo(0, 0);
  refresh();
}
function showSection(force = false) {
  if (!ui.health) return;
  if (ui.view === "overview")
    renderOverview(
      el("workspace"),
      ui.jobs,
      ui.health,
      ui.chart,
      force,
      ui.launching || ui.awaitingJobs.length > 0,
    );
  else if (ui.view === "nodes") infrastructure(el("workspace"), ui.health);
  else if (force) {
    history();
    if (ui.job) shell(ui.job);
    else empty();
  }
}
const composer = {
  api,
  submit: async (spec, key, form) => {
    const next = await api("/jobs", spec, key);
    if (!form.isConnected || !el("sheet").open) return;
    el("sheet").close();
    searchHistory("");
    location.hash = next.id;
    select(next.id);
  },
};
async function action(name, button) {
  const j = ui.job;
  switch (name) {
    case "older":
      return loadHistory();
    case "budget":
      return editLimits(
        ui.health?.worker.nodes?.find((n) => n.id === button.dataset.worker),
        {
          api,
          popup,
          done: () => {
            toast("Worker execution settings saved.");
            refresh();
          },
        },
      );
    case "mix":
    case "demo": {
      if (ui.launching || button.disabled) return;
      ui.launching = true;
      showSection();
      try {
        const group = name === "mix";
        const specs = group
          ? mixedExamples(english)
          : [
              {
                ...examples(english).map,
                blockSize: 4,
                reuse: true,
                parallel: "auto",
                name: "Order totals · 128 inputs",
              },
            ];
        const keys = specs.map(() => crypto.randomUUID());
        sessionStorage.removeItem(group ? "aw.quick" : "aw.mix");
        sessionStorage.setItem(
          group ? "aw.mix" : "aw.quick",
          keys.map((key) => "?" + key).join(","),
        );
        const responses = await Promise.allSettled(
          specs.map((spec, i) => api("/jobs", spec, keys[i])),
        );
        const ids = responses
          .filter((r) => r.status === "fulfilled")
          .map((r) => r.value.id);
        if (!ids.length) throw responses[0].reason;
        ui.awaitingJobs = ids;
        // Preserve links to successful jobs even if another request failed.
        if (ids.length !== specs.length)
          toast("Some requests could not be confirmed. Check job history.");
      } finally {
        // Keep both buttons locked until a fresh server snapshot arrives.
        ui.launching = false;
        ui.revision = null;
        refresh();
      }
      return;
    }
    case "hideDemo":
      sessionStorage.removeItem("aw.quick");
      sessionStorage.removeItem("aw.mix");
      showSection();
      return;
    case "new":
      return compose(composer);
    case "project":
      return nodeDialog({ ...composer, popup });
    case "edit":
      if (j.spec.runtime === "node")
        return nodeDialog({ ...composer, popup }, j);
      return compose(composer, j.spec);
    case "continueMemory":
      return compose(composer, { ...j.spec, candidates: [""] }, "verify", j);
    case "toggleMemory": {
      button.disabled = true;
      try {
        const changed = await api("/jobs/" + j.id + "/memory", {
          enabled: !j.memory.enabled,
        });
        toast(
          changed.enabled
            ? "Included in future recall."
            : "Excluded from future recall. Job history is preserved.",
        );
        ui.revision = null;
        await refresh();
      } finally {
        button.disabled = false;
      }
      return;
    }
    case "close":
      el("sheet").close();
      return;
    case "system":
      return systemInfo();
    case "theme": {
      const theme =
        document.documentElement.dataset.theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = theme;
      localStorage.setItem("aw.theme", theme);
      navigation();
      return;
    }
    case "sidebar":
      document.body.classList.toggle("open");
      return;
    case "play":
      return play();
    case "exitReplay":
      stopReplay();
      paint();
      return;
    case "clear":
      ui.filter = null;
      details();
      return;
    case "isolate":
    case "retry": {
      if (name === "isolate" && !j.canIsolate) return;
      button.disabled = true;
      try {
        const job = await api("/jobs/" + j.id + "/" + name, {});
        searchHistory("");
        location.hash = job.id;
        select(job.id);
      } finally {
        button.disabled = false;
      }
      return;
    }
    case "cancel": {
      button.disabled = true;
      try {
        await api("/jobs/" + j.id + "/cancel", {});
        refresh();
      } finally {
        button.disabled = false;
      }
    }
  }
}
document.addEventListener("click", async (e) => {
  if (e.target.closest(".skip")) {
    e.preventDefault();
    el("main").focus();
    return;
  }
  const target = e.target.closest("button");
  const link = e.target.closest(".job");
  if (link) document.body.classList.remove("open");
  if (e.target === el("sheet") && el("sheet").className !== "composer")
    el("sheet").close();
  if (!target) return;
  const { action: name, tab, vm, detail, copy } = target.dataset;
  try {
    if (target.dataset.chart) {
      ui.chart = target.dataset.chart;
      showSection();
      return;
    }
    if (name) await action(name, target);
    if (tab) {
      ui.tab = tab;
      details();
    }
    if (vm !== undefined) {
      ui.selected = Number(vm);
      ui.filter = ui.selected === ui.filter ? null : ui.selected;
      ui.tab = "results";
      paint();
      details();
    }
    if (detail !== undefined) rowInfo(ui.job, detail, popup);
    if (copy !== undefined) {
      await navigator.clipboard.writeText(
        ui.job.spec.runtime === "node"
          ? projectSources(ui.job.spec)[Number(copy)].content
          : [ui.job.spec.source, ...(ui.job.spec.candidates || [])][
              Number(copy)
            ],
      );
      toast("Code copied.");
    }
  } catch (err) {
    toast(niceError(err));
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "search") searchHistory(e.target.value);
  if (e.target.id === "cursor") {
    stopReplay(false);
    ui.at = Number(e.target.value);
    paint();
  }
});
document.addEventListener("keydown", (e) => {
  if (el("sheet").open) return;
  if (e.key === "Escape") {
    document.body.classList.remove("open");
    if (ui.at != null) {
      stopReplay();
      paint();
    }
  }
  if (
    ui.view === "jobs" &&
    e.key === "/" &&
    !["INPUT", "TEXTAREA"].includes(e.target.tagName)
  ) {
    e.preventDefault();
    if (matchMedia("(max-width: 900px)").matches)
      document.body.classList.add("open");
    el("search").focus();
  }
});
for (const name of ["pointerover", "focusin", "pointerout", "focusout"]) {
  document.addEventListener(name, (e) => {
    const target = e.target.closest("[data-point]");
    if (!target) return;
    const leave = name.endsWith("out");
    previewPoint(ui.jobs, ui.chart, leave ? -1 : Number(target.dataset.point));
  });
}
window.addEventListener("hashchange", () => select(urlJob()));
let next;
async function refresh() {
  if (ui.loading) {
    ui.queue = true;
    return;
  }
  clearTimeout(next);
  ui.loading = true;
  const id = ui.focus,
    view = ui.view;
  try {
    const q = new URLSearchParams();
    if (id) q.set("job", id);
    if (view !== "jobs") q.set("compact", "1");
    if (ui.revision) q.set("revision", ui.revision);
    const result = await api("/overview?" + q);
    if (id !== ui.focus || view !== ui.view) return;
    ui.health = result.health;
    clockOffset = Date.parse(result.health.now) - Date.now();
    health();
    if (result.jobs) {
      ui.jobs = result.jobs;
      if (
        ui.awaitingJobs.length &&
        ui.awaitingJobs.every((id) => ui.jobs.some((j) => j.id === id))
      )
        ui.awaitingJobs = [];
      ui.revision = result.revision;
      const prev = ui.job;
      ui.job = result.job ?? null;
      if (view !== "jobs") {
        showSection();
        return;
      }
      history();
      // Keep the currently focused editor, table scroll and replay stable when
      // other users' jobs update.
      if (!ui.job) empty();
      else if (
        prev?.id !== ui.job.id ||
        !prev?.ended ||
        prev.events.length !== ui.job.events.length ||
        prev.attempts?.filter((a) => a.reclaimed).length !==
          ui.job.attempts?.filter((a) => a.reclaimed).length
      )
        shell(ui.job);
    } else if (view !== "jobs") showSection();
    else if (ui.job && !ui.job.ended) paint();
  } catch (e) {
    if (id !== ui.focus || view !== ui.view) return;
    if (e.status === 404 && id) {
      ui.focus = null;
      ui.revision = null;
      window.history.replaceState(null, "", "#jobs");
      ui.queue = true;
      return;
    }
    const offline = "Offline";
    el("system").innerHTML = '<i class="signal down"></i>' + offline;
    el("system").setAttribute("aria-label", offline);
    if (el("exampleRun")) el("exampleRun").disabled = true;
    if (el("mixRun")) el("mixRun").disabled = true;
    el("notice").textContent = "Reconnecting. The last known state is shown.";
  } finally {
    ui.loading = false;
    const active =
      ui.jobs.some((j) => !j.ended) || ui.health?.stats?.active > 0;
    next = setTimeout(
      refresh,
      ui.queue ? 0 : document.hidden ? 3500 : active ? 145 : 1800,
    );
    ui.queue = false;
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
header();
refresh();
