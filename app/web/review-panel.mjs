import { t, english, workerName, icon, esc } from "./strings.mjs";
const time = (n) =>
  n == null
    ? "—"
    : (n / 1000).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }) + " s";
export const labels = {
  adopted: "Adopted this patch",
  declined: "Declined this patch",
  incorrect_pass: "Passed with an error",
  incorrect_block: "Blocked a valid patch",
  correct_block: "Correctly blocked",
  unsure: "Needs more review",
};
const phases = (g) =>
  g.phase === "baseline"
    ? "Baseline"
    : g.phase === "replay"
      ? "Fresh replay"
      : `Patch ${g.variant}`;
export const stateText = (s) =>
  ({
    succeeded: "Passed",
    failed: "Failed",
    queued: "Queued",
    running: "Running",
    cancelling: "Stopping",
    cancelled: "Cancelled",
  })[s] ?? "Pending";
export function caseList(who, jobs, id) {
  const role = who.role === "reviewer" ? "Reviewer" : "Builder";
  const identity = `<span class="eyebrow">${"Workspace"}</span><h2>${esc(who.workspace)}</h2>
    <p>${esc(who.member)} · ${role}</p>`;
  const title = "Recent jobs";
  const list = jobs
    .map(
      (
        j,
        i,
      ) => `<button type="button" data-i="${i}" class="pick" ${j.id === id ? 'aria-current="true"' : ""}>
    <span class="job-line">${icon("GitBranch", 16)}<b dir="auto">${esc(j.name)}</b></span>
    <span class="meta"><code>${esc(j.id.slice(0, 8))}</code><span class="${j.status === "succeeded" ? "good" : j.status === "failed" ? "red" : ""}">${stateText(j.status)}</span></span>
    </button>`,
    )
    .join("");
  return {
    identity,
    list: `<h2>${title} <span>${jobs.length}</span></h2><div class="cases">${list}</div>`,
  };
}
function diff(patch) {
  // Display the actual bytes as text. No untrusted HTML, links or styles.
  const lines = patch.trimEnd().split("\n");
  const pretty = lines
    .map((l) => {
      const type = /^(diff --git |@@|--- |\+\+\+ )/.test(l)
        ? "context"
        : l.startsWith("+")
          ? "addition"
          : l.startsWith("-")
            ? "removal"
            : "";
      return `<span class="${type}">${esc(l) || " "}</span>`;
    })
    .join("");
  return `<pre class="diff" dir="ltr" tabindex="0" role="region" aria-label="${"Patch contents"}"><code>${pretty}</code></pre>`;
}
function steps(record) {
  const caption = "Verification steps";
  const html = record.stages
    .map((s, i) => {
      const passed = s.passed === s.total && s.complete;
      const workers = s.workers.map(workerName).join(" · ") || "—";
      const note = s.failedFiles.length
        ? "<small>" + s.failedFiles.map(esc).join(", ") + "</small>"
        : "";
      return `<li class="step"><div class="sequence"><span>${String(i + 1).padStart(2, "0")}</span></div>
      <div class="phase"><b>${phases(s)}</b><span>${esc(workers)}</span>${note}</div>
      <div class="tries">${s.tries > 1 ? `${s.tries} VM attempts` : "VM run"}
        <span>${time(s.ms)}</span></div>
      <span class="result ${s.complete ? (passed ? "good" : "red") : ""}">${icon(!s.complete ? "Clock3" : passed ? "CircleCheck" : "CircleX", 16)}
        ${s.complete ? `${s.passed}/${s.total}` : "Incomplete"}</span></li>`;
    })
    .join("");
  return `<section aria-labelledby="phases"><h2 id="phases">${icon("Workflow", 19)}${caption}</h2>
    <ol class="flow">${html}</ol>${record.stages.flatMap((s) => s.repeats.map(([first, next]) => `<p class="replacement">${icon("RotateCw", 16)}<span>${`${phases(s)} retried · ${workerName(first)} → ${workerName(next)}`}</span></p>`)).join("")}</section>`;
}
function summary(record) {
  const rows = [
    ["Elapsed", time(record.durationMs)],
    ["Total lease time", time(record.leaseMs)],
    ["Peak leases", record.peak ?? "—"],
    ["Reclaimed", `${record.reclaimed}/${record.attempts}`],
  ];
  if (record.assignedMiBMs != null)
    rows.push([
      "Assigned memory × time",
      (record.assignedMiBMs / 1024000).toFixed(2) + " GiB·s",
    ]);
  return `<section class="summary"><h2>${icon("Gauge", 19)}${"Usage"}</h2><dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
    <details><summary>${"Revisions and job ID"}</summary><dl class="ids">
    ${[
      ["Source", record.commit],
      ["Tests", record.testsAt],
      ["Review scope", record.scope],
      ["Job", record.id],
    ]
      .filter((a) => a[1])
      .map(([l, h]) => `<dt>${l}</dt><dd><code>${esc(h)}</code></dd>`)
      .join("")}
    </dl></details></section>`;
}
function judgment(r, practice) {
  const heading = `<h2 id="decision-title" tabindex="-1">${icon("GitCompareArrows", 19)}${"Review decision"}</h2>`;
  if (r.decision) {
    return (
      heading +
      `<p class="decision-done">${icon("CheckCheck", 19)}${esc(labels[r.decision.decision])}</p><p>${practice ? "Saved in this tab. Closing it clears your choice." : "Decision recorded. The repository is unchanged."}</p>
    <p>${"Elapsed since starting review"} · ${time(r.decision.elapsedMs)}</p>`
    );
  }
  if (!r.eligible) {
    if (r.receipts.length)
      return (
        heading +
        r.receipts
          .map(
            (v) =>
              `<p><b>${esc(v.member)}</b> · ${esc(labels[v.decision])} · ${time(v.elapsedMs)}</p>`,
          )
          .join("")
      );
    if (r.mode === "suite")
      return heading + `<p>${"Suite jobs have no proposed patch."}</p>`;
    return (
      heading +
      `<p>${r.ready || r.blocked ? "A different team reviewer can record a decision." : "Refresh after verification and cleanup. Only completed patch reviews are eligible."}</p>`
    );
  }
  if (!r.start)
    return (
      heading +
      `<p>${practice ? "Try a decision on a recorded run. Your choice stays in this tab." : "Timing starts when you begin. Saving a decision leaves GitHub unchanged."}</p>
    <button class="primary" id="begin">${icon("Pencil")}${practice ? "Try a review" : "Begin review"}</button>`
    );
  const options = r.ready
    ? ["adopted", "declined", "incorrect_pass", "unsure"]
    : ["correct_block", "incorrect_block", "unsure"];
  return (
    heading +
    `<form id="choose" novalidate>
    <fieldset><legend>${"What did you conclude?"}</legend>
    ${options.map((k) => `<label><input type="radio" name="decision" value="${k}"><span>${labels[k]}</span></label>`).join("")}</fieldset>
    <p id="field-message" role="alert"></p>
    <button class="primary" type="submit">${"Review decision before saving"}</button></form>`
  );
}
export function panel(r, practice) {
  const badge = r.ready
    ? "Replay passed"
    : r.blocked
      ? "Export blocked"
      : stateText(r.status);
  const verdict = r.ready
    ? "The selected tests passed again in a fresh VM. Inspect the change before applying it."
    : r.blocked
      ? "No patch passed every test. Patch download is blocked."
      : "Refresh to check the latest execution and cleanup results.";
  return `<div class="heading"><div><p class="eyebrow">${"Patch review"}</p><h1 dir="auto">${esc(r.repo)}</h1></div>
      <span class="verdict ${r.ready ? "positive" : r.blocked ? "negative" : ""}">${icon(r.ready ? "CircleCheck" : r.blocked ? "CircleStop" : "Clock3", 17)}${badge}</span></div>
      <p class="intro">${verdict}</p>
      <div class="columns">
        <div class="evidence">${steps(r)}
          ${r.ready ? `<section aria-labelledby="patch"><div class="patch-title"><h2 id="patch">${icon("FileCode2", 19)}${"Verified patch"}</h2><a id="download" download="automata.patch">${icon("ArrowDownToLine", 16)}${"Download patch"}</a></div>${diff(r.patch)}</section>` : ""}
        </div>
        <div class="side"><section id="judgment" aria-labelledby="decision-title">${judgment(r, practice)}</section>${summary(r)}</div>
      </div>`;
}
