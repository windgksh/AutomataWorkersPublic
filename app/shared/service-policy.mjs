// The MCP host proposes an intent. Only this bounded catalog and typed
// operations cross the controller boundary. No paths, commands or images.
import {
  digest,
  integer,
  isObject,
  keys,
  requireThat,
  safe,
} from "./input.mjs";
import { sizes } from "./limits.mjs";
import { uuid } from "./wire.mjs";
export const serviceNames = /^[a-z][a-z0-9-]{0,30}$/;
export const profiles = ["orders", "checks"];
export const serviceSlots = 4;
export const serviceMiB = 768;
export const serviceRoom = (jobs, ceiling) =>
  Math.max(0, Math.min(serviceMiB, ceiling - jobs));
export const activeService = (s, now) =>
  s.state === "running" && (s.expiresAt === null || s.expiresAt > now);

export function validTarget(target) {
  const entries = target?.instances;
  return (
    Number.isSafeInteger(target?.revision) &&
    target.revision >= 0 &&
    Array.isArray(entries) &&
    entries.length <= serviceSlots &&
    entries.every(
      (s) =>
        uuid(s?.uid) &&
        typeof s.name === "string" &&
        serviceNames.test(s.name) &&
        profiles.includes(s.profile) &&
        sizes.includes(s.vmMiB) &&
        Number.isInteger(s.slot) &&
        s.slot >= 0 &&
        s.slot < 8 &&
        (s.expiresAt === null || Number.isSafeInteger(s.expiresAt)),
    ) &&
    new Set(entries.map((s) => s.uid + "/" + s.slot)).size === entries.length
  );
}

// Never forward a free-form guest response to an agent or to the audit log.
export function inventory(report) {
  const check = (ok) => requireThat(ok, "Invalid service inventory");
  check(isObject(report) && JSON.stringify(report).length < 24000);
  check(
    report.revision === -1
      ? report.instances?.length === 0
      : validTarget(report),
  );
  const { revision, machines, writableDisks, checkedAt, error } = report;
  const { points, pending } = report.templates ?? {};
  check(
    revision === -1 ||
      [points, pending].every((n) => Number.isSafeInteger(n) && n >= 0),
  );
  check(
    [machines, writableDisks].every((n) => Number.isSafeInteger(n) && n >= 0),
  );
  check(
    revision === -1 ||
      (typeof checkedAt === "string" && Number.isFinite(Date.parse(checkedAt))),
  );
  check(!error || error === "reconciliation_pending");
  const instances = report.instances.map((s) => {
    const {
      name,
      uid,
      slot,
      vmMiB,
      profile,
      expiresAt,
      vm,
      disk,
      point,
      build,
      ready,
      requests,
      started,
      probe,
    } = s;
    check(
      typeof ready === "boolean" &&
        [vm, disk, point, build].every(
          (x) => typeof x === "string" && /^[a-f0-9]{16}$/.test(x),
        ),
    );
    const base = {
      name,
      uid,
      slot,
      vmMiB,
      profile,
      expiresAt,
      vm,
      disk,
      point,
      build,
      ready,
    };
    if (!ready) return base;
    check(
      probe === (profile === "orders" ? 69 : true) &&
        Number.isSafeInteger(requests) &&
        requests > 0 &&
        Number.isSafeInteger(started),
    );
    const { os, arch, kernel, python, packages } = s.system ?? {};
    check(
      Array.isArray(packages) &&
        packages.length <= 16 &&
        [os, arch, kernel, python, ...packages].every(
          (v) =>
            typeof v === "string" && /^[a-z0-9 ._()+=,~:/@-]{1,128}$/i.test(v),
        ),
    );
    return {
      ...base,
      requests,
      started,
      probe,
      system: { os, arch, kernel, python, packages },
    };
  });
  for (const key of ["disk", "vm"])
    check(new Set(instances.map((s) => s[key])).size === instances.length);
  return {
    revision,
    machines,
    writableDisks,
    instances,
    ...(revision >= 0 ? { checkedAt, templates: { points, pending } } : {}),
    ...(error ? { error } : {}),
  };
}
export function changes(input) {
  safe(input);
  requireThat(
    Array.isArray(input) && input.length > 0 && input.length <= 8,
    "Choose 1–8 service changes",
  );
  const names = new Set();
  return input.map((c) => {
    requireThat(
      isObject(c) &&
        typeof c.name === "string" &&
        serviceNames.test(c.name) &&
        !names.has(c.name),
      "Use a unique lowercase service name",
    );
    names.add(c.name);
    const { op, name } = c;
    if (op === "create" || op === "scale") {
      keys(c, [
        "op",
        "name",
        "count",
        "vmMiB",
        ...(op === "create" ? ["profile", "lifetime", "ttlSeconds"] : []),
      ]);
      const count = integer(c.count, 1, 8, "replica count");
      requireThat(
        sizes.includes(c.vmMiB),
        "Choose 96, 128, 192 or 256 MiB per VM",
      );
      const base = { op, name, count, vmMiB: c.vmMiB };
      if (op === "scale") return base;
      const { profile, lifetime } = c;
      requireThat(
        profiles.includes(profile),
        "Use an approved service profile",
      );
      requireThat(
        ["temporary", "persistent"].includes(lifetime),
        "Choose a service lifetime",
      );
      if (lifetime === "temporary")
        return {
          ...base,
          profile,
          lifetime,
          ttlSeconds: integer(c.ttlSeconds, 15, 86400, "lifetime in seconds"),
        };
      requireThat(
        c.ttlSeconds === undefined,
        "Persistent services have no expiry",
      );
      return { ...base, profile, lifetime };
    }
    keys(c, ["op", "name"]);
    requireThat(
      ["stop", "resume", "delete"].includes(op),
      "Unknown service change",
    );
    return { op, name };
  });
}

