import { Election, Voter, grantMs, initial } from "../app/ha/lease.mjs";

// Only transport and clocks are simulated. Each participant runs the real voter.
export function cluster() {
  let t = 0;
  const now = () => t;
  const advance = (ms) => (t += ms);
  const states = [null, initial(), initial(), initial()];
  const start = (id) =>
    new Voter({
      id,
      state: states[id],
      now,
      save: (s) => (states[id] = structuredClone(s)),
    });
  const pool = [null, start(1), start(2), start(3)];
  const stopped = new Set();
  function candidate(node) {
    return new Election(
      node,
      (id, msg) => {
        if (stopped.has(id)) throw Error("No link");
        return pool[id].handle(node, msg);
      },
      now,
      now,
    );
  }
  advance(grantMs);
  return {
    now,
    advance,
    stopped,
    pool,
    candidate,
    reboot: (id) => (pool[id] = start(id)),
  };
}
