import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { monotonic, useMs } from "../app/ha/lease.mjs";
import { openVoter } from "../app/ha/voter.mjs";

const identityScript = fileURLToPath(
  new URL("../ops/ha/topology.py", import.meta.url),
);

test("three real loopback voters check the peer, the cluster and the right to request a vote", async (t) => {
  if (
    spawnSync("openssl", ["version"], { stdio: "ignore" }).error?.code ===
    "ENOENT"
  ) {
    t.skip("The lab identity generator needs OpenSSL");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "aw-voters-"));
  const nodes = {};
  t.after(() => {
    for (const node of Object.values(nodes)) node.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Run the actual lab identity helper. Keep its short-lived key material
  // in the pipe, outside both the repository and the test report.
  const [keys, certs] = JSON.parse(
    execFileSync(
      "python3",
      [
        "-IB",
        "-c",
        "import json,runpy,sys; from pathlib import Path; print(json.dumps(runpy.run_path(sys.argv[1])['identities'](Path(sys.argv[2]))))",
        identityScript,
        dir,
      ],
      { encoding: "utf8", timeout: 10000 },
    ),
  );
  const cluster = "102030405060",
    ports = { 1: 0, 2: 0, 3: 0 };
  const links = [];
  const start = (id, params = {}, name = String(id)) =>
    openVoter(
      { cluster, id, ports, key: keys[id], certs, ...params },
      join(dir, name),
      true,
      (term, link) => {
        links.push({ term, ...link });
      },
    );
  await assert.rejects(
    start(1, { certs: { ...certs, 2: certs[1] } }),
    /distinct/,
  );
  for (const id of [1, 2, 3]) {
    nodes[id] = await start(id);
    ports[id] = nodes[id].port;
    assert.ok(ports[id] > 0);
  }
  const renew = {
    op: "renew",
    lease: { node: 1, boot: randomUUID(), term: 1 },
    db: { term: 1, owner: 1, recovery: false, lsn: "5" },
  };
  // Voters have just booted, so neither a new connection nor a reused
  // connection can grant a renewal during their startup quarantine.
  for (let i = 0; i < 12; i++) {
    const replies = await Promise.all(
      [2, 3].map((id) => nodes[1].call(id, renew)),
    );
    assert.deepEqual(
      replies.map((r) => [r.id, r.granted]),
      [
        [2, false],
        [3, false],
      ],
    );
    const pair = links.slice(i * 2);
    assert.deepEqual(pair.map((r) => r.peer).sort(), [2, 3]);
    for (const r of pair) {
      assert.deepEqual(Object.keys(r).sort(), [
        "elapsedMs",
        "outcome",
        "peer",
        "reused",
        "term",
        "tlsMs",
      ]);
      assert.equal(r.outcome, "denied");
      assert.equal(r.term, 1);
      assert.equal(r.reused, i > 0);
      assert.ok(Number.isInteger(r.tlsMs) && r.elapsedMs >= r.tlsMs);
      if (r.reused) assert.equal(r.tlsMs, 0);
    }
  }
  assert.equal(links.filter((r) => r.reused).length, 22);
  assert.throws(() => nodes[1].call(4, renew), /Unknown voter/);
  const read = { op: "read" };
  for (const leader of [1, 2]) {
    for (const id of [1, 2, 3]) {
      const reply = await nodes[leader].call(id, read);
      assert.equal(reply.id, id);
      assert.equal(reply.high, 0);
      assert.equal(reply.holder, null);
      assert.deepEqual(reply, nodes[id].inspect());
    }
  }
  // A witness can return a vote, but cannot act as a data node.
  await assert.rejects(nodes[3].call(1, read), /Rejected by voter/);
  const unrelated = await start(
    1,
    { ports: { ...ports, 1: 0 }, cluster: "010203040506" },
    "separate",
  );
  try {
    await assert.rejects(unrelated.call(2, read), /Rejected by voter/);
  } finally {
    unrelated.close();
  }
  const wrong = await start(
    1,
    { ports: { ...ports, 1: 0, 2: ports[3] } },
    "other",
  );
  try {
    await assert.rejects(wrong.call(2, read), /Unexpected voter certificate/);
  } finally {
    wrong.close();
  }
  await assert.rejects(start(1, { ports: { ...ports, 1: 0 } }), {
    code: "EEXIST",
  });
  assert.equal((await nodes[1].call(2, read)).high, 0);
  assert.equal(links.length, 24);
  links.length = 0;
  const batch = await start(1, { ports: { ...ports, 1: 0 } }, "batch");
  try {
    const replies = await Promise.all(
      Array.from({ length: 12 }, () => batch.call(2, renew)),
    );
    assert.ok(replies.every((r) => r.id === 2 && !r.granted));
    assert.equal(links.length, 12);
    assert.equal(links.filter((r) => r.reused).length, 8);
    assert.ok(
      links.every((r) => Number.isInteger(r.tlsMs) && r.elapsedMs >= r.tlsMs),
    );
  } finally {
    batch.close();
  }
  links.length = 0;
  const brokenObserver = await openVoter(
    { cluster, id: 1, ports: { ...ports, 1: 0 }, key: keys[1], certs },
    join(dir, "broken"),
    true,
    () => {
      throw Error("No telemetry");
    },
  );
  try {
    assert.equal((await brokenObserver.call(2, renew)).granted, false);
  } finally {
    brokenObserver.close();
  }
  // A local listener accepts a connection but never completes the
  // handshake. Distinguish this case from a signed negative vote.
  const sockets = new Set();
  const stalled = createServer((s) => sockets.add(s));
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  try {
    const observer = await start(
      1,
      { ports: { ...ports, 1: 0, 2: stalled.address().port } },
      "delay",
    );
    try {
      await assert.rejects(observer.call(2, renew), { code: "ABORT_ERR" });
      assert.equal(links[0].outcome, "timeout");
      assert.equal(links[0].tlsMs, null);
      assert.equal(links[0].reused, false);
      assert.ok(links[0].elapsedMs >= 1400);
    } finally {
      observer.close();
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    stalled.close();
  }
});

const childCode = `
  import {watchAuthority,assertAuthority} from "${new URL("../app/ha/guard.mjs", import.meta.url)}";
  import assert from "node:assert/strict";
  watchAuthority();
  assertAuthority();
  process.on("message", proof=>{
    if(proof.lease.term===1) {assertAuthority(); process.send("accepted");}
    else {assert.throws(assertAuthority,/expired/); process.send("revoked");}
  });
  process.send("ready");
  setInterval(()=>{},1000);
`;

for (const fault of ["disconnect", "wrong term"]) {
  test(
    "the supervised child exits after " + fault,
    { timeout: 9000 },
    async (t) => {
      const lease = { boot: randomUUID(), node: 1, term: 1 };
      const proof = () => ({
        lease,
        deadline: monotonic() + useMs,
        wallEnd: Date.now() + useMs,
      });
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", childCode],
        {
          env: { AW_WRITER_PROOF: JSON.stringify(proof()) },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          signal: AbortSignal.timeout(6500),
        },
      );
      const closed = once(child, "exit");
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      });
      let errors = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
      const receive = async (expected) => {
        const result = await Promise.race([once(child, "message"), closed]);
        assert.equal(result[0], expected, errors);
      };
      await receive("ready");
      child.send(proof());
      await receive("accepted");
      if (fault === "disconnect") child.disconnect();
      else {
        child.send({ ...proof(), lease: { ...lease, term: 2 } });
        await receive("revoked");
      }
      assert.deepEqual(await closed, [75, null], errors);
    },
  );
}
