"""Read a trusted, current pg_dump -Fc from stdin into an empty private cluster.

Run via check-concurrency.sh --restore as aw-main, with the fleet idle. All
queries against the original database run in read-only transactions. Values
are hashed in memory. Only counts and Boolean comparisons leave this script.
"""

import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

tables = {
    "aw_jobs": "id",
    "aw_tasks": "id",
    "aw_attempts": "lease",
    "aw_events": "seq",
    "aw_memory": "job",
    "aw_worker_limits": "worker",
    "aw_service_state": "singleton",
    "aw_service_events": "seq",
}
temp = os.environ.get("PGHOST", "")
if not re.fullmatch(r"/tmp/aw-concurrency\.[A-Za-z0-9]+", temp):
    raise RuntimeError("Use the temporary cluster wrapper")
if (
    Path(temp).resolve() != Path(temp)
    or os.stat(temp).st_uid != os.getuid()
    or os.stat(temp).st_mode & 0o077
):
    raise RuntimeError("Expected a private working directory")
live = ("/var/run/postgresql", "automata_workers")
copy = (temp, "postgres")
readonly = {
    **os.environ,
    "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=30000",
}


def query(db, sql):
    return (
        subprocess.check_output(
            [
                "psql",
                "-XqAt",
                "-h",
                db[0],
                "-d",
                db[1],
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                sql,
            ],
            env=readonly,
            stdin=subprocess.DEVNULL,
            timeout=35,
        )
        .decode()
        .strip()
    )


def digest(db, table, key):
    sql = f"COPY (SELECT * FROM {table} ORDER BY {key}) TO STDOUT (FORMAT binary)"
    with subprocess.Popen(
        ["psql", "-XqAt", "-h", db[0], "-d", db[1], "-v", "ON_ERROR_STOP=1", "-c", sql],
        env=readonly,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
    ) as proc:
        result = hashlib.file_digest(proc.stdout, "sha256").digest()
        if proc.wait(timeout=35):
            raise RuntimeError("Table export failed")
    return result


def compare():
    if query(copy, "SHOW data_directory") != temp + "/data" or query(
        copy, "SHOW listen_addresses"
    ):
        raise RuntimeError("Unexpected restore target")
    if query(copy, "SELECT count(*) FROM pg_tables WHERE schemaname='public'") != "0":
        raise RuntimeError("Expected an empty database")
    if query(live, "SELECT count(*) FROM aw_jobs WHERE ended IS NULL") != "0":
        raise RuntimeError("Wait for active jobs to finish")
    subprocess.run(
        [
            "pg_restore",
            "--exit-on-error",
            "--single-transaction",
            "--no-owner",
            "--no-privileges",
            "-h",
            temp,
            "-d",
            "postgres",
        ],
        stdin=sys.stdin.buffer,
        check=True,
        timeout=120,
    )
    names = set(
        query(
            copy, "SELECT tablename FROM pg_tables WHERE schemaname='public'"
        ).splitlines()
    )
    if set(tables) != names:
        raise RuntimeError("Missing or unexpected table in restored backup")
    counts = {}
    for table, key in tables.items():
        size = int(query(copy, f"SELECT count(*) FROM {table}"))
        if size != int(query(live, f"SELECT count(*) FROM {table}")) or digest(
            copy, table, key
        ) != digest(live, table, key):
            raise RuntimeError(f"Backup differs from the live snapshot for {table}")
        counts[table] = size
    for name in ("aw_events_seq_seq", "aw_service_events_seq_seq"):
        seq = f"SELECT last_value,is_called FROM {name}"
        if query(copy, seq) != query(live, seq):
            raise RuntimeError("Event sequence mismatch")
    return {
        "restored": True,
        "matchedAllRows": True,
        "eventSequenceMatched": True,
        "counts": counts,
    }


if __name__ == "__main__":
    print(json.dumps(compare(), indent=2))
