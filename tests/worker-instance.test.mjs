import assert from "node:assert/strict";
import test from "node:test";

import { workerInstance } from "../app/worker/instance.mjs";

test("the default worker still owns only the live namespace", () => {
  assert.deepEqual(workerInstance({}), {
    directory: "/run/aw-local-queue",
    namespace: "automata-live",
  });
});

test("an isolated worker pairs one private socket with one Virtax label", () => {
  const config = {
    AW_ISOLATED_WORKER: "0a1b2c3d4e5f",
    AW_LOCAL_QUEUE: "1",
    RUNTIME_DIRECTORY: "/run/aw-ha-0a1b2c3d4e5f-guest",
  };
  assert.deepEqual(workerInstance(config), {
    directory: config.RUNTIME_DIRECTORY,
    namespace: "aw-ha-0a1b2c3d4e5f",
  });
  for (const bad of [
    { AW_ISOLATED_WORKER: "" },
    { AW_ISOLATED_WORKER: "automata-live" },
    { AW_ISOLATED_WORKER: "abcdef012345" },
    { RUNTIME_DIRECTORY: "/run/aw-local-queue" },
    { AW_LOCAL_QUEUE: "0" },
  ])
    assert.throws(() => workerInstance({ ...config, ...bad }), /isolated/);
});
