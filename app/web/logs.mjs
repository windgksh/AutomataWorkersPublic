import icons from "./icons.mjs";
import { english, icon } from "./strings.mjs";
import { example, recording } from "./trace-sample.mjs";
import { messages } from "./trace-copy.mjs";
import { traceView } from "./trace-view.mjs";
import { readLogs, maxBytes } from "./shared/log-timeline.mjs";
import { runTimeline } from "./shared/event-run.mjs";
import { inputDigest, traceSession } from "./trace-session.mjs";

const lang = "en",
  t = messages[lang];
document.documentElement.lang = lang;
document.documentElement.dataset.mode =
  localStorage.getItem("aw.theme") === "light" ? "light" : "dark";
document.title = t.title + " · Automata Workers";
const { show, save } = traceView({
  labels: t,
  icons,
  logo: "/logo.svg",
  initial: recording,
  live: true,
});
const $ = (q) => document.querySelector(q);
$("#launch").innerHTML = `<div class="importer">
 <div class="controls">
  <input id="file" type="file" accept=".jsonl,.ndjson,.txt" aria-label="${t.chooseLabel}" hidden>
  <button id="choose">${icon("FileCode2")} ${t.choose}</button>
  <div id="inputName"></div>
  <button class="text" id="sample">${t.useSample}</button>
  <label class="ai"><input type="checkbox" id="useAI"> ${t.rule}</label>
  <button id="start">${icon("Play")} <span>${t.run}</span></button>
 </div>
 <div class="statusBar"><p id="feedback" role="status"></p><a id="job" target="_blank" rel="noopener noreferrer" hidden>${t.runningJob} ${icon("ArrowUpRight", 14)}</a>
 <button type="button" class="text" id="forget" title="${t.forgetHint}" hidden>${t.forget}</button></div>
 <progress hidden id="progress" aria-label="${t.running}"></progress>
 <details><summary>${icon("Info")} ${t.instructions} ${icon("ChevronDown")}</summary><p>${t.format}</p><p>${t.privacy}</p><p>${t.ruleDetail}</p>
 <pre tabindex="0"></pre><button id="template">${icon("ArrowDownToLine")} ${t.sample}</button></details>
</div>`;
const start = $("#start"),
  input = $("#file"),
  status = $("#feedback"),
  progress = $("#progress"),
  ai = $("#useAI");
$("#launch pre").textContent = example.split("\n")[0];
const session = traceSession();
let content,
  digest,
  busy = false;
function jobLink(id) {
  const link = $("#job");
  link.hidden = !id;
  if (id) link.href = "/#" + id;
  else link.removeAttribute("href");
}
function controls(locked) {
  busy = locked;
  const pending = session.pending;
  for (const node of [$("#choose"), $("#sample"), input])
    node.disabled = locked;
  ai.disabled = locked || !!pending;
  if (pending) ai.checked = pending.ai;
  $("#forget").hidden = locked || !pending;
  start.disabled =
    locked || !content || (!!pending && digest !== pending.digest);
  $("#start span").textContent = pending ? t.resume : t.run;
}
async function setInput(text, label, opening = false) {
  controls(true);
  const pending = session.pending;
  jobLink(pending?.id);
  content = digest = null;
  status.className = "";
  progress.hidden = true;
  try {
    const rows = readLogs(text);
    digest = await inputDigest(text);
    content = text;
    $("#inputName").textContent = label
      ? label + " · " + rows.length + " " + t.ready
      : t.input;
    if (pending && digest !== pending.digest) {
      status.textContent = opening ? t.restore : t.mismatch;
      if (opening) {
        content = digest = null;
        $("#inputName").textContent = t.idle;
      } else status.className = "failure";
    } else status.textContent = pending ? t.matching : t.preview;
  } catch (e) {
    status.className = "failure";
    status.textContent = t.invalid + " " + e.message;
    $("#inputName").textContent = t.idle;
  }
  controls(false);
}
$("#choose").onclick = () => input.click();
$("#forget").onclick = () => {
  if (busy) return;
  session.clear();
  jobLink(null);
  if (!content) return setInput(example);
  status.className = "";
  status.textContent = t.preview;
  controls(false);
};
$("#sample").onclick = () => {
  if (busy) return;
  show(recording, true);
  setInput(example);
};
$("#template").onclick = () =>
  save(example, "request-trace.jsonl", "application/x-ndjson");
input.onchange = async () => {
  const file = input.files[0];
  input.value = "";
  if (!file || busy) return;
  controls(true);
  try {
    if (file.size > maxBytes) throw Error("File too large");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
    show(recording, true);
    await setInput(text, file.name);
  } catch {
    show(recording, true);
    await setInput("");
    status.textContent = t.badFile;
  }
};
start.onclick = async () => {
  const pending = session.pending;
  if (busy || !content || (pending && digest !== pending.digest)) return;
  controls(true);
  status.className = "";
  status.textContent = t.submitting + " · " + t.pending;
  progress.hidden = false;
  progress.removeAttribute("value");
  try {
    const result = await runTimeline(content, {
      ai: ai.checked,
      resume: pending?.id ?? null,
      receiptKey: pending?.key ?? null,
      onSubmitting(key) {
        session.submitted(key, digest, ai.checked);
      },
      onAccepted(id) {
        session.accepted(id, digest, ai.checked);
        jobLink(id);
      },
      onProgress(job) {
        const done = job.tasks.filter(
          (task) => task.state === "succeeded",
        ).length;
        progress.max = job.tasks.length;
        progress.value = done;
        status.textContent =
          done === job.tasks.length
            ? t.cleanup
            : done + " / " + job.tasks.length + " " + t.running;
      },
    });
    const { id, ...data } = result;
    show(data);
    status.textContent =
      data.execution.inputs +
      " / " +
      data.execution.inputs +
      " " +
      t.running +
      " · " +
      t.done;
    session.clear();
  } catch (e) {
    status.className = "failure";
    if (e.receiptKey) {
      status.textContent = t.expired;
    } else if (pending?.key && e.status === 404 && !session.pending?.id) {
      status.textContent = t.noReceipt;
    } else {
      if (
        (!pending && session.pending?.key && e.status) ||
        e.message.startsWith("An event failed")
      )
        session.clear();
      status.textContent = e.message.startsWith("Unreviewed classifier")
        ? t.modelError
        : t.failed + " " + e.message;
    }
  } finally {
    progress.hidden = true;
    controls(false);
  }
};
await setInput(example, null, true);
