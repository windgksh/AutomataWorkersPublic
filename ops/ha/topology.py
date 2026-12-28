"""Restricted loopback addresses and short-lived member identities."""

import re
import subprocess
from pathlib import Path

LOOP = "127.0.0.1"
DATA = (1, 2)
MEMBERS = (*DATA, 3)


def name(tag):
    if not re.fullmatch("[0-9a-f]{12}", tag):
        raise ValueError("Invalid drill identifier")
    return f"aw-ha-{tag}"


def port(base, service, member):
    if (
        type(member) is not int
        or member not in MEMBERS
        or type(base) is not int
        or base not in range(16000, 30000, 100)
        or service not in ("vote", "pg", "api")
    ):
        raise ValueError("Invalid lab address")
    if member == 3 and service != "vote":
        raise ValueError("The third voter has no database or controller")
    return base + {"vote": 10, "pg": 20, "api": 30}[service] + member


def identities(directory: Path):
    keys, certs = {}, {}
    for i in MEMBERS:
        key = directory / f"voter-{i}.key"
        peer = f"voter-{i}.automata.invalid"
        certs[i] = subprocess.check_output(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:P-256",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=" + peer,
                "-addext",
                "subjectAltName=DNS:" + peer,
                "-keyout",
                str(key),
            ],
            stderr=subprocess.DEVNULL,
            text=True,
        )
        keys[i] = key.read_text()
        key.unlink()
    return keys, certs


def target(states):
    if set(states) != set(DATA) or any(
        type(i) is not int or s.get("node", i) != i for i, s in states.items()
    ):
        raise RuntimeError("Unexpected controller identity")
    candidates = [i for i, s in states.items() if s.get("primary")]
    if len(candidates) > 1:
        raise RuntimeError("Two primaries observed. Routing refused")
    if candidates:
        i = candidates[0]
        if states[i].get("primary") is True and states[i].get("admitting") is True:
            return i
    return None


class RejoinTrace:
    """Sample the serving writer while its peer catches up. Never infer uptime."""

    def __init__(self, leader, elected_term=None):
        self.leader = leader
        self.elected_term = elected_term
        self.samples = 0
        self.unavailable = 0
        self.changes = []

    def observe(self, states, elapsed_ms):
        writer = target(states)
        if writer is not None and writer != self.leader:
            raise RuntimeError("Unexpected writer during synchronisation")
        state = states[self.leader]
        term = state.get("term") if writer else None
        if writer and (type(term) is not int or term < 1):
            raise RuntimeError("Invalid term on the serving writer")
        self.samples += 1
        if writer is None:
            self.unavailable += 1
        if not self.changes or self.changes[-1]["term"] != term:
            self.changes.append({"ms": elapsed_ms, "term": term})

    def result(self, final_term):
        if not self.changes or self.changes[-1]["term"] != final_term:
            raise RuntimeError("No serving writer at the end of synchronisation")
        terms = [row["term"] for row in self.changes if row["term"] is not None]
        if self.elected_term is not None:
            terms.insert(0, self.elected_term)
        if terms != sorted(terms):
            raise RuntimeError("Term regressed during synchronisation")
        return {
            "electedTerm": self.elected_term,
            "samples": self.samples,
            "unavailableSamples": self.unavailable,
            "termChanged": len(set(terms)) > 1,
            "transitions": self.changes,
        }


def link_timing(host, row):
    """Return only bounded, per-peer renewal timings. Never forward raw errors."""
    if not isinstance(row, dict):
        raise TypeError("Missing renewal metrics")
    peer, reused = row.get("peer"), row.get("reused")
    outcome, tls, elapsed = row.get("outcome"), row.get("tlsMs"), row.get("elapsedMs")
    if (
        type(peer) is not int
        or peer not in MEMBERS
        or peer == host
        or type(reused) is not bool
        or outcome not in ("granted", "denied", "error", "timeout")
        or type(elapsed) is not int
        or not 0 <= elapsed <= 1800000
        or (tls is not None and (type(tls) is not int or not 0 <= tls <= elapsed))
        or (reused and tls != 0)
        or (outcome in ("granted", "denied") and tls is None)
    ):
        raise RuntimeError("Unexpected renewal metrics")
    return {
        "peer": peer,
        "outcome": outcome,
        "reused": reused,
        "tlsMs": tls,
        "elapsedMs": elapsed,
    }


