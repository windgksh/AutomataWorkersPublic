// Fetch in a credential-free child. Do not invoke npm, honor registry
// overrides, follow redirects, extract to disk, or run project scripts.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { entriesSync } from "tar";
import { requireThat } from "../shared/input.mjs";
import { packagePins } from "../shared/node-packages.mjs";

const limit = 1024 * 1024;
const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
export function inspectArchive(pin, bytes) {
  const [{ name, version, integrity, include }] = packagePins([pin]);
  requireThat(bytes.length <= limit, "Package archive too large");
  const sri = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  requireThat(sri === integrity, "npm integrity mismatch for " + name);
  const data = gunzipSync(bytes, { maxOutputLength: 4 * limit });
  requireThat(
    !data.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])),
    "Nested archive",
  );
  const files = [],
    found = new Set();
  for (const entry of entriesSync(data, { strict: true })) {
    if (!entry.path.startsWith("package/")) continue;
    const path = entry.path.slice("package/".length);
    if (!include.includes(path)) continue;
    requireThat(
      !found.has(path) &&
        entry.type === "File" &&
        entry.size > 0 &&
        entry.size <= 128 * 1024,
      "Expected unique regular npm package file",
    );
    const raw = entry.bytes();
    requireThat(raw.byteLength === entry.size, "Short npm package file");
    found.add(path);
    files.push({ path, content: utf8.decode(raw) });
  }
  requireThat(
    files.length === include.length,
    "Missing npm package files for " + name,
  );
  return { name, version, integrity, files };
}
async function download(pin) {
  const { name, version } = pin;
  const source =
    "https://registry.npmjs.org/" +
    name +
    "/-/" +
    name.split("/").at(-1) +
    "-" +
    version +
    ".tgz";
  const r = await fetch(source, {
    redirect: "error",
    signal: AbortSignal.timeout(18000),
    headers: { "accept-encoding": "identity" },
  });
  requireThat(
    r.ok && r.body && Number(r.headers.get("content-length")) <= limit,
    "Cannot fetch " + name + "@" + version,
  );
  const chunks = [];
  let total = 0;
  for await (const chunk of r.body) {
    total += chunk.length;
    requireThat(total <= limit, "Package archive too large");
    chunks.push(chunk);
  }
  return inspectArchive(pin, Buffer.concat(chunks));
}
export function importPackages(pins) {
  if (pins === undefined) return {};
  const checked = packagePins(pins);
  const { packages, error } = JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      input: JSON.stringify(checked),
      env: {},
      timeout: 90000,
      maxBuffer: 2 * limit,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    }),
  );
  requireThat(
    !error && packages?.length === checked.length,
    error || "Incomplete package set",
  );
  return { packages };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const pins = packagePins(JSON.parse(readFileSync(0, "utf8"))),
      packages = [];
    let total = 0;
    for (let i = 0; i < pins.length; i += 3) {
      for (const pkg of await Promise.all(pins.slice(i, i + 3).map(download))) {
        total += Buffer.byteLength(JSON.stringify(pkg));
        requireThat(total <= 384 * 1024, "Selected packages exceed job limit");
        packages.push(pkg);
      }
    }
    process.stdout.write(JSON.stringify({ packages }));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        error: String(e.message).slice(0, 180) || "Cannot import npm packages",
      }),
    );
  }
}
