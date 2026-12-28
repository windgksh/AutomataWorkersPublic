import { reviewModel } from "./review-model.mjs";
import { mountReview } from "./review-ui.mjs";

async function request(path, body) {
  const response = await fetch("/v1/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(28000),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok)
    throw Object.assign(Error("Request failed"), { status: response.status });
  return response.headers.get("content-type")?.includes("application/json")
    ? response.json()
    : response.text();
}
mountReview({
  practice: false,
  async list() {
    const [who, jobs] = await Promise.all([
      request("workspace"),
      request("jobs"),
    ]);
    return { who, jobs };
  },
  async load(id, who) {
    const path = "jobs/" + id;
    const job = await request(path);
    if (job.id !== id) throw Error("Unexpected job");
    let usage = null;
    if (job.ended) {
      try {
        usage = await request(path + "/usage");
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    const patch = job.patchReady ? await request(path + "/patch") : null;
    return reviewModel(job, usage, patch, who);
  },
  begin: (id) => request("jobs/" + id + "/begin-review", {}),
  vote: (id, review, decision) =>
    request("jobs/" + id + "/feedback", { review, decision }),
});
