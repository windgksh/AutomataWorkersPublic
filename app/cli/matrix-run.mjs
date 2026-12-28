import { strict as assert } from "node:assert";
import { setTimeout as wait } from "node:timers/promises";
import { api } from "./node-runs.mjs";
import { checkJob, distinct, projectName } from "./matrix-receipts.mjs";
import { uuid } from "../shared/wire.mjs";

export async function mapLimit(rows, limit, fn) {
  let next = 0;
  const out = [],
    errors = [];
  async function read() {
    while (next < rows.length) {
      const i = next++;
      try {
        out[i] = await fn(rows[i], i);
      } catch (e) {
        errors.push(e);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(rows.length, limit) }, read));
  if (errors.length) throw new AggregateError(errors, errors[0].message);
  return out;
}

// A lost submission response is ambiguous. The caller journals the keys
// first. Reusing a wave reuses every key, including those with no receipt.
export async function runWave(
  specs,
  keys,
  {
    call = api,
    record = () => {},
    progress = () => {},
    timeout = 1200000,
    pause = wait,
  } = {},
) {
  distinct(specs);
  assert.ok(
    keys.length === specs.length &&
      new Set(keys).size === specs.length &&
      keys.every(uuid),
    "Missing or duplicate keys",
  );
  const ids = await mapLimit(specs, 7, async (s, i) => {
    const reply = await call("jobs", s, { key: keys[i], timeout: 45000 });
    assert.ok(
      uuid(reply.id),
      "Bad job id for " + projectName(s.project.repository),
    );
    record("submission-" + i, { id: reply.id, key: keys[i] });
    return reply.id;
  });
  assert.equal(new Set(ids).size, ids.length, "A receipt was reused");
  record("ids", ids);
  const pending = new Set(ids);
  const end = Date.now() + timeout;
  do {
    const list = await call("jobs", undefined, { retryRead: true });
    const byId = new Map(list.map((j) => [j.id, j]));
    const absent = [];
    for (const id of pending) {
      if (byId.get(id)?.ended) pending.delete(id);
      else if (!byId.has(id)) absent.push(id);
    }
    // The dashboard only lists recent jobs. Older runs still have receipts.
    await mapLimit(absent, 4, async (id) => {
      const j = await call("jobs/" + id, undefined, {
        retryRead: true,
        timeout: 30000,
      });
      if (j.ended) pending.delete(id);
    });
    progress(ids.length - pending.size, ids.length);
    if (!pending.size) break;
    if (Date.now() > end)
      throw Error("Deadline reached while observing accepted jobs");
    await pause(700);
  } while (pending.size);
  return mapLimit(ids, 5, async (id, i) => {
    const j = await call("jobs/" + id, undefined, {
      retryRead: true,
      timeout: 30000,
    });
    record(id, j);
    return checkJob(specs[i], j, id);
  });
}
