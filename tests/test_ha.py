"""Offline checks for the throwaway two-host relay. No SSH or keys needed."""

import json
import runpy
import unittest
from pathlib import Path

topology = runpy.run_path(str(Path(__file__).parents[1] / "ops" / "ha" / "topology.py"))
port = topology["port"]
target = topology["target"]
name = topology["name"]


class ControllerRoute(unittest.TestCase):
    def test_only_one_identified_ready_writer_can_receive_a_request(self):
        live = {"node": 1, "primary": True, "admitting": True}
        other = {"node": 2, "primary": False, "admitting": False}
        down = {"primary": False, "admitting": False, "phase": "offline"}
        self.assertEqual(target({1: live, 2: other}), 1)
        self.assertEqual(target({1: live, 2: down}), 1)
        self.assertIsNone(target({1: down, 2: other}))
        self.assertIsNone(target({1: dict(live, admitting=False), 2: other}))
        self.assertIsNone(target({1: dict(live, admitting="false"), 2: other}))
        for invalid in [
            {1: live, 2: dict(other, primary=True)},
            {1: live, 2: live},
            {1: other, 2: live},
            {1: live, 3: down},
            {1: live},
        ]:
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                target(invalid)

    def test_fixed_port_layout_has_only_one_voting_port_on_the_witness(self):
        ports = {
            port(16000, service, member)
            for service in ("vote", "api", "pg")
            for member in (1, 2)
        }
        ports.add(port(16000, "vote", 3))
        self.assertEqual(len(ports), 7)
        for invalid in [
            (16000, "pg", 3),
            (16000, "api", 3),
            (16000, "vote", True),
            (16000, "vote", 4),
            (16001, "vote", 1),
            (16000, "agent", 1),
        ]:
            with self.assertRaises(ValueError):
                port(*invalid)

    def test_only_disposable_names(self):
        self.assertEqual(name("abcdef123456"), "aw-ha-abcdef123456")
        for invalid in ("", "../automata", "automata-live", "a" * 13, "0" * 12 + "\n"):
            with self.assertRaises(ValueError):
                name(invalid)


class LostReplies(unittest.TestCase):
    def trial(self, name):
        root = Path(__file__).parents[1] / "results"
        data = json.loads((root / f"node-handoff-{name}.json").read_text())
        return data["controllerEvents"]["2"], data["history"][0]["term"]

    def test_require_the_correct_replication_transition(self):
        check = topology["verify_lost_replies"]
        rows, term = self.trial("ack")
        check(rows, term, seal=True, renew=False)
        for event in ["ignored-seal-ack", "seal-retry", "synchronous", "fenced"]:
            bad = [r for r in rows if r["event"] != event]
            with self.subTest(event=event), self.assertRaises(RuntimeError):
                check(bad, term, seal=True, renew=False)
        # Do not count the replication retries caused by the later partition.
        bad = rows.copy()
        bad.remove(next(r for r in bad if r["event"] == "seal-retry"))
        with self.assertRaises(RuntimeError):
            check(bad, term, seal=True, renew=False)

    def test_overlap_before_injection_cannot_substitute_for_recovery(self):
        check = topology["verify_lost_replies"]
        for label in ("renew", "reuse"):
            rows, term = self.trial(label)
            check(rows, term, seal=True, renew=True)
            check(rows, term, seal=False, renew=True)
        # The latest trace also has a real overlap outside the injected fault.
        start = next(i for i, r in enumerate(rows) if r["event"] == "masked-renewal")
        self.assertTrue(any(r["event"] == "renew-overlap" for r in rows[:start]))
        bad = rows[:start] + [r for r in rows[start:] if r["event"] != "renew-overlap"]
        with self.assertRaises(RuntimeError):
            check(bad, term, seal=True, renew=True)
        for event in ["masked-renewal", "ignored-renew-ack", "renew-recovered"]:
            bad = rows.copy()
            pos = next(i for i, r in enumerate(rows) if r["event"] == event)
            bad[pos] = dict(bad[pos], term=term + 1)
            with self.subTest(event=event), self.assertRaises(RuntimeError):
                check(bad, term, seal=False, renew=True)

    def test_reject_duplicated_late_or_fenced_renewal_evidence(self):
        check = topology["verify_lost_replies"]
        rows, term = self.trial("reuse")
        ack = next(i for i, r in enumerate(rows) if r["event"] == "ignored-renew-ack")
        for bad in [
            rows + [rows[ack]],
            rows[:ack] + rows[ack + 1 :] + [rows[ack]],
            rows[:ack] + [{"event": "fenced", "term": term}] + rows[ack:],
        ]:
            with self.assertRaises(RuntimeError):
                check(bad, term, seal=False, renew=True)


