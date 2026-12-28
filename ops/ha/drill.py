"""Shared controller checks for the disposable two-host lab."""

import json
import time
from collections import deque

from lab import both, until
from paramiko import SSHException
from topology import RejoinTrace, role_sample, target


def ensure(condition, why):
    if not condition:
        raise RuntimeError(why)


def elapsed(start):
    return round((time.monotonic() - start) * 1000)


class Handoff:
    def __init__(self, lab, router):
        self.lab = lab
        self.r = router
        self.started = time.monotonic()
        self.recent = deque(maxlen=12)
        self.samples = 0
        self.report = {"history": []}
        self.last_election = None

    def diagnose(self):
        # Capture only redacted states before removing the disposable units.
        # Missing diagnostics must never mask the original error or delay cleanup.
        try:
            events = self.lab.events()
        except (
            EOFError,
            OSError,
            RuntimeError,
            KeyError,
            TypeError,
            ValueError,
            SSHException,
        ):
            events = None
        print(
            json.dumps(
                {
                    "incomplete": True,
                    "samples": self.samples,
                    "recent": list(self.recent),
                    "controllerEvents": events,
                }
            ),
            flush=True,
        )

    def record(self, states):
        self.samples += 1
        self.recent.append({"ms": elapsed(self.started), "roles": role_sample(states)})

    def sample(self):
        states = both(self.lab.status)
        self.record(states)
        target(states)  # Raises even if a second primary isn't accepting yet.
        return states

    def request(self, expected_node, path="status", spec=None, key=None, expected=200):
        node, code, body = self.r.request(path, spec, key)
        ensure(
            node == expected_node and code == expected,
            f"Expected controller {expected_node}, HTTP {expected}. Got {node}, HTTP {code}",
        )
        return body

    def ready(self, node):
        def connected():
            actual, code, s = self.r.request()
            return (
                actual == node
                and code == 200
                and s["redis"]["online"]
                and s["worker"]["readySlots"] == 2
                and s
            )

        return until(connected, f"worker on node {node}", 110)

    def submit(self, node, item):
        spec, answers, key = item
        b = self.request(node, "jobs", spec, key, 202)
        ensure(not b["duplicate"], "New key reused")
        return spec, answers, key, b["id"]

    def receipt(self, node, submitted):
        spec, _, key, job = submitted
        receipt = self.request(node, "receipt", spec, key)
        ensure(receipt["id"] == job, "Lost committed submission")
        return receipt

    def handover(self, name, previous, change):
        leader = 3 - previous
        count = self.samples
        start = time.monotonic()
        change()

        def elected():
            states = self.sample()
            if target(states) == leader:
                ensure(not states[previous]["primary"], "Old writer retained")
                return states[leader]

        state = until(elected, f"election of node {leader}", 75)
        service_ms = elapsed(start)
        self.ready(leader)
        worker_ms = elapsed(start)
        ensure(self.r.direct(previous)[1] == 503, "Old controller still reachable")
        record = {
            "fault": name,
            "from": previous,
            "to": leader,
            "term": state["term"],
            "controllerMs": service_ms,
            "workerMs": worker_ms,
            "samples": self.samples - count,
            "oldEndpointClosed": True,
        }
        self.report["history"].append(record)
        self.last_election = (leader, state["term"])
        print(name, record, flush=True)

    def pair(self, leader):
        start = time.monotonic()
        election = self.last_election
        if election:
            ensure(election[0] == leader, "Unexpected rejoin leader")
        trace = RejoinTrace(leader, election[1] if election else None)

        def observe(states):
            self.record(states)
            trace.observe(states, elapsed(start))

        states = until(
            lambda: self.lab.paired(leader, observe),
            "automatic synchronous rejoin",
            240,
        )
        self.last_election = None
        result = {
            "primary": leader,
            "term": states[leader]["term"],
            "elapsedMs": elapsed(start),
            "observation": trace.result(states[leader]["term"]),
        }
        self.report.setdefault("rejoins", []).append(result)
        print("Synchronous pair", result, flush=True)
        return states
