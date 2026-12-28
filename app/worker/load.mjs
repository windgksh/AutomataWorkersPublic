// Host-wide counters, including the database and Virtax guests. No per-process
// polling and no per-VM agent. Missing PSI never masquerades as an idle CPU.
import { readFileSync } from "node:fs";
import { hostMemory } from "./budget.mjs";

const read = (file) => readFileSync("/proc/" + file, "utf8");
const natural = (x) => Number.isSafeInteger(x) && x >= 0;

function some(text) {
  return Number(/^some\s+[^\n]*\btotal=(\d+)\s*$/m.exec(text)?.[1]);
}

export function counters(load = read) {
  const stat = load("stat");
  const line = stat.split("\n", 1)[0].trim().split(/\s+/);
  const cpus = stat.match(/^cpu\d+\s/gm)?.length;
  // user and nice already include guest and guest_nice. iowait and stolen
  // time consume part of the interval but do not count as useful CPU work.
  const ticks = line.slice(1, 9).map(Number);
  const cpu = some(load("pressure/cpu"));
  const memory = some(load("pressure/memory"));
  const { availableMiB, reserveMiB } = hostMemory(load("meminfo"));
  if (
    line[0] !== "cpu" ||
    !cpus ||
    ticks.length !== 8 ||
    ![...ticks, cpu, memory].every(natural)
  )
    throw Error("invalid_host_load");
  return { cpus, ticks, cpu, memory, availableMiB, reserveMiB };
}

const percent = (n, total) => Math.round((10000 * n) / total) / 100;

export function difference(a, b, spanUs) {
  if (
    !natural(spanUs) ||
    spanUs < 500000 ||
    spanUs > 2000000 ||
    a.cpus !== b.cpus
  )
    return null;
  const delta = b.ticks.map((n, i) => n - a.ticks[i]);
  const total = delta.reduce((x, y) => x + y, 0);
  const [user, nice, sys, , , irq, soft, steal] = delta;
  const cpu = b.cpu - a.cpu,
    memory = b.memory - a.memory;
  // Linux iowait can move backwards. Discard discontinuities and rebase.
  // PSI and the monotonic clock are read one after the other, not atomically.
  if (
    !total ||
    ![...delta, cpu, memory].every(natural) ||
    Math.max(cpu, memory) > spanUs + 20000
  )
    return null;
  const stall = Math.min(spanUs, cpu);
  return {
    cpus: b.cpus,
    spanUs,
    busy: percent(user + nice + sys + irq + soft, total),
    steal: percent(steal, total),
    waitUs: stall,
    wait: percent(stall, spanUs),
    memory: percent(Math.min(memory, spanUs), spanUs),
    freeMiB: Math.max(0, b.availableMiB - b.reserveMiB),
  };
}

export class LoadSampler {
  constructor(load = read, now = () => Math.floor(performance.now() * 1000)) {
    this.load = load;
    this.now = now;
    this.sample = null;
    this.seq = 0;
  }
  poll() {
    const at = this.now();
    const span = at - this.at;
    if (span >= 0 && span < 500000) return this.sample;
    this.at = at;
    try {
      const next = counters(this.load);
      const value = this.previous && difference(this.previous, next, span);
      this.previous = next;
      this.sample = value ? { ...value, seq: ++this.seq } : null;
    } catch {
      this.previous = null;
      this.sample = null;
    }
    return this.sample;
  }
}
