// This client runs in the operator's browser or CLI. Only the numbered
// measurements cross the API boundary. Join IDs and event times stay local.
export const limit = 256;
export const maxBytes = 2 * 1024 * 1024;
const check = (truth, why) => {
  if (!truth) throw Error(why);
};
const utf8 = new TextEncoder();
const label = (x) =>
  typeof x === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._:/-]{0,95}$/u.test(x);
const integer = (n, low, high) =>
  Number.isSafeInteger(n) && n >= low && n <= high;

// Accept explicit UTC offsets and preserve all nine fractional digits.
// Reject missing zones, normalized impossible dates and leap seconds.
export function instant(value) {
  const m =
    typeof value === "string" &&
    /^([1-9]\d{3}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!m) return null;
  const [, day, h, min, s, f = "", z] = m;
  const midnight = Date.parse(day + "T00:00:00Z");
  if (
    !Number.isFinite(midnight) ||
    new Date(midnight).toISOString().slice(0, 10) !== day ||
    z === "-00:00"
  )
    return null;
  const stamp = Date.parse(day + "T" + h + ":" + min + ":" + s + z);
  if (!Number.isFinite(stamp)) return null;
  const normalized = new Date(stamp).toISOString();
  if (normalized.length !== 24) return null;
  return normalized.slice(0, 20) + f.padEnd(9, "0") + "Z";
}
export function readLogs(input) {
  check(
    typeof input === "string" && utf8.encode(input).length <= maxBytes,
    "Expected up to 2 MiB of UTF-8 JSONL",
  );
  const rows = [];
  for (const [i, text] of input.split(/\r?\n/).entries()) {
    if (!text.trim()) continue;
    const line = i + 1;
    check(rows.length < limit, "Use at most " + limit + " events");
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw Error("Invalid JSON on line " + line);
    }
    const valid = (ok, key) => check(ok, "Invalid " + key + " on line " + line);
    valid(raw && typeof raw === "object" && !Array.isArray(raw), "record");
    const {
      requestId,
      service,
      event,
      seq = null,
      status = null,
      ms = null,
      level = "info",
    } = raw;
    const ts = instant(raw.ts);
    valid(ts, "ts");
    for (const [key, x] of Object.entries({ requestId, service, event }))
      valid(label(x), key);
    valid(seq === null || integer(seq, 0, Number.MAX_SAFE_INTEGER), "seq");
    valid(status === null || integer(status, 100, 599), "status");
    valid(ms === null || integer(ms, 0, 86400000), "ms");
    valid(["info", "warn", "error"].includes(level), "level");
    rows.push({ line, ts, requestId, service, event, seq, status, ms, level });
  }
  check(rows.length > 0, "No log events");
  return rows;
}

export const errorRule = "def run(item):\n    return 500 <= item < 600";
export const rulePrompt =
  "Return a boolean indicating if an integer HTTP response status is a server error. Use a single chained comparison from 500 inclusive to 600 exclusive.";
export function reviewed(source) {
  return (
    typeof source === "string" &&
    /^def run\(item\):\s+return 500\s*<=\s*item\s*<\s*600$/.test(source.trim())
  );
}
const eventHandler = `

def run(item):
    code, ms = item["status"], item["ms"]
    return {"line": item["line"],
            "error": item["level"] == "error" or (code is not None and server_error(code)),
            "slow": ms is not None and ms >= 1000,
            "timeout": code == 504}`;

const analysisSource = (rule) =>
  rule.trim().replace("def run(", "def server_error(") + eventHandler;

