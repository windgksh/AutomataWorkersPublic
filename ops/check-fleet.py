"""Run on controller 01, on an idle two-worker development deployment.

The explicit flag permits stopping only aw-local-worker. No hosted model,
customer data, database password or privileged HTTP endpoint is involved.
"""

import argparse
import collections
import datetime
import http.client
import json
import os
import socket
import statistics
import subprocess
import time
import uuid
from pathlib import Path

UNIT = "aw-local-worker.service"
NODES = ("worker-1", "worker-2")
TOTAL = 128
PRICE = """def run(item):
    subtotal = item['price'] * item['qty']
    return subtotal * (100 - item['discount']) // 100"""
SLOW = """def run(item):
    import time
    time.sleep(1.8)
    return item ** 2"""
ORDERS = [
    {"price": i + 100, "qty": i % 12, "discount": 10 if i % 4 == 0 else 0}
    for i in range(TOTAL)
]


class LocalHTTP(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(8)
        self.sock.connect("/run/aw-main/http.sock")


def api(path="status", body=None, *, key=None):
    c = LocalHTTP("localhost")
    try:
        c.request(
            "GET" if body is None else "POST",
            "/v1/" + path,
            None if body is None else json.dumps(body),
            {
                "Content-Type": "application/json",
                "Idempotency-Key": key or str(uuid.uuid4()),
            },
        )
        r = c.getresponse()
        if r.status not in (200, 202):
            raise RuntimeError(f"Controller HTTP {r.status}")
        return json.loads(r.read())
    finally:
        c.close()


def ensure(condition, message):
    if not condition:
        raise RuntimeError(message)


def stamp(value):
    return round(datetime.datetime.fromisoformat(value).timestamp() * 1000)


def idle(s):
    return not any(s["stats"][k] for k in ("active", "waiting", "unresolved"))


def clean(dual, after=0, timeout=100):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        s = api()
        w = s["worker"]
        nodes = {n["id"]: n for n in w["nodes"]}
        ensure(set(nodes) == set(NODES), "Two configured worker identities required")
        visible = [n for n in nodes.values() if n["accepting"]]
        inventory = [n["inventory"] for n in visible]
        if (
            idle(s)
            and s["redis"]["online"]
            and not s["redis"]["stream"]
            and not w["active"]
            and w["readySlots"] == (16 if dual else 8)
            and nodes["worker-2"]["accepting"]
            and nodes["worker-1"]["online"] == dual
            and all(
                v["templateReady"]
                and v["rustReady"]
                and stamp(v["checkedAt"]) >= after
                and v["points"] == 2
                and v["frozenDisks"] == 2
                and not any(
                    v[k]
                    for k in (
                        "machines",
                        "writableDisks",
                        "untrackedResources",
                        "orphanedLeases",
                    )
                )
                for v in inventory
            )
        ):
            return s
        time.sleep(0.25)
    raise RuntimeError("Timed out awaiting fresh, idle worker inventories")


def service(cmd, nowait=False):
    ensure(cmd in ("start", "stop"), "Unexpected unit action")
    subprocess.run(
        ["systemctl", cmd, *(["--no-block"] if nowait else []), UNIT],
        check=True,
        timeout=85,
    )


def request(items, source, title, block=1):
    job = api(
        "jobs",
        {
            "name": title,
            "source": source,
            "parallel": 16,
            "timeout": 5,
            "reduce": "sum",
            "items": items,
            "blockSize": block,
        },
    )
    ensure(not job["duplicate"], "Unexpected duplicate")
    print("Submitted", title, job["id"], flush=True)
    return "jobs/" + job["id"]


def finish(path, allow_disconnected=False):
    deadline = time.monotonic() + 170
    while time.monotonic() < deadline:
        job = api(path)
        if job["ended"]:
            ensure(job["status"] == "succeeded", "Job did not succeed")
            if all(
                a["reclaimed"]
                or (
                    allow_disconnected
                    and a["worker"] == "worker-1"
                    and a["status"] == "lease_expired"
                )
                for a in job["attempts"]
            ):
                return job
        time.sleep(0.20)
    raise RuntimeError("Timed out waiting for settlement")


def results(job, expected):
    tasks = job["tasks"]
    ensure(len(tasks) == len(expected), "Block count changed")
    ensure(
        all(
            t["ordinal"] == i
            and t["size"] == 1
            and t["state"] == "succeeded"
            and t["rows"][0]["ok"]
            and t["rows"][0]["value"] == expected[i]
            for i, t in enumerate(tasks)
        ),
        "Independent output mismatch",
    )
    ensure(job["summary"]["value"] == sum(expected), "Reduction mismatch")
    return sum(expected)


def trace(job):
    start = stamp(job["created"])

    def ms(v):
        return stamp(v) - start

    ids = {t["id"]: t["ordinal"] + 1 for t in job["tasks"]}
    events = collections.defaultdict(list)
    for e in job["events"]:
        if e["task"]:
            events[e["task"]].append(e)
    counts = collections.Counter()
    runs = []
    seen = {"vm": set(), "disk": set()}
    for a in job["attempts"]:
        ensure(a["reclaimed"] and a["metrics"]["reclaimed"], "Outstanding cleanup")
        task = a["task"]
        counts[task] += 1
        attempt = counts[task]
        m = a["metrics"]
        ensure(
            a["worker"] in NODES and m["worker"] == a["worker"], "Unattributed attempt"
        )
        for k, resources in seen.items():
            if m.get(k):
                ensure(m[k] not in resources, "Reused resource")
                resources.add(m[k])
        segment = {}
        for e in events[task]:
            if e["event"] == "leased" and e["data"]["attempt"] == attempt:
                segment["leased"] = ms(e["at"])
            if "leased" not in segment:
                continue
            if e["event"] in ("running", "cleaning"):
                segment[e["event"]] = ms(e["at"])
            if e["event"] in ("succeeded", "retry"):
                break
        ensure("leased" in segment, "Missing lease evidence")
        if a["status"] == "succeeded":
            ensure(
                m.get("vm")
                and m.get("disk")
                and "running" in segment
                and "cleaning" in segment,
                "Missing VM evidence",
            )
        runs.append(
            {
                "block": ids[task],
                "attempt": attempt,
                "node": int(a["worker"][-1]),
                "runtime": m["runtime"],
                "status": a["status"],
                "begin": ms(a["started"]),
                "running": segment.get("running"),
                "cleaning": segment.get("cleaning"),
                "end": ms(a["ended"]),
                "vm": m.get("vm", "")[-8:],
                "disk": m.get("disk", "")[-8:],
            }
        )
    peak = max(sum(y["begin"] <= r["begin"] < y["end"] for y in runs) for r in runs)
    return {
        "durationMs": ms(job["ended"]),
        "attempts": len(runs),
        "peakLeases": peak,
        "perHost": [sum(r["node"] == i for r in runs) for i in (1, 2)],
        "vms": len(seen["vm"]),
        "disks": len(seen["disk"]),
        "reclaimed": len(runs),
        "timeline": runs,
    }


def trial(dual, warm=False):
    size = 16 if warm else TOTAL
    spec = ORDERS[:size]
    mode = "warm-up" if warm else "measurement"
    job = finish(
        request(
            spec, PRICE, f"Fleet · {1 + int(dual)} worker(s) · {size} orders · {mode}"
        )
    )
    expected = []
    for row in spec:
        gross = row["price"] * row["qty"]
        expected.append(gross - (gross * row["discount"] + 99) // 100)
    answer = results(job, expected)
    proof = trace(job)
    ensure(
        proof["attempts"] == proof["vms"] == proof["disks"] == size,
        "Interrupted baseline",
    )
    ensure(all(a["runtime"] == "rust" for a in proof["timeline"]), "Runtime changed")
    ensure(
        bool(proof["perHost"][0]) == dual and proof["perHost"][1],
        "Unexpected placement",
    )
    ensure(proof["peakLeases"] <= (16 if dual else 8), "Lease limit exceeded")
    clean(dual, stamp(job["ended"]))
    print(
        "Completed",
        proof["durationMs"],
        "ms",
        proof["perHost"],
        "peak",
        proof["peakLeases"],
        flush=True,
    )
    return {"sum": answer, **proof}


def throughput():
    data = {False: [], True: []}
    # Three counterbalanced pairs. A single-worker trial keeps host 02
    # available and stops only the local daemon. The controller never moves.
    online = True
    for dual in [False, True, True, False, False, True]:
        if dual != online:
            ensure(idle(api()), "Unexpected competing job")
            service("start" if dual else "stop")
            online = dual
            clean(dual)
            trial(dual, True)
        data[dual].append(trial(dual))

    def summarize(group):
        times = [t["durationMs"] for t in group]
        middle = statistics.median(times)
        return {
            "trials": [{k: v for k, v in t.items() if k != "timeline"} for t in group],
            "medianMs": middle,
            "ordersPerSecond": round(TOTAL * 1000 / middle, 3),
            "timeline": group[times.index(middle)]["timeline"],
        }

    one, two = summarize(data[False]), summarize(data[True])
    return {
        "orders": TOTAL,
        "single": one,
        "dual": two,
        "speedup": round(one["medianMs"] / two["medianMs"], 4),
    }


def batched_trial(block):
    clean(True)
    job = finish(
        request(ORDERS, PRICE, f"Fleet · Rust · {block} per VM · 128 orders", block)
    )
    n = TOTAL // block
    ensure(len(job["tasks"]) == n, "Invalid block count")
    actual = []
    for i, t in enumerate(job["tasks"]):
        ensure(
            t["state"] == "succeeded"
            and t["ordinal"] == i
            and t["size"] == block
            and t["attempts"] == 1,
            "Unexpected block",
        )
        ensure(
            len(t["rows"]) == block and len({r["pid"] for r in t["rows"]}) == block,
            "Expected a process per item",
        )
        for row in t["rows"]:
            ensure(row["ok"], "Item failed")
            actual.append(row["value"])
    expected = []
    for item in ORDERS:
        gross = item["qty"] * item["price"]
        expected.append(gross - (gross * item["discount"] + 99) // 100)
    ensure(
        actual == expected and sum(expected) == job["summary"]["value"],
        "Order mismatch",
    )
    p = trace(job)
    runs = p.pop("timeline")
    ensure(all(a["runtime"] == "rust" for a in runs), "Runtime changed")
    ensure(
        n == p["vms"] == p["disks"] == p["attempts"] == p["reclaimed"],
        "Resource count mismatch",
    )
    ensure(p["peakLeases"] <= min(16, n), "Excess concurrency")
    metrics = [t["metrics"] for t in job["tasks"]]
    p.update(
        {
            "blockSize": block,
            "sum": sum(actual),
            "prepareMs": sum(m["startMs"] for m in metrics),
            "executeMs": sum(m["resultMs"] - m["startMs"] for m in metrics),
            "cleanupMs": sum(m["cleanupMs"] for m in metrics),
            "vmTimeMs": sum(m["totalMs"] for m in metrics),
            "processMs": round(
                sum(r["durationMs"] for t in job["tasks"] for r in t["rows"]), 3
            ),
        }
    )
    clean(True, stamp(job["ended"]))
    print(
        "Completed batch",
        block,
        p["durationMs"],
        "ms",
        p["perHost"],
        "peak",
        p["peakLeases"],
        flush=True,
    )
    return p


def batching():
    # Each block size occupies each position in a series once.
    trial(True, True)
    sizes = [1, 8, 2, 16, 4]
    trials = []
    for i in range(len(sizes)):
        for block in sizes[i:] + sizes[:i]:
            trials.append(batched_trial(block))
    medians = {
        b: statistics.median(t["durationMs"] for t in trials if t["blockSize"] == b)
        for b in sorted(sizes)
    }
    return {
        "orders": TOTAL,
        "runtime": "rust",
        "parallel": 16,
        "trials": trials,
        "medianMs": medians,
    }


def failover():
    clean(True)
    path = request(list(range(1, 49)), SLOW, "Fleet · stop worker 01 · 48 squares")
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        job = api(path)
        running = collections.Counter(
            t["metrics"].get("worker") for t in job["tasks"] if t["state"] == "running"
        )
        done = [t["ordinal"] + 1 for t in job["tasks"] if t["state"] == "succeeded"]
        if len(done) >= 6 and min(running[n] for n in NODES) >= 4:
            break
        if job["ended"]:
            raise RuntimeError("Test completed before injection")
        time.sleep(0.045)
    else:
        raise RuntimeError("No safe stop window")
    start = stamp(job["created"])
    status = api()
    own = sum(
        t["state"] in ("leased", "running", "cleaning", "queued") for t in job["tasks"]
    )
    ensure(
        status["stats"]["waiting"] + status["stats"]["active"] <= own,
        "Other work detected",
    )
    ensure(
        [j["id"] for j in api("jobs") if not j["ended"]] == [job["id"]],
        "Not our exclusive test job",
    )
    requested = stamp(api()["now"]) - start
    service("stop", True)
    print("Stopped the local worker after", len(done), "settled blocks", flush=True)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        s = api()
        if s["worker"]["degraded"] and s["worker"]["readySlots"] == 8:
            ensure(s["worker"]["inventory"] is None, "Misleading aggregate inventory")
            lost = stamp(s["now"]) - start
            break
        time.sleep(0.075)
    else:
        raise RuntimeError("Worker did not disconnect")
    job = finish(path, allow_disconnected=True)
    answer = results(job, [n * n for n in range(1, 49)])
    ensure(
        all(job["tasks"][n - 1]["attempts"] == 1 for n in done),
        "Settled block replayed",
    )
    before = api()
    pending = before["stats"]["unresolved"]
    ensure(before["worker"]["degraded"] and pending > 0, "Missing pending cleanup")
    ensure(
        not any(
            a["worker"] == "worker-2" and a["status"] != "succeeded"
            for a in job["attempts"]
        ),
        "Healthy worker was disturbed",
    )
    attempts = len(job["attempts"])
    ensure(pending == attempts - 48, "Unexpected attempt history")
    service("start")
    health = clean(True, stamp(job["ended"]))
    final = api(path)
    ensure(
        job["summary"] == final["summary"] and attempts == len(final["attempts"]),
        "Late result changed outcome",
    )
    proof = trace(final)
    pairs = collections.defaultdict(list)
    for r in proof["timeline"]:
        pairs[r["block"]].append(r)
    moved = []
    for n, runs in pairs.items():
        if len(runs) == 1:
            ensure(runs[0]["status"] == "succeeded", "Single attempt failed")
            continue
        ensure(
            [r["node"] for r in runs] == [1, 2]
            and [r["status"] for r in runs] == ["lease_expired", "succeeded"],
            "Unexpected recovery",
        )
        ensure(runs[0]["end"] <= runs[1]["begin"], "Overlapping leases")
        moved.append(n)
    ensure(len(moved) == pending, "Not all interrupted blocks moved")
    inventory = health["worker"]["inventory"]
    print("Handoff completed", moved, "sum", answer, flush=True)
    return {
        **proof,
        "sum": answer,
        "items": 48,
        "delayMs": 1800,
        "leaseMs": 18000,
        "stopRequestedMs": requested,
        "disconnectSeenMs": lost,
        "settledAtLastPoll": done,
        "verifiedAfterReturnMs": stamp(health["now"]) - start,
        "transferred": sorted(moved),
        "pendingBeforeReturn": pending,
        "pendingAfterReturn": health["stats"]["unresolved"],
        "after": {
            k: inventory[k]
            for k in (
                "machines",
                "writableDisks",
                "points",
                "frozenDisks",
                "orphanedLeases",
                "untrackedResources",
            )
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stop-local-worker", action="store_true")
    parser.add_argument(
        "--mode", choices=["failover", "throughput", "batching"], required=True
    )
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.mode != "batching" and not args.stop_local_worker:
        parser.error("This experiment requires --stop-local-worker")
    ensure(
        os.geteuid() == 0 and not args.output.exists(),
        "Run on host 01 with a fresh output path",
    )
    ensure(
        subprocess.run(
            ["systemctl", "is-active", "--quiet", UNIT], check=False
        ).returncode
        == 0,
        "Local worker must already be running",
    )
    ensure(idle(api()), "Use an idle development system")
    clean(True)
    try:
        report = {"failover": failover, "throughput": throughput, "batching": batching}[
            args.mode
        ]()
        with args.output.open("x") as file:
            json.dump(report, file, indent=2)
            file.write("\n")
    finally:
        if args.mode != "batching":
            service("start")
        clean(True)