def public_events(logs):
    """Keep relative timings within each host and only known non-sensitive labels."""
    allowed = {
        "app-ready",
        "app-exit",
        "boot",
        "elected",
        "primary",
        "fenced",
        "copy",
        "replica",
        "synchronous",
        "single",
        "seal-retry",
        "renew-missed",
        "renew-overlap",
        "lease-expired",
        "seal-refused",
        "db-generation",
        "tick-error",
        "ignored-seal-ack",
        "masked-renewal",
        "ignored-renew-ack",
        "renew-recovered",
        "renew-link",
    }
    if set(logs) != set(DATA):
        raise RuntimeError("Missing controller event log")
    output = {}
    for host, rows in logs.items():
        if not rows:
            raise RuntimeError("Empty controller event log")
        origin = rows[0]["at"]
        timeline = []
        for row in rows:
            term = row.get("term")
            if (
                type(row["at"]) is not int
                or row["name"] not in allowed
                or (term is not None and (type(term) is not int or term < 0))
            ):
                raise RuntimeError("Unexpected controller event")
            item = {"ms": row["at"] - origin, "event": row["name"], "term": term}
            if row["name"] == "renew-link":
                if not term:
                    raise RuntimeError("Missing renewal term")
                item["link"] = link_timing(host, row.get("link"))
            timeline.append(item)
        output[str(host)] = timeline
    return output


def verify_lost_replies(rows, term, *, seal, renew):
    """Require evidence inside the intentionally affected rounds on host 2."""
    events = [row["event"] for row in rows if row["term"] == term]

    def locate(name, start=0):
        try:
            return events.index(name, start)
        except ValueError:
            raise RuntimeError(
                "Missing or out-of-order handoff event: " + name
            ) from None

    # Only accept recovery before the old writer fences itself. Link loss
    # after the experiment generates its own retries in this same term.
    fence = locate("fenced")
    sync = locate("synchronous")
    if sync >= fence:
        raise RuntimeError("Replication did not resume in the elected term")
    if seal:
        retry = locate("seal-retry", locate("ignored-seal-ack"))
        if (
            retry >= sync
            or events[:retry].count("ignored-seal-ack") != 2
            or events.count("ignored-seal-ack") != 2
        ):
            raise RuntimeError("Expected two lost replies before the replication retry")
    if renew:
        first = locate("masked-renewal", sync + 1)
        second = locate("masked-renewal", first + 1)
        recovered = locate("renew-recovered")
        # Normal network jitter may have triggered a different overlap
        # before the first masked request. That says nothing about this one.
        if (
            not second < recovered < fence
            or events.count("masked-renewal") != 2
            or events.count("renew-recovered") != 1
            or "renew-overlap" not in events[second + 1 : recovered]
            or events[first:recovered].count("ignored-renew-ack") != 4
            or events.count("ignored-renew-ack") != 4
        ):
            raise RuntimeError(
                "Expected four lost replies and recovery during the probe"
            )


def role_sample(states):
    """Keep missing health replies separate from active roles and child readiness."""
    phases = {"waiting", "primary", "promoting", "copying", "replica", "offline"}
    output = {}
    for i in DATA:
        state = states.get(i) or {}
        phase, term = state.get("phase"), state.get("term")
        output[str(i)] = {
            "phase": phase if isinstance(phase, str) and phase in phases else "unknown",
            "primary": state.get("primary") is True,
            "admitting": state.get("admitting") is True,
            "sync": state.get("sync") is True,
            "term": term if type(term) is int and term >= 0 else None,
        }
    return output
