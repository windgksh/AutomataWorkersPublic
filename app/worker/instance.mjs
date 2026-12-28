import { localWorkerDirectory } from "../shared/wire.mjs";

// A rehearsal may run beside a real worker. Bind both the transport and
// Virtax ownership to the same instance. Never accept an arbitrary label
// for a sweep, or fall back to the live queue on a malformed instance.
export function workerInstance(env) {
  const id = env.AW_ISOLATED_WORKER;
  if (id === undefined)
    return { namespace: "automata-live", directory: localWorkerDirectory };
  if (
    !/^[a-f0-9]{12}$/.test(id) ||
    env.AW_LOCAL_QUEUE !== "1" ||
    env.RUNTIME_DIRECTORY !== `/run/aw-ha-${id}-guest`
  )
    throw Error("Expected isolated worker and private relay");
  return { namespace: `aw-ha-${id}`, directory: env.RUNTIME_DIRECTORY };
}
