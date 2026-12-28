import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../app/cli/aw.mjs", import.meta.url));
const fixture = fileURLToPath(
  new URL("../examples/squares.json", import.meta.url),
);
async function run(t, handler, args, key = "batch-test") {
  const listener = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(req, res));
  });
  t.after(() => {
    listener.close();
    listener.closeAllConnections();
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return promisify(execFile)(process.execPath, [cli, ...args], {
    env: {
      AW_PORT: String(listener.address().port),
      AW_REQUEST_KEY: key,
    },
    timeout: 16000,
  });
}
test("CLI run follows an accepted job across connection loss and unavailable result reads without resubmission", async (t) => {
  const id = randomUUID();
  let submissions = 0,
    polls = 0,
    exports = 0;
  const result = await run(
    t,
    (req, res) => {
      const json = (body, code = 200) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        assert.equal(req.headers["idempotency-key"], "batch-test");
        submissions++;
        return json({ id, status: "queued" }, 202);
      }
      if (req.method === "GET" && req.url === "/v1/jobs/" + id) {
        polls++;
        if (polls === 1) return req.socket.destroy();
        if (polls <= 4) return json({ error: "Controller restarting" }, 503);
        return json({
          id,
          status: "succeeded",
          tasks: [{ ended: true }],
          ended: true,
        });
      }
      if (req.method === "GET" && req.url === "/v1/jobs/" + id + "/results") {
        exports++;
        if (exports === 1) return json({ error: "Reconnecting" }, 502);
        return json({ id, status: "succeeded", summary: { value: 1496 } });
      }
      return json({ error: "Invalid operation" }, 400);
    },
    ["run", fixture],
  );
  assert.deepEqual([submissions, polls, exports], [1, 5, 2]);
  assert.equal(JSON.parse(result.stdout).summary.value, 1496);
});
test("CLI can find an unconfirmed submission later using just the printed key", async (t) => {
  let key,
    submissions = 0,
    lookups = 0;
  const id = randomUUID();
  const service = (req, res) => {
    key ??= req.headers["idempotency-key"];
    assert.equal(req.headers["idempotency-key"], key);
    if (req.method === "POST" && req.url === "/v1/jobs") {
      submissions++;
      return req.socket.destroy();
    }
    assert.equal(req.url, "/v1/receipt");
    lookups++;
    if (req.method === "POST") return req.socket.destroy();
    assert.equal(req.method, "GET");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id, duplicate: true, status: "succeeded" }));
  };
  await assert.rejects(
    run(t, service, ["submit", fixture], ""),
    (e) =>
      e.code === 1 &&
      !!key &&
      e.stderr.includes("npm run -s aw -- receipt " + key),
  );
  assert.deepEqual([submissions, lookups], [3, 1]);
  const found = await run(t, service, ["receipt", key], "");
  assert.equal(JSON.parse(found.stdout).id, id);
  assert.deepEqual([submissions, lookups], [3, 2]);
});
test("CLI keeps operator-provided receipt keys out of errors and URLs", async (t) => {
  const key = "user-provided-test-key";
  await assert.rejects(
    run(
      t,
      (req, res) => {
        assert.equal(req.url, "/v1/jobs");
        assert.equal(req.headers["idempotency-key"], key);
        res.writeHead(503, {
          "Retry-After": "60",
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ error: "Controller unavailable" }));
      },
      ["submit", fixture],
      key,
    ),
    (e) =>
      e.code === 1 &&
      e.stderr.includes("aw -- receipt") &&
      !e.stderr.includes(key),
  );
});
test("CLI watch reports its resume command when a longer outage needs operator attention", async (t) => {
  const id = randomUUID();
  let calls = 0;
  await assert.rejects(
    run(
      t,
      (req, res) => {
        calls++;
        res.writeHead(503, {
          "Retry-After": "60",
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ error: "Controller unavailable" }));
      },
      ["watch", id],
    ),
    (e) => e.code === 1 && e.stderr.includes("watch " + id),
  );
  assert.equal(calls, 1);
});
