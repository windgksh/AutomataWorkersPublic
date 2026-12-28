import { randomUUID } from "node:crypto";
import {
  integer,
  isObject,
  keys,
  requireThat,
  RequestError,
} from "../shared/input.mjs";
import { serviceNames } from "../shared/service-policy.mjs";

// Bounded reads of the two pure guest functions. No URL, method, arbitrary
// payload or command is accepted. A lost reply never triggers a hidden retry.
export class ServiceCalls {
  constructor(services) {
    this.services = services;
    this.pending = new Map();
    this.turn = new Map();
  }
  invoke(input) {
    requireThat(isObject(input), "Provide a service and two integers");
    keys(input, ["name", "priceMinor", "quantity"]);
    const { name, priceMinor, quantity } = input;
    requireThat(
      typeof name === "string" && serviceNames.test(name),
      "Unknown service",
    );
    const values = [
      integer(priceMinor, -100000, 100000, "priceMinor"),
      integer(quantity, -100000, 100000, "quantity"),
    ];
    const { revision, workers } = this.services.status();
    const candidates = workers
      .filter((w) => w.settled)
      .flatMap((w) =>
        w.inventory.instances
          .filter((i) => i.name === name && i.ready)
          .map(({ vm, uid, profile, slot }) => ({
            worker: w.worker,
            vm,
            uid,
            profile,
            slot,
          })),
      );
    requireThat(candidates.length, "Service has no ready replicas", 409);
    const start = this.turn.get(name) ?? 0;
    const outstanding = [...this.pending.values()];
    const order = candidates.slice(start).concat(candidates.slice(0, start));
    const pick = order.find(
      (c) =>
        outstanding.filter((entry) => entry.worker === c.worker).length < 4,
    );
    requireThat(pick, "Managed service queue is busy", 429);
    this.turn.set(name, (candidates.indexOf(pick) + 1) % candidates.length);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestError("Service response timed out", 504));
      }, 8000);
      this.pending.set(id, {
        ...pick,
        id,
        name,
        values,
        revision,
        sent: false,
        finish: (ok, result) => {
          clearTimeout(timer);
          this.pending.delete(id);
          if (!ok)
            reject(
              new RequestError("Service changed or execution failed", 409),
            );
          else
            resolve({
              name,
              profile: pick.profile,
              worker: pick.worker,
              slot: pick.slot,
              vm: pick.vm,
              revision,
              result,
            });
        },
      });
    });
  }
  invalidate() {
    this.turn.clear();
    for (const p of this.pending.values()) p.finish(false);
  }
  take(worker) {
    const out = [];
    for (const p of this.pending.values()) {
      if (p.sent || p.worker !== worker) continue;
      p.sent = true;
      const { id, revision, vm, uid, values } = p;
      out.push({ id, revision, vm, uid, values });
    }
    return out;
  }
  receive(worker, replies) {
    if (!Array.isArray(replies) || replies.length > 8) return;
    for (const r of replies) {
      const p = this.pending.get(r?.id);
      if (!p || !p.sent || p.worker !== worker) continue;
      const [price, n] = p.values;
      const expected =
        p.profile === "orders" ? price * n : price >= 0 && n >= 0;
      const live = this.services.target(worker);
      const active =
        live.revision === p.revision &&
        live.instances.some((i) => i.uid === p.uid && i.slot === p.slot);
      p.finish(active && r.vm === p.vm && r.result === expected, r.result);
    }
  }
}