// The model may have used different spacing in an earlier accepted job.
// Recheck the exact handler and allow only a reviewed predicate as its prefix.
export function reviewedAnalysis(source) {
  if (typeof source !== "string" || !source.endsWith(eventHandler))
    return false;
  const predicate = source
    .slice(0, -eventHandler.length)
    .replace(/^def server_error\(/, "def run(");
  return reviewed(predicate) && analysisSource(predicate) === source;
}

export function logSpec(rows, rule = errorRule) {
  check(reviewed(rule), "Unreviewed classifier. No work submitted.");
  check(rows.length > 0 && rows.length <= limit, "Invalid input count");
  return {
    name: "Event timeline · isolated analysis",
    parallel: "auto",
    blockSize: 1,
    timeout: 3,
    runtime: "python",
    source: analysisSource(rule),
    items: rows.map(({ line, level, status, ms }) => ({
      line,
      level,
      status,
      ms,
    })),
  };
}
const order = (a, b) =>
  a.ts < b.ts
    ? -1
    : a.ts > b.ts
      ? 1
      : Number(a.seq === null) - Number(b.seq === null) ||
        (a.seq ?? 0) - (b.seq ?? 0) ||
        a.line - b.line;
const anomaly = (e) => e.error || e.slow || e.level === "warn";
function summarize(events, key) {
  const groups = new Map();
  for (const event of events) {
    const id = event[key];
    if (!groups.has(id))
      groups.set(id, {
        [key]: id,
        count: 0,
        errors: 0,
        slow: 0,
        http504: 0,
        firstSignal: null,
        first: event.line,
        last: event.line,
      });
    const stats = groups.get(id);
    stats.count++;
    stats.errors += Number(event.error);
    stats.slow += Number(event.slow);
    stats.http504 += Number(event.timeout);
    stats.last = event.line;
    if (stats.firstSignal === null && anomaly(event))
      stats.firstSignal = event.line;
  }
  return [...groups.values()];
}

// The API returns final committed tasks and a separate, append-only attempt
// history. A retried child can change completion order, never event identity.
export function assemble(rows, job) {
  check(
    job.status === "succeeded" && job.tasks.length === rows.length,
    "Incomplete analysis",
  );
  const byLine = new Map(rows.map((r) => [r.line, r]));
  check(byLine.size === rows.length, "Duplicate input line");
  const completions = job.events
    .filter((e) => e.event === "succeeded")
    .map((e) => e.task);
  const ranks = new Map(completions.map((id, i) => [id, i + 1]));
  check(
    completions.length === rows.length && ranks.size === rows.length,
    "Incomplete completion history",
  );
  const seen = new Set(),
    machines = new Set(),
    disks = new Set();
  const events = job.tasks
    .map((task) => {
      const { id, offset, metrics } = task;
      const record = task.rows?.[0];
      const value = record?.value;
      check(
        task.state === "succeeded" &&
          record?.ok &&
          task.rows.length === 1 &&
          rows[offset]?.line === value?.line &&
          byLine.has(value?.line),
        "Missing or misrouted result",
      );
      check(!seen.has(id) && ranks.has(id), "Duplicate task");
      seen.add(id);
      const event = byLine.get(value.line);
      byLine.delete(value.line);
      check(
        value.error === (event.level === "error" || event.status >= 500) &&
          value.slow === event.ms >= 1000 &&
          value.timeout === (event.status === 504),
        "Unexpected classification",
      );
      const receipts = job.attempts.filter((a) => a.task === id);
      const wins = receipts.filter((a) => a.status === "succeeded");
      check(
        wins.length === 1 &&
          task.attempts === receipts.length &&
          metrics.runtime === "python" &&
          typeof metrics.worker === "string" &&
          metrics.worker.length > 0 &&
          metrics.vm &&
          metrics.disk &&
          wins[0].metrics.vm === metrics.vm &&
          wins[0].metrics.disk === metrics.disk,
        "Missing VM receipt",
      );
      for (const a of receipts) {
        check(a.reclaimed, "Cleanup pending");
        for (const [pool, v] of [
          [machines, a.metrics?.vm],
          [disks, a.metrics?.disk],
        ]) {
          if (!v) continue;
          check(!pool.has(v), "Repeated VM or writable disk");
          pool.add(v);
        }
      }
      return {
        ...event,
        error: value.error,
        slow: value.slow,
        timeout: value.timeout,
        completed: ranks.get(id),
        attempts: receipts.length,
        worker: metrics.worker,
      };
    })
    .sort(order);
  check(
    !byLine.size && job.attempts.every((a) => seen.has(a.task)),
    "Unmatched records",
  );
  return {
    events,
    requests: summarize(events, "requestId"),
    services: summarize(events, "service"),
    execution: {
      inputs: rows.length,
      attempts: job.attempts.length,
      distinctVMs: machines.size,
      distinctDisks: disks.size,
      allReclaimed: true,
    },
  };
}
