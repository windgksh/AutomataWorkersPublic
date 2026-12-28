"""Synthetic workload and fault assertions. Never points at a deployed API."""

import os
import runpy
import signal
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from drill import Handoff, elapsed, ensure
from lab import until
from topology import target

MIX = runpy.run_path(str(Path(__file__).resolve().parents[1] / "check-mix.py"))


def batch(index, seed=71, count=4):
    items, answers = MIX["inputs"](index, seed, count)
    spec = {
        **MIX["program"](index, seed, False),
        "items": items,
        "parallel": "auto",
        "name": "Handoff " + MIX["NAMES"][index] + " " + str(seed),
    }
    return spec, answers, str(uuid.uuid4())


def verified(job, expected):
    tasks = job["tasks"]
    attempts = job["attempts"]
    ensure(job["status"] == "succeeded", "Job failed")
    ensure(len(tasks) == len(expected), "Unexpected block count")
    successes = Counter(a["task"] for a in attempts if a["status"] == "succeeded")
    ensure(len(successes) == len(tasks), "Missing or extra result")
    for i, task in enumerate(tasks):
        ensure(successes[task["id"]] == 1, "Duplicate successful receipt")
        ensure(
            task["offset"] == i and len(task["rows"]) == 1, "Incorrect output position"
        )
        row = task["rows"][0]
        ensure(row["ok"] and row["value"] == expected[i], "Value check failed")
        ensure(
            task["metrics"].get("vm") and task["metrics"].get("worker") == "worker-2",
            "Missing real worker execution evidence",
        )
    ensure(all(a["reclaimed"] for a in attempts), "Missing cleanup receipt")
    return {
        "inputs": len(tasks),
        "attempts": len(attempts),
        "reclaimed": sum(a["reclaimed"] for a in attempts),
        "runtimes": dict(Counter(t["metrics"]["runtime"] for t in tasks)),
        "outcomes": dict(Counter(a["status"] for a in attempts)),
    }


