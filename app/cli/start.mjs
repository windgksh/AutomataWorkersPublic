// Start the loopback adapter for this session. No login item or launch service.
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  readFileSync,
  openSync,
  closeSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
const abs = (rel) => fileURLToPath(new URL("../../" + rel, import.meta.url));
const pidFile = abs(".aw/console.pid"),
  entry = abs("app/cli/console.mjs");
const url = "http://127.0.0.1:" + Number(process.env.AW_PORT || 8787);
async function online() {
  try {
    const r = await fetch(url + "/v1/status", {
      redirect: "error",
      signal: AbortSignal.timeout(3500),
    });
    const h = await r.json();
    return (
      r.ok &&
      h.postgres?.online &&
      typeof h.worker?.online === "boolean" &&
      typeof h.redis?.online === "boolean"
    );
  } catch {
    return false;
  }
}
function ownPid() {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (cmd.endsWith(" " + entry)) return pid;
  } catch {}
}
const pid = ownPid();
if (process.argv.includes("--stop")) {
  if (pid) {
    process.kill(pid, "SIGTERM");
    console.log("Console stopped. Server jobs stay active.");
  } else console.log("No background console for this checkout.");
  rmSync(pidFile, { force: true });
  process.exit(0);
}
if (!(await online())) {
  if (!pid) {
    mkdirSync(abs(".aw"), { mode: 0o700, recursive: true });
    const fd = openSync(abs(".aw/console.log"), "a", 0o600);
    const child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: ["ignore", fd, fd],
      cwd: abs("."),
    });
    closeSync(fd);
    child.unref();
    writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
  }
  const limit = Date.now() + 28000;
  while (!(await online())) {
    if (!ownPid() || Date.now() > limit) {
      console.error(
        "Could not reach Automata Workers. Check .aw/console.log and your SSH keys.",
      );
      process.exit(1);
    }
    await wait(350);
  }
}
console.log("Automata Workers  " + url);
if (process.argv.includes("--open") && process.platform === "darwin")
  execFileSync("/usr/bin/open", [url]);
