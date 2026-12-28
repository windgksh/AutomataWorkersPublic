import { requestJSON } from "../shared/request.mjs";
import { t } from "./strings.mjs";

const storageKey = "aw.unconfirmed";
const valid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

// Persist only tab-local random keys. Job definitions, inputs and results
// stay out of storage. A reload may interrupt any outstanding submission.
export function receiptPanel(node, onChange) {
  const pending = new Map();
  let checking = false,
    message = "";
  try {
    for (const name of ["aw.mix", "aw.quick"]) {
      for (const slot of (sessionStorage.getItem(name) ?? "").split(","))
        if (slot.startsWith("?") && valid(slot.slice(1)))
          pending.set(slot.slice(1), {});
    }
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (Array.isArray(saved))
      for (const key of saved) if (valid(key)) pending.set(key, {});
  } catch {
    /* Still works in memory when tab storage is unavailable. */
  }

  function save() {
    try {
      if (pending.size)
        sessionStorage.setItem(storageKey, JSON.stringify([...pending.keys()]));
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* A storage quota error must never change submission results. */
    }
  }
  // Keep the order of a five-job launch even if just one response is
  // lost or the page reloads before all the responses arrive.
  function attach(key, id = "") {
    try {
      for (const name of ["aw.mix", "aw.quick"]) {
        const entries = sessionStorage.getItem(name)?.split(",");
        const index = entries?.indexOf("?" + key) ?? -1;
        if (index < 0) continue;
        entries[index] = id;
        if (entries.some(Boolean))
          sessionStorage.setItem(name, entries.join(","));
        else sessionStorage.removeItem(name);
      }
    } catch {
      /* Failure to remember a link cannot change a server response. */
    }
  }
  function render() {
    const visible = [...pending.values()].filter((row) => !row.sending);
    if (!visible.length) return node.replaceChildren();
    const missing = visible.filter((row) => !row.id).length;
    const links = visible
      .filter((row) => row.id)
      .map(
        ({ id }) =>
          '<a href="#' +
          id +
          '">' +
          "Open job" +
          " · " +
          id.slice(0, 8) +
          "</a>",
      )
      .join("");
    const label = checking
      ? "Checking receipts…"
      : message === "offline"
        ? "The controller is still unavailable."
        : message === "missing" && missing
          ? "Some requests have no record yet. Check again shortly."
          : missing
            ? "Unconfirmed requests (" +
              missing +
              "). Checking creates no jobs."
            : "Found your original jobs.";
    const disabled = checking ? " disabled" : "";
    node.innerHTML =
      "<span>" +
      label +
      "</span>" +
      links +
      (missing
        ? '<button class="ghost" type="button" data-check' +
          disabled +
          ">" +
          "Check receipts" +
          "</button>"
        : "") +
      '<button type="button" data-dismiss' +
      disabled +
      ">" +
      "Dismiss" +
      "</button>";
  }
  node.addEventListener("click", async (e) => {
    const button = e.target.closest("button");
    if (!button || checking) return;
    const keys = [...pending].filter(([, row]) => !row.sending);
    if (button.hasAttribute("data-dismiss")) {
      for (const [key] of keys) {
        pending.delete(key);
        attach(key);
      }
      message = "";
      save();
      render();
      onChange();
      return;
    }
    checking = true;
    message = "";
    render();
    try {
      for (const [key, row] of keys) {
        if (row.id || pending.get(key) !== row) continue;
        try {
          const result = await requestJSON("/v1/receipt", undefined, { key });
          if (!valid(result?.id)) throw Error("Invalid receipt");
          row.id = result.id;
          attach(key, row.id);
        } catch (error) {
          if (error.status === 404) message = "missing";
          else {
            message = "offline";
            break;
          }
        }
      }
    } finally {
      checking = false;
      render();
      onChange();
      node.querySelector("a, [data-check]")?.focus({ preventScroll: true });
    }
  });
  async function track(key, send) {
    const prior = pending.get(key);
    const row = { sending: true };
    pending.set(key, row);
    save();
    try {
      const result = await send();
      attach(key, result.id);
      pending.delete(key);
      return result;
    } catch (error) {
      if (error.unconfirmed || prior) pending.set(key, prior ?? {});
      else {
        pending.delete(key);
        attach(key);
      }
      throw error;
    } finally {
      message = "";
      save();
      render();
    }
  }
  return { render, track };
}
