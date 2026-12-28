import Redis from "ioredis";
import { suiteReadLimit } from "./scheduler.mjs";
import { uuid } from "../shared/wire.mjs";

// IDs only. PostgreSQL owns the work. Atomic PG claim fences duplicates, so losing
// the entire stream, or dying between XADD and mark(), doesn't lose a job.
export class BufferQueue {
  constructor(store, key = "automata:v1:ready") {
    this.store = store;
    this.key = key;
    this.group = "workers";
    this.ready = false;
    this.redis = new Redis({
      path: process.env.AW_REDIS || "/run/redis/redis-server.sock",
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 1500,
      retryStrategy: (n) => Math.min(250 * n, 3000),
    });
    this.redis.on("error", () => {
      this.ready = false;
    });
    this.redis.on("close", () => {
      this.ready = false;
    });
    this.redis.on("ready", () => {
      this.fill().catch(() => {});
    });
  }
  async ensure() {
    if (this.redis.status !== "ready") return false;
    if (this.ready) return true;
    try {
      await this.redis.xgroup("CREATE", this.key, this.group, "0", "MKSTREAM");
    } catch (e) {
      if (!e.message.startsWith("BUSYGROUP")) throw e;
    }
    await this.store.unmark();
    this.ready = true;
    this.lastSweep = 0;
    return true;
  }
  async fill() {
    if (this.filling) return this.filling;
    this.filling = this.publish()
      .catch((e) => {
        this.ready = false;
        if (e.code && e.severity) throw e;
        return false;
      })
      .finally(() => {
        this.filling = null;
      });
    return this.filling;
  }
  async publish() {
    if (!(await this.ensure())) return false;
    if (Date.now() - this.lastSweep >= 5000) {
      // A previous consumer may have died before XACK. Never reassign a lease
      // in Redis. Queued work will be republished from PG. Leases have deadlines.
      const [, abandoned] = await this.redis.xautoclaim(
        this.key,
        this.group,
        "sweeper",
        15000,
        "0-0",
        "COUNT",
        128,
        "JUSTID",
      );
      if (abandoned.length) await this.ack(abandoned);
      this.length = await this.redis.xlen(this.key);
      this.lastSweep = Date.now();
    }
    const { ids, singles, demand, offers } = await this.store.delivery();
    this.offers = offers;
    this.singles = singles;
    this.demandUntil = demand ? performance.now() + 3600 : 0;
    if (ids.length) {
      const pipe = this.redis.pipeline();
      for (const id of ids)
        pipe.xadd(this.key, "MAXLEN", "~", 8192, "*", "task", id);
      const replies = await pipe.exec();
      await this.store.mark(ids.filter((_, i) => !replies[i][0]));
      if (replies.some(([err]) => err)) throw Error("queue_write_failed");
      this.length += ids.length;
    }
    return true;
  }
  hasDemand() {
    return !!this.ready && performance.now() < this.demandUntil;
  }
  async ack(ids) {
    const replies = await this.redis
      .multi()
      .xack(this.key, this.group, ...ids)
      .xdel(this.key, ...ids)
      .exec();
    if (replies.some(([err]) => err)) throw Error("queue_ack_failed");
    this.length = Math.max(0, (this.length || 0) - replies[1][1]);
  }
  async take(n, boot, rustReady = false, worker = "worker-2", headroom = n) {
    if (!Number.isSafeInteger(n) || n <= 0 || !(await this.fill())) return [];
    const normal = n;
    const offer = this.offers?.[worker];
    if (offer) n = Math.min(headroom, offer.target);
    if (this.singles > 0) {
      const target = suiteReadLimit(
        n,
        worker,
        this.singles,
        this.store.capacity?.(),
      );
      if (!target) {
        // Let a less busy peer poll once. A stale heartbeat must never
        // strand a job or prevent a healthy host from taking over.
        const now = performance.now();
        this.deferred ??= new Map();
        if (!this.deferred.has(worker)) this.deferred.set(worker, now);
        if (now - this.deferred.get(worker) < 360) return [];
      } else n = target;
    }
    this.deferred?.delete(worker);
    const tasks = [];
    // Skip stale stream IDs, but hand off the first committed batch even
    // when only some of its tasks were eligible. A failed later transaction
    // must never strand those leases before the worker sees them.
    for (let i = 0; i < 4 && !tasks.length; i++) {
      let records;
      try {
        records = await this.redis.xreadgroup(
          "GROUP",
          this.group,
          worker,
          "COUNT",
          n,
          "STREAMS",
          this.key,
          ">",
        );
      } catch {
        this.ready = false;
        break;
      }
      if (!records) break;
      const batch = records[0][1];
      const ids = batch.flatMap(([, fields]) =>
        fields?.[0] === "task" && uuid(fields[1]) ? [fields[1]] : [],
      );
      // Acknowledge the stream only after all PostgreSQL claims commit.
      tasks.push(
        ...(await this.store.claimMany(ids, boot, rustReady, worker, normal)),
      );
      try {
        await this.ack(batch.map(([id]) => id));
      } catch {
        this.ready = false;
        break;
      }
    }
    return tasks;
  }
  status() {
    return {
      online: this.ready,
      stream: this.ready ? (this.length ?? 0) : null,
    };
  }
  close() {
    this.redis.disconnect();
  }
}
