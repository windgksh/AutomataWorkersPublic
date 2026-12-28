import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

export function respond(req, res, status, body, type = "application/json") {
  let data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.setHeader(
    "Content-Type",
    type + (type === "font/woff2" ? "" : "; charset=utf-8"),
  );
  if (
    data.length > 2048 &&
    /\bgzip\b/.test(req.headers["accept-encoding"] || "")
  ) {
    data = gzipSync(data, { level: 3 });
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
  }
  res.setHeader("Content-Length", data.length);
  res.writeHead(status);
  res.end(data);
}

export function localRequest(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; connect-src 'self'",
  );
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  const { host, origin } = req.headers;
  return (
    /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host || "") &&
    (!origin || origin === "http://" + host) &&
    !["cross-site", "same-site"].includes(req.headers["sec-fetch-site"])
  );
}

// The operator can supply only the exact immutable files named by the
// controller. Include lengths so two adjacent assets cannot share a boundary.
export function assetRevision(assets) {
  const sum = createHash("sha256");
  for (const [path, [type, body]] of assets) {
    sum.update(JSON.stringify([path, type, body.length]));
    sum.update(body);
  }
  return sum.digest("hex");
}
