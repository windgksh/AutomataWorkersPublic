import assert from "node:assert/strict";
import test from "node:test";
import { requestJSON } from "../app/shared/request.mjs";
function rig(...steps) {
  const requests = [],
    waits = [];
  return {
    requests,
    waits,
    options: {
      key: "one-key",
      sleep: async (ms) => waits.push(ms),
      fetcher: async (url, req) => {
        requests.push({ url, ...req });
        const next = steps.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
}
const busy = (status = 503, retry = "1") =>
  Response.json(
    { error: "Busy" },
    { status, headers: { "Retry-After": retry } },
  );
test("ambiguous responses retry the same body and key, for submit and full rerun", async () => {
  for (const url of [
    "/v1/jobs",
    "/v1/jobs/12345678-1111-2222-3333-444444444444/isolate",
    "http://localhost:8787/v1/jobs/12345678-1111-2222-3333-444444444444/retry",
  ]) {
    const hit = rig(
      new TypeError("closed"),
      new Response("{"),
      Response.json({ id: "original", duplicate: true }),
    );
    const data = await requestJSON(url, { items: [7] }, hit.options);
    assert.ok(data.duplicate);
    assert.equal(hit.requests.length, 3);
    assert.equal(hit.waits.length, 2);
    for (const req of hit.requests) {
      assert.equal(req.headers["Idempotency-Key"], "one-key");
      assert.equal(req.body, '{"items":[7]}');
      assert.equal(req.redirect, "error");
    }
    assert.equal(new Set(hit.requests.map((r) => r.signal)).size, 3);
  }
});
test("respect backpressure, bound attempts and never shorten a long Retry-After", async () => {
  const hit = rig(busy(429), busy(503), busy(503), busy(404));
  await assert.rejects(requestJSON("/v1/jobs", {}, hit.options), {
    status: 503,
    unconfirmed: true,
  });
  assert.deepEqual(hit.waits, [1000, 1000, 1000]);
  assert.deepEqual(
    hit.requests.map((r) => r.url),
    ["/v1/jobs", "/v1/jobs", "/v1/jobs", "/v1/receipt"],
  );
  const slow = rig(busy(429, "120"));
  await assert.rejects(requestJSON("/v1/jobs", {}, slow.options), {
    status: 429,
  });
  assert.equal(slow.requests.length, 1);
  const full = rig(busy(429), busy(429), busy(429));
  await assert.rejects(requestJSON("/v1/jobs", {}, full.options), {
    status: 429,
  });
  assert.equal(full.requests.length, 3);
});
test("exhausted job writes check an immutable receipt once, even on a full rerun", async () => {
  const id = "12345678-1111-2222-3333-444444444444";
  const job = { items: [7] };
  for (const [url, data, expected, receipt] of [
    ["/v1/jobs", job, job, "/v1/receipt"],
    ["/v1/jobs/" + id + "/isolate", {}, { isolate: id }, "/v1/receipt"],
    [
      "http://127.0.0.1:8787/v1/jobs/" + id + "/retry",
      {},
      { retry: id },
      "http://127.0.0.1:8787/v1/receipt",
    ],
  ]) {
    const hit = rig(
      new TypeError("closed"),
      busy(502),
      new Response("{"),
      Response.json({ id, duplicate: true }),
    );
    const result = await requestJSON(url, data, hit.options);
    assert.equal(result.id, id);
    assert.deepEqual(
      hit.requests.map((r) => r.url),
      [url, url, url, receipt],
    );
    assert.deepEqual(JSON.parse(hit.requests.at(-1).body), expected);
    assert.ok(
      hit.requests.every((r) => r.headers["Idempotency-Key"] === "one-key"),
    );
  }
  const conflict = rig(busy(), busy(), busy(), busy(409));
  await assert.rejects(requestJSON("/v1/jobs", job, conflict.options), {
    status: 409,
  });
  assert.equal(conflict.requests.length, 4);
  const blocked = rig(busy(503, "30"));
  await assert.rejects(requestJSON("/v1/jobs", job, blocked.options), {
    status: 503,
    unconfirmed: true,
  });
  assert.equal(blocked.requests.length, 1);
});
test("unkeyed writes, validation failures and model or settings requests are not repeated", async () => {
  for (const [target, status, key] of [
    ["jobs", 409, "k"],
    ["jobs", 422, "k"],
    ["jobs", 503, null],
    ["plan", 503, "k"],
    ["workers/worker-1/limits", 502, "k"],
  ]) {
    const hit = rig(busy(status));
    await assert.rejects(
      requestJSON("/v1/" + target, {}, { ...hit.options, key }),
      { status },
    );
    assert.equal(hit.requests.length, 1);
  }
});

test("an existing watch bridges a systemd restart without increasing write retries", async () => {
  const progress = "/v1/jobs/12345678-1111-2222-3333-444444444444";
  for (const url of [progress, progress + "/results"]) {
    const hit = rig(
      busy(),
      busy(),
      busy(),
      busy(),
      Response.json({ restored: true }),
    );
    const response = await requestJSON(url, undefined, {
      ...hit.options,
      retryRead: true,
    });
    assert.ok(response.restored);
    assert.equal(hit.requests.length, 5);
    assert.ok(
      hit.requests.every((r) => r.method === "GET" && r.url === url && !r.body),
    );
    assert.deepEqual(hit.waits.slice(0, 2), [1000, 1000]);
    assert.ok(hit.waits.reduce((a, b) => a + b) >= 5000);
  }
  for (const [body, retries] of [
    [undefined, 5],
    [{ items: [1] }, 2],
  ]) {
    const gone = rig(...Array.from({ length: 7 }, () => busy()));
    await assert.rejects(
      requestJSON(body ? "/v1/jobs" : progress, body, {
        ...gone.options,
        retryRead: true,
      }),
      { status: 503 },
    );
    assert.equal(
      gone.requests.filter((r) => r.url !== "/v1/receipt").length,
      retries + 1,
    );
    assert.equal(
      gone.requests.filter((r) => r.url === "/v1/receipt").length,
      body ? 1 : 0,
    );
    assert.equal(gone.waits.length, retries + (body ? 1 : 0));
  }
  const normal = rig(busy());
  await assert.rejects(requestJSON(progress, undefined, normal.options), {
    status: 503,
  });
  assert.equal(normal.requests.length, 1);
});

test("a slow read cannot restart the watch deadline on each retry", async (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const hit = rig(busy(), busy(), Response.json({ restored: true }));
  await assert.rejects(
    requestJSON("/v1/jobs/12345678-1111-2222-3333-444444444444", undefined, {
      ...hit.options,
      retryRead: true,
      fetcher: async (...args) => {
        elapsed += 6800;
        return hit.options.fetcher(...args);
      },
      sleep: async (duration) => {
        elapsed += duration;
      },
    }),
    { status: 503 },
  );
  assert.equal(hit.requests.length, 2);
  assert.equal(elapsed, 14600);
});
