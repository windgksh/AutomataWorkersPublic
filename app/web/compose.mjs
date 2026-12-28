import { english, t, esc, icon, label, niceError, letter } from "./strings.mjs";
import { examples } from "./examples.mjs";
import { memoryFields, memoryController } from "./memory.mjs";
import { routeField, routePreview, runtimeName } from "./routing.mjs";
const byId = (id) => document.getElementById(id);
const fields = (arr, value) =>
  arr
    .map(
      ([key, text]) =>
        '<option value="' +
        key +
        '" ' +
        (key === value ? "selected" : "") +
        ">" +
        esc(text) +
        "</option>",
    )
    .join("");
const nums = (n) => Array.from({ length: n }, (_, i) => [i + 1, String(i + 1)]);
const inputJSON = (items) =>
  "[\n  " + items.map((v) => JSON.stringify(v)).join(",\n  ") + "\n]";
const sourceArea = (name, src, rows = 5) =>
  '<textarea class="code" id="' +
  name +
  '" rows="' +
  rows +
  '" maxlength="16384" required spellcheck="false" autocapitalize="off" autocomplete="off">' +
  esc(src) +
  "</textarea>";
function candidate(code, i) {
  return (
    '<div class="candidate"><div class="fieldLabel"><label for="patch' +
    i +
    '">' +
    label("candidate") +
    " " +
    letter(i + 1) +
    '</label><button type="button" data-remove="' +
    i +
    '" class="plain" aria-label="' +
    "Remove patch" +
    '">' +
    icon("Trash2", 14) +
    "</button></div>" +
    sourceArea("patch" + i, code, 3) +
    "</div>"
  );
}
function sampleArea() {
  return (
    '<div class="probe"><button class="ghost" type="button" id="sample">' +
    icon("FlaskConical", 15) +
    "Run first input" +
    '</button><output id="sampleOutput">' +
    "Check the output format before the full batch." +
    "</output></div>"
  );
}
function template(spec, key) {
  const verify = spec.kind === "verify",
    ai = key === "ai";
  const title = key === "continue" ? "Continue with memory" : "New job";
  const preset = examples(english);
  const templates = Object.keys(preset)
    .map(
      (k) =>
        '<button type="button" class="preset" data-example="' +
        k +
        '" aria-pressed="' +
        (key === k) +
        '">' +
        icon(
          {
            map: "Grid2X2",
            clean: "ShieldCheck",
            verify: "GitBranch",
            ai: "Sparkles",
          }[k],
          15,
        ) +
        {
          map: "Batch",
          clean: "Isolation",
          verify: "Verify",
          ai: "AI function",
        }[k] +
        "</button>",
    )
    .join("");
  return (
    '<form id="compose"><header class="dialoghead"><h2>' +
    title +
    '</h2><button type="button" class="icon-btn" data-action="close" aria-label="' +
    "Close" +
    '">' +
    icon("X", 20) +
    "</button></header>" +
    '<div class="dialogbody"><div class="presets">' +
    templates +
    "</div>" +
    '<label class="field">' +
    "Job name" +
    '<input id="name" maxlength="80" required value="' +
    esc(spec.name) +
    '"></label>' +
    (verify ? memoryFields(spec, key === "verify") : "") +
    '<details class="aipanel" ' +
    (ai || key === "continue" ? "open" : "") +
    "><summary>" +
    icon("Sparkles", 16) +
    "Draft with local AI" +
    "<small>Qwen2.5-Coder · 1.5B</small>" +
    icon("ChevronDown", 15) +
    "</summary>" +
    '<div class="aiform"><label for="prompt">' +
    (verify
      ? "Draft a patch from the original and current tests. Check the code before running."
      : "Uses the first input as an example. Review the generated code before running.") +
    "</label>" +
    '<div class="prompt"><textarea id="prompt" maxlength="1000" rows="2" placeholder="' +
    "Describe the function" +
    '">' +
    (verify && spec.source !== preset.verify.source
      ? "Fix the function to satisfy all current test cases."
      : verify
        ? "Use quantity 1 only when qty is missing. Preserve zero."
        : ai
          ? "Return the square of the input integer as a number."
          : "") +
    '</textarea><button type="button" class="ghost" id="generate">' +
    icon("Sparkles", 15) +
    "Draft" +
    '</button></div><p id="draftNote" role="status"></p></div></details>' +
    '<div class="field"><div class="fieldLabel"><label for="source">' +
    (verify ? "Original function" : "Handler") +
    "</label><span>Python 3.12 · run(item)</span></div>" +
    sourceArea("source", spec.source, verify ? 3 : 5) +
    "</div>" +
    (verify
      ? '<div id="patches">' +
        spec.candidates.map(candidate).join("") +
        '</div><button type="button" class="add" id="addPatch">' +
        icon("Plus", 14) +
        "Add patch" +
        "</button>"
      : "") +
    '<div class="field"><div class="fieldLabel"><label for="items">' +
    (verify ? "Test cases" : "Input array") +
    "</label><span>JSON · " +
    (verify ? "1–16" : "1–256") +
    "</span></div>" +
    '<textarea id="items" class="data" spellcheck="false" rows="5" required>' +
    esc(inputJSON(verify ? spec.cases : spec.items)) +
    "</textarea></div>" +
    routeField(spec) +
    '<div class="settings">' +
    (verify
      ? ""
      : "<label>" +
        "Inputs / block" +
        '<select id="blockSize">' +
        fields(nums(16), spec.blockSize) +
        "</select></label>") +
    "<label>" +
    "VM limit" +
    '<select id="parallel">' +
    fields([["auto", "Fair share"], ...nums(16)], spec.parallel) +
    "</select></label>" +
    "<label>" +
    "Item timeout" +
    '<select id="timeout">' +
    fields(
      nums(10).map(([k]) => [k, k + " s"]),
      spec.timeout,
    ) +
    "</select></label>" +
    (verify
      ? ""
      : "<label>" +
        "Reduce" +
        '<select id="reduce">' +
        fields(
          ["list", "sum", "count"].map((v) => [v, label(v)]),
          spec.reduce,
        ) +
        "</select></label>") +
    "</div>" +
    (verify
      ? ""
      : '<label class="poolOption"><input type="checkbox" id="reuse" ' +
        (spec.reuse ? "checked" : "") +
        "><span><b>" +
        "Reuse Rust VMs for the same function" +
        "</b><small>" +
        "Only for supported integer operations. Python uses a fresh VM for each block." +
        "</small></span></label>" +
        sampleArea()) +
    '<div id="explain"></div></div>' +
    '<footer class="dialogfoot"><div id="formError" role="alert"></div><div class="buttons"><button type="button" class="ghost" data-action="close">' +
    "Cancel" +
    '</button><button class="primary" id="send" type="submit">' +
    icon("Play", 15) +
    "Run job" +
    "</button></div></footer></form>"
  );
}

