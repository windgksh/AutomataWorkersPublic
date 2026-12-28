// Start either a credential-free third voter or an isolated copy of the main.
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { openVoter } from "../../app/ha/voter.mjs";
import { Member } from "../../app/ha/member.mjs";
import { Database } from "./postgres.mjs";
import { loseFirstSyncReplies, loseTwoRenewals } from "./seal-drill.mjs";

const create = process.argv[3] === "create";
const witness = process.argv[2] === "witness";
const root = process.cwd();
const file = witness
  ? root + "/vote.json"
  : process.env.CREDENTIALS_DIRECTORY + "/plan";
const cfg = JSON.parse(readFileSync(file, "utf8"));
const { cluster, id } = cfg;
const saved = witness ? root : process.env.STATE_DIRECTORY;
const run = process.env.RUNTIME_DIRECTORY;
const label = "aw-ha-" + cluster;
if (
  !/^[0-9a-f]{12}$/.test(cluster) ||
  process.getuid() === 0 ||
  (witness
    ? id !== 3 || cfg.passwords
    : ![1, 2].includes(id) ||
      root !== "/var/tmp/" + label ||
      saved !== "/var/lib/" + label ||
      run !== "/run/" + label) ||
  statSync(saved).uid !== process.getuid() ||
  statSync(saved).mode & 0o077
)
  throw Error("Private drill directory required");
process.umask(0o077);
const voter = await openVoter(
  cfg,
  saved + "/vote-state.json",
  create,
  cfg.traceRenewals === true && !witness
    ? (term, link) => event("renew-link", term, link)
    : undefined,
);

function event(name, term = null, link = undefined) {
  appendFileSync(
    saved + "/changes.jsonl",
    JSON.stringify({ at: Date.now(), name, term, link }) + "\n",
  );
}

const evidence = (e) => ({
  lease: e.lease,
  deadline: e.deadline,
  wallEnd: e.wallEnd,
});
class Service {
  renewals = 0;
  ready() {
    return this.running() && this.up;
  }
  running() {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }
  start(e) {
    if (!e.valid() || !e.stamp || this.running())
      throw Error("Missing primary proof");
    this.up = false;
    const child = fork(root + "/app/main/server.mjs", [], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      cwd: run,
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        RUNTIME_DIRECTORY: run,
        PGHOST: run,
        PGPORT: String(cfg.pgPorts[id]),
        PGDATABASE: "postgres",
        PGUSER: "aw_lab",
        PGPASSWORD: cfg.passwords.app,
        AW_LOCAL_QUEUE: "0",
        AW_REDIS: run + "/redis.sock",
        AW_MODEL_SOCKET: run + "/no-model.sock",
        AW_WRITER_PROOF: JSON.stringify(evidence(e)),
      },
    });
    this.child = child;
    child.stdout.on("data", (data) => {
      if (child === this.child && data.toString().includes("Main ready")) {
        this.up = true;
        event("app-ready");
      }
    });
    child.stderr.on("data", (data) => appendFileSync(saved + "/app.log", data));
    child.on("error", () => {
      if (child === this.child) this.stop();
    });
    child.on("exit", () => {
      if (child === this.child) {
        this.child = null;
        this.up = false;
      }
      event("app-exit");
    });
  }
  extend(e) {
    if (this.running() && this.child.connected && e.valid()) {
      this.child.send(evidence(e));
      this.renewals++;
      this.probe?.extended(e.lease);
    }
  }
  stop() {
    if (this.child) {
      this.child.kill("SIGKILL");
      this.child = null;
    }
    this.up = false;
  }
}

async function main() {
  const db = new Database(cfg, root, run, saved);
  const redis = spawn(
    root + "/packages/usr/bin/redis-server",
    [
      "--port",
      "0",
      "--unixsocket",
      run + "/redis.sock",
      "--unixsocketperm",
      "700",
      "--save",
      "",
      "--appendonly",
      "no",
      "--maxmemory",
      "32mb",
      "--dir",
      run,
    ],
    { env: db.env, stdio: "ignore" },
  );
  redis.on("exit", () => process.exit(1));
  const service = new Service();
  let call = voter.call;
  if (cfg.dropSealReplies === true && id === 2)
    call = loseFirstSyncReplies(id, call, event);
  if (cfg.dropRenewReplies === true && id === 2) {
    service.probe = loseTwoRenewals(
      id,
      call,
      event,
      () => member.status().sync,
    );
    call = service.probe.call;
  }
  const member = new Member({
    id,
    call,
    database: db,
    service,
    event: (name) => event(name, member.status().term),
  });
  const health = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health")
      return res.writeHead(404).end();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ...member.status(), renewals: service.renewals }));
  });
  health.listen(cfg.api, "127.0.0.1");
  await once(health, "listening");
  await db.init(create);
  event("boot");
  setInterval(() => member.watch(), 100).unref();
  for (;;) {
    try {
      await member.tick();
      await delay(450);
    } catch (error) {
      // The published timeline never carries raw database errors.
      const category =
        new Map([
          ["Lease no longer valid", "lease-expired"],
          ["Cannot seal data generation", "seal-refused"],
          ["Database changed generation", "db-generation"],
        ]).get(error.message) ?? "tick-error";
      event(category, member.status().term);
      // Raw database errors stay inside the transient state directory.
      appendFileSync(saved + "/member.log", String(error.stack) + "\n");
      await delay(1200);
    }
  }
}
if (!witness) await main();
