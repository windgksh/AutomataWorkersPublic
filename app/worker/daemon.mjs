import { spawn } from "node:child_process";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Runtime } from "./virtax.mjs";
import { LoadSampler } from "./load.mjs";
import { ResourceMonitor } from "./reclamation.mjs";
import { RustPool } from "./pool.mjs";
import { MemoryBudget, hostMemory } from "./budget.mjs";
import { sameLimits } from "../shared/limits.mjs";
import { frames, send, uuid } from "../shared/wire.mjs";
import { workerInstance } from "./instance.mjs";
import { ServiceFleet } from "./service-fleet.mjs";

const slots = Number(process.env.AW_SLOTS || 8);
const local = process.env.AW_LOCAL_QUEUE === "1";
const instance = workerInstance(process.env);
const host = process.env.AW_MAIN_HOST;
const port = process.env.AW_MAIN_PORT;
if (
  (!local && (!host || !/^[\da-z_.:-]+$/i.test(host) || !/^\d+$/.test(port))) ||
  !Number.isInteger(slots) ||
  slots < 1 ||
  slots > 8
)
  throw Error("Worker configuration");
let runtime, boot, monitor, services;
const active = new Map(),
  draining = new Set(),
  events = [];
let sentCount = 0,
  wake,
  hotUntil = 0;
function notify(event) {
  events.push(event);
  wake?.();
}
async function park() {
  if (!events.length && !stopping) {
    const ms = active.size ? 95 : performance.now() < hotUntil ? 65 : 320;
    await new Promise((resolve) => {
      const resume = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
      const timer = setTimeout(resume, ms);
      wake = resume;
    });
  }
  // Batch simultaneous results without making an 8 ms hit wait a full poll.
  if (events.length && !stopping) await wait(3);
}
let connection,
  stopping = false,
  fatal = false,
  inventory = null,
  checking = null,
  failures = 0,
  pollInventory,
  lastCheck = 0;
