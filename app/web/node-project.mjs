import { esc, t, icon, letter, workerName, niceError } from "./strings.mjs";

const repo = (project) =>
  project.repository.replace("https://github.com/", "").replace(/\.git$/, "");
export const fileIndex = (spec, task, n) =>
  spec.runtime === "node"
    ? n +
      (task.ordinal % Math.ceil(spec.cases.length / spec.filesPerVm)) *
        spec.filesPerVm
    : n;
export const projectSources = (spec) => [
  ...spec.project.files
    .filter((f) => spec.project.editable.includes(f.path))
    .map((f) => ({
      title: "Baseline" + " · " + f.path,
      content: f.content,
    })),
  ...spec.candidates.flatMap((c, i) =>
    c.files.map((f) => ({
      title: letter(i + 1) + " · " + c.name + " · " + f.path,
      content: f.content,
    })),
  ),
  ...spec.project.files
    .filter((f) => !spec.project.editable.includes(f.path))
    .map((f) => ({
      title: "Pinned file" + " · " + f.path,
      content: f.encoding ? "Pinned compressed test fixture." : f.content,
    })),
  ...(spec.project.packages ?? []).flatMap((pkg) =>
    pkg.files.map((f) => ({
      title: "npm · " + pkg.name + "@" + pkg.version + " · " + f.path,
      content: f.content,
    })),
  ),
];

function agentPanel(j) {
  const a = j.agent;
  if (!a) return "";
  const heading = {
    wait: "Checking patches in order",
    review_patch: "Review the patch verified on fresh VMs",
    revise: "Check the failed tests and submit a revised patch",
    inspect: "Inspect the attempts and cleanup status",
    cancelled: "Review cancelled",
  }[a.action];
  const retries = a.retries.map((r) => {
    const state = r.recovered
      ? "Batch recovered"
      : j.ended
        ? "Recovery unconfirmed"
        : "Retrying";
    const route = `${workerName(r.from)} → ${workerName(r.to)}`;
    return `<li>${icon("RotateCcw", 15)}<span><b>${state}</b> · #${r.ordinal + 1} · <bdi>${route}</bdi></span></li>`;
  });
  const decisions = a.rejected.map((r) => {
    const decision = r.next
      ? `Patch ${letter(r.candidate)} rejected · advanced to ${letter(r.next)}`
      : `Patch ${letter(r.candidate)} rejected`;
    return `<li>${icon("GitBranch", 15)}<span><b>${decision}</b> · ${r.passed}/${r.tests} · <bdi>${esc(r.failedFiles.join(", "))}</bdi></span></li>`;
  });
  return `<div class="agentOutcome">
    <div><strong>${esc(heading)}</strong><span>${`Attempts reclaimed ${a.reclaimed}/${a.attempts}`}</span></div>
    ${retries.length || decisions.length ? `<ul>${[...retries, ...decisions].join("")}</ul>` : ""}
  </div>`;
}

