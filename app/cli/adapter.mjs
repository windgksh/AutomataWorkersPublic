import http from "node:http";
import { assetRevision, localRequest, respond } from "../shared/http.mjs";

const requestHeaders = [
  "host",
  "origin",
  "sec-fetch-site",
  "accept-encoding",
  "content-type",
  "content-length",
  "idempotency-key",
];
const responseHeaders = [
  "content-type",
  "content-encoding",
  "content-length",
  "content-disposition",
  "retry-after",
  "vary",
  "x-automata-ui",
];
const pick = (headers, names) =>
  Object.fromEntries(
    names.filter((k) => headers[k] !== undefined).map((k) => [k, headers[k]]),
  );

// The SSH side of this adapter has one fixed Unix socket destination. Never
// cache API responses, accept a caller-provided upstream or retry a write.
export function consoleAdapter(socketPath, assets = new Map()) {
  const revision = assets.size ? assetRevision(assets) : null;
  let matched = false;
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 7,
    maxFreeSockets: 3,
    timeout: 140000,
  });
  const server = http.createServer(
    {
      requestTimeout: 18000,
      headersTimeout: 12000,
      keepAliveTimeout: 70000,
    },
    (req, res) => {
      if (!localRequest(req, res))
        return respond(req, res, 403, { error: "Use the local SSH console." });
      const get = req.method === "GET";
      if ((!get && req.method !== "POST") || !/^\/(?![\/\\])/.test(req.url))
        return respond(req, res, 404, { error: "Not found" });
      const path = req.url.split("?", 1)[0];
      const entry = get && path === "/";
      // The HTML always comes through SSH. An older or different release
      // naturally falls back to controller-served modules, styles and fonts.
      if (entry) matched = false;
      if (
        get &&
        !entry &&
        matched &&
        !path.startsWith("/v1/") &&
        assets.has(path)
      ) {
        const [type, bytes] = assets.get(path);
        res.setHeader("X-Automata-Asset", "local");
        return respond(req, res, 200, bytes, type);
      }
      const unavailable = () => {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) return res.destroy();
        res.setHeader("Retry-After", "1");
        respond(req, res, 503, { error: "Control plane unavailable" });
      };
      const upstream = http.request(
        {
          socketPath,
          agent,
          method: req.method,
          path: req.url,
          headers: pick(req.headers, requestHeaders),
          timeout: req.url === "/v1/plan" ? 130000 : 25000,
        },
        (reply) => {
          if (entry)
            matched =
              !!revision &&
              reply.statusCode === 200 &&
              reply.headers["x-automata-ui"] === revision;
          res.writeHead(reply.statusCode, pick(reply.headers, responseHeaders));
          reply.on("error", unavailable);
          reply.pipe(res);
        },
      );
      upstream.on("timeout", () => upstream.destroy(Error("upstream_timeout")));
      upstream.on("error", unavailable);
      req.on("error", () => upstream.destroy());
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    },
  );
  server.on("close", () => agent.destroy());
  return server;
}