class RejoinObservation(unittest.TestCase):
    def test_re_election_is_visible_even_if_the_same_host_returns(self):
        trace = topology["RejoinTrace"](2, 2)
        off = {"primary": False, "admitting": False}
        live = {"primary": True, "admitting": True, "term": 2}
        for at, state in enumerate([live, live, off, off, dict(live, term=3)]):
            trace.observe({1: off, 2: state}, at * 200)
        self.assertEqual(
            trace.result(3),
            {
                "electedTerm": 2,
                "samples": 5,
                "unavailableSamples": 2,
                "termChanged": True,
                "transitions": [
                    {"ms": 0, "term": 2},
                    {"ms": 400, "term": None},
                    {"ms": 800, "term": 3},
                ],
            },
        )
        with self.assertRaises(RuntimeError):
            trace.result(2)

    def test_gaps_before_sampling_and_role_conflicts(self):
        off = {"primary": False}
        live = {"primary": True, "admitting": True, "term": 6}
        trace = topology["RejoinTrace"](1, 5)
        trace.observe({1: live, 2: off}, 150)
        self.assertTrue(trace.result(6)["termChanged"])
        for invalid in [
            {1: off, 2: live},
            {1: live, 2: live},
            {1: dict(live, term=0), 2: off},
        ]:
            with self.assertRaises(RuntimeError):
                trace.observe(invalid, 200)
        trace.observe({1: dict(live, term=5), 2: off}, 250)
        with self.assertRaises(RuntimeError):
            trace.result(5)

    def test_redact_raw_controller_details_and_reject_unknown_events(self):
        redact = topology["public_events"]
        logs = {
            1: [
                {"at": 123456, "name": "boot", "host": "private"},
                {"at": 123512, "name": "primary", "term": 2},
            ],
            2: [{"at": 42345, "name": "seal-retry", "term": 3}],
        }
        self.assertEqual(
            redact(logs)["1"],
            [
                {"ms": 0, "event": "boot", "term": None},
                {"ms": 56, "event": "primary", "term": 2},
            ],
        )
        self.assertEqual(redact(logs)["2"][0]["ms"], 0)
        for row in [
            {"at": 4, "name": "unfiltered exception"},
            {"at": 5, "name": "boot", "term": "private"},
            {"at": "private", "name": "boot"},
        ]:
            with self.assertRaises(RuntimeError):
                redact({**logs, 1: [row]})
        for missing in [{1: logs[1]}, {**logs, 2: []}]:
            with self.assertRaises(RuntimeError):
                redact(missing)

    def test_renewal_timings_discard_raw_fields_and_reject_ambiguous_data(self):
        collect = topology["public_events"]
        link = {
            "peer": 2,
            "reused": False,
            "outcome": "timeout",
            "tlsMs": None,
            "elapsedMs": 1451,
        }
        event = {
            "at": 4000,
            "term": 4,
            "name": "renew-link",
            "link": dict(link, error="private"),
            "host": "private",
        }
        logs = {1: [event], 2: [{"name": "boot", "at": 2}]}
        self.assertEqual(
            collect(logs)["1"],
            [{"ms": 0, "event": "renew-link", "term": 4, "link": link}],
        )
        for changes in [
            {"peer": True},
            {"peer": 1},
            {"peer": 4},
            {"outcome": "private"},
            {"tlsMs": -1},
            {"tlsMs": 1452},
            {"elapsedMs": True},
            {"reused": True},
            {"outcome": "granted"},
            {"outcome": "denied"},
            {"reused": "true"},
        ]:
            bad = dict(event, link={**link, **changes})
            with self.subTest(changes=changes), self.assertRaises(RuntimeError):
                collect({**logs, 1: [bad]})
        with self.assertRaises(RuntimeError):
            collect({**logs, 1: [dict(event, term=None)]})
        with self.assertRaises(TypeError):
            collect({**logs, 1: [dict(event, link=None)]})

    def test_failed_trials_keep_health_gaps_without_leaking_raw_state(self):
        capture = topology["role_sample"]
        sample = capture(
            {
                1: {
                    "phase": "primary",
                    "primary": True,
                    "admitting": False,
                    "term": 2,
                    "detail": "private",
                    "sync": True,
                },
                2: {"phase": "offline", "primary": False, "admitting": False},
            }
        )
        self.assertEqual(
            sample["1"],
            {
                "phase": "primary",
                "primary": True,
                "admitting": False,
                "term": 2,
                "sync": True,
            },
        )
        self.assertEqual(sample["2"]["phase"], "offline")
        self.assertEqual(sample["2"]["term"], None)
        self.assertNotIn("private", str(sample))
        invalid = capture({1: {"phase": "private", "admitting": "no", "term": True}})
        self.assertEqual(invalid["1"]["phase"], "unknown")
        self.assertFalse(invalid["1"]["admitting"])
        self.assertIsNone(invalid["1"]["term"])
        self.assertEqual(invalid["2"]["phase"], "unknown")
