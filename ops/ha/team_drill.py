"""Recover a workspace request and reviewer decision after real lost replies."""

import uuid

from drill import Handoff, ensure
from lab import until
from team_transport import Team


class TeamDrill(Handoff):
    def __init__(self, lab, router, review_tool):
        super().__init__(lab, router)
        self.review_tool = review_tool

    def run(self, specs):
        self.specs = specs
        self.r.start_worker(node=True)
        health = self.ready(1)
        ensure(health["worker"]["inventory"]["nodeReady"], "Node template missing")
        with Team(self.r) as team:
            self.team = team
            return self.exercise()

    def submit_case(self, name):
        key = str(uuid.uuid4())
        data = self.team.ask("writer", "jobs", self.specs[name], key, expected=202)
        ensure(not data["duplicate"], "Request key unexpectedly reused")
        return name, key, data["id"]

    def check_case(self, record):
        name, key, job_id = record
        spec = self.specs[name]
        query = self.team.ask
        root = "jobs/" + job_id
        receipt = query("writer", "receipt", spec, key)
        ensure(receipt["id"] == job_id, "Receipt changed after switch")

        def settled():
            j = query("reviewer", root)
            if j["ended"] and all(a["reclaimedAt"] for a in j["attempts"]):
                return j

        job = until(settled, "reclaimed workspace review", 180)
        ensure(job["submittedBy"] == "alex", "Workspace owner changed")
        review = {"name": name, "id": job_id, "job": job, "spec": spec}
        expected = 409 if name == "rejected" else 200
        for field, op in (("patch", "patch"), ("note", "review")):
            data = query("reviewer", root + "/" + op, expected=expected)
            review[field] = data if expected == 200 else None
        row = self.review_tool("verify", review)
        row["download"] = expected
        account = query("writer", root + "/usage")
        ensure(account["attempts"] == row["reclaimed"], "Missing usage rows")
        row["usage"] = account["checksum"]
        return row

    def feedback(self, record, *, lose=False):
        name, _, job_id = record
        root = "jobs/" + job_id
        ask = self.team.ask
        opened = ask("reviewer", root + "/begin-review", {})
        ensure(not opened["duplicate"], "Unexpected repeated opening")
        vote = {
            "review": opened["review"],
            "decision": "correct_block" if name == "rejected" else "unsure",
        }
        response = ask(
            "reviewer",
            root + "/feedback",
            vote,
            expected=503 if lose else 200,
            lose=lose,
        )
        if not lose:
            ensure(not response["duplicate"], "Unexpected repeated decision")
        return vote

    def verify_vote(self, record, vote):
        root = "jobs/" + record[2]
        ask = self.team.ask
        answer = ask("reviewer", root + "/feedback", vote)
        ensure(
            answer["duplicate"]
            and answer["decision"] == vote["decision"]
            and answer["review"] == vote["review"],
            "Reviewer decision changed",
        )
        other = "unsure" if vote["decision"] == "correct_block" else "declined"
        ask("reviewer", root + "/feedback", {**vote, "decision": other}, expected=409)
        data = ask("writer", root)
        events = [e for e in data["events"] if e["event"] == "review_feedback"]
        ensure(
            len(events) == 1 and events[0]["data"]["elapsedMs"] == answer["elapsedMs"],
            "Feedback written twice or elapsed time changed",
        )
        ensure(
            sum(e["event"] == "review_started" for e in data["events"]) == 1,
            "Review started twice",
        )
        return {
            "review": vote["review"],
            "decision": vote["decision"],
            "recovered": True,
            "eventCount": len(events),
            "replacement": 409,
        }

    def exercise(self):
        ask = self.team.ask
        ensure(ask("writer", "workspace")["limits"]["leases"] == 2, "No team cap")
        key = str(uuid.uuid4())
        spec = self.specs["fastify"]
        ask("writer", "jobs", spec, key, expected=503, lose=True)
        ensure(self.team.drops == [(1, 202)], "First acknowledgement was not committed")

        def working():
            state = self.request(1)["stats"]
            if min(state["active"], state["waiting"], state["finished"]) > 0:
                return {k: state[k] for k in ("active", "waiting", "finished", "jobs")}

        before = until(working, "a partially completed job before the crash", 40)
        self.report["beforeStop"] = before
        print("Workspace request committed, reply lost", before, flush=True)
        self.handover("test-controller-stopped", 1, lambda: self.lab.crash(1))
        found = ask("writer", "receipt", spec, key)
        job_id = found["id"]
        fastify = ("fastify", key, job_id)
        ask("other", "receipt", key=key, expected=404)
        ask("other", "jobs/" + job_id, expected=404)
        again = ask("writer", "jobs", spec, key)
        ensure(
            again["duplicate"] and again["id"] == job_id,
            "Duplicate after lost response",
        )
        ask("writer", "jobs", {**spec, "name": "changed input"}, key, expected=409)
        first = self.check_case(fastify)
        print("Original workspace receipt recovered", first["passed"], flush=True)
        self.lab.start(1)
        self.pair(2)
        first_vote = self.feedback(fastify)
        rejected = self.submit_case("rejected")
        blocked = self.check_case(rejected)
        second_vote = self.feedback(rejected)
        corrected = self.submit_case("corrected")
        accepted = self.check_case(corrected)
        ensure(blocked["scope"] == accepted["scope"], "Test scope changed")
        third_vote = self.feedback(corrected, lose=True)
        ensure(
            self.team.drops == [(1, 202), (2, 200)],
            "Feedback acknowledgement was not committed",
        )
        print("Feedback committed, reply lost", flush=True)
        self.handover("test-links-separated", 2, lambda: self.lab.links.isolate(2))
        self.lab.links.isolate(2, False)
        self.pair(1)
        reviews = [first, blocked, accepted]
        records = [fastify, rejected, corrected]
        votes = [first_vote, second_vote, third_vote]
        evidence = []
        for old, record, vote in zip(reviews, records, votes, strict=True):
            ensure(
                old == self.check_case(record),
                "Review bytes or meter changed after rejoin",
            )
            evidence.append(self.verify_vote(record, vote))
        ask("outsider", "jobs/" + corrected[2] + "/usage", expected=404)
        ask("outsider", "jobs/" + corrected[2] + "/patch", expected=404)
        ensure(
            len(ask("writer", "jobs")) == 3 and not ask("other", "jobs"), "Scope drift"
        )
        total = sum(r["tasks"] for r in reviews)
        for k in ("machines", "disks"):
            ensure(
                len({label for r in reviews for label in r[k]}) == total, "Task reuse"
            )
        final = self.request(1)["stats"]
        ensure(
            final["jobs"] == 3
            and final["finished"] == total
            and final["reclaimed"] == sum(r["attempts"] for r in reviews)
            and not any(
                final[k]
                for k in ("active", "waiting", "unresolved", "retained", "draining")
            ),
            "Incomplete cleanup",
        )
        ensure(not self.r.failed, "Ambiguous routing")
        self.report.update(
            reviews=reviews,
            duplicateReturnedOriginal=True,
            changedRequest=409,
            restoredReviews=3,
            receiptsUnchanged=True,
            observedDualPrimaries=0,
            samples=self.samples,
            final=final,
            workspace={
                "transport": "mTLS",
                "sameGatewayAndClients": True,
                "committedRepliesDropped": self.team.drops,
                "memberErrors": [503, 503],
                "decisions": evidence,
                "foreignReceipt": 404,
                "foreignPatch": 404,
                "foreignUsage": 404,
                "fieldReviews": 0,
            },
        )
        return self.report