// Existing placements stay pinned. Spread siblings before filling the host
// with the most free memory. A rejected plan never silently reduces demand.
export function planServices(state, input, hosts) {
  const requested = changes(input);
  const nodes = hosts
    .map((h) => ({ ...h, used: 0, slots: 0 }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const entries = structuredClone(state.services);
  const replace = new Set();
  const before = [];
  for (const change of requested) {
    const { op, name } = change;
    const old = entries.find((s) => s.name === name);
    requireThat(
      op === "create" ? !old : !!old,
      old ? "Service already exists" : "Unknown managed service",
      409,
    );
    before.push(
      old
        ? {
            name,
            lifetime: old.lifetime,
            count: old.count,
            vmMiB: old.vmMiB,
            state: old.state,
          }
        : null,
    );
    if (op === "delete") {
      entries.splice(entries.indexOf(old), 1);
    } else if (op === "create") {
      const { op: _, ...fields } = change;
      entries.push({ ...fields, state: "running", hosts: [], expiresAt: null });
      replace.add(name);
    } else if (op === "stop") {
      requireThat(old.state === "running", "Already stopped", 409);
      old.state = "stopped";
      old.hosts = [];
    } else {
      requireThat(
        op === "scale"
          ? old.state === "running"
          : old.state === "stopped" && old.lifetime === "persistent",
        "Only running services can scale. Only stopped persistent services can resume",
        409,
      );
      if (op === "scale") {
        // Keep the original slot identities when only the count changes.
        old.hosts =
          old.vmMiB === change.vmMiB ? old.hosts.slice(0, change.count) : [];
        old.count = change.count;
        old.vmMiB = change.vmMiB;
      } else old.hosts = [];
      old.state = "running";
      replace.add(name);
    }
  }
  requireThat(
    entries.length <= 8,
    "Delete unused definitions before creating another service",
    409,
  );
  const reserve = (h, vmMiB) => {
    h.used += vmMiB;
    h.slots++;
  };
  for (const s of entries)
    for (const id of s.hosts) {
      const host = nodes.find((h) => h.id === id);
      requireThat(host, "Unknown worker", 409);
      reserve(host, s.vmMiB);
    }
  const feedback = [];
  const wanted = entries
    .filter((s) => replace.has(s.name))
    .sort((a, b) => b.vmMiB - a.vmMiB);
  for (const s of wanted) {
    const occupancy = (h) => s.hosts.filter((id) => id === h.id).length;
    const room = (h) => h.limitMiB - h.used;
    for (let i = s.hosts.length; i < s.count; i++) {
      const ready = nodes
        .filter((h) => h.ready && h.slots < serviceSlots && room(h) >= s.vmMiB)
        .sort(
          (a, b) =>
            occupancy(a) - occupancy(b) ||
            room(b) - room(a) ||
            a.id.localeCompare(b.id),
        );
      if (!ready.length) {
        feedback.push({
          role: "capacity",
          decision: "revise",
          service: s.name,
          requested: s.count,
          placed: i,
          vmMiB: s.vmMiB,
        });
        break;
      }
      s.hosts.push(ready[0].id);
      reserve(ready[0], s.vmMiB);
    }
  }
  const approved = !feedback.length;
  const capacity = nodes.map(({ id, slots, used, limitMiB, ready }) => ({
    id,
    slots,
    usedMiB: used,
    limitMiB,
    ready,
  }));
  const review = [
    {
      role: "placement",
      decision: "propose",
      targets: wanted.map((s) => ({ name: s.name, hosts: s.hosts })),
    },
    ...(approved ? [{ role: "capacity", decision: "accept" }] : feedback),
    {
      role: "lifecycle",
      decision: "protect",
      persistent: entries
        .filter((s) => s.lifetime === "persistent")
        .map((s) => s.name),
      temporary: entries
        .filter((s) => s.lifetime === "temporary" && s.state === "running")
        .map((s) => s.name),
    },
    { role: "operator", decision: approved ? "confirm" : "hold" },
  ];
  const preview = {
    revision: state.revision,
    requested,
    before,
    capacity,
    review,
    approved,
  };
  return {
    preview: { ...preview, plan: approved ? digest([preview, entries]) : null },
    entries,
  };
}

export function assignments(state, id, now = Date.now()) {
  return {
    revision: state.revision,
    instances: state.services
      .filter((s) => activeService(s, now))
      .flatMap((s) =>
        s.hosts.flatMap((host, index) =>
          host === id
            ? [
                {
                  name: s.name,
                  uid: s.uid,
                  slot: index,
                  vmMiB: s.vmMiB,
                  profile: s.profile,
                  expiresAt: s.expiresAt,
                },
              ]
            : [],
        ),
      ),
  };
}
