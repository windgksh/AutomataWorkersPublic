import { esc, icon, t, workerName, number } from "./strings.mjs";
const mib = (n) => number(n) + " MiB";
function cpuStatus(n) {
  const a = n.scaling;
  if (!n.online || !a) return "";
  const s = a.sample;
  const reason = {
    cpu: "CPU contention",
    memory: "Memory pressure",
    steal: "CPU steal",
    fixed: "Fixed ceiling",
    baseline: "CPU baseline",
    idle: n.active + n.draining ? "CPU baseline" : "Idle reset",
    demand: "Spare CPU and queued work",
    history: "Started from history",
    sampling: "Waiting for metrics · limited to 1",
  }[a.reason];
  const used = n.active + n.draining;
  const occupancy =
    number(n.active) +
    " running" +
    (n.draining ? " · " + number(n.draining) + " draining" : "");
  const label = a.memoryHold
    ? "Waiting for memory"
    : a.excess
      ? number(a.excess) + " above target · finishing"
      : reason;
  const value = (v) =>
    v == null ? "—" : number(Math.round(v * 10) / 10) + "%";
  const blocks = Array.from(
    { length: a.ceiling },
    (_, i) =>
      '<i class="' +
      (i < used
        ? i >= a.target
          ? "above"
          : "filled"
        : i < a.target
          ? "open"
          : "closed") +
      '"></i>',
  ).join("");
  return `<div class="cpuStatus">
  <div class="cpuStats">
    <div><span>${"Target slots"}</span><strong>${number(a.target)}<small> / ${number(a.ceiling)}</small></strong></div>
    <div><span>${"CPU busy"}</span><strong>${value(s?.busy)}</strong></div>
    <div><span>${"CPU wait"}</span><strong>${value(s?.wait)}</strong></div>
  </div>
  <div class="cpuSlots" aria-hidden="true">${blocks}</div>
  <div class="cpuDetail"><span>${occupancy}</span><span>${s ? "Wait " + Math.round(s.waitUs / 1000) + " / " + Math.round(s.spanUs / 1000) + " ms" : "—"}</span></div>
  <div class="cpuDetail"><b class="${a.adaptive ? "adaptive" : ""}">${a.learned ? "Adaptive · history" : a.adaptive ? "Adaptive" : "Fixed"}</b><span>${esc(label)}</span></div>
  ${a.learned ? recentStart(a.lastStart) : ""}
  </div>`;
}
function recentStart(s) {
  const label = s
    ? number(s.before) +
      (s.before === s.target ? "" : " → " + number(s.target)) +
      " slots"
    : "Awaiting a job";
  const prior = s?.timing
    ? "From timings"
    : s?.runs
      ? number(s.runs) + (s.runs === 1 ? " prior run" : " prior runs")
      : "Default";
  return (
    '<div class="cpuDetail startInfo"><span>' +
    "Last starting limit" +
    "</span><span>" +
    (s ? prior + " · " : "") +
    "<strong>" +
    label +
    "</strong></span></div>"
  );
}
const summary = (n) => {
  const l = n.limits;
  if (!l) return "";
  const name = workerName(n.id);
  const caption = !n.online
    ? "Waiting for worker"
    : l.pending
      ? "Applying" +
        " · " +
        mib(l.target.budgetMiB) +
        " / " +
        mib(l.target.vmMiB)
      : n.inventory?.pressure || n.scaling?.memoryHold
        ? "Low resources · dispatch on hold"
        : n.scaling
          ? "Host headroom " +
            (n.scaling.sample ? mib(n.scaling.sample.freeMiB) : "—")
          : "Up to " + number(n.slots) + " active";
  const value = n.online ? l.reserved : 0;
  return `<section class="limitsCard" data-budget="${esc(n.id)}">
 <header><h2>${icon("Cpu", 20)}${name}</h2>
 <button data-action="budget" class="ghost" data-worker="${esc(n.id)}" aria-label="${name} ${"settings"}" ${!n.online || l.pending ? "disabled" : ""}>${icon("SlidersHorizontal", 14)}${"Settings"}</button></header>
 ${cpuStatus(n)}
 <div class="memNumbers"><span>${"Reserved VMs"} <b>${n.online ? number(value) : "—"}</b> / ${number(l.maxVMs)}</span>
 <span>${n.online ? number(l.reservedMiB) : "—"} / ${mib(l.budgetMiB)}</span></div>
 <progress aria-label="${name} ${"reserved memory"}" value="${value}" max="${l.maxVMs}"></progress>
 <footer><span>${mib(l.vmMiB)} / VM</span><span>${caption}</span></footer>
 </section>`;
};
export function limitsPanel(workers) {
  const rows = workers.map(summary).join("");
  if (!rows) return "";
  return `<div class="nodeGrid limitCards">${rows}</div>
 <p class="memNote">${"CPU wait is the fraction of the interval with at least one task waiting for CPU. Host headroom excludes the OS reserve. Reservations include idle guests. Their count can differ from occupied slots during setup and cleanup."}</p>`;
}
// Show one full-load example. These are not partitions of the real budget.
function preview(node, n, budget, size) {
  const active = Math.min(n, node.limits.cpuSlots);
  const idle = Math.min(n - active, node.pool?.limit ?? 0);
  const free = n - active - idle;
  const parts = [
    ["Active", active],
    ["Idle", idle],
    ["Spare", free],
  ];
  return `<strong>${"Up to "}${number(n)}${" VMs"}</strong>
    <span>${number(budget)} ÷ ${mib(size)}${budget % size ? ` · ${mib(budget % size)} ${"left"}` : ""}</span>
    <small>${"Example at full concurrency"}</small>
    <svg class="limitTrack" aria-hidden="true" viewBox="0 0 ${n} 1" preserveAspectRatio="none">
      <rect x="0" width="${active}" height="1"/>
      <rect x="${active}" width="${idle}" height="1"/>
      <rect x="${active + idle}" width="${free}" height="1"/>
    </svg>
    <span class="limitLegend">${parts.map(([label, value]) => `<b>${label} ${number(value)}</b>`).join("")}</span>
    <small>${
      free
        ? "Guests being removed still use this spare capacity."
        : "When all places are occupied, a new VM may have to wait for cleanup."
    }</small>`;
}
export function editLimits(node, { popup, api, done }) {
  if (!node?.online || !node.limits || node.limits.pending) return;
  const l = node.limits,
    h = node.inventory?.host;
  popup(
    workerName(node.id) + " · " + "Execution settings",
    `<form id="limitForm">
 <label for="slotPolicy">${"Concurrency policy"}</label>
 <select id="slotPolicy">
 <option value="learned" ${l.target.learned ? "selected" : ""}>${"Adaptive · use prior runs"}</option>
 <option value="adaptive" ${l.target.adaptive && !l.target.learned ? "selected" : ""}>${"Adaptive · CPU and memory"}</option>
 <option value="fixed" ${!l.target.adaptive ? "selected" : ""}>${"Fixed · use the configured limit"}</option>
 </select>
 <p id="policyNote"></p>
 <div class="memFields">
 <label for="budgetMiB">${"VM budget (MiB)"}
 <input type="number" id="budgetMiB" inputmode="numeric" required min="${l.vmMiB}" max="${l.ceilingMiB}" step="1" value="${l.budgetMiB}"></label>
 <label for="vmMiB">${"Memory per VM"}
 <select id="vmMiB">${l.sizes.map((m) => `<option value="${m}" ${m === l.vmMiB ? "selected" : ""}>${mib(m)}</option>`).join("")}</select></label>
 </div>
 <p>${h ? "Host memory " + mib(h.hostMiB) + " · " : ""}${"Budget ceiling "}${mib(l.ceilingMiB)}</p>
 <output id="budgetPreview" for="budgetMiB vmMiB" aria-live="polite"></output>
 <p id="resizeHint"></p>
 <p id="limitError" role="alert"></p>
 <footer><button type="button" class="ghost" data-action="close">${"Cancel"}</button>
 <button class="primary" id="saveLimits" type="submit">${"Apply changes"}</button></footer>
 </form>`,
    "limitsSheet",
  );
  const $ = (id) => document.getElementById(id);
  const form = $("limitForm"),
    budget = $("budgetMiB"),
    vm = $("vmMiB"),
    mode = $("slotPolicy"),
    save = $("saveLimits");
  const lock = (locked) => {
    budget.disabled = vm.disabled = mode.disabled = save.disabled = locked;
  };
  const update = () => {
    if (budget.disabled) return;
    const vmMiB = Number(vm.value),
      budgetMiB = budget.valueAsNumber;
    budget.min = vm.value;
    const valid = budget.validity.valid;
    const n = Math.floor(budgetMiB / vmMiB);
    const auto = mode.value !== "fixed",
      learned = mode.value === "learned";
    const sameShape = budgetMiB === l.budgetMiB && vmMiB === l.vmMiB;
    save.disabled =
      !valid ||
      (sameShape &&
        auto === !!l.target.adaptive &&
        learned === !!l.target.learned);
    $("policyNote").textContent = learned
      ? "Use CPU and wait times from similar runs in the past 14 days to set initial concurrency. Adjust to live load as the job runs."
      : auto
        ? "Admit fewer VMs during CPU contention. Add one slot at a time when CPU is available and work is waiting."
        : "Use the memory and slot limits regardless of CPU load.";
    $("budgetPreview").innerHTML = valid
      ? preview(node, n, budgetMiB, vmMiB)
      : "Enter a whole number from " +
        number(vmMiB) +
        "–" +
        mib(l.ceilingMiB) +
        ".";
    $("resizeHint").textContent = sameShape
      ? "Running tasks continue without interruption."
      : vmMiB !== l.vmMiB
        ? "This worker finishes current jobs and rebuilds its runtime snapshots. Node.js requires at least 192 MiB per VM."
        : "Running tasks finish first. To fit the new budget, the worker removes dormant guests and excess copies of recently used programs.";
    $("limitError").textContent = "";
  };
  form.addEventListener("input", update);
  update();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    lock(true);
    form.setAttribute("aria-busy", "true");
    form.querySelector("#limitError").textContent = "";
    const payload = {
      vmMiB: Number(vm.value),
      budgetMiB: budget.valueAsNumber,
      revision: l.target.revision,
      adaptive: mode.value !== "fixed",
      learned: mode.value === "learned",
    };
    try {
      await api("/workers/" + node.id + "/limits", payload);
      if (form.isConnected) $("sheet").close();
      done();
    } catch (err) {
      lock(err.status === 409);
      form.querySelector("#limitError").textContent =
        err.status === 409
          ? "Worker state changed. Reopen these settings to refresh."
          : "Could not save. Check the connection.";
    } finally {
      form.removeAttribute("aria-busy");
    }
  };
  budget.focus();
  budget.select();
}