class Drill(Handoff):
    def __init__(self, lab, router, *, pause_witness=False):
        super().__init__(lab, router)
        self.pause_witness = pause_witness
        self.report["workloads"] = []

    def settle(self, node, submitted):
        def idle():
            actual, code, state = self.r.request()
            if actual != node or code != 200:
                return False
            s = state["stats"]
            return (
                not any(
                    s[k]
                    for k in ("active", "waiting", "draining", "unresolved", "retained")
                )
                and state["worker"]["readySlots"] == 2
                and s
            )

        stats = until(idle, "a settled queue and all cleanup receipts", 140)
        for spec, answers, key, job_id in submitted:
            job = self.request(node, "jobs/" + job_id)
            record = verified(job, answers)
            self.report["workloads"].append({"name": spec["name"], **record})
        print(
            "Verified",
            len(submitted),
            "jobs. Total inputs",
            stats["inputs"],
            "unresolved",
            stats["unresolved"],
            flush=True,
        )
        return stats

    def unavailable(self, leader, why):
        # Stay beyond the 9 s grant, including the candidate's polling delay.
        start = time.monotonic()
        count = self.samples
        while elapsed(start) < 15500:
            states = self.sample()
            ensure(not any(s["primary"] for s in states.values()), "Unsafe promotion")
            ensure(states[leader]["phase"] == "replica", "Expected a live standby")
            time.sleep(0.3)
        spec, _, key = batch(0, 95, 1)
        ensure(
            self.r.request("jobs", spec, key)[1] == 503, "Submission must fail closed"
        )
        ensure(self.r.direct(leader)[1] == 503, "Standby endpoint leaked")
        result = {
            "observedMs": elapsed(start),
            "samples": self.samples - count,
            "refused": True,
        }
        self.report[why] = result
        print(why, result, flush=True)
        return spec, key

    def keep_term(self, node, term, minimum_ms):
        start = time.monotonic()
        samples = self.samples
        first = last = None
        while elapsed(start) < minimum_ms:
            states = self.sample()
            ensure(
                target(states) == node and states[node]["term"] == term,
                "Lost a healthy majority or elected an unexpected writer",
            )
            current = states[node]["renewals"]
            if first is None:
                first = current
            if last is not None:
                ensure(current >= last, "Renewal counter restarted")
            last = current
            time.sleep(0.35)
        ensure(
            last is not None and last > first, "No renewal while checking the majority"
        )
        return {
            "observedMs": elapsed(start),
            "samples": self.samples - samples,
            "renewals": last - first,
        }

    def pause_local_voter(self):
        # Only this drill's own disposable child. Keep the sockets open so
        # the other two voters face silence instead of a refused connection.
        witness = self.lab.witness
        ensure(witness and witness.poll() is None, "Test voter is not running")
        witness.send_signal(signal.SIGSTOP)

        def stopped():
            pid, status = os.waitpid(witness.pid, os.WNOHANG | os.WUNTRACED)
            if not pid:
                return False
            ensure(pid == witness.pid and os.WIFSTOPPED(status), "Test voter exited")
            return True

        until(stopped, "the test voter to stop responding", 5)

    def run(self):
        self.r.start_worker()
        self.ready(1)
        with ThreadPoolExecutor(5) as pool:
            submissions = list(pool.map(lambda i: self.submit(1, batch(i)), range(5)))

        def busy():
            s = self.request(1)["stats"]
            return s["active"] > 0 and s["waiting"] > 0 and s

        before = until(busy, "both active and queued blocks", 25)
        self.report["atCrash"] = {
            key: before[key] for key in ("active", "waiting", "finished", "jobs")
        }
        print("Before fault", self.report["atCrash"], flush=True)
        self.handover("main-crash", 1, lambda: self.lab.crash(1))
        for submitted in submissions:
            self.receipt(2, submitted)
        spec, _, key, job = submissions[0]
        replay = self.request(2, "jobs", spec, key)
        ensure(replay["duplicate"] and replay["id"] == job, "Recreated an accepted job")
        self.request(2, "jobs", {**spec, "items": spec["items"][:-1]}, key, 409)
        self.report["receipts"] = {
            "restored": 5,
            "duplicateReturnedOriginal": True,
            "conflict": 409,
        }
        stats = self.settle(2, submissions)
        ensure(
            stats["jobs"] == 5 and int(stats["inputs"]) == 20, "Incorrect result count"
        )
        self.lab.start(1)
        self.pair(2)
        # The machine is running and remains reachable over the separate
        # management channels while it loses voter and replication links.
        self.handover("control-partition", 2, lambda: self.lab.links.isolate(2))
        self.receipt(1, submissions[0])
        self.lab.links.isolate(2, False)
        self.pair(1)
        # Keep both voters on the network, remove only WAL streaming.
        self.lab.links.isolate("pg")

        def single():
            state = self.sample()
            return target(state) == 1 and not state[1]["sync"]

        until(single, "safe downgrade before local commits", 40)
        canary = self.submit(1, batch(4, 91, 1))
        self.settle(1, [canary])
        self.lab.crash(1)
        stale = self.unavailable(2, "staleReplica")
        self.lab.links.isolate("pg", False)
        self.lab.start(1)
        pair = self.pair(1)
        final_term = pair[1]["term"]
        self.ready(1)
        self.receipt(1, canary)
        self.request(1, "receipt", *stale, expected=404)
        # A missing third participant is tolerable while both data nodes
        # remain in contact. Verify a real write after a full grant window.
        if self.pause_witness:
            self.pause_local_voter()
            stable = self.keep_term(1, final_term, 12000)
            self.receipt(1, canary)
            ensure(self.lab.witness.poll() is None, "Paused voter exited")
            self.report["pausedWitness"] = {"term": final_term, **stable, "read": True}
            print("Paused voter", self.report["pausedWitness"], flush=True)
        self.lab.stop_witness()
        start = time.monotonic()
        stable = self.keep_term(1, final_term, 10500)
        last = self.submit(1, batch(1, 92, 1))
        self.settle(1, [last])
        self.report["withoutWitness"] = {
            "committed": True,
            "observedMs": elapsed(start),
            "term": final_term,
            "monitor": stable,
        }
        print("Stopped voter", self.report["withoutWitness"], flush=True)
        self.lab.crash(1)
        missing = self.unavailable(2, "lostQuorum")
        self.handover("quorum-restored", 1, self.lab.start_witness)
        self.receipt(2, last)
        self.request(2, "receipt", *missing, expected=404)
        self.lab.start(1)
        states = self.pair(2)
        # Reboot only the voter. Let it wait out any pre-crash grant. Then
        # force the current writer to use its vote in the *same* term.
        term = states[2]["term"]
        self.lab.stop_witness()
        self.lab.start_witness()
        self.keep_term(2, term, 14000)
        self.lab.links.isolate("data-votes")
        try:
            stable = self.keep_term(2, term, 11500)
            self.receipt(2, last)
            self.report["returningVoter"] = {"term": term, **stable}
        finally:
            self.lab.links.isolate("data-votes", False)
        print("Rejoined voter", self.report["returningVoter"], flush=True)
        final = self.request(2)["stats"]
        ensure(
            final["jobs"] == 7
            and int(final["inputs"]) == 22
            and final["reclaimed"]
            == sum(w["attempts"] for w in self.report["workloads"])
            and final["unresolved"] == final["active"] == final["waiting"] == 0,
            "Unexpected final totals",
        )
        self.report["final"] = final
        self.report["roleSamples"] = self.samples
        self.report["dualPrimariesObserved"] = 0
        return self.report
