// One decision stream per worker connection. The main controls new leases,
// never the lifetime of a running guest. This live feedback state is transient.
const bounded = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const percent = (p) => Number.isFinite(p) && p >= 0 && p <= 100;
const ttl = 2500;
export function reading(s) {
  if (
    !s ||
    !bounded(s.seq, 1, Number.MAX_SAFE_INTEGER) ||
    !bounded(s.cpus, 1, 65536) ||
    !bounded(s.spanUs, 500000, 2000000) ||
    !bounded(s.waitUs, 0, s.spanUs) ||
    !bounded(s.freeMiB, 0, Number.MAX_SAFE_INTEGER) ||
    ![s.busy, s.wait, s.steal, s.memory].every(percent) ||
    Math.abs((100 * s.waitUs) / s.spanUs - s.wait) > 0.006 ||
    s.busy + s.steal > 100.02
  )
    return null;
  const { seq, cpus, spanUs, waitUs, busy, wait, memory, steal, freeMiB } = s;
  return { seq, cpus, spanUs, waitUs, busy, wait, memory, steal, freeMiB };
}

// Pressure must persist across independent windows. Counting poll responses
// here would let a 5ms completion burst masquerade as several seconds of load.
export class Admission {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.seq = 0;
    this.limit = 0;
    this.sample = null;
    this.at = -Infinity;
    this.changes = [];
    this.moves = 0;
    this.reset();
  }
  reset() {
    this.high = 0;
    this.recent = [];
    this.saturated = false;
    this.quietSince = null;
    this.next = -Infinity;
  }
  update(load, { adaptive, max, used, vmMiB, queued, available = true }) {
    const now = this.now();
    const next = reading(load);
    const fresh = next && next.seq > this.seq;
    if (fresh) {
      // A fresh receipt after a gap cannot complete an earlier streak.
      if (now - this.at > ttl || next.seq !== this.seq + 1) this.reset();
      this.at = now;
      this.seq = next.seq;
      this.sample = next;
    } else if (!next || next.seq !== this.seq || now - this.at > ttl) {
      this.sample = null;
    }
    const s = this.sample;
    const changed =
      this.adaptive !== adaptive || this.max !== max || this.vmMiB !== vmMiB;
    if (changed) {
      this.reset();
      this.adaptive = adaptive;
      this.max = max;
      this.vmMiB = vmMiB;
      this.limit = 0;
    }
    if (!adaptive) return this.set(max, "fixed");
    if (!s) {
      this.reset();
      return this.set(1, "sampling");
    }
    const baseline = Math.min(max, s.cpus);
    const memoryCap = Math.min(max, used + Math.floor(s.freeMiB / vmMiB));
    if (this.limit === 0 || this.reason === "sampling") {
      this.set(Math.min(baseline, Math.max(1, memoryCap)), "baseline");
    }
    if (memoryCap < this.limit || s.freeMiB < vmMiB) {
      this.reset();
      this.next = now + 2000;
      return this.set(Math.max(1, Math.min(memoryCap, this.limit)), "memory");
    }
    if (!available) {
      this.reset();
      return;
    }
    if (used || queued) this.quietSince = null;
    else this.quietSince ??= now;
    if (used >= this.limit) this.saturated = true;
    if (!fresh) return;
    const busy = this.saturated;
    this.saturated = false;
    const pressure =
      s.memory >= 2
        ? "memory"
        : s.steal >= 10
          ? "steal"
          : s.wait >= 65 || (s.busy >= 92 && s.wait >= 42)
            ? "cpu"
            : null;
    const spare = s.busy < 82 && s.wait < 15 && s.memory < 1 && s.steal < 4;
    this.high = pressure ? this.high + 1 : 0;
    // VM setup and disposal are bursty. Average the last few *contiguous*
    // saturated windows instead of requiring three individually quiet ones.
    if (!busy || !queued || pressure || s.steal >= 4 || s.memory >= 1)
      this.recent = [];
    else {
      this.recent.push(s);
      if (this.recent.length > 4) this.recent.shift();
    }
    if (now < this.next) return;
    if (this.high >= 2 && this.limit > 1) {
      const step =
        s.wait >= 65 || s.memory >= 5 ? Math.ceil(this.limit / 4) : 1;
      return this.move(Math.max(1, this.limit - step), pressure, now);
    }
    if (
      this.recent.length >= 3 &&
      this.limit < memoryCap &&
      s.busy < 92 &&
      s.wait < 42
    ) {
      const span = this.recent.reduce((t, v) => t + v.spanUs, 0);
      const used = this.recent.reduce((t, v) => t + v.busy * v.spanUs, 0);
      const stalled = this.recent.reduce((t, v) => t + v.waitUs, 0);
      if (used < 78 * span && stalled < 0.25 * span)
        return this.move(this.limit + 1, "demand", now);
    }
    if (spare && this.quietSince !== null && now - this.quietSince >= 5000) {
      // An idle worker creates no VM. Forget the previous workload's shape
      // before admitting a new burst, only while the host is actually quiet.
      const target = Math.min(baseline, memoryCap);
      if (this.limit !== target) this.move(target, "idle", now);
    }
  }
  // Only called for the first batch already committed by PostgreSQL.
  // Keep the live pressure guard active from the very next reading.
  start(offer) {
    if (
      !this.adaptive ||
      !offer ||
      (offer.reason !== "history" && offer.target >= this.limit) ||
      !bounded(offer.target, 1, this.max)
    )
      return;
    this.set(offer.target, offer.reason === "history" ? "history" : "baseline");
    this.recent = [];
    this.saturated = false;
    this.quietSince = null;
  }
  move(target, reason, now) {
    this.set(target, reason);
    this.high = 0;
    this.recent = [];
    this.next = now + 2000;
  }
  set(target, reason) {
    if (this.limit && this.limit !== target) {
      this.changes.push({
        index: ++this.moves,
        from: this.limit,
        to: target,
        reason,
        seq: this.seq,
      });
      if (this.changes.length > 12) this.changes.shift();
    }
    this.limit = target;
    this.reason = reason;
  }
  status(used) {
    const age = Math.max(0, Math.round(this.now() - this.at));
    const sample = this.sample && age <= ttl ? this.sample : null;
    const fallback = !!this.adaptive && !sample;
    const target = fallback ? 1 : this.limit;
    return {
      adaptive: this.adaptive,
      ceiling: this.max,
      target,
      excess: Math.max(0, used - target),
      reason: fallback ? "sampling" : this.reason,
      sample,
      ageMs: sample ? age : null,
      memoryHold: !!(this.adaptive && sample && sample.freeMiB < this.vmMiB),
      moves: this.moves,
      changes: this.changes.slice(),
    };
  }
}
