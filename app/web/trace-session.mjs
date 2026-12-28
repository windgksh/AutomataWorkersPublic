import { validReference } from "../shared/event-run.mjs";

const storageKey = "aw.timeline.pending";

// Keep a marker only until the final result. A per-file digest prevents a
// different trace with identical measurements being joined after a reload.
// Neither the file name, its labels, nor its contents are persisted here.
export async function inputDigest(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}

export function traceSession(getStore = () => sessionStorage) {
  let marker = null;
  try {
    const value = JSON.parse(getStore().getItem(storageKey));
    if (
      typeof value?.digest === "string" &&
      /^[0-9a-f]{64}$/.test(value.digest) &&
      typeof value.ai === "boolean" &&
      ((validReference(value.id) && value.key === null) ||
        (validReference(value.key) && value.id === null))
    ) {
      const { id, key, digest, ai } = value;
      marker = { id, key, digest, ai };
    }
  } catch {
    // In-memory recovery is still available when storage is disabled.
  }
  function set(value) {
    marker = value;
    try {
      if (value) getStore().setItem(storageKey, JSON.stringify(value));
      else getStore().removeItem(storageKey);
    } catch {
      // Storage failures must never turn a successful submit into a retry.
    }
  }
  return {
    get pending() {
      return marker;
    },
    submitted(key, digest, ai) {
      set({ key, id: null, digest, ai });
    },
    accepted(id, digest, ai) {
      set({ key: null, id, digest, ai });
    },
    clear() {
      set(null);
    },
  };
}