function rows() {
  let values;
  try {
    values = JSON.parse(byId("items").value);
  } catch {
    throw Error("Review the JSON input array.");
  }
  if (!Array.isArray(values) || !values.length)
    throw Error("Use a non-empty input array.");
  return values;
}
const patches = () =>
  [...document.querySelectorAll("#patches textarea")].map((el) => el.value);
export function compose(
  { api, submit },
  original = null,
  example = "map",
  parent = null,
) {
  const context = { api, submit };
  const sheet = byId("sheet"),
    modal = byId("modal");
  const source = original ?? {
    ...examples(english)[example],
    parallel: "auto",
  };
  const verify = source.kind === "verify";
  modal.innerHTML = template(
    source,
    parent ? "continue" : original ? "edit" : example,
  );
  sheet.className = "composer";
  const form = byId("compose"),
    fail = byId("formError");
  const previewRoute = routePreview(form, api, rows, verify);
  const runtimeOption = () =>
    !verify && byId("runtimeMode").value === "python"
      ? { runtime: "python" }
      : !verify && byId("reuse").checked
        ? { reuse: true }
        : {};
  function hint() {
    if (!verify)
      byId("reuse").disabled = byId("runtimeMode").value === "python";
    try {
      const count = rows().length;
      const n = verify
        ? patches().length + 1
        : Math.ceil(count / Number(byId("blockSize").value));
      const msg = verify
        ? "Use one VM per variant. Recheck the first passing patch on a fresh VM."
        : runtimeOption().reuse
          ? "An idle VM for the same Rust function is preferred. Each input starts a new process."
          : Number(byId("blockSize").value) > 1
            ? "Each input gets a new process. Files can persist within one VM."
            : "Create and remove a fresh VM and process for each input.";
      byId("explain").textContent =
        (verify ? n + " + 1 VM" : n + " blocks · " + count + " processes") +
        "  /  " +
        msg +
        (byId("parallel").value === "auto"
          ? " Free slots are shared with other jobs."
          : "");
    } catch {
      byId("explain").textContent = "Enter a valid JSON array.";
    }
  }
  function applyPatches(list) {
    if (list.length < 1 || list.length > 8) throw Error("Supply 1–8 patches.");
    byId("patches").innerHTML = list.map(candidate).join("");
    hint();
  }
  function addDraft(code) {
    const variants = patches();
    if (variants.some((v) => v.trim() === code.trim()))
      throw Error("An identical patch is already listed.");
    const free = variants.findIndex((v) => !v.trim());
    if (free < 0) variants.push(code);
    else variants[free] = code;
    applyPatches(variants);
    const patch = byId("patch" + (free < 0 ? variants.length - 1 : free));
    patch.scrollIntoView({ block: "nearest" });
    patch.focus({ preventScroll: true });
  }
  const memory = verify
    ? memoryController({ form, api, rows, addPatch: addDraft, parent })
    : null;
  form.addEventListener("input", () => {
    fail.textContent = "";
    if (byId("sampleOutput")) byId("sampleOutput").textContent = "";
    hint();
  });
  form.addEventListener("click", async (e) => {
    const trigger = e.target.closest("button");
    if (!trigger) return;
    const { example: key, remove } = trigger.dataset;
    if (key) return compose(context, null, key);
    fail.textContent = "";
    try {
      if (trigger.id === "addPatch")
        applyPatches([...patches(), byId("source").value]);
      if (remove !== undefined)
        applyPatches(patches().filter((_, i) => i !== Number(remove)));
      if (trigger.id === "sample") {
        const item = rows()[0],
          code = byId("source").value;
        if (!code.trim()) throw Error("Add a Python function.");
        const out = byId("sampleOutput"),
          send = byId("send"),
          generate = byId("generate");
        trigger.disabled = true;
        send.disabled = true;
        generate.disabled = true;
        out.textContent = "Testing on a fresh VM…";
        try {
          const job = await api("/jobs", {
            name: "Preview · " + byId("name").value.slice(0, 38),
            kind: "map",
            items: [item],
            source: code,
            ...runtimeOption(),
            reuse: false,
            blockSize: 1,
            parallel: 1,
            timeout: Number(byId("timeout").value),
          });
          const deadline = Date.now() + 45000;
          while (form.isConnected && sheet.open) {
            const detail = await api("/jobs/" + job.id);
            if (!detail.ended) {
              if (Date.now() > deadline) {
                out.textContent = "Check job history for your result.";
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 240));
              continue;
            }
            const task = detail.tasks[0],
              row = task.rows?.[0];
            if (!form.isConnected || !sheet.open) break;
            if (
              code !== byId("source").value ||
              JSON.stringify(item) !== JSON.stringify(rows()[0])
            )
              out.textContent = "Source or input changed. Test again.";
            else if (!row?.ok)
              out.textContent = String(
                row?.error || task.error || label(task.state),
              ).slice(0, 220);
            else {
              const reduction = byId("reduce").value;
              const warning =
                reduction === "sum" && typeof row.value !== "number"
                  ? " · Sum needs a number."
                  : "";
              out.textContent =
                runtimeName(task.metrics?.runtime) +
                " · " +
                "Result  " +
                JSON.stringify(row.value).slice(0, 240) +
                warning;
            }
            break;
          }
        } catch (e) {
          out.textContent = "";
          throw e;
        } finally {
          trigger.disabled = false;
          send.disabled = false;
          generate.disabled = false;
        }
      }
      if (trigger.id === "generate") {
        const prompt = byId("prompt").value.trim();
        if (!prompt) throw Error("Enter a prompt.");
        const sample = rows()[0],
          previous = byId("source").value;
        const memoryPlan = memory?.forPlan();
        const params = memoryPlan
          ? { prompt, ...memoryPlan }
          : verify
            ? {
                prompt,
                sample: sample.input,
                expected: sample.expected,
                previous,
              }
            : { prompt, sample };
        trigger.disabled = true;
        const send = byId("send"),
          note = byId("draftNote"),
          sampleButton = byId("sample");
        if (sampleButton) {
          sampleButton.disabled = true;
          byId("sampleOutput").textContent = "";
        }
        send.disabled = true;
        note.textContent = "Drafting on the main server…";
        try {
          const draft = await api("/plan", params);
          if (!form.isConnected || !sheet.open) return;
          if (
            byId("prompt").value.trim() !== prompt ||
            JSON.stringify(memoryPlan) !== JSON.stringify(memory?.forPlan()) ||
            previous !== byId("source").value ||
            JSON.stringify(sample) !== JSON.stringify(rows()[0])
          )
            throw Error("Inputs changed. Generate again.");
          if (verify) {
            if (draft.memory) memory.show(draft.memory);
            if (draft.memory?.unchanged)
              throw Error(
                "The draft repeated the original. Change the prompt or examples.",
              );
            if (draft.memory?.failedBefore)
              throw Error(
                "This draft already failed the same tests. See job " +
                  draft.memory.failedBefore.slice(0, 8),
              );
            addDraft(draft.source);
          } else {
            byId("source").value = draft.source;
            previewRoute();
          }
          note.textContent =
            (draft.elapsedMs / 1000).toFixed(1) +
            " s · " +
            "Review the code before you run it.";
        } catch (e) {
          note.textContent = "";
          throw e;
        } finally {
          trigger.disabled = false;
          send.disabled = false;
          if (sampleButton) sampleButton.disabled = false;
        }
      }
    } catch (e) {
      fail.textContent = niceError(e);
    }
  });
  const key = crypto.randomUUID();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (byId("send").disabled) return;
    const button = byId("send");
    button.disabled = true;
    try {
      const spec = {
        kind: source.kind,
        ...runtimeOption(),
        name: byId("name").value.trim(),
        source: byId("source").value,
        parallel:
          byId("parallel").value === "auto"
            ? "auto"
            : Number(byId("parallel").value),
        timeout: Number(byId("timeout").value),
      };
      const extras = verify
        ? { cases: rows(), candidates: patches(), ...memory.forJob() }
        : {
            items: rows(),
            blockSize: Number(byId("blockSize").value),
            reduce: byId("reduce").value,
          };
      await submit({ ...spec, ...extras }, key, form);
    } catch (e) {
      fail.textContent = niceError(e);
    } finally {
      button.disabled = false;
    }
  });
  hint();
  if (!sheet.open) sheet.showModal();
  if (parent) memory.recall();
  byId("name").focus({ preventScroll: true });
}
