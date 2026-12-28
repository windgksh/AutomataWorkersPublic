"""Five concurrent synthetic workloads. Run on idle controller 01.

Only verified integer programs may reuse machines. The Python control creates a
marker file on every call and checks that it never sees another request's file.
All measurements use the same API and PostgreSQL clocks as the live console.
"""

import argparse
import collections
import concurrent.futures
import json
import runpy
import statistics
import time
from pathlib import Path

helper = runpy.run_path(str(Path(__file__).with_name("check-fleet.py")))
api, stamp, ensure, clean = (helper[k] for k in ("api", "stamp", "ensure", "clean"))
COUNT = 20
NAMES = ["orders", "http", "shipping", "sensors", "support"]
SOURCES = [
    helper["PRICE"],
    "def run(item):\n    return sum(item)",
    """def run(item):
    units = (item['grams'] + 499) // 500
    return 2500 + max(0, units - 1) * 350 + item['zone'] * 700""",
    """def run(item):
    return min(1, max(0, abs(item['reading'] - item['target']) - item['tolerance']))""",
    """def run(item):
    from pathlib import Path
    marker = Path("support-case")
    if marker.exists():
        raise RuntimeError("cross-request state")
    marker.write_text(str(item['case']))
    subject = item["subject"].lower()
    if "refund" in subject:
        return "billing"
    if "delivery" in subject:
        return "logistics"
    return "product" """,
]
SUBJECTS = [
    "Please refund my order",
    "Delivery is late",
    "How do I set this up?",
    "REFUND requested",
]


