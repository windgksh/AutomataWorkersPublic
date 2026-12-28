import { t, english, icon, esc } from "./strings.mjs";
import { labels, panel, caseList } from "./review-panel.mjs";

const el = (id) => document.getElementById(id);
const line = (message) => {
  el("announce").textContent = message;
};
const problem = (message) => {
  el("problem").textContent = message;
};
export function mountReview(service) {
  const { practice } = service;
  let owner,
    jobs = [],
    current,
    link,
    revision = 0,
    saving = false;
  document.documentElement.lang = "en";
  document.title = "Patch review" + " · Automata Workers";
  el("skip").textContent = "Skip to review";
  el("mode").textContent = practice ? "Recorded run · Practice" : "Team review";
  el("inbox").setAttribute("aria-label", "Choose a job");
  el("reload").innerHTML = icon("RefreshCw") + "Refresh";
  el("cancel").textContent = "Cancel";
  el("save").textContent = "Save decision";
  const clearLink = () => {
    if (link) URL.revokeObjectURL(link);
    link = null;
  };
  function nav(id) {
    const { identity, list } = caseList(owner, jobs, id);
    el("identity").innerHTML = identity;
    el("inbox").innerHTML = list;
    el("inbox")
      .querySelectorAll("button")
      .forEach((button, i) => {
        button.onclick = () => {
          if (!saving) load(jobs[i].id, true);
        };
      });
  }
  function fail(error) {
    if (error?.status === 403 || error?.status === 404) {
      current = null;
      jobs = [];
      clearLink();
      el("identity").replaceChildren();
      el("inbox").replaceChildren();
      el("record").replaceChildren();
      problem(
        "Access is unavailable. Check your workspace membership and refresh.",
      );
    } else if (error?.status === 409)
      problem(
        "This result or decision has changed. Refresh to see the saved record.",
      );
    else
      problem(
        "No confirmed response. Refresh to check the saved state before trying again.",
      );
  }
  function draw(focus) {
    clearLink();
    el("record").innerHTML = panel(current, practice);
    if (el("download")) {
      link = URL.createObjectURL(
        new Blob([current.patch], { type: "text/x-diff" }),
      );
      el("download").href = link;
    }
    if (el("begin")) el("begin").onclick = () => write();
    if (el("choose")) el("choose").onsubmit = check;
    if (focus) el(focus).focus();
  }
  async function load(id, focus = false, refresh = false) {
    if (saving) return;
    const turn = ++revision;
    problem("");
    line("Loading jobs…");
    el("record").setAttribute("aria-busy", "true");
    clearLink();
    current = null;
    el("record").innerHTML = `<p class="empty">${"Loading jobs…"}</p>`;
    try {
      if (refresh) {
        const state = await service.list();
        if (turn !== revision) return;
        owner = state.who;
        jobs = state.jobs;
      }
      if (!jobs.some((j) => j.id === id)) id = jobs[0]?.id;
      nav(id);
      if (!id) {
        el("record").innerHTML =
          `<div class="empty"><h1>${"No jobs to review"}</h1><p>${owner.role === "builder" ? "Submit a Node.js job through your workspace client, then refresh." : "Refresh after a team member submits a verification job."}</p></div>`;
        line("No jobs");
        return;
      }
      const item = await service.load(id, owner);
      if (turn !== revision) return;
      current = item;
      if (!practice)
        history.replaceState(null, "", "#" + encodeURIComponent(id));
      draw(focus ? "record" : null);
      line(`Loaded ${item.name}`);
    } catch (error) {
      if (turn !== revision) return;
      el("record").replaceChildren();
      fail(error);
      line("");
    } finally {
      if (turn === revision) el("record").setAttribute("aria-busy", "false");
    }
  }
  async function write(choice) {
    if (saving || !current?.eligible || current.decision) return;
    saving = true;
    problem("");
    const button = choice ? el("choose").querySelector("button") : el("begin");
    const original = button.innerHTML;
    const pending = "Saving…";
    button.disabled = true;
    button.textContent = pending;
    line(pending);
    try {
      if (choice) {
        const saved = await service.vote(
          current.id,
          current.start.review,
          choice,
        );
        if (saved.review !== current.start.review || saved.decision !== choice)
          throw Error("Unexpected vote");
        current.decision = saved;
        line("Decision saved");
      } else {
        const opened = await service.begin(current.id);
        if (!opened.review || opened.scope !== current.scope)
          throw Error("Review scope changed");
        current.start = opened;
        line("Review started.");
      }
      draw("decision-title");
    } catch (error) {
      button.disabled = false;
      button.innerHTML = original;
      fail(error);
      line("");
    } finally {
      saving = false;
    }
  }
  function check(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = new FormData(form).get("decision");
    if (!value) {
      const first = form.querySelector("input");
      el("field-message").textContent = "Select a decision.";
      first.setAttribute("aria-invalid", "true");
      first.setAttribute("aria-describedby", "field-message");
      form.onchange = () => {
        first.removeAttribute("aria-invalid");
        first.removeAttribute("aria-describedby");
        el("field-message").textContent = "";
      };
      first.focus();
      return;
    }
    if (saving) return;
    const dialog = el("confirm");
    el("confirm-title").textContent = `Save “${labels[value]}”?`;
    el("confirm-hint").textContent = practice
      ? "Your practice decision stays in this tab until the page reloads."
      : "Your team can see this decision. Once saved it cannot be changed. GitHub stays unchanged.";
    const selected = current;
    dialog.returnValue = "";
    dialog.onclose = () => {
      if (selected === current && dialog.returnValue === "save") write(value);
    };
    dialog.showModal();
  }
  el("reload").onclick = () => load(current?.id, false, true);
  load(practice ? null : location.hash.slice(1), false, true);
}
