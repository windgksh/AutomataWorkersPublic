// Disposable standard TLS certificates for local integration rehearsals.
// No installed identities are read. Files never leave the private test folder.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  workspaceGateway,
  workspaceClient,
  settings,
} from "../app/cli/workspace-gateway.mjs";
export const people = {
  writer: { workspace: "alpha", member: "alex", role: "builder" },
  peer: { workspace: "alpha", member: "pat", role: "builder" },
  reviewer: { workspace: "alpha", member: "kim", role: "reviewer" },
  other: { workspace: "beta", member: "alex", role: "builder" },
  outsider: { workspace: "beta", member: "kim", role: "reviewer" },
};
export async function listenLocal(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
export function labCertificates() {
  const dir = mkdtempSync(join(tmpdir(), "aw-workspaces-"));
  const close = () => rmSync(dir, { recursive: true, force: true });
  const openssl = (args) =>
    execFileSync("openssl", args, {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
    });
  try {
    openssl([
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-keyout",
      "authority.key",
      "-out",
      "authority.pem",
      "-days",
      "1",
      "-subj",
      "/CN=AW temporary test authority",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ]);
    for (const [i, member] of [
      "gateway",
      ...Object.keys(people),
      "unenrolled",
    ].entries()) {
      const key = member + ".key",
        csr = member + ".csr",
        cert = member + ".pem";
      openssl([
        "req",
        "-new",
        "-nodes",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-keyout",
        key,
        "-out",
        csr,
        "-subj",
        "/CN=" + member,
      ]);
      writeFileSync(
        join(dir, "extension"),
        "basicConstraints=critical,CA:FALSE\nextendedKeyUsage=" +
          (i ? "clientAuth" : "serverAuth\nsubjectAltName=IP:127.0.0.1") +
          "\n",
      );
      openssl([
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        "authority.pem",
        "-CAkey",
        "authority.key",
        "-set_serial",
        String(10 + i),
        "-days",
        "1",
        "-out",
        cert,
        "-extfile",
        "extension",
      ]);
    }
    const config = (id, port = 9999, fields = {}) => {
      const path = join(dir, id + ".json");
      writeFileSync(
        path,
        JSON.stringify({
          cert: id + ".pem",
          key: id + ".key",
          ca: "authority.pem",
          port,
          host: "127.0.0.1",
          ...fields,
        }),
      );
      return settings(path, id === "gateway" ? "serve" : "connect");
    };
    return { dir, close, config };
  } catch (e) {
    close();
    throw e;
  }
}

export async function workspaceLab(operatorPort, identities = people) {
  const fixtures = labCertificates();
  const servers = [];
  const close = async () => {
    for (const s of servers.reverse()) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }
    fixtures.close();
  };
  try {
    const config = fixtures.config("gateway", 9999, {
      operatorPort,
      members: Object.entries(identities).map(([id, a]) => ({
        ...a,
        cert: id + ".pem",
      })),
    });
    const hub = workspaceGateway(config);
    servers.push(hub);
    const port = await listenLocal(hub);
    const addresses = {};
    for (const id of [...Object.keys(people), "unenrolled"]) {
      const client = workspaceClient(fixtures.config(id, port));
      servers.push(client);
      addresses[id] = "http://127.0.0.1:" + (await listenLocal(client));
    }
    const read = async (id, path, body, key, headers = {}) => {
      const response = await fetch(addresses[id] + "/v1/" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(key ? { "Idempotency-Key": key } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      const data = response.headers
        .get("Content-Type")
        ?.includes("application/json")
        ? await response.json()
        : await response.text();
      return { status: response.status, data };
    };
    return { hub, port, config, addresses, read, close };
  } catch (e) {
    await close();
    throw e;
  }
}
