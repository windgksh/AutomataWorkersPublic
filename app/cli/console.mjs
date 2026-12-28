// Local, loopback-only console. Never forwards a password, agent or general SSH tunnel.
import net from "node:net";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, rmSync } from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { consoleAdapter } from "./adapter.mjs";
const path = (relative) =>
  fileURLToPath(new URL("../../" + relative, import.meta.url));
const port = Number(process.env.AW_PORT || 8787);
const config = existsSync(path(".env"))
  ? parseEnv(readFileSync(path(".env"), "utf8"))
  : {};
const host = process.env.AW_MAIN_HOST || config.DEV_SERVER_1_HOST;
const sshPort = process.env.AW_MAIN_PORT || config.DEV_SERVER_1_PORT || "22";
if (
  !host ||
  !/^[a-zA-Z0-9_.:][\w.:-]*$/.test(host) ||
  !/^\d+$/.test(sshPort) ||
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535
)
  throw Error("Set AW_MAIN_HOST and check the ports. See the setup guide.");
if (!["operator", "known_hosts"].every((f) => existsSync(path(".aw/" + f))))
  throw Error("Missing .aw/operator or .aw/known_hosts");
const control = path(".aw/c-" + process.pid);
if (Buffer.byteLength(control) > 86)
  throw Error("Use a shorter project path for the SSH control socket.");
const env = { PATH: "/usr/bin:/bin", LANG: "C" };
const common = [
  "-F",
  "/dev/null",
  "-T",
  "-oBatchMode=yes",
  "-oIdentitiesOnly=yes",
  "-oStrictHostKeyChecking=yes",
  "-oUserKnownHostsFile=" + path(".aw/known_hosts"),
  "-oServerAliveInterval=10",
  "-oServerAliveCountMax=3",
  "-oConnectTimeout=8",
  "-oLogLevel=ERROR",
  "-i",
  path(".aw/operator"),
  "-S",
  control,
  "-p",
  sshPort,
];
const user = "aw-bridge@" + host;
const clients = new Set();
const sockets = new Set();
const bridgePath = control + ".http";
let assets;
try {
  const { webAssets } = await import("../main/assets.mjs");
  assets = webAssets();
} catch {
  // A minimal operator checkout can still use the original SSH asset path.
  console.info("Loading console assets from the controller.");
}
const listen = consoleAdapter(bridgePath, assets);
const bridge = net.createServer({ allowHalfOpen: true }, (socket) => {
  socket.on("error", () => socket.destroy());
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  if (!existsSync(control) || clients.size >= 20) {
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }
  // Leave headroom below OpenSSH's session limit when multiple local tabs
  // load concurrently. Extra connections use the same restricted identity.
  const args =
    clients.size < 8 ? common : common.map((v) => (v === control ? "none" : v));
  const ssh = spawn("/usr/bin/ssh", [...args, user], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  clients.add(ssh);
  ssh.on("close", () => {
    clients.delete(ssh);
    socket.end();
  });
  ssh.on("error", () => socket.destroy());
  socket.on("close", () => {
    ssh.stdin.destroy();
    ssh.kill();
  });
  socket.on("error", () => ssh.kill());
  ssh.stdin.on("error", () => socket.destroy());
  ssh.stdout.on("error", () => socket.destroy());
  socket.pipe(ssh.stdin);
  ssh.stdout.pipe(socket);
});
let master,
  done = false;
function shutdown(code = 0) {
  if (done) return;
  done = true;
  listen.close();
  listen.closeAllConnections();
  bridge.close();
  for (const socket of sockets) socket.destroy();
  for (const s of clients) s.kill();
  master?.kill();
  rmSync(control, { force: true });
  process.exitCode = code;
}
process.on("SIGTERM", () => shutdown());
process.on("SIGINT", () => shutdown());
function onError(err) {
  console.error("Console", err.code);
  shutdown(1);
}
listen.on("error", onError);
bridge.on("error", onError);
async function connect() {
  let attempts = 0;
  while (!done) {
    rmSync(control, { force: true });
    master = spawn("/usr/bin/ssh", [...common, "-M", "-N", user], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let error = "SSH disconnected",
      ended = false;
    master.stderr.on("data", (buf) => {
      for (const m of [
        "Permission denied",
        "Connection timed out",
        "Host key verification failed",
        "Connection refused",
        "too long",
        "No such file",
        "invalid format",
      ])
        if (buf.toString().includes(m)) error = m;
    });
    const finished = new Promise((resolve) =>
      master.once("close", () => {
        ended = true;
        resolve();
      }),
    );
    master.on("error", () => {
      error = "Could not start /usr/bin/ssh";
    });
    for (let i = 0; i < 180 && !done && !ended && !existsSync(control); i++)
      await wait(90);
    if (!done && !ended && existsSync(control)) {
      if (!listen.listening)
        listen.listen(port, "127.0.0.1", () =>
          console.info("Automata Workers  http://127.0.0.1:" + port),
        );
      attempts = 0;
    } else master.kill();
    await finished;
    if (!done) {
      console.error(error);
      if (++attempts >= 8) {
        shutdown(1);
        return;
      }
      await wait(Math.min(1500 * attempts, 8000));
    }
  }
}
rmSync(bridgePath, { force: true });
bridge.listen(bridgePath, () => {
  void connect();
});