function isolationPanel(j) {
  const p = j.isolation;
  if (p) {
    const message =
      p.state === "running"
        ? "Rechecking one file per VM"
        : p.state === "incomparable"
          ? "The test evidence does not match."
          : p.state === "passed_separately"
            ? "Passed in separate VMs. Check shared files and timing."
            : "Tests still failed in separate VMs.";
    const total = p.passed == null ? "" : " → " + p.passed + "/" + p.expected;
    return `<div class="isolationInfo"><div><strong>${message}</strong><small>${p.previous}/${p.expected}${total} · ${"The original result is unchanged."}</small></div><a href="#${esc(p.source)}">${"View original"}</a></div>`;
  }
  if (!j.canIsolate) return "";
  return `<div class="isolationInfo"><div><strong>${"These tests shared a temporary directory."}</strong><small>${"Compare the same files in a new job, one VM per file."}</small></div><button type="button" data-action="isolate" class="ghost">${"Compare separate VMs"} · ${j.spec.cases.length} VM</button></div>`;
}
export function projectPanel(j) {
  if (j.spec.runtime !== "node") return "";
  const { project, cases, candidates, filesPerVm } = j.spec;
  const total = cases.reduce((s, c) => s + c.expected, 0);
  const replay = j.tasks.some((t) => t.phase === "replay");
  const groups = [
    "Baseline",
    ...candidates.map((c, i) => letter(i + 1) + " · " + c.name),
    ...(replay ? ["Fresh VM replay"] : []),
  ];
  const rows = groups
    .map((name, i) => {
      const last = i > candidates.length;
      const tasks = j.tasks.filter((v) =>
        last ? v.phase === "replay" : v.phase !== "replay" && v.offset === i,
      );
      const values = tasks.flatMap((v) => v.rows ?? []);
      const passed = values.reduce((n, row) => n + (row.value?.passed ?? 0), 0);
      const workers = [
        ...new Set(tasks.map((v) => v.metrics?.worker).filter(Boolean)),
      ]
        .sort()
        .map(workerName);
      const done = values.length === cases.length;
      const state =
        done && values.every((r) => r.pass)
          ? "pass"
          : done || tasks.some((v) => v.error)
            ? "miss"
            : "wait";
      const failed = values
        .filter((v) => !v.pass)
        .map((v) => v.value?.file)
        .filter(Boolean);
      const held = !tasks.length && j.spec.strategy === "fallback";
      const title = held
        ? j.ended || replay
          ? "Skipped"
          : "Runs if the prior patch fails"
        : failed.length
          ? failed.join(", ")
          : workers.join(" · ");
      const winner = j.summary?.winner === i;
      const ids = new Set(tasks.map((v) => v.id));
      const vmCount = j.agent
        ? new Set(
            j.attempts
              .filter((a) => ids.has(a.task))
              .map((a) => a.metrics?.vm)
              .concat(tasks.map((t) => t.metrics?.vm))
              .filter(Boolean),
          ).size
        : tasks.length;
      return `<div class="variantLine ${state}">
   <div class="variantLabel">${icon(winner ? "CheckCheck" : last ? "RotateCcw" : i ? "GitBranch" : "FileCode2", 16)}<strong>${esc(name)}</strong>${winner ? `<span>${"Selected"}</span>` : ""}</div>
   <span class="variantInfo" title="${esc(title)}">${esc(title || "—")}</span>
   <span class="batchCount">${vmCount} VM</span>
   <div class="testCount">${held ? "—" : `<progress aria-label="${esc(name)}" max="${total}" value="${passed}"></progress><b>${passed} / ${total}</b>`}</div>
  </div>`;
    })
    .join("");
  const ready =
    j.spec.mode !== "suite" &&
    j.status === "succeeded" &&
    j.patchReady === true;
  return `<section class="nodeProof" aria-label="${"Project verification"}">
  <header><div>${icon("GitCompareArrows", 18)}<strong>${esc(repo(project))}</strong>
   <span>${esc(project.commit.slice(0, 7))} · ${`${cases.length} ${cases.length === 1 ? "file" : "files"} · ${total} tests`}</span>
  </div>${ready ? `<div class="reviewActions"><a class="reviewNote" href="/v1/jobs/${j.id}/review" download>${icon("FileCode2", 15)}${"Review note"}</a><a class="download" href="/v1/jobs/${j.id}/patch" download>${icon("Download", 15)}${"Save patch"}</a></div>` : ""}</header>
  ${agentPanel(j)}
  ${rows}
  ${isolationPanel(j)}
  ${project.packages?.length ? `<details class="nodePackages"><summary>${"Pinned npm packages"} · ${project.packages.length}</summary><ul>${project.packages.map((p) => `<li><code>${esc(p.name)}@${esc(p.version)}</code><small>${esc(p.integrity)}</small></li>`).join("")}</ul></details>` : ""}
  <footer>${icon("Layers3", 14)}${"Up to "}${filesPerVm}${filesPerVm === 1 ? " file per VM" : " files per VM"} · ${"Tests at"} ${esc(project.testsAt.slice(0, 7))}${project.reviewTest ? " + " + esc(project.reviewTest) : ""} · ${"Isolated process per file"}${j.reviewScope ? " · " + "Inputs" + " " + esc(j.reviewScope.slice(0, 8)) : ""}</footer>
 </section>`;
}

