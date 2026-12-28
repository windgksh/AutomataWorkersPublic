// The gateway runs next to a trusted operator tunnel. A team client has a
// separate TLS certificate and only connects to this restricted listener.
import http from "node:http";
import https from "node:https";
import { X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isIP } from "node:net";
import { localRequest, respond } from "../shared/http.mjs";
import { reviewAssets } from "./review-assets.mjs";
import { principal, controllerPath } from "../shared/workspace.mjs";
import { integer, requireThat, RequestError } from "../shared/input.mjs";

const options = {
  requestTimeout: 18000,
  headersTimeout: 12000,
  keepAliveTimeout: 10000,
  maxHeaderSize: 8192,
};
const port = (n) => integer(n, 1024, 65535, "port");
const local = "127.0.0.1";
export function settings(file, mode) {
  const config = JSON.parse(readFileSync(file, "utf8"));
  const load = (name, secret = false) => {
    const path = resolve(dirname(file), name);
    const st = statSync(path);
    requireThat(st.isFile() && st.size <= 1048576, "Expected a PEM file");
    if (secret && process.platform !== "win32")
      requireThat(!(st.mode & 0o077), "Use a private key file with mode 0600");
    return readFileSync(path);
  };
  const tls = {
    key: load(config.key, true),
    cert: load(config.cert),
    ca: load(config.ca),
  };
  const remotePort = port(config.port);
  if (mode === "serve") {
    const bind = config.bind ?? local;
    requireThat(
      isIP(bind) && !["0.0.0.0", "::"].includes(bind),
      "Select a single interface",
    );
    const grants = config.members.map((m) => ({
      ...principal(m),
      cert: load(m.cert),
    }));
    return {
      tls,
      grants,
      bind,
      listen: remotePort,
      operatorPort: port(config.operatorPort ?? 8787),
    };
  }
  requireThat(
    mode === "connect" &&
      typeof config.host === "string" &&
      /^[a-zA-Z0-9.:_-]+$/.test(config.host),
    "Expected a gateway host",
  );
  return {
    tls,
    host: config.host,
    port: remotePort,
    bind: local,
    listen: port(config.localPort ?? 8788),
  };
}

export function memberMap(grants) {
  requireThat(
    Array.isArray(grants) && grants.length > 0 && grants.length <= 128,
    "Supply 1–128 client certificates",
  );
  const ids = new Map(),
    names = new Set();
  for (const grant of grants) {
    const actor = principal(grant);
    const cert = new X509Certificate(grant.cert);
    const key = actor.workspace + "/" + actor.member;
    requireThat(
      !cert.ca && !ids.has(cert.fingerprint256) && !names.has(key),
      "Each member needs one distinct client certificate",
    );
    ids.set(cert.fingerprint256, { actor, expires: Date.parse(cert.validTo) });
    names.add(key);
  }
  return ids;
}
function failure(req, res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  const known = error instanceof RequestError;
  if (!known) res.setHeader("Retry-After", "1");
  respond(req, res, known ? error.status : 503, {
    error: known ? error.message : "Workspace temporarily unavailable",
  });
}
function forward(req, res, target, path) {
  // Rebuild requests from a small allowlist. Never forward identity,
  // authorization, cookies, routing hints or client-supplied host headers.
  const headers = { "Content-Type": "application/json" };
  const key = req.headers["idempotency-key"];
  if (key !== undefined) {
    requireThat(/^[A-Za-z0-9_.:-]{1,96}$/.test(key), "Invalid Idempotency-Key");
    headers["Idempotency-Key"] = key;
  }
  const body = req.method === "POST";
  const bytes = Number(req.headers["content-length"] || 0);
  requireThat(
    !req.headers["transfer-encoding"] &&
      Number.isSafeInteger(bytes) &&
      bytes >= 0 &&
      (body || bytes === 0),
    "Supply a fixed request length",
    400,
  );
  requireThat(bytes <= 400 * 1024, "Request too large", 413);
  if (body) {
    requireThat(
      /^application\/json(?:\s*;.*)?$/i.test(req.headers["content-type"] || ""),
      "Send application/json",
      415,
    );
    headers["Content-Length"] = bytes;
  }
  const sender = target.tls ? https : http;
  const upstream = sender.request(
    {
      host: target.host,
      port: target.port,
      method: req.method,
      path,
      headers,
      ...(target.tls
        ? {
            ...target.tls,
            agent: false,
            rejectUnauthorized: true,
            minVersion: "TLSv1.3",
          }
        : { agent: false }),
      timeout: 20000,
    },
    (reply) => {
      for (const name of [
        "content-type",
        "content-length",
        "content-disposition",
        "retry-after",
      ])
        if (reply.headers[name]) res.setHeader(name, reply.headers[name]);
      res.writeHead(reply.statusCode);
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on("error", () => failure(req, res));
  upstream.on("timeout", () => upstream.destroy());
  req.on("error", () => upstream.destroy());
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}
export function workspaceGateway({ tls, grants, operatorPort }) {
  let members = memberMap(grants);
  const target = { host: local, port: port(operatorPort) };
  const server = https.createServer(
    {
      ...options,
      ...tls,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      handshakeTimeout: 10000,
    },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      try {
        const cert = req.socket.getPeerCertificate();
        const auth = members.get(cert?.fingerprint256);
        requireThat(
          !req.headers.origin &&
            req.socket.authorized &&
            auth &&
            auth.expires > Date.now(),
          "No active membership",
          403,
        );
        const path = controllerPath(auth.actor, req.method, req.url);
        forward(req, res, target, path);
      } catch (e) {
        failure(req, res, e);
      }
    },
  );
  // Lookup happens per request, including keep-alive connections.
  server.replaceMembers = (grants) => {
    members = memberMap(grants);
  };
  server.maxConnections = 96;
  return server;
}
export function workspaceClient({ tls, host, port: remote }) {
  const target = { tls, host, port: port(remote) };
  const files = reviewAssets();
  const server = http.createServer(options, (req, res) => {
    try {
      requireThat(localRequest(req, res), "Use the loopback workspace", 403);
      if (req.method === "GET" && files.has(req.url)) {
        const [type, body] = files.get(req.url);
        return respond(req, res, 200, body, type);
      }
      requireThat(
        ["GET", "POST"].includes(req.method) && req.url.startsWith("/v1/"),
        "Not found",
        404,
      );
      forward(req, res, target, req.url);
    } catch (e) {
      failure(req, res, e);
    }
  });
  server.maxConnections = 24;
  return server;
}
