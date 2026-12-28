"""Transient copies on two already-provisioned development hosts."""

import http.client
import json
import secrets
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from links import Links, close
from paramiko import SSHException
from topology import DATA, MEMBERS, identities, name, port, public_events

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from deploy import BASE, ROOT, Host, package, settings


def both(fn):
    with ThreadPoolExecutor(2) as pool:
        return dict(zip(DATA, pool.map(fn, DATA)))


def until(test, message, timeout=100):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := test():
            return result
        time.sleep(0.35)
    raise RuntimeError("Timed out waiting for " + message)


class Lab:
    def __init__(self, directory, *, drop_seal_replies=False, drop_renew_replies=False):
        self.directory = Path(directory)
        self.drop_seal_replies = drop_seal_replies
        self.drop_renew_replies = drop_renew_replies
        self.trace_renewals = False
        self.tag = secrets.token_hex(6)
        self.base = 16000 + 100 * secrets.randbelow(140)
        self.hosts = {}
        self.copies = {}
        self.created = set()
        self.witness = self.links = None
        self.passwords = {k: secrets.token_hex(24) for k in ("admin", "stream", "app")}
        self.keys, self.certs = identities(self.directory)

    @property
    def unit(self):
        return name(self.tag)

    @property
    def root(self):
        return "/var/tmp/" + self.unit

    def config(self, i):
        plan = {
            "id": i,
            "cluster": self.tag,
            "key": self.keys[i],
            "certs": self.certs,
            "ports": {n: port(self.base, "vote", n) for n in MEMBERS},
        }
        if i in DATA:
            plan.update(
                {
                    "api": port(self.base, "api", i),
                    "traceRenewals": self.trace_renewals,
                    "dropSealReplies": self.drop_seal_replies and i == 2,
                    "dropRenewReplies": self.drop_renew_replies and i == 2,
                    "passwords": self.passwords,
                    "pgPorts": {n: port(self.base, "pg", n) for n in DATA},
                }
            )
        return json.dumps(plan)

    def open(self):
        cfg = settings()

        def login(i):
            h = self.hosts[i] = Host(i, cfg)
            if h.run("sshd -T | awk '$1==\"gatewayports\" {print $2}'") != "no":
                raise RuntimeError("Remote listeners must be loopback-only")
            # Bulk replication must not queue in front of a lease renewal.
            self.copies[i] = Host(i, cfg)

        both(login)
        if self.hosts[1].name == self.hosts[2].name:
            raise RuntimeError("Expected two development hosts")
        self.links = Links(self.hosts, self.copies, self.base)

    def stage(self):
        archive = self.directory / "release.tgz"
        package(archive)

        def prepare(i):
            h = self.hosts[i]
            root = self.root
            h.run(f"""
test ! -e /run/{self.unit}
test ! -e /var/lib/private/{self.unit}
test ! -e /var/lib/{self.unit}
mkdir -m 0755 {root}
""")
            self.created.add(i)
            h.put(archive, root + "/release.tgz")
            h.configure(root + "/plan", self.config(i))
            h.run(f"""
cd {root}
umask 022
tar --no-same-owner -xzf release.tgz
chmod -R a+rX app ops
cmp package-lock.json {BASE}/current/package-lock.json
cmp app/worker/native.rs {BASE}/current/app/worker/native.rs
ln -s "$(readlink -f {BASE}/current/node_modules)" node_modules
cp {BASE}/current/app/worker/aw-native app/worker/
bash ops/ha/stage.sh >stage.log 2>&1
""")

        both(prepare)

    def start_witness(self, create=False):
        if self.witness:
            raise RuntimeError("Witness already running")
        if create:
            (self.directory / "vote.json").write_text(self.config(3))
        with (self.directory / "witness.log").open("ab") as log:
            self.witness = subprocess.Popen(
                [
                    shutil.which("node"),
                    str(ROOT / "ops/ha/node.mjs"),
                    "witness",
                    "create" if create else "resume",
                ],
                stdout=log,
                stderr=log,
                stdin=subprocess.DEVNULL,
                cwd=self.directory,
                env={"HOME": str(self.directory), "PATH": "/usr/bin:/bin"},
            )

    def stop_witness(self):
        if self.witness:
            self.witness.kill()
            self.witness.wait(timeout=10)
            self.witness = None

    def start(self, i, create=False):
        root, u = self.root, self.unit
        self.hosts[i].run(f"""
systemd-run --quiet --collect --unit={u} --working-directory={root} -p BindReadOnlyPaths={root} \
  -p DynamicUser=yes -p RuntimeDirectory={u} -p RuntimeDirectoryMode=0700 \
  -p StateDirectory={u} -p StateDirectoryMode=0700 -p UMask=0077 \
  -p LoadCredential=plan:{root}/plan -p NoNewPrivileges=yes \
  -p ProtectHome=yes -p ProtectSystem=strict -p PrivateDevices=yes \
  -p 'CapabilityBoundingSet=' -p MemoryMax=1024M -p RuntimeMaxSec=1800 \
  -p TimeoutStopSec=12 -p KillMode=control-group \
  {BASE}/node/bin/node {root}/ops/ha/node.mjs data {"create" if create else "resume"}
""")

    def crash(self, i):
        self.hosts[i].run(
            f"systemctl kill --kill-whom=all --signal=KILL {self.unit}.service"
        )

    def status(self, i):
        try:
            s = self.links.connect(i, port(self.base, "api", i))
            try:
                s.settimeout(3)
                s.sendall(
                    b"GET /health HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n"
                )
                r = http.client.HTTPResponse(s)
                r.begin()
                if r.status != 200:
                    raise ValueError("No health")
                data = json.loads(r.read())
                if data["node"] != i:
                    raise RuntimeError("Wrong controller identity")
                return data
            finally:
                close(s)
        except (EOFError, OSError, http.client.HTTPException, ValueError, SSHException):
            return {"primary": False, "admitting": False, "phase": "offline"}

    def paired(self, primary, observe=None):
        states = both(self.status)
        if observe is not None:
            observe(states)
        a, b = states[primary], states[3 - primary]
        witness = json.loads((self.directory / "vote-state.json").read_text())["state"][
            "fence"
        ]
        if (
            a["admitting"]
            and a.get("sync")
            and b["phase"] == "replica"
            and b["recovery"]
            and witness["term"] == a["term"]
            and witness["barrier"] == a["barrier"]
            and b["owner"] == primary
            and a["term"] == b["term"]
            and int(b["lsn"]) >= int(a["barrier"])
        ):
            return states
        return None

    def bootstrap(self):
        self.links.start()
        self.start_witness(True)
        both(lambda i: self.start(i, True))
        until(lambda: self.status(1)["admitting"], "initial election and writer", 70)
        print("Initial election complete", flush=True)
        return until(lambda: self.paired(1), "synchronous copy on node 2", 240)

    def events(self):
        logs = both(
            lambda i: [
                json.loads(row)
                for row in self.hosts[i]
                .run(f"cat /var/lib/{self.unit}/changes.jsonl")
                .splitlines()
            ]
        )
        return public_events(logs)

    def cleanup(self):
        try:
            self.stop_witness()
            if self.links:
                self.links.stop()

            def remove(i):
                if i not in self.created:
                    return
                u = self.unit
                self.hosts[i].run(f"""
systemctl stop {u}.service >/dev/null 2>&1 || :
if systemctl is-active -q {u}.service; then exit 1; fi
if test -L /var/lib/{u}; then
  test "$(readlink -f /var/lib/{u})" = /var/lib/private/{u}
  unlink /var/lib/{u}
fi
rm -rf -- /var/lib/private/{u} /run/{u} {self.root}
test ! -e /var/lib/{u}
test ! -e {self.root}
""")

            both(remove)
        finally:
            for host in (*self.hosts.values(), *self.copies.values()):
                host.close()
