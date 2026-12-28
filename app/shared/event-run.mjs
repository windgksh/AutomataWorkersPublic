import { requestJSON } from "./request.mjs";
import {
  assemble,
  logSpec,
  readLogs,
  reviewed,
  reviewedAnalysis,
  rulePrompt,
} from "./log-timeline.mjs";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const validReference = (id) =>
  typeof id === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

// All inputs and the model rule are checked before any job is accepted.
export async function runTimeline(
  text,
  {
    ai = false,
    base = "/v1/",
    call = requestJSON,
    onProgress = () => {},
    onSubmitting = () => {},
    onAccepted = () => {},
    key = globalThis.crypto.randomUUID(),
    resume = null,
    receiptKey = null,
  } = {},
) {
  const rows = readLogs(text);
  let rule;
  const following = resume !== null || receiptKey !== null;
  if (resume !== null && !validReference(resume)) throw Error("Invalid job ID");
  if (receiptKey !== null && (!validReference(receiptKey) || resume !== null))
    throw Error("Invalid receipt key");
  if (ai && !following) {
    const draft = await call(
      base + "plan",
      { prompt: rulePrompt, sample: 504, expected: true },
      { timeout: 125000 },
    );
    if (!reviewed(draft.source))
      throw Error("Unreviewed classifier. No work submitted.");
    rule = draft.source;
  }
  const spec = logSpec(rows, rule);
  let id = resume;
  if (receiptKey) {
    // A manual check is read-only even when the first submit never arrived.
    ({ id } = await call(base + "receipt", undefined, { key: receiptKey }));
  } else if (!following) {
    if (!validReference(key)) throw Error("Invalid request key");
    onSubmitting(key);
    try {
      ({ id } = await call(base + "jobs", spec, { key }));
    } catch (error) {
      if (error.unconfirmed) error.receiptKey = key;
      throw error;
    }
  }
  if (!validReference(id)) throw Error("Invalid job ID");
  onAccepted(id);
  const deadline = performance.now() + 240000;
  do {
    const job = await call(base + "jobs/" + id, undefined, { retryRead: true });
    if (
      job.id !== id ||
      job.spec.kind !== "map" ||
      job.spec.items?.length !== spec.items.length ||
      job.spec.blockSize !== 1 ||
      job.spec.runtime !== "python" ||
      job.spec.reuse ||
      !spec.items.every(
        (row, i) =>
          Object.keys(job.spec.items[i] ?? {}).length ===
            Object.keys(row).length &&
          Object.keys(row).every((k) => row[k] === job.spec.items[i]?.[k]),
      )
    )
      throw Error("The numbered measurements do not match");
    if (
      following
        ? !reviewedAnalysis(job.spec.source)
        : job.spec.source !== spec.source
    )
      throw Error("The analysis source does not match");
    onProgress(job);
    if (job.ended && job.attempts.every((a) => a.reclaimed)) {
      if (job.status !== "succeeded")
        throw Error("An event failed. No partial timeline was published.");
      return { id, ...assemble(rows, job) };
    }
    await delay(380);
  } while (performance.now() < deadline);
  throw Error("Timed out waiting for the final result and cleanup");
}
