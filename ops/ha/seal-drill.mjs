import { setTimeout as delay } from "node:timers/promises";

// Disposable experiment only. Discard remote acknowledgements after the
// voters have processed the first synchronous transition. The following
// round must stand on its own. Never change a vote, term or time limit.
export function loseFirstSyncReplies(id, call, record) {
  const peers = new Set();
  let transition;
  return async (peer, request) => {
    const sync =
      peer !== id && request.op === "seal" && request.stamp?.barrier != null;
    if (sync && !transition) transition = request.stamp;
    const drop = sync && transition === request.stamp && !peers.has(peer);
    if (drop) peers.add(peer);
    const reply = await call(peer, request);
    if (drop && reply?.granted) {
      record("ignored-seal-ack", request.stamp.term);
      throw Error("Intentionally unobserved seal acknowledgement");
    }
    return reply;
  };
}

// Temporary controller only. Keep each of the first two renewal rounds
// outstanding for at least the normal RPC timeout. Deliver the requests
// unchanged and discard all remote replies. No falsified approval or clock.
export function loseTwoRenewals(id, call, record, ready, wait = delay) {
  const rounds = new Set();
  let ticket,
    recovered = false;
  return {
    async call(peer, request) {
      if (
        request.op === "renew" &&
        rounds.size < 2 &&
        !rounds.has(request) &&
        (ticket ? request.lease === ticket : ready())
      ) {
        ticket ??= request.lease;
        rounds.add(request);
        record("masked-renewal", ticket.term);
      }
      if (peer === id || !rounds.has(request)) return call(peer, request);
      const timeout = wait(1450);
      try {
        const reply = await call(peer, request);
        if (reply?.granted === true) record("ignored-renew-ack", ticket.term);
      } finally {
        await timeout;
      }
      throw Error("Unobserved lab renewal");
    },
    extended(lease) {
      if (!recovered && ticket && lease === ticket && rounds.size === 2) {
        recovered = true;
        record("renew-recovered", lease.term);
      }
    },
  };
}
