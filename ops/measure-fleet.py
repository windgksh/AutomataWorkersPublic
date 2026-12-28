# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko==5.1.0"]
# ///
"""Two authorized development hosts. Read-only system counters around a wave.

Use the same private input file throughout. Only new execution leases on
worker-2 are paused for a one-host run. No daemon is stopped. Never run this
while the deployment is accepting work from other users.
"""

import argparse
import json
import os
import shlex
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import deploy

# No file or listener on either host. EOF or a dead SSH connection ends
# collection. The independent hard limit also covers a wedged client.
SAMPLE = r"""
import os, json, select, time, subprocess, sys
from pathlib import Path
name=json.loads(subprocess.check_output(["ip","-j","route","show","default"]))[0]["dev"]
net=Path("/sys/class/net")/name/"statistics"
def fs():
    v=os.statvfs("/opt/automata-workers")
    return ((v.f_blocks-v.f_bfree)*v.f_frsize,v.f_blocks*v.f_frsize)
def counters():
    cpu=list(map(int,Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    psi=int(Path("/proc/pressure/cpu").read_text().splitlines()[0].split("total=")[1])
    return (time.monotonic_ns(),int((net/"rx_bytes").read_text()),int((net/"tx_bytes").read_text()),sum(cpu),cpu[3]+cpu[4],psi)
t0,rx,tx,j,idle,wait=counters()
used,size=fs()
peak=used
n=1
print("ready",flush=True)
while time.monotonic_ns()-t0<240_000_000_000:
    done,_,_=select.select([sys.stdin],[],[],0.20)
    used2,_=fs()
    n+=1
    peak=max(peak,used2)
    if done: break
else: sys.exit(3)
t1,rx2,tx2,j2,idle2,wait2=counters()
print(json.dumps(dict(windowMs=round((t1-t0)/1e6),samples=n,fsBytes=size,startUsedBytes=used,
peakUsedBytes=peak,endUsedBytes=used2,rxBytes=rx2-rx,txBytes=tx2-tx,cpuTicks=j2-j,
busyTicks=(j2-j)-(idle2-idle),cpuStallUs=wait2-wait)))
"""


def begin(host):
    stdin, stdout, _ = host.conn.exec_command(
        "python3 -I -u -c " + shlex.quote(SAMPLE), timeout=260
    )
    if stdout.readline().strip() != "ready":
        raise RuntimeError("Host sampler unavailable")
    return stdin, stdout


def collect(pair):
    stdin, stdout = pair
    stdin.channel.shutdown_write()
    row = json.loads(stdout.read())
    if stdout.channel.recv_exit_status():
        raise RuntimeError("Incomplete sample")
    return row


def measure(pool, machines, inputs, hosts, dest, window=None):
    streams = list(pool.map(begin, machines))
    try:
        with inputs.open("rb") as data:
            result = subprocess.run(
                ["node", "bench/fleet-usage.mjs", "--run", "--hosts", hosts]
                + (["--window", str(window)] if window is not None else []),
                stdin=data,
                stdout=subprocess.PIPE,
                timeout=220,
                check=True,
            )
    finally:
        counters = list(pool.map(collect, streams))
    receipt = json.loads(result.stdout)
    with dest.open("x") as out:
        json.dump({"receipt": receipt, "measurements": counters}, out)
    usage = receipt["usage"]
    print(
        dest.name,
        hosts,
        "hosts",
        usage["durationMs"],
        "ms",
        usage["peak"],
        "peak",
        usage["leaseMs"],
        "lease ms",
        flush=True,
    )


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--run", required=True, action="store_true")
    p.add_argument("--inputs", type=Path, required=True)
    p.add_argument(
        "--crossover",
        action="store_true",
        help="Run both replay windows in balanced order for every host count",
    )
    p.add_argument("--order", choices=["12", "12212112", "21121221"], required=True)
    p.add_argument("--out", type=Path, required=True)
    opt = p.parse_args()
    if not opt.inputs.is_file():
        p.error("Prepare the fixed inputs first")
    opt.out.mkdir(mode=0o700)
    cfg = deploy.settings()
    sessions = []
    try:
        for i in (1, 2):
            sessions.append(deploy.Host(i, cfg))
        with ThreadPoolExecutor(2) as pool:
            ordinal = 0
            for index, hosts in enumerate(opt.order):
                policies = (
                    ([0, 15000] if index % 4 < 2 else [15000, 0])
                    if opt.crossover
                    else [None]
                )
                for window in policies:
                    ordinal += 1
                    measure(
                        pool,
                        sessions,
                        opt.inputs,
                        hosts,
                        opt.out / f"{ordinal:02d}.json",
                        window,
                    )
    finally:
        for host in sessions:
            host.close()


if __name__ == "__main__":
    main()
