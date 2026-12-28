import { t, esc, icon, niceError, taskName, workerName } from "./strings.mjs";

export const runtimeName = (id) =>
  id === "rust"
    ? "Rust"
    : id === "python"
      ? "Python"
      : id === "node"
        ? "Node.js"
        : "";
export function jobRuntime(job) {
  const engines = job.runtimes ?? [
    ...new Set(
      (job.tasks ?? []).map((task) => task.metrics?.runtime).filter(Boolean),
    ),
  ];
  return engines.length
    ? engines.map(runtimeName).filter(Boolean).sort().join(" + ")
    : runtimeName(job.routing?.runtime);
}

export function explanation(route) {
  const operation = {
    integer: "integer arithmetic",
    sum: "sum",
    len: "list length",
    min: "minimum",
    max: "maximum",
    squares: "sum of squares",
    range_sum: "range sum",
    range_squares: "range sum of squares",
    checkout: "order totals with shipping",
    price_sweep: "pricing simulation",
  }[route.kernel];
  return route.reason === "supported" && operation
    ? operation + " · all inputs supported"
    : reasonText(route.reason);
}

function reasonText(reason) {
  return (
    {
      supported: "A built-in Rust function covers every input.",
      node_project: "Each version runs in isolated batches.",
      verification: "All versions run in equivalent Python environments.",
      pinned: "Runs the original Python code.",
      rust_unavailable: "The Rust worker is unavailable. Using Python.",
      input_domain:
        "Some inputs are outside the Rust function’s supported types or range.",
      python_source: "This function needs the original Python code.",
      analysis_unavailable: "Analysis was unavailable. Using Python.",
      rust_retry: "Interrupted blocks retry on fresh Python VMs.",
      legacy: "Recorded before automatic selection was available.",
    }[reason] ?? ""
  );
}

export function jobRoute(job) {
  if (!job.routing) return "";
  const fallback =
    job.routing.runtime === "rust" &&
    job.tasks.find((task) => task.metrics?.runtime === "python");
  const reason = fallback
    ? reasonText(fallback.metrics.routeReason)
    : explanation(job.routing);
  const counts = new Map();
  for (const task of job.tasks) {
    const id = task.metrics?.worker;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const breakdown = [...counts]
    .sort()
    .map(
      ([id, n]) =>
        workerName(id) + " · " + n + (n === 1 ? " block" : " blocks"),
    )
    .join("　");
  const pooled = job.tasks.filter((t) => t.metrics?.poolId);
  const uses = pooled.filter((t) => t.metrics.poolHit).length;
  const open = new Set(
    pooled.filter((t) => !t.metrics.reclaimed).map((t) => t.metrics.poolId),
  ).size;
  const poolText = pooled.length
    ? `${uses} VM reuses · ${open} awaiting disposal`
    : "";
  return (
    '<div class="jobRoute">' +
    icon("Waypoints", 16) +
    "<strong>" +
    esc(jobRuntime(job)) +
    "</strong><span>" +
    esc(reason) +
    (breakdown ? '</span><span class="byWorker">' + esc(breakdown) : "") +
    (poolText ? '</span><span class="jobPool">' + esc(poolText) : "") +
    "</span></div>"
  );
}

export function recoveryNote(job) {
  // Ordered reviews show both infrastructure recovery and the actual
  // test outcome in their receipt. A recovered test can legitimately fail.
  if (job.agent) return "";
  const retried = new Set(
    job.events.filter((e) => e.event === "retry").map((e) => e.task),
  );
  if (!retried.size) return "";
  const blocks = job.tasks.filter((v) => retried.has(v.id));
  if (!blocks.length) return "";
  const attempts = blocks.reduce(
    (sum, v) => sum + Math.max(0, v.attempts - 1),
    0,
  );
  const restored = blocks.every((v) => v.state === "succeeded");
  const routes = new Map();
  const previous = new Map();
  for (const a of job.attempts ?? []) {
    if (!a.worker) continue;
    const last = previous.get(a.task);
    previous.set(a.task, a.worker);
    if (!last || last === a.worker) continue;
    const key = workerName(last) + " → " + workerName(a.worker);
    routes.set(key, (routes.get(key) ?? 0) + 1);
  }
  const changed = [...routes].map(([key, count]) => key + " × " + count);
  const subject =
    blocks.length > 1
      ? `${blocks.length} blocks`
      : job.kind === "map"
        ? `Block ${blocks[0].ordinal + 1}`
        : taskName(blocks[0]);
  const title = restored ? "Recovered" : "Automatic retry";
  const detail = attempts
    ? `${attempts} ${attempts === 1 ? "retry" : "retries"} on fresh VMs`
    : job.ended
      ? "Cancelled before retry"
      : "Waiting for a fresh VM";
  return (
    '<div class="jobRoute recoveryNote">' +
    icon("RotateCw", 16) +
    "<strong>" +
    esc(title) +
    "</strong><span>" +
    esc([subject, detail, ...changed].join(" · ")) +
    "</span></div>"
  );
}

export function routeField(spec) {
  const verify = spec.kind === "verify";
  return (
    '<div class="routeField">' +
    (verify
      ? ""
      : "<label><span>" +
        "Worker selection" +
        '</span><select id="runtimeMode"><option value="auto">' +
        "Automatic" +
        '</option><option value="python" ' +
        (spec.runtime === "python" ? "selected" : "") +
        ">" +
        "Python only" +
        "</option></select></label>") +
    '<div class="routePlan">' +
    icon("Waypoints", 17) +
    '<output id="routePreview" aria-live="polite" aria-atomic="true"></output></div></div>'
  );
}

// Debounce editing. A previous response cannot overwrite a newer source,
// input change or modal. Preview only analyzes structure and never queues work.
export function routePreview(form, api, readRows, verify) {
  const out = form.querySelector("#routePreview");
  const mode = form.querySelector("#runtimeMode");
  let timer,
    request = 0;
  function show(route) {
    out.innerHTML =
      "<strong>" +
      runtimeName(route.runtime) +
      "</strong><span>" +
      esc(explanation(route)) +
      "</span>";
    out.dataset.runtime = route.runtime;
  }
  function update() {
    clearTimeout(timer);
    const current = ++request;
    if (verify) return show({ runtime: "python", reason: "verification" });
    if (mode.value === "python")
      return show({ runtime: "python", reason: "pinned" });
    out.removeAttribute("data-runtime");
    const source = form.querySelector("#source").value;
    if (!source.trim()) {
      out.textContent = "Enter a function to preview the worker.";
      return;
    }
    let items;
    try {
      items = readRows();
    } catch (e) {
      out.textContent = niceError(e);
      return;
    }
    out.textContent = "Checking the function and inputs…";
    timer = setTimeout(async () => {
      const active = () =>
        request === current && form.isConnected && form.closest("dialog")?.open;
      if (!active()) return;
      try {
        const route = await api("/route", { kind: "map", source, items });
        if (active()) show(route);
      } catch (e) {
        if (active())
          out.textContent =
            e.status === 400 || e.status === 413
              ? niceError(e)
              : "Preview unavailable. The controller will check again at submission.";
      }
    }, 300);
  }
  form.addEventListener("input", (event) => {
    if (["source", "items", "runtimeMode"].includes(event.target.id)) update();
  });
  update();
  return update;
}
