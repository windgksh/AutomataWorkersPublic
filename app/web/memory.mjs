import { t, esc, icon, letter, date, time, niceError } from "./strings.mjs";

const list = (ids) => ids.map((n) => "#" + n).join(", ");
const outcome = (m) =>
  m.outcome === "verified"
    ? "Patch " + letter(m.winner) + " verified twice"
    : m.outcome === "replay_mismatch"
      ? "Retest failed"
      : "No passing patch";
function failures(m) {
  const evidence = [];
  if (m.failed.length) evidence.push("Original " + list(m.failed));
  for (const a of m.attempts) {
    if (a.failed.length)
      evidence.push("Patch " + letter(a.patch) + " " + list(a.failed));
    if (a.replayFailed?.length)
      evidence.push("Retest " + letter(a.patch) + " " + list(a.replayFailed));
  }
  return evidence.length ? "Failed tests  " + evidence.join(" · ") : "";
}
function scopeLine(m) {
  return [m.project, m.version, m.target].map(esc).join(" <i>/</i> ");
}
function testPreview(indices, cases, caption) {
  if (!indices?.length) return "";
  const short = (x) => {
    const value = JSON.stringify(x);
    return esc(value.length > 110 ? value.slice(0, 108) + "…" : value);
  };
  return `<details class="memoryTests"><summary>${caption}${icon("ChevronDown", 14)}</summary>${indices
    .map((n) => {
      const c = cases[n - 1];
      return `<div><b>#${n}</b><code>${short(c.input)}</code>${icon("ArrowRight", 13)}<code>${short(c.expected)}</code></div>`;
    })
    .join("")}</details>`;
}
function jobLink(m, newWindow = false) {
  return `<a href="#${esc(m.id)}" ${newWindow ? 'target="_blank" rel="noopener"' : ""}
    title="${esc(date(m.at) + " " + time(m.at))}">${esc(m.id.slice(0, 8))}${icon("ArrowUpRight", 13)}</a>`;
}
function why(m) {
  const evidence = m.exact
    ? "Same source and tests"
    : (m.sameSource ? "Same source" : "Source changed") +
      (" · " + m.overlap + " shared tests");
  return (m.parent ? "Parent · " : "") + evidence;
}
export function memoryBand(job) {
  const m = job.memory;
  if (!m) return "";
  const available = m.saved && m.fresh && m.enabled;
  const state = !m.saved
    ? job.ended && job.attempts?.some((a) => !a.reclaimed)
      ? "Awaiting VM cleanup"
      : job.ended
        ? "No evidence saved"
        : "Verifying"
    : !m.fresh
      ? "Expired"
      : !m.enabled
        ? "Excluded from recall"
        : "Job memory";
  const links = m.context?.matches ?? [];
  return `<section class="memoryBand" aria-label="${"Job memory"}">
    <div class="memoryLine">
      <div class="memoryLabel">${icon("GitBranch", 16)}${state}<span>${scopeLine(job.spec.memory)}</span></div>
      <div class="memoryActions">
        ${m.saved && m.fresh ? `<button class="plain" data-action="toggleMemory" title="${"Keeps job history and changes future recall only."}">${m.enabled ? "Exclude" : "Restore"}</button>` : ""}
        ${available ? `<button class="ghost" data-action="continueMemory">${"Continue with memory"}${icon("ArrowRight", 14)}</button>` : ""}
      </div>
    </div>
    ${links.length ? `<div class="memoryLinks">${links.map((link) => `<div>${jobLink(link)} <span>${esc(why(link))}</span> <span>${esc(failures(link))}</span></div>`).join("")}</div>` : ""}
    ${m.saved ? `<div class="memoryOutcome"><b class="${m.winner ? "verified" : ""}">${icon(m.winner ? "CheckCheck" : "CircleAlert", 15)}${esc(outcome(m))}${m.winner ? " · " + job.spec.cases.length + "/" + job.spec.cases.length : ""}</b><span>${esc(failures(m))}</span></div>` : ""}
    ${testPreview(m.context?.focus, job.spec.cases, "Tests selected by prior failures")}
  </section>`;
}

export function memoryFields(spec, example) {
  const enabled = !!spec.memory;
  const values =
    spec.memory ??
    (example
      ? { project: "checkout", version: "v1", target: "pricing.py:run" }
      : {});
  return `<section class="memoryPanel">
    <label class="memoryToggle"><input type="checkbox" id="useMemory" ${enabled ? "checked" : ""} aria-controls="memoryOptions">${"Use job memory"}<small>${"Verification only"}</small></label>
    <fieldset id="memoryOptions" ${enabled ? "" : "disabled hidden"}>
      <p>${"Find evidence in this scope from the last 30 days and save this run’s verification result."}</p>
      <div class="memoryScope">
      ${[
        ["project", "Project", "checkout"],
        ["version", "Version", "v1"],
        ["target", "Target", "pricing.py:run"],
      ]
        .map(
          ([k, name, sample]) =>
            `<label class="field">${name}<input id="scope-${k}" required maxlength="96" autocomplete="off" spellcheck="false" placeholder="${sample}" value="${esc(values[k])}"></label>`,
        )
        .join("")}
      </div>
      <div class="memoryTools"><button type="button" id="recall" class="ghost">${icon("Search", 14)}${"Recall"}</button><span id="recallCount" role="status"></span></div>
      <div id="memoryPreview"></div>
      <label class="memoryPreference"><input id="preferFailures" type="checkbox">${"Prioritize failed tests for the AI draft"}</label>
      <p>${"By default the AI receives up to two current tests in order."}</p>
    </fieldset></section>`;
}

function matchHTML(m) {
  return `<article class="memoryMatch">
    <div>${jobLink(m, true)}<span>${esc(why(m))}</span><small>${esc(date(m.at))}</small></div>
    <b class="${m.winner ? "verified" : ""}">${esc(outcome(m))}</b>
    <p>${esc(failures(m))}</p>
    ${m.reusable ? `<button class="plain" type="button" data-use-patch="${esc(m.id)}">${icon("FileCode2", 15)}${"Load verified patch"}</button>` : ""}
    ${!m.reusable && m.winner && m.exact ? `<p>${"Conflicting evidence. Patch reuse is disabled."}</p>` : ""}
  </article>`;
}

export function memoryController({ form, api, rows, addPatch, parent = null }) {
  const find = (id) => form.querySelector("#" + id);
  const toggle = find("useMemory"),
    options = find("memoryOptions"),
    button = find("recall");
  const status = find("recallCount"),
    preview = find("memoryPreview");
  let context = null,
    serial = 0;
  const fields = ["project", "version", "target"];
  const scope = () => {
    const memory = Object.fromEntries(
      fields.map((k) => [k, find("scope-" + k).value.trim()]),
    );
    if (parent && fields.every((k) => memory[k] === parent.spec.memory[k]))
      memory.parent = parent.id;
    return memory;
  };
  function query() {
    const memory = scope();
    if (fields.some((k) => !memory[k]))
      throw Error("Enter project, version and target.");
    return { memory, source: find("source").value, cases: rows() };
  }
  function show(data) {
    context = data;
    const count = data.matches.length;
    const emphasis =
      data.used && count
        ? "Tests sent to AI " + list(data.used)
        : data.focus.length
          ? "Priority tests " + list(data.focus)
          : "";
    status.textContent = count
      ? "Matches " + count + " · " + emphasis
      : "No matching evidence for these tests.";
    preview.innerHTML =
      (count
        ? testPreview(
            data.used ?? data.focus,
            rows(),
            "Inspect current inputs and targets",
          )
        : "") + data.matches.map(matchHTML).join("");
  }
  function reset() {
    ++serial;
    context = null;
    options.disabled = options.hidden = !toggle.checked;
    preview.replaceChildren();
    status.textContent = "";
    button.disabled = false;
  }
  form.addEventListener("input", (e) => {
    if (
      e.target === toggle ||
      e.target.id.startsWith("scope-") ||
      ["source", "items"].includes(e.target.id)
    )
      reset();
  });
  const live = (token) =>
    form.isConnected && form.closest("dialog").open && serial === token;
  async function recall() {
    reset();
    const token = serial;
    button.disabled = true;
    status.textContent = "Looking up verification history…";
    try {
      const response = await api("/memory/recall", query());
      if (live(token)) show(response);
    } catch (error) {
      if (live(token)) status.textContent = niceError(error);
    } finally {
      if (live(token)) button.disabled = false;
    }
  }
  button.addEventListener("click", recall);
  preview.addEventListener("click", async (e) => {
    const load = e.target.closest("[data-use-patch]");
    if (!load) return;
    const token = serial;
    load.disabled = true;
    try {
      const draft = await api("/memory/patch", {
        id: load.dataset.usePatch,
        ...query(),
      });
      if (!live(token)) return;
      addPatch(draft.source);
      status.textContent = "Review the code and verify it on fresh VMs.";
    } catch (error) {
      if (live(token)) find("formError").textContent = niceError(error);
    } finally {
      load.disabled = false;
    }
  });
  return {
    show,
    recall,
    forPlan() {
      if (!toggle.checked) return null;
      const { memory, cases, source } = query();
      return {
        memory,
        cases,
        previous: source,
        preferFailures: find("preferFailures").checked,
      };
    },
    forJob() {
      if (!toggle.checked) return {};
      const memory = scope();
      const refs = context?.matches.map((m) => m.id) ?? [];
      if (!refs.includes(memory.parent)) delete memory.parent;
      if (refs.length) memory.refs = refs;
      return { memory };
    },
  };
}
