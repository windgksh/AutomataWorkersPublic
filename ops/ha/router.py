"""Connect the test client and a real worker on 2 to whichever controller qualifies."""

import http.client
import json
import threading
from contextlib import closing

from lab import BASE, both
from links import relay
from paramiko import SSHException
from topology import target

CONNECTION_ERRORS = (EOFError, OSError, SSHException, http.client.HTTPException)


class Router:
    def __init__(self, lab):
        self.lab = lab
        self.stopping = threading.Event()
        self.worker = None
        self.connections = []
        self.failed = False
        self.started = False

    def channel(self, i, mode):
        t = self.lab.hosts[i].conn.get_transport()
        stream = t.open_session(timeout=6)
        stream.settimeout(15)
        stream.exec_command(
            f"/usr/bin/python3 -I {self.lab.root}/ops/ha/stream.py {self.lab.unit} {mode}"
        )
        return stream

    def primary(self):
        if self.failed:
            raise RuntimeError("Relay halted because routing was ambiguous")
        return target(both(self.lab.status))

    def request(self, path="status", body=None, key=None, *, raw=False):
        """Never resend an uncertain write. Callers can check /receipt first."""
        i = self.primary()
        if not i:
            return None, 503, {}
        return self.direct(i, path, body, key, raw=raw)

    def direct(self, i, path="status", body=None, key=None, *, raw=False):
        data = json.dumps(body).encode() if body is not None else b""
        headers = [
            f"{'POST' if data else 'GET'} /v1/{path} HTTP/1.1",
            "Host: localhost",
            "Content-Type: application/json",
            "Connection: close",
            f"Content-Length: {len(data)}",
        ]
        if key:
            headers.append("Idempotency-Key: " + key)
        try:
            with closing(self.channel(i, "http")) as stream:
                stream.sendall(("\r\n".join(headers) + "\r\n\r\n").encode() + data)
                r = http.client.HTTPResponse(stream)
                r.begin()
                data = r.read()
                return i, r.status, data if raw else json.loads(data)
        except CONNECTION_ERRORS:
            return i, 503, {}

    def brokerage(self):
        # Bind a new, private worker socket per connection. The daemon keeps
        # its boot ID and buffered completions over a controller change.
        while not self.stopping.is_set():
            try:
                with closing(self.channel(2, "agent")) as source:
                    # Do not buffer the first bytes of the worker's hello.
                    if source.makefile("rb", 0).read(10) != b"connected\n":
                        self.stopping.wait(0.4)
                        continue
                    i = self.primary()
                    if not i:
                        continue
                    with closing(self.channel(i, "queue")) as dest:
                        self.connections.append(i)
                        source.settimeout(None)
                        dest.settimeout(None)
                        relay(source, dest)
            except CONNECTION_ERRORS:
                self.stopping.wait(0.5)
            except (RuntimeError, ValueError, KeyError):
                self.failed = True
                return

    def unit_options(self):
        return f"""
-p DynamicUser=yes -p BindReadOnlyPaths={self.lab.root} -p PrivateDevices=yes
-p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes
-p 'CapabilityBoundingSet=' -p UMask=0077 -p MemoryMax=640M
-p LoadCredential=virtax:/root/automata-workers/virtax/.virtax-state/api-key
""".replace("\n", " ")

    def start_worker(self, *, node=False):
        memory = 256 if node else 128
        u = self.lab.unit + "-guest"
        self.started = True
        self.lab.hosts[2].run(f"""
systemd-run --quiet --collect --unit={u} {self.unit_options()} \
 -p RuntimeDirectory={u} -p RuntimeDirectoryMode=0700 \
 -p TimeoutStopSec=60 -p RuntimeMaxSec=1500 \
 -E AW_ISOLATED_WORKER={self.lab.tag} -E AW_LOCAL_QUEUE=1 \
 -E AW_SLOTS=2 -E AW_MEMORY={memory} -E AW_RUST_IDLE=0 \
 {BASE}/node/bin/node {self.lab.root}/app/worker/daemon.mjs
""")
        self.worker = threading.Thread(target=self.brokerage, daemon=True)
        self.worker.start()

    def stop_worker(self):
        if not self.started:
            return
        self.stopping.set()
        u = self.lab.unit + "-guest"
        h = self.lab.hosts[2]
        result = h.run(f"""
systemctl stop {u}.service >/dev/null 2>&1 || :
if systemctl is-active -q {u}.service; then exit 1; fi
systemd-run --quiet --wait --collect --pipe --unit={u}-sweep {self.unit_options()} \
 -p RuntimeMaxSec=100 {BASE}/node/bin/node {self.lab.root}/ops/ha/sweep.mjs {self.lab.tag}
""")
        if self.worker:
            self.worker.join(timeout=10)
        self.started = False
        return json.loads(result.splitlines()[-1])
