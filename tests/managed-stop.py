# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko==5.1.0"]
# ///
"""Stop one replica belonging to the paired live development fixture."""

import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ops"))
import deploy

STOP = """
import {connect} from "virtax";
import {readFileSync} from "node:fs";
import {digest} from "./app/shared/input.mjs";
const [uid,expected,namespace]=process.argv.slice(2);
const c=await connect({endpoint:"127.0.0.1",apiKey:readFileSync(process.env.CREDENTIALS_DIRECTORY+"/virtax","utf8").trim()});
try {
 const labels={awapp:namespace,awrole:"service",awprofile:"orders",awuid:uid,awslot:"0"};
 const live=(await c.machine.list({labels})).filter(m=>Object.entries(labels).every(([k,v])=>m.labels?.[k]===v));
 if(live.length!==1 || live[0].phase!=="running" || digest(live[0].id).slice(0,16)!==expected)
    throw Error("managed_probe_mismatch");
 const result=await c.machine.stop(live[0],{force:true,wait:true,signal:AbortSignal.timeout(12000)});
 if(!("arrived" in result))throw Error("managed_stop_unconfirmed");
 console.log("stopped");
}finally{await c.close()}
"""


def main():
    request = json.load(sys.stdin)
    token = request["fixture"]
    if not re.fullmatch(r"[0-9a-f]{12}", token):
        raise ValueError("Expected paired live test")
    port = int(os.environ.get("AW_PORT", "8787"))
    with urllib.request.urlopen(
        f"http://127.0.0.1:{port}/v1/services", timeout=8
    ) as reply:
        state = json.load(reply)
    orders, checks = state["services"]
    if not (
        state["settled"]
        and state["revision"] == request["revision"]
        and orders["name"] == "aw-orders-" + token
        and orders["profile"] == "orders"
        and orders["lifetime"] == "persistent"
        and orders["count"] == 2
        and orders["vmMiB"] == 256
        and checks["name"] == "aw-checks-" + token
        and checks["profile"] == "checks"
        and checks["lifetime"] == "temporary"
        and checks["count"] == 4
        and 12000 < checks["expiresAt"] - time.time() * 1000 <= 120000
    ):
        raise ValueError("Test layout changed")
    uid = orders["uid"]
    owner = orders["hosts"][0]
    worker = next(w for w in state["workers"] if w["worker"] == owner)
    replica = next(
        i
        for i in worker["inventory"]["instances"]
        if i["uid"] == uid and i["slot"] == 0
    )
    vm = replica["vm"]
    if not (
        re.fullmatch("[a-f0-9-]{36}", uid)
        and re.fullmatch("[a-f0-9]{16}", vm)
        and owner in ("worker-1", "worker-2")
        and replica["ready"]
        and vm == request["vm"]
    ):
        raise ValueError("Unexpected instance")
    number = int(owner[-1])
    node = deploy.Host(number, deploy.settings())
    try:
        result = node.run(f"""cd /opt/automata-workers/current
systemd-run --quiet --wait --collect --pipe --working-directory="$PWD" --uid=aw-worker --gid=aw-worker -p 'LoadCredential=virtax:/root/automata-workers/virtax/.virtax-state/api-key' -p NoNewPrivileges=true -p ProtectSystem=strict -p ProtectHome=true -p PrivateDevices=true -p PrivateTmp=true -p RuntimeMaxSec=25 /opt/automata-workers/node/bin/node --input-type=module - {uid} {vm} aw-managed-{number} <<'JS'
{STOP}
JS""")
        if result != "stopped":
            raise RuntimeError("Stop not confirmed")
        print(result)
    finally:
        node.close()


if __name__ == "__main__":
    main()