function catalogLabel(entry) {
  const label = [repo(entry)];
  if (entry.tests) label.push(entry.tests + " checks");
  if (entry.reviewTest) label.push("+ " + entry.reviewTest);
  if (entry.packages) label.push(entry.packages + " npm");
  label.push(entry.commit.slice(0, 7) + " / " + entry.testsAt.slice(0, 7));
  if (entry.scope) label.push(entry.timeout + "s · " + entry.scope.slice(0, 8));
  return label.join(" · ");
}

function reviewInputs(spec, scope) {
  const p = spec.project;
  const total = spec.cases.reduce((n, c) => n + c.expected, 0);
  const extra = p.reviewTest;
  const packages = (p.packages ?? []).map(
    (item) => item.name + "@" + item.version,
  );
  return `<div class="reviewInputs" aria-live="polite">
      <strong>${esc(repo(p))} · ${total}${" checks"} · ${spec.cases.length}${spec.cases.length === 1 ? " file" : " files"}</strong>
      <span>${"Base"} <code>${esc(p.commit.slice(0, 10))}</code> · ${"Tests"} <code>${esc(p.testsAt.slice(0, 10))}</code>${scope ? " · " + "Saved inputs" + " <code>" + esc(scope.slice(0, 8)) + "</code>" : ""}</span>
      <span>${extra ? "Reviewer test" + " <code>" + esc(extra) + "</code>" : "No extra reviewer file"}</span>
      ${packages.length ? "<span>npm · " + esc(packages.join(", ")) + "</span>" : ""}
    </div>`;
}
export async function nodeDialog({ api, submit, popup }, job = null) {
  const catalog = job
    ? [
        {
          id: job.id,
          scope: job.reviewScope,
          timeout: job.spec.timeout,
          ...job.spec.project,
          packages: job.spec.project.packages?.length,
          tests: job.spec.cases.reduce((n, c) => n + c.expected, 0),
        },
      ]
    : await api("/node-projects");
  const title = "Verify a Node.js project";
  const tip = `<p class="note">${"Import a pinned GitHub revision with the local CLI."}</p><code>npm run node:verify -- --run</code>`;
  if (!catalog.length) return popup(title, tip, "nodeSheet");
  popup(
    title,
    `<form id="nodeForm">
   <label>${"Verified project"}
    <select id="nodeChoice">${catalog.map((p) => `<option value="${esc(p.id)}">${esc(catalogLabel(p))}</option>`).join("")}</select>
   </label>
   <div id="nodeOptions"></div><p id="nodeError" role="alert"></p>
   <div class="nodeActions"><button type="button" data-action="close" class="ghost">${"Close"}</button>
   <button class="primary" type="submit" disabled>${icon("Play", 15)}${"Run verification"}</button></div>
   ${job ? "" : tip}
 </form>`,
    "nodeSheet",
  );
  const form = document.getElementById("nodeForm"),
    choice = form.querySelector("select"),
    options = form.querySelector("#nodeOptions"),
    failure = form.querySelector("#nodeError"),
    button = form.querySelector("[type=submit]");
  let current,
    version = 0,
    requestId = crypto.randomUUID();
  const refresh = () => {
    if (!current) return;
    const n = Number(form.elements.batch.value),
      edit = form.elements.extra?.checked;
    const compare = !edit || !!form.elements.compare?.checked;
    const variants =
      1 + Number(!!edit) + (compare ? current.candidates.length : 0);
    const names = form.querySelector(".nodeNames");
    names.hidden = !compare;
    names.innerHTML = compare
      ? current.candidates
          .map(
            (c, i) =>
              `<p>${letter(i + 1 + Number(!!edit))} · ${esc(c.name)}</p>`,
          )
          .join("")
      : "";
    const count = Math.ceil(current.cases.length / n);
    const fallback = form.elements.fallback;
    fallback.closest("label").hidden = variants < 3;
    const ordered = variants >= 3 && fallback.checked;
    form.querySelector("#nodeEstimate").textContent = ordered
      ? "Start with the original and the first patch. A confirmed test failure advances to the next patch. The first passing patch gets a fresh replay."
      : form.elements.batch.value === "auto"
        ? "Use two batches per version when both workers have capacity and one when other jobs are active."
        : `${variants} versions × ${count} ${count === 1 ? "batch" : "batches"} = ${variants * count} VMs. Replay adds ${count} on success.`;
    for (const area of form.querySelectorAll("[data-edit]"))
      area.hidden = !edit;
    requestId = crypto.randomUUID();
  };
  async function choose() {
    const seq = ++version;
    current = null;
    failure.textContent = "";
    button.disabled = true;
    options.textContent = "Loading project…";
    try {
      const source = job ?? (await api("/jobs/" + choice.value));
      if (!form.isConnected || seq !== version) return;
      current = source.spec;
      const files = current.cases.length,
        edits = current.project.files.filter((f) =>
          current.project.editable.includes(f.path),
        );
      options.innerHTML = `${reviewInputs(current, catalog.find((p) => p.id === source.id)?.scope)}<label class="field">${"Job name"}<input name="title" type="text" maxlength="80" required value="${esc(job ? job.name : repo(current.project) + " · Node.js")}"></label>
    <div class="nodeFields"><label>${"Test files per VM"}<select name="batch">${files >= 10 ? `<option value="auto" ${job ? "" : "selected"}>${"Auto · queue aware"}</option>` : ""}${Array.from({ length: files }, (_, i) => `<option value="${i + 1}" ${i + 1 === (job ? current.filesPerVm : files >= 10 ? 0 : files) ? "selected" : ""}>${i + 1}${i === files - 1 ? " · all" : ""}</option>`).join("")}</select></label>
    <label>${"Timeout per file"}<select name="seconds">${Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}" ${i + 1 === current.timeout ? "selected" : ""}>${i + 1} s</option>`).join("")}</select></label></div>
    <label class="nodeExtra"><input type="checkbox" name="fallback" ${current.strategy === "fallback" ? "checked" : ""}>${"Run the next patch only if tests fail"}</label>
    <div class="nodePlan" id="nodeEstimate" aria-live="polite"></div>
    <div class="nodeNames"></div>
    <label class="nodeExtra"><input type="checkbox" name="extra">${"Verify a new patch"}</label>
    ${current.candidates.length < 8 ? `<label class="nodeExtra" data-edit hidden><input type="checkbox" name="compare">${"Also compare saved candidates"}</label>` : ""}
    ${edits.map((f, i) => `<label data-edit hidden>${esc(f.path)}<textarea class="code" spellcheck="false" rows="8" name="edit${i}"></textarea></label>`).join("")}`;
      edits.forEach((f, i) => {
        form.elements["edit" + i].value = f.content;
      });
      button.disabled = false;
      refresh();
    } catch (e) {
      if (seq === version) {
        options.textContent = "";
        failure.textContent = niceError(e);
      }
    }
  }
  choice.onchange = choose;
  options.oninput = refresh;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!current || button.disabled) return;
    failure.textContent = "";
    const spec = {
      ...current,
      name: form.elements.title.value,
      filesPerVm:
        form.elements.batch.value === "auto"
          ? "auto"
          : Number(form.elements.batch.value),
      timeout: Number(form.elements.seconds.value),
    };
    if (form.elements.extra?.checked) {
      const files = spec.project.files
        .filter((f) => spec.project.editable.includes(f.path))
        .flatMap((f, i) => {
          // Browsers normalize textarea line breaks, including unedited files.
          const typed = form.elements["edit" + i].value;
          if (typed === f.content.replace(/\r\n?/g, "\n")) return [];
          return [
            {
              path: f.path,
              content: f.content.includes("\r\n")
                ? typed.replaceAll("\n", "\r\n")
                : typed,
            },
          ];
        });
      if (!files.length) {
        failure.textContent = "Change the implementation first.";
        return;
      }
      const saved = form.elements.compare?.checked ? current.candidates : [];
      let number = 1;
      while (saved.some((c) => c.name === "Patch " + number)) number++;
      spec.candidates = [{ name: "Patch " + number, files }, ...saved];
    }
    if (spec.candidates.length >= 2 && form.elements.fallback.checked)
      spec.strategy = "fallback";
    else delete spec.strategy;
    const controls = [
      ...form.querySelectorAll("input,textarea,select,button[type=submit]"),
    ];
    controls.forEach((c) => (c.disabled = true));
    try {
      await submit(spec, requestId, form);
    } catch (err) {
      failure.textContent = niceError(err);
    } finally {
      controls.forEach((c) => (c.disabled = false));
    }
  };
  await choose();
}