function failClosed() {
  fatal = true;
  inventory = null;
  stop();
}
async function inspect() {
  if (checking || stopping || Date.now() - lastCheck < 2500) return;
  // Some management calls do not accept AbortSignal. Stop renewing leases if
  // the control API hangs and let systemd start a new boot with a full sweep.
  const watchdog = setTimeout(failClosed, 90000).unref();
  checking = monitor.inspect();
  try {
    inventory = await checking;
    if (!inventory.templateReady || (runtime.nodePoint && !inventory.nodeReady))
      throw Error("missing_template");
    failures = 0;
  } catch {
    inventory = null;
    if (++failures >= 3) failClosed();
  } finally {
    clearTimeout(watchdog);
    lastCheck = Date.now();
    checking = null;
  }
}
function stop() {
  if (stopping) return;
  stopping = true;
  wake?.();
  clearInterval(pollInventory);
  // Last resort when even the shutdown sweep cannot reach Virtax.
  setTimeout(() => process.exit(1), 45000).unref();
  connection?.kill();
  for (const { controller } of active.values()) controller.abort();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
function launch(task) {
  const lease = task.lease;
  if (
    !uuid(lease) ||
    active.has(lease) ||
    active.size >= Math.min(slots, runtime.budget.capacity)
  )
    throw Error("bad_assignment");
  const controller = new AbortController();
  const deadline =
    (task.runtime === "node" ? 225000 : 60000) +
    1000 * task.timeout * task.inputs.length;
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(deadline),
  ]);
  const watchdog = setTimeout(failClosed, deadline + 45000).unref();
  const progress = (event, data) => {
    // Coalesce adjacent notifications from fast subprocesses.
    if (
      event === "step" &&
      events.length > sentCount &&
      events.at(-1)?.event === "step" &&
      events.at(-1)?.lease === lease
    )
      events.pop();
    notify({ lease, event, data });
  };
  const running = runtime
    .run(task, signal, progress, (reply) => {
      draining.add(lease);
      notify({ lease, event: "done", reply });
    })
    .then((reply) => {
      if (draining.has(lease))
        notify({
          lease,
          event: "disposed",
          data: {
            reason: "fresh",
            cleanupMs: reply.metrics.cleanupMs,
            totalMs: reply.metrics.totalMs,
          },
        });
      else notify({ lease, event: "done", reply });
    })
    .catch((e) => {
      const why = controller.signal.aborted
        ? "cancelled"
        : signal.aborted
          ? "deadline"
          : ["cleanup_pending", "guest_incomplete"].includes(e.message)
            ? e.message
            : "worker_error";
      console.warn("task", why, e.failure?.code || e.name);
      if (!draining.has(lease))
        notify({
          lease,
          event: "done",
          why,
          reply: { metrics: e.metrics || {} },
        });
      if (!e.metrics?.reclaimed) {
        // Stop leasing and sweep the whole exclusive namespace on next boot.
        failClosed();
      }
    })
    .finally(() => {
      clearTimeout(watchdog);
      draining.delete(lease);
      active.delete(lease);
      hotUntil = performance.now() + 1500;
      if (!active.size) lastCheck = 0;
    });
  active.set(lease, { controller, running });
}
function openChannel() {
  if (local) {
    const peer = net.connect(instance.directory + "/queue.sock");
    return { stdin: peer, stdout: peer, kill: () => peer.destroy() };
  }
  const child = spawn(
    "/usr/bin/ssh",
    [
      "-F",
      "/dev/null",
      "-T",
      "-oBatchMode=yes",
      "-oIdentitiesOnly=yes",
      "-oStrictHostKeyChecking=yes",
      "-oHostKeyAlias=aw-primary",
      "-oUserKnownHostsFile=/etc/automata-workers/known_hosts",
      "-oConnectTimeout=7",
      "-oServerAliveInterval=5",
      "-oServerAliveCountMax=3",
      "-oLogLevel=ERROR",
      "-i",
      process.env.CREDENTIALS_DIRECTORY + "/key",
      "-p",
      port,
      "aw-bridge@" + host,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
    },
  );
  child.on("error", () => child.kill());
  child.stderr.on("data", (data) => {
    const reason = [
      "Permission denied",
      "Host key verification failed",
      "Connection refused",
      "No such file",
      "Connection timed out",
      "invalid format",
    ].find((s) => data.toString().includes(s));
    if (reason) console.warn("channel", reason);
  });
  return child;
}
async function channel(configOnly = false) {
  const child = openChannel();
  connection = child;
  child.stdin.on("error", () => child.kill());
  const lines = frames(child.stdout);
  async function exchange(msg) {
    const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
    try {
      send(child.stdin, msg);
      const reply = await lines.next();
      if (reply.done) throw Error("channel_closed");
      return reply.value;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    if (configOnly) {
      const result = await exchange({ op: "settings" });
      if (!Object.hasOwn(result, "limits")) throw Error("settings_unavailable");
      return result.limits;
    }
    const hello = await exchange({
      op: "hello",
      boot,
      slots,
      profile: runtime.profile,
    });
    if (!hello.ok) throw Error("hello_failed");
    const load = new LoadSampler();
    console.info("Connected to main. Slots", slots);
    while (!stopping) {
      const size = events.length;
      const responses = services?.replies.length ?? 0;
      sentCount = size;
      const pool = runtime.pool?.status() ?? null;
      const response = await exchange({
        op: "poll",
        load: load.poll(),
        leases: [...active.keys()].filter((lease) => !draining.has(lease)),
        draining: draining.size,
        headroom: runtime.budget.headroom(slots, active.size, pool?.deleting),
        limits: runtime.budget.report(),
        pool,
        events: events.slice(0, size),
        inventory,
        ...(services
          ? {
              services: services.report,
              serviceReplies: services.replies.slice(0, responses),
            }
          : {}),
      });
      // Acknowledge only the prefix actually sent. New completions can arrive in flight.
      events.splice(0, size);
      services?.replies.splice(0, responses);
      sentCount = 0;
      for (const id of response.cancel) active.get(id)?.controller.abort();
      if (stopping) break;
      if (response.services) services?.accept(response.services);
      if (response.serviceCalls) services?.dispatch(response.serviceCalls);
      for (const task of response.tasks) launch(task);
      if (
        !active.size &&
        !events.length &&
        !sameLimits(runtime.budget, response.limits)
      ) {
        const state = runtime.budget.resize(response.limits, runtime.pool);
        if (state === "recapture") return true;
        if (state === "applied") continue;
      }
      await park();
    }
  } finally {
    child.kill();
    connection = null;
  }
}
async function prepare(target) {
  const host = hostMemory();
  const limit = Number(process.env.AW_RUST_IDLE ?? slots);
  const ceilingMiB = Math.min(
    host.ceilingMiB,
    Number(process.env.AW_BUDGET_CEILING_MIB ?? host.ceilingMiB),
  );
  // Preserve the original total budget. A fresh installation uses that
  // budget for eight 256 MiB slots. Explicit and saved shapes take priority.
  const budgetMiB = Number(
    process.env.AW_BUDGET_MIB ??
      Math.min(
        ceilingMiB,
        (slots + limit) * Number(process.env.AW_MEMORY || 128),
      ),
  );
  const vmMiB = Number(
    process.env.AW_MEMORY ||
      (process.env.AW_NODE_PROJECTS !== "0" && budgetMiB >= slots * 256
        ? 256
        : 128),
  );
  const budget = new MemoryBudget(
    target ?? {
      vmMiB,
      budgetMiB,
      revision: 0,
    },
    ceilingMiB,
  );
  boot = randomUUID();
  runtime = new Runtime(instance.namespace, budget.vmMiB);
  monitor = new ResourceMonitor(runtime, active);
  inventory = null;
  failures = lastCheck = 0;
  const profile = await runtime.prepare({
    rust: process.env.AW_RUST !== "0",
    node: process.env.AW_NODE_PROJECTS !== "0",
  });
  runtime.budget = budget;
  if (instance.namespace === "automata-live")
    services = new ServiceFleet(local, () => budget);
  if (runtime.rustPoint && limit)
    runtime.pool = new RustPool(runtime, {
      limit,
      idleMs: Number(process.env.AW_POOL_IDLE_MS ?? 60000),
      onDispose: (lease, data) => notify({ lease, event: "disposed", data }),
      onFailure: failClosed,
    });
  await inspect();
  // Keep checking even while the SSH connection is down.
  if (!stopping) pollInventory = setInterval(inspect, 500).unref();
  console.info(
    "Ready point",
    profile.python,
    profile.memoryMiB,
    profile.setupMs,
    ["Python", profile.rust && "Rust", profile.node && "Node"]
      .filter(Boolean)
      .join(" + "),
  );
}
async function teardown() {
  clearInterval(pollInventory);
  await Promise.allSettled([...active.values()].map((v) => v.running));
  if (checking) await checking.catch(() => {});
  await services?.close();
  services = null;
  if (runtime) await runtime.close();
  runtime = null;
}
try {
  while (!stopping) {
    try {
      if (!runtime) {
        const target = await channel(true);
        if (stopping) break;
        try {
          await prepare(target);
        } catch (e) {
          failClosed();
          throw e;
        }
      }
      if (!stopping && (await channel())) {
        const timer = setTimeout(failClosed, 90000).unref();
        try {
          await teardown();
        } catch (e) {
          failClosed();
          throw e;
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      if (fatal) throw e;
      if (!stopping) {
        console.warn("reconnecting", e.code || e.name);
        await wait(1250);
      }
    }
  }
} catch (e) {
  console.error(
    "worker startup",
    e.failure?.code || e.name,
    String(e.message)
      .replace(/[^\w-].*$/s, "")
      .slice(0, 60),
  );
  fatal = true;
} finally {
  stop();
  await teardown().catch(() => {
    console.warn("worker sweep pending");
    fatal = true;
  });
  if (fatal) process.exitCode = 1;
}
