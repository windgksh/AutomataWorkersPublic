// Compare two child processes in one VM with two Point clones. Run serially
// so the second input can only be clean because it did not inherit the first.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { requestJSON } from "../app/shared/request.mjs";
import { validate } from "../app/shared/spec.mjs";
import { uuid } from "../app/shared/wire.mjs";

const base = "http://127.0.0.1:" + Number(process.env.AW_PORT || 8787);
export const source = `def run(item):
    from pathlib import Path

    def mark(folder):
        path = Path(folder) / "order.txt"
        previous = path.read_text() if path.exists() else None
        path.write_text(item)
        return previous

    return {"order": item, "disk": mark("/work"), "tmp": mark("/tmp")}`;

export function experiment(blockSize) {
  assert.ok(blockSize === 1 || blockSize === 2);
  return validate({
    name:
      "File isolation • " +
      (blockSize === 1 ? "one VM per order" : "two orders in one VM"),
    source,
    items: ["A", "B"],
    blockSize,
    parallel: 1,
    timeout: 3,
    runtime: "python",
  });
}

async function submit(spec) {
  const key = randomUUID();
  let id;
  try {
    ({ id } = await requestJSON(base + "/v1/jobs", spec, { key }));
  } catch (e) {
    if (e.unconfirmed)
      console.error("Check the receipt with npm run -s aw -- receipt " + key);
    throw e;
  }
  assert.ok(uuid(id));
  console.log(spec.name, base + "/#" + id);
  const end = performance.now() + 90000;
  do {
    const job = await requestJSON(base + "/v1/jobs/" + id, undefined, {
      retryRead: true,
    });
    if (job.ended && job.attempts.every((a) => a.reclaimed)) return job;
    await wait(250);
  } while (performance.now() < end);
  throw Error("No final cleanup receipt within 90 seconds");
}

// Never copy raw job identifiers, machine names, logs or credentials into
// the portable report. Aliases preserve equality across rounds and workers.
export async function measure(run = submit) {
  const names = new Map();
  function label(kind, id) {
    assert.ok(typeof id === "string" && id.length > 0);
    if (!names.has(kind)) names.set(kind, new Map());
    const ids = names.get(kind);
    if (!ids.has(id)) ids.set(id, kind + (ids.size + 1));
    return ids.get(id);
  }
  const rounds = [];
  let measuredAt;
  for (const [index, order] of [
    [2, 1],
    [1, 2],
    [2, 1],
  ].entries()) {
    for (const size of order) {
      const spec = experiment(size);
      const job = await run(spec);
      measuredAt ??= job.created;
      assert.equal(job.status, "succeeded");
      assert.deepEqual(job.spec, spec);
      assert.equal(job.attempts.length, 2 / size);
      assert.equal(job.tasks.length, job.attempts.length);
      assert.ok(
        job.attempts.every((a) => a.reclaimed && a.status === "succeeded"),
      );
      const inputs = job.tasks.flatMap((task, i) => {
        const m = task.metrics;
        const attempt = job.attempts.find((a) => a.task === task.id);
        assert.ok(m.reclaimed && m.runtime === "python" && !m.poolHit);
        assert.equal(attempt.metrics.vm, m.vm);
        assert.equal(attempt.metrics.disk, m.disk);
        assert.equal(task.offset, i * size);
        assert.equal(task.rows.length, size);
        assert.equal(new Set(task.rows.map((r) => r.pid)).size, size);
        if (i)
          assert.ok(
            Date.parse(task.started) >= Date.parse(job.tasks[i - 1].ended),
          );
        return task.rows.map((row, k) => {
          const second = i * size + k === 1;
          const prior = second && size === 2 ? "A" : null;
          assert.ok(row.ok && Number.isSafeInteger(row.pid) && row.pid > 0);
          assert.deepEqual(row.value, {
            order: second ? "B" : "A",
            disk: prior,
            tmp: prior,
          });
          return {
            order: row.value.order,
            vm: label("VM", m.vm),
            disk: label("D", m.disk),
            point: label("P", m.point),
            worker: label("W", m.worker),
            memoryMiB: m.memoryMiB,
            pid: row.pid,
            diskBefore: row.value.disk,
            tmpBefore: row.value.tmp,
          };
        });
      });
      rounds.push({
        round: index + 1,
        blockSize: size,
        inputs,
        reclaimed: job.attempts.length,
      });
    }
  }
  const count = rounds.reduce((sum, x) => sum + x.reclaimed, 0);
  assert.equal(names.get("VM").size, count);
  assert.equal(names.get("D").size, count);
  return {
    measuredAt,
    synthetic: true,
    parallel: 1,
    rounds,
    distinctVMs: count,
    distinctDisks: count,
    allReclaimed: true,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const proof = await measure();
  console.table(
    proof.rounds.map(({ round, blockSize, inputs }) => ({
      round,
      blockSize,
      VMs: inputs.map((r) => r.vm).join(" → "),
      "B saw in /work": inputs[1].diskBefore ?? "empty",
      "B saw in /tmp": inputs[1].tmpBefore ?? "empty",
    })),
  );
  console.log(
    "Distinct VMs and disks reclaimed",
    proof.distinctVMs,
    proof.distinctDisks,
  );
  if (process.env.AW_OUTPUT)
    writeFileSync(
      process.env.AW_OUTPUT,
      JSON.stringify(proof, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
}
