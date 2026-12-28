# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko==5.1.0"]
# ///
"""Switch temporary controllers mid-review. Never change the default controller."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import uuid
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ops" / "ha"))
from drill import Handoff, ensure
from lab import Lab, until
from router import Router
from topology import verify_lost_replies


def review_tool(operation, data=None):
    result = subprocess.run(
        ["node", "ops/ha/reviews.mjs", operation],
        input=json.dumps(data) if data is not None else "",
        text=True,
        capture_output=True,
        check=False,
        cwd=ROOT,
        timeout=150,
    )
    if result.returncode:
        # Never copy project files or the private evidence bundle to logs.
        raise RuntimeError("Node review " + operation + " failed")
    return json.loads(result.stdout)


def idle_service():
    state = subprocess.run(
        ["node", "app/cli/aw.mjs", "doctor", "--dual", "--node", "--idle"],
        cwd=ROOT,
        capture_output=True,
        check=False,
        timeout=25,
    )
    ensure(
        not state.returncode,
        "Start the console and verify both development hosts are idle",
    )


class ReviewDrill(Handoff):
    def submit_review(self, primary, name):
        return self.submit(primary, (self.specs[name], name, str(uuid.uuid4())))

    def check(self, primary, submitted):
        spec, name, _, job_id = submitted
        self.receipt(primary, submitted)
        base = "jobs/" + job_id

        def settled():
            job = self.request(primary, base)
            if job["ended"] and all(a.get("reclaimedAt") for a in job["attempts"]):
                return job

        job = until(settled, "final review and cleanup receipts", 175)
        record = {"name": name, "id": job_id, "spec": spec, "job": job}
        expected = 409 if name == "rejected" else 200
        for field, op in (("patch", "patch"), ("note", "review")):
            owner, status, data = self.r.request(base + "/" + op, raw=True)
            ensure(
                (owner, status) == (primary, expected), "Incorrect download decision"
            )
            record[field] = data.decode("utf8") if status == 200 else None
        row = review_tool("verify", record)
        row["download"] = expected
        return row

    def run(self, specs):
        self.specs = specs
        self.r.start_worker(node=True)
        health = self.ready(1)
        ensure(health["worker"]["inventory"]["nodeReady"], "Node template missing")
        fastify = self.submit_review(1, "fastify")
        spec, _, key, job_id = fastify
        # Reject both downloads while the task graph is incomplete.
        for op in ("patch", "review"):
            self.request(1, "jobs/" + job_id + "/" + op, expected=409)

        def busy():
            s = self.request(1)["stats"]
            if s["active"] > 0 and s["waiting"] > 0 and s["finished"] > 0:
                return {k: s[k] for k in ("active", "waiting", "finished", "jobs")}

        before = until(
            busy, "completed, active and queued files in the same review", 40
        )
        self.report["beforeStop"] = before
        print("Last sample before stop", before, flush=True)
        self.handover("test-controller-stopped", 1, lambda: self.lab.crash(1))
        self.receipt(2, fastify)
        duplicate = self.request(2, "jobs", spec, key)
        ensure(
            duplicate["duplicate"] and duplicate["id"] == job_id,
            "Duplicate job created",
        )
        self.request(2, "jobs", {**spec, "name": "changed input"}, key, 409)
        first = self.check(2, fastify)
        print("Recovered Fastify", first["passed"], "on controller 2", flush=True)
        self.lab.start(1)
        self.pair(2)
        rejected = self.submit_review(2, "rejected")
        blocked = self.check(2, rejected)
        corrected = self.submit_review(2, "corrected")
        accepted = self.check(2, corrected)
        ensure(blocked["scope"] == accepted["scope"], "Review inputs changed")
        # Disconnect only disposable vote and replication links. The worker
        # and the operator remain reachable through separate lab channels.
        self.handover("test-links-separated", 2, lambda: self.lab.links.isolate(2))
        self.lab.links.isolate(2, False)
        self.pair(1)
        reviews = [first, blocked, accepted]
        for prior, submission in zip(
            reviews, (fastify, rejected, corrected), strict=True
        ):
            ensure(
                self.check(1, submission) == prior,
                "Review evidence changed after rejoin",
            )
        total = sum(j["tasks"] for j in reviews)
        for key in ("machines", "disks"):
            ids = {label for j in reviews for label in j[key]}
            ensure(len(ids) == total, "Reused task resource")
        final = self.request(1)["stats"]
        ensure(
            final["jobs"] == 3
            and final["finished"] == total
            and final["reclaimed"] == sum(j["attempts"] for j in reviews)
            and not any(
                final[k]
                for k in ("active", "waiting", "draining", "retained", "unresolved")
            ),
            "Queue did not settle after the second switch",
        )
        self.report.update(
            reviews=reviews,
            initialDownloadsBlocked=True,
            duplicateReturnedOriginal=True,
            changedRequest=409,
            restoredReviews=len(reviews),
            receiptsUnchanged=True,
            observedDualPrimaries=0,
            samples=self.samples,
            final=final,
        )
        return self.report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--team",
        action="store_true",
        help="Keep mTLS workspace clients connected and discard two committed HTTP replies",
    )
    parser.add_argument(
        "--isolated",
        action="store_true",
        required=True,
        help="Start disposable PostgreSQL, Redis and controller instances on two idle development hosts",
    )
    parser.add_argument(
        "--drop-seal-replies",
        action="store_true",
        help="Ignore the first remote acknowledgements as test controller 2 enables synchronous replication",
    )
    parser.add_argument(
        "--drop-renew-replies",
        action="store_true",
        help="Withhold two rounds of remote renewal replies from the temporary second controller",
    )
    args = parser.parse_args()
    os.umask(0o077)
    idle_service()
    specs = review_tool("load")
    idle_service()
    started = datetime.now(UTC).isoformat(timespec="seconds")
    with tempfile.TemporaryDirectory(
        dir=ROOT / ".aw", prefix="node-election-"
    ) as directory:
        lab = Lab(
            directory,
            drop_seal_replies=args.drop_seal_replies,
            drop_renew_replies=args.drop_renew_replies,
        )
        router = Router(lab)
        try:
            lab.open()
            lab.stage()
            lab.bootstrap()
            if args.team:
                from team_drill import TeamDrill

                trial = TeamDrill(lab, router, review_tool)
            else:
                trial = ReviewDrill(lab, router)
            try:
                result = trial.run(specs)
            except Exception:
                trial.diagnose()
                raise
            result["controllerEvents"] = lab.events()
            result["dropSealReplies"] = args.drop_seal_replies
            result["dropRenewReplies"] = args.drop_renew_replies
        finally:
            try:
                resources = router.stop_worker()
            finally:
                lab.cleanup()
    idle_service()
    print(
        json.dumps(
            {
                "version": 1,
                "measuredAt": started,
                "topology": "two temporary control stacks and one isolated Virtax worker on host 2",
                "thirdVoter": "operator laptop",
                "transport": "private loopback via pinned SSH",
                "slots": 2,
                "memoryMiB": 256,
                "defaultServiceIdleAfter": True,
                **result,
                "machinePointDiskCounts": resources,
            },
            indent=2,
        )
    )

    if any(r["observation"]["termChanged"] for r in result["rejoins"]):
        raise SystemExit("The serving term changed before rejoin completed")
    if args.drop_seal_replies or args.drop_renew_replies:
        try:
            verify_lost_replies(
                result["controllerEvents"]["2"],
                result["history"][0]["term"],
                seal=args.drop_seal_replies,
                renew=args.drop_renew_replies,
            )
        except RuntimeError as exc:
            raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
