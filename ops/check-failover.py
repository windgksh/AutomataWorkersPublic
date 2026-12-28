# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko==5.1.0"]
# ///
"""Run the isolated native leader-election drill on the two development hosts."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "ha"))
from lab import Lab
from router import Router
from scenario import Drill


def run():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument(
        "--isolated",
        action="store_true",
        required=True,
        help="Use disposable clusters and the test worker only. Requires an idle fleet.",
    )
    args.add_argument(
        "--pause-witness",
        action="store_true",
        help="Suspend the isolated local voter before stopping it to exercise a silent connection",
    )
    options = args.parse_args()
    os.umask(0o077)
    root = Path(__file__).resolve().parents[1]
    # Check before creating a directory, starting a service or opening SSH.
    # The drill has private databases but shares the development hosts.
    probe = subprocess.run(
        ["node", "app/cli/aw.mjs", "doctor", "--dual", "--idle"],
        cwd=root,
        check=False,
        capture_output=True,
        timeout=20,
    )
    if probe.returncode:
        raise SystemExit(
            "Start the console and verify both development hosts are idle."
        )
    started = datetime.now(UTC).isoformat(timespec="seconds")
    with tempfile.TemporaryDirectory(dir=root / ".aw", prefix="election-") as directory:
        lab = Lab(directory)
        lab.trace_renewals = options.pause_witness
        router = Router(lab)
        try:
            lab.open()
            print("Staging private test units", lab.unit, flush=True)
            lab.stage()
            state = lab.bootstrap()
            print("Replicating term", state[1]["term"], flush=True)
            trial = Drill(lab, router, pause_witness=options.pause_witness)
            try:
                result = trial.run()
            except Exception:
                trial.diagnose()
                raise
            result["controllerEvents"] = lab.events()
        finally:
            try:
                resources = router.stop_worker()
            finally:
                lab.cleanup()
    print(
        json.dumps(
            {
                "measuredAt": started,
                "dataNodes": 2,
                "voters": 3,
                "thirdVoter": "operator laptop",
                "worker": "worker-2",
                "transport": "loopback via pinned SSH",
                "supervisor": "Automata Workers",
                **result,
                "machinePointDiskCounts": resources,
            },
            indent=2,
        )
    )

    if any(r["observation"]["termChanged"] for r in result["rejoins"]):
        raise SystemExit("The serving term changed before rejoin completed")


if __name__ == "__main__":
    run()