def inputs(index, seed, count=COUNT):
    items = []
    answers = []
    for i in range(seed * 100, seed * 100 + count):
        if index == 0:
            price, qty, discount = 100 + i, i % 12, [0, 5, 10, 20][i % 4]
            items.append({"price": price, "qty": qty, "discount": discount})
            answers.append(price * qty - (price * qty * discount + 99) // 100)
        elif index == 1:
            # Sixty pre-aggregated 5xx counters in a one-minute window.
            counters = [
                (i * 7 + j * 13) % 9 if (i + j) % 4 == 0 else 0 for j in range(60)
            ]
            items.append(counters)
            answers.append(sum(counters))
        elif index == 2:
            grams, zone = 1 + i * 137 % 8300, i % 4
            items.append({"grams": grams, "zone": zone})
            answers.append(2500 + ((grams - 1) // 500) * 350 + zone * 700)
        elif index == 3:
            target, tolerance = 200 + i % 90, 3 + i % 10
            reading = target + (i * 13 % 23) - 11
            items.append({"reading": reading, "target": target, "tolerance": tolerance})
            answers.append(
                int(not (target - tolerance <= reading <= target + tolerance))
            )
        else:
            items.append({"case": i, "subject": SUBJECTS[i % 4]})
            answers.append(["billing", "logistics", "product", "billing"][i % 4])
    return items, answers


def idle_window(timeout=120):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        s = api()
        w = s["worker"]
        if (
            s["redis"]["online"]
            and w["readySlots"] == 16
            and not w["active"]
            and not w["draining"]
            and not w["retiring"]
            and not s["stats"]["active"]
            and not s["stats"]["waiting"]
            and not s["stats"]["draining"]
            and not s["stats"]["unresolved"]
            and all(n["pool"] and not n["pool"]["pressure"] for n in w["nodes"])
        ):
            return s
        time.sleep(0.15)
    raise RuntimeError("Need two healthy workers and no competing traffic")


def program(i, seed, reuse):
    return {
        "name": "Mix · "
        + NAMES[i]
        + " · "
        + ("reuse" if reuse else "fresh")
        + " · "
        + str(seed),
        "source": SOURCES[i],
        "items": inputs(i, seed)[0],
        "parallel": 4 if i == 4 else 3,
        "timeout": 5,
        "blockSize": 1,
        "reuse": reuse,
    }


def read_wave(ids, deadline=100):
    until = time.monotonic() + deadline
    jobs = [None] * len(ids)
    while time.monotonic() < until:
        for i, key in enumerate(ids):
            if jobs[i] is None or not jobs[i]["ended"]:
                jobs[i] = api("jobs/" + key)
        if all(j["ended"] for j in jobs):
            ensure(all(j["status"] == "succeeded" for j in jobs), "Failed job")
            return jobs
        time.sleep(0.20)
    raise RuntimeError("Unsettled wave")


def final_check(ids):
    finished = []
    for job_id in ids:
        j = api("jobs/" + job_id)
        ensure(
            j["status"] == "succeeded"
            and all(a["reclaimed"] and a["reclaimedAt"] for a in j["attempts"]),
            "Unconfirmed disposal",
        )
        ensure(
            all(t["metrics"]["reclaimed"] for t in j["tasks"]),
            "Receipt did not reach task",
        )
        finished.extend(j["attempts"])
    return finished


def collect(jobs, seed, reuse, owners):
    first = min(stamp(j["created"]) for j in jobs)
    last = max(stamp(j["ended"]) for j in jobs)
    parts = []
    all_rows = []
    for i, j in enumerate(jobs):
        ensure(j["spec"]["items"] == inputs(i, seed)[0], "Input mismatch")
        ensure(
            len(j["tasks"]) == COUNT and len(j["attempts"]) == COUNT,
            "Unexpected retries",
        )
        ensure(
            [t["rows"][0]["value"] for t in j["tasks"]] == inputs(i, seed)[1],
            "Wrong result",
        )
        runtime = "python" if i == 4 else "rust"
        ensure(j["routing"]["runtime"] == runtime, "Unexpected route")
        events = {
            e["task"]: stamp(e["at"]) - first
            for e in j["events"]
            if e["event"] == "running"
        }
        rows = []
        for index, t in sorted(
            enumerate(j["tasks"]), key=lambda pair: pair[1]["started"]
        ):
            m = t["metrics"]
            ensure(
                t["state"] == "succeeded"
                and t["ordinal"] == index
                and t["size"] == 1
                and t["rows"][0]["ok"],
                "Missing row",
            )
            ensure(
                m["runtime"] == runtime and m["worker"] in ("worker-1", "worker-2"),
                "Wrong worker",
            )
            node = int(m["worker"][-1])
            pooled = reuse and runtime == "rust"
            ensure(bool(m.get("poolId")) == pooled, "Unexpected reuse policy")
            vm, disk = m["vm"], m["disk"]
            ensure(
                vm.startswith("mch_") and disk.startswith("dsk_"), "Resource ID missing"
            )
            key = (i, m.get("poolId"), node)
            if pooled:
                ensure(m["disposition"] == "pooled", "VM was not released")
            pid = t["rows"][0]["pid"]
            begin, end = stamp(t["started"]) - first, stamp(t["ended"]) - first
            if vm in owners:
                record = owners[vm]
                ensure(
                    pooled
                    and record["key"] == key
                    and record["disk"] == disk
                    and m.get("poolHit"),
                    "VM crossed program boundary",
                )
                # A lease reserves a worker slot. It does not bind a concrete
                # VM until the worker checks out an idle entry. The controller
                # can assign a second slot before it hears of the first result.
                ensure(
                    record["end"] <= first + events[t["id"]], "Overlapping VM activity"
                )
                ensure(
                    m["use"] == len(record["pids"]) + 1, "Missing or duplicate checkout"
                )
                ensure(pid not in record["pids"], "Child process reused")
                record["pids"].add(pid)
                record["end"] = first + end
            else:
                ensure(not m.get("poolHit"), "Untracked reused VM")
                ensure(not pooled or m["use"] == 1, "Missing first use")
                ensure(
                    not any(r["disk"] == disk for r in owners.values()),
                    "Disk mapped to two VMs",
                )
                owners[vm] = {
                    "key": key,
                    "disk": disk,
                    "end": first + end,
                    "pids": {pid},
                }
            ensure(
                0 <= begin <= events[t["id"]] <= end <= last - first,
                "Invalid timestamps",
            )
            rows.append(
                {
                    "kind": i,
                    "node": node,
                    "block": index + 1,
                    "begin": begin,
                    "running": events[t["id"]],
                    "end": end,
                    "hit": bool(m.get("poolHit")),
                    "vm": vm[-8:],
                    "disk": disk[-8:],
                }
            )
        hits = sum(x["hit"] for x in rows)
        all_rows.extend(rows)
        parts.append(
            {
                "name": NAMES[i],
                "runtime": runtime,
                "items": len(rows),
                "elapsedMs": stamp(j["ended"]) - stamp(j["created"]),
                "firstMs": min(r["end"] for r in rows) + first - stamp(j["created"]),
                "hits": hits,
                "created": COUNT - hits,
                "byHost": [sum(r["node"] == k for r in rows) for k in (1, 2)],
            }
        )
    peak = max(
        sum(r["begin"] <= x["begin"] < r["end"] for r in all_rows) for x in all_rows
    )
    ensure(0 < peak <= 16, "Exceeded fleet concurrency")
    ensure(
        max(stamp(j["created"]) for j in jobs) < min(stamp(j["ended"]) for j in jobs),
        "No mixed workload overlap",
    )
    return {
        "seed": seed,
        "reuse": reuse,
        "elapsedMs": last - first,
        "peakLeases": peak,
        "jobs": parts,
        "timeline": all_rows,
    }


def breakdown(ids):
    # Queue includes earlier batches under each job's parallelism window.
    # Only subtract intervals, never clocks across two different machines.
    rows = []
    for i, job_id in enumerate(ids):
        j = api("jobs/" + job_id)
        for t in j["tasks"]:
            m = t["metrics"]
            started = stamp(t["started"])
            turn = stamp(t["ended"]) - started
            rows.append(
                [
                    i // 5,
                    i % 5,
                    int(m["worker"][-1]),
                    int(bool(m.get("poolHit"))),
                    started - stamp(j["created"]),
                    turn,
                    m["copyMs"],
                    m["startMs"],
                    m["resultMs"],
                    t["rows"][0]["durationMs"],
                    m.get("cleanupMs"),
                ]
            )
    return {
        "columns": [
            "wave",
            "kind",
            "node",
            "hit",
            "queueMs",
            "leaseMs",
            "copyMs",
            "startMs",
            "resultMs",
            "childMs",
            "freshCleanupMs",
        ],
        "rows": rows,
    }


def run(auto=False):
    initial = clean(True, timeout=150)
    idle_window()
    ensure(
        len([r for r in api("registry") if r["available"]]) == 4, "Expected four Points"
    )
    trials = []
    owners = {}
    ids = []
    for seed in range(1, 6):
        for reuse in [False, True] if seed % 2 else [True, False]:
            idle_window()
            with concurrent.futures.ThreadPoolExecutor(5) as pool:
                submitted = list(
                    pool.map(
                        lambda i, seed=seed, reuse=reuse: api(
                            "jobs",
                            {
                                **program(i, seed, reuse),
                                **({"parallel": "auto"} if auto else {}),
                            },
                        ),
                        range(5),
                    )
                )
            group = [j["id"] for j in submitted]
            ids.extend(group)
            print("Submitted", seed, "pooled" if reuse else "fresh", flush=True)
            jobs = read_wave(group)
            trial = collect(jobs, seed, reuse, owners)
            trials.append(trial)
            idle = idle_window()["worker"]["idle"]
            trial["idleAfter"] = idle
            print(
                "Completed",
                trial["elapsedMs"],
                "ms",
                sum(p["hits"] for p in trial["jobs"]),
                "hits",
                idle,
                "idle",
                flush=True,
            )
    print("Waiting for idle eviction", flush=True)
    post = clean(True, timeout=160)
    ensure(
        post["worker"]["idle"]
        == post["worker"]["retiring"]
        == post["stats"]["retained"]
        == 0,
        "Pool not empty",
    )
    attempts = final_check(ids)
    summary = {}
    for key, reuse in [("fresh", False), ("pooled", True)]:
        group = [t for t in trials if t["reuse"] == reuse]
        median = statistics.median(t["elapsedMs"] for t in group)
        sample = next(t for t in group if t["elapsedMs"] == median)
        summary[key] = {
            "medianMs": median,
            "seed": sample["seed"],
            "timeline": sample["timeline"],
        }
    phys = collections.Counter()
    for a in attempts:
        m = a["metrics"]
        phys[m["vm"]] = m["disposalReason"]
    ensure(len(phys) == len(owners), "Unverified VM")
    ensure(
        sum(p["created"] for t in trials for p in t["jobs"]) == len(phys),
        "Count mismatch",
    )
    ensure(
        all(v in ("fresh", "capacity", "idle", "age", "uses") for v in phys.values()),
        "Unexpected disposal",
    )
    ensure(
        sum(1 for t in trials for p in t["jobs"] if p["hits"]) > 0,
        "Pool did not serve a hit",
    )
    print(
        "All attempts and resources accounted for",
        len(attempts),
        len(owners),
        flush=True,
    )
    return {
        "parallel": "auto" if auto else [3, 3, 3, 3, 4],
        "itemsPerJob": COUNT,
        "rounds": 5,
        "limitPerNode": initial["worker"]["nodes"][0]["pool"]["limit"],
        "idleMs": initial["worker"]["nodes"][0]["pool"]["idleMs"],
        "trials": [{k: v for k, v in t.items() if k != "timeline"} for t in trials],
        "summary": summary,
        "confirmedAttempts": len(attempts),
        "distinctVMs": len(owners),
        "disposals": dict(collections.Counter(phys.values())),
        "intervals": breakdown(ids),
        "after": {
            k: post["worker"]["inventory"][k]
            for k in (
                "machines",
                "writableDisks",
                "frozenDisks",
                "points",
                "orphanedLeases",
                "untrackedResources",
            )
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--auto", action="store_true", help="Use the current fair share for all jobs"
    )
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    ensure(not args.output.exists(), "Output already exists")
    report = run(args.auto)
    with args.output.open("x") as file:
        json.dump(report, file, indent=2)
        file.write("\n")
