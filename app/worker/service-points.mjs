import { readFileSync } from "node:fs";
import { MiB } from "virtax";
import { digest } from "../shared/input.mjs";
import { sizes } from "../shared/limits.mjs";
import { Runtime, imageRef } from "./virtax.mjs";
const guest = readFileSync(
  new URL("./service-guest.py", import.meta.url),
  "utf8",
);
const timed = (ms) => ({ signal: AbortSignal.timeout(ms) });
export const version = digest([guest, imageRef]).slice(0, 16);

// A clean, unconfigured process for each active memory size. No Point is
// ever captured from a serving guest. Use the memory of the first missing
// slot for capture, remove the base, then create the requested replicas.
export class ServicePoints {
  constructor(runtime) {
    this.owner = runtime;
    this.base = new Runtime(
      runtime.labels.awapp.replace("aw-managed-", "aw-svcbase-"),
    );
    if (!/^aw-svcbase-[12]$/.test(this.base.labels.awapp))
      throw Error("bad_service_owner");
  }
  labels(size, build = version) {
    return {
      ...this.base.labels,
      awrole: "service-base",
      awmib: String(size),
      awbuild: build,
    };
  }
  async prune(wanted) {
    const r = this.base;
    r.c = this.owner.c;
    const [machines, points, disks] = await r.resources();
    const remove = new Map();
    for (const x of [...machines, ...points, ...disks]) {
      const { awmib, awrole, awbuild } = x.labels ?? {};
      if (
        awrole !== "service-base" ||
        !sizes.map(String).includes(awmib) ||
        !/^[a-f0-9]{16}$/.test(awbuild)
      )
        throw Error("unowned_service_template");
      if (awbuild !== version || !wanted.has(Number(awmib)))
        remove.set(awbuild + "/" + awmib, this.labels(Number(awmib), awbuild));
    }
    for (const labels of remove.values()) await r.clean(labels);
  }
  async prepare(size) {
    const r = this.base;
    r.c = this.owner.c;
    const labels = this.labels(size);
    const [machines, points, disks] = await Promise.all(
      ["machine", "point", "disk"].map((kind) => r.owned(kind, labels)),
    );
    if (
      points.length === 1 &&
      !machines.length &&
      !disks.some((d) => !d.frozen) &&
      points[0].disks?.boot
    )
      return points[0];
    if (machines.length || points.length || disks.length) await r.clean(labels);
    const image = await r.c.image.oci(imageRef, {
      labels,
      architecture: "x86-64",
      ...timed(60000),
    });
    const vm = await r.c.machine.create({
      labels,
      from: image,
      cpus: 1,
      memory: MiB(size),
      command: ["/usr/local/bin/python3"],
      args: ["-I", "-B", "-u", "-c", guest],
    });
    await r.c.machine.until(vm, "running", timed(25000));
    const ready = await r.c.machine.exec(
      vm,
      [
        "/bin/sh",
        "-ec",
        "for i in $(seq 1 80); do [ ! -s /tmp/aw-service-ready ] || break; sleep 0.1; done; " +
          'test -s /tmp/aw-service-ready; test -z "$(ip route show default)"; test -z "$(ip -6 route show default)"; ' +
          "set -o pipefail; ip link show | awk '/^[0-9]+:/ && $2 != \"lo:\" && /[<,]UP[,>]/ {exit 1}'; sync",
      ],
      { timeout: 10, ...timed(12000) },
    );
    if (ready.code !== 0) throw Error("service_boot");
    const point = await r.c.machine.capture(
      vm,
      { labels },
      { wait: true, ...timed(60000) },
    );
    await r.remove(vm);
    return point;
  }
  async inspect() {
    const [machines, points, disks] = await this.base.resources();
    return {
      points: points.length,
      pending: machines.length + disks.filter((d) => !d.frozen).length,
    };
  }
}
