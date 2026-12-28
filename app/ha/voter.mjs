import { X509Certificate, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { dirname } from "node:path";
import { checkServerIdentity } from "node:tls";
import { initial, monotonic, Voter, voters } from "./lease.mjs";

export function durableWrite(path, value) {
  const tmp = path + "." + randomUUID();
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dir = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function journal(file, id, cluster, create = false) {
  if (!voters.includes(id) || !/^[a-f0-9]{12}$/.test(cluster))
    throw Error("Invalid quorum member");
  const save = (state) => durableWrite(file, { id, cluster, state });
  if (create) {
    // Initialization is a separate, create-only operation. Missing, corrupt
    // or misplaced journals on a later boot must never yield a fresh vote.
    closeSync(openSync(file, "wx", 0o600));
    save(initial());
  }
  const row = JSON.parse(readFileSync(file, "utf8"));
  if (row.id !== id || row.cluster !== cluster)
    throw Error("Wrong voter journal");
  return new Voter({ id, state: row.state, save });
}

const peerName = (id) => "voter-" + id + ".automata.invalid";
const timeout = 1450;
async function read(stream) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 3072) throw Error("Oversize message");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

// Certificates bind votes to fixed identities, even over a loopback relay.
// The third participant has no database, guest or operator credentials.
export async function openVoter(config, file, create, observe) {
  const { id, cluster, ports, certs, key } = config;
  const certsById = new Map(
    voters.map((v) => [v, new X509Certificate(certs[v])]),
  );
  if (new Set([...certsById.values()].map((x) => x.fingerprint256)).size !== 3)
    throw Error("Three distinct voter identities required");
  const tls = {
    cert: certs[id],
    key,
    ca: voters.map((i) => certs[i]),
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
  };
  let vote;
  const server = https.createServer(
    {
      ...tls,
      requestCert: true,
      handshakeTimeout: 3000,
      requestTimeout: 3500,
      headersTimeout: 3000,
      keepAliveTimeout: 8000,
    },
    async (req, res) => {
      try {
        const remote = req.socket.getPeerCertificate().raw;
        const caller = [1, 2].find((i) => certsById.get(i).raw.equals(remote));
        if (!caller || !vote || req.method !== "POST" || req.url !== "/vote")
          throw Error("Invalid sender");
        const body = await read(req);
        if (body.cluster !== cluster) throw Error("Wrong group");
        const answer = vote.handle(caller, body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
      } catch {
        res.writeHead(403).end();
      }
    },
  );
  server.listen({ host: "127.0.0.1", port: ports[id], exclusive: true });
  await once(server, "listening");
  try {
    vote = journal(file, id, cluster, create);
  } catch (e) {
    server.close();
    throw e;
  }
  // A request-specific identity callback can make Node create a fresh
  // connection for every ballot. Keep each trust decision and its socket
  // pool on the same per-peer agent, even when every tunnel uses loopback.
  const agents = new Map();
  for (const peer of voters) {
    if (peer === id) continue;
    const name = peerName(peer);
    const expected = certsById.get(peer).raw;
    agents.set(
      peer,
      new https.Agent({
        ...tls,
        servername: name,
        keepAlive: true,
        maxSockets: 4,
        maxCachedSessions: 0,
        checkServerIdentity(host, cert) {
          if (host !== name || !expected.equals(cert.raw))
            return Error("Unexpected voter certificate");
          return checkServerIdentity(name, cert);
        },
      }),
    );
  }
  const call = (peer, request) => {
    if (peer === id) return vote.handle(id, request);
    const agent = agents.get(peer);
    if (!agent) throw Error("Unknown voter");
    const timing =
      observe && request.op === "renew"
        ? { start: monotonic(), reused: false, tlsMs: null }
        : null;
    const result = new Promise((resolve, reject) => {
      const req = https.request(
        {
          agent,
          hostname: "127.0.0.1",
          port: ports[peer],
          servername: peerName(peer),
          path: "/vote",
          method: "POST",
          signal: AbortSignal.timeout(timeout),
        },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            reject(Error("Rejected by voter"));
          } else read(response).then(resolve, reject);
        },
      );
      if (timing)
        req.once("socket", (socket) => {
          // Node may hand a busy agent's socket directly to a queued
          // request without passing through its free-socket list.
          timing.reused = req.reusedSocket || socket.authorized === true;
          if (timing.reused) timing.tlsMs = 0;
          else
            socket.once("secureConnect", () => {
              timing.tlsMs = monotonic() - timing.start;
            });
        });
      req.on("error", reject);
      req.end(JSON.stringify({ ...request, cluster }));
    });
    // The optional lab observer never receives a certificate, ballot, DB
    // position or error text. A diagnostic failure cannot change a vote.
    if (timing) {
      const record = (outcome) =>
        observe(request.lease.term, {
          peer,
          reused: timing.reused,
          tlsMs: timing.tlsMs,
          elapsedMs: monotonic() - timing.start,
          outcome,
        });
      result
        .then(
          (reply) => record(reply?.granted === true ? "granted" : "denied"),
          (error) => record(error?.code === "ABORT_ERR" ? "timeout" : "error"),
        )
        .catch(() => {});
    }
    return result;
  };
  return {
    call,
    port: server.address().port,
    inspect: () => vote.inspect(),
    close() {
      for (const agent of agents.values()) agent.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}
