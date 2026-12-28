"""A fixed loopback address for the real mTLS workspace gateway in the lab."""

import http.client
import json
import select
import socketserver
import subprocess
import threading
from contextlib import closing

from drill import ensure
from lab import ROOT
from router import CONNECTION_ERRORS
from topology import LOOP


class WorkspaceRoute(socketserver.BaseRequestHandler):
    """A fresh pinned SSH stream for each request. Never replay a write."""

    def handle(self):
        parent = self.server.bridge
        sock = self.request
        sock.settimeout(20)
        try:
            with sock.makefile("rb") as raw:
                # Only the local test gateway's narrow projection is routed.
                line = raw.readline(8192)
                if not line.startswith((b"GET /v1/team/", b"POST /v1/team/")):
                    return
                headers = http.client.parse_headers(raw)
                size = int(headers.get("Content-Length", 0))
                if not 0 <= size <= 409600 or headers.get("Transfer-Encoding"):
                    return
                data = raw.read(size)
                if len(data) != size:
                    return
                meta = "Host: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n"
                if "Idempotency-Key" in headers:
                    meta += "Idempotency-Key: " + headers["Idempotency-Key"] + "\r\n"
                request = (
                    line + (meta + f"Content-Length: {size}\r\n\r\n").encode() + data
                )
                owner = parent.router.primary()
                if not owner:
                    return
                with closing(parent.router.channel(owner, "http")) as upstream:
                    upstream.sendall(request)
                    reply = http.client.HTTPResponse(upstream)
                    reply.begin()
                    data = reply.read()
                    # Deliberately discard only *after* receiving a successful
                    # controller acknowledgement. The caller sees an EOF.
                    if parent.lose and line.startswith(b"POST "):
                        parent.drops.append((owner, reply.status))
                        parent.lose = False
                        return
                    prefix = f"HTTP/1.1 {reply.status} {reply.reason}\r\nConnection: close\r\n"
                    for key in ("Content-Type", "Content-Disposition", "Retry-After"):
                        if reply.getheader(key):
                            prefix += f"{key}: {reply.getheader(key)}\r\n"
                    sock.sendall(
                        (prefix + f"Content-Length: {len(data)}\r\n\r\n").encode()
                        + data
                    )
        except CONNECTION_ERRORS:
            pass
        except RuntimeError:
            parent.router.failed = True


class Team:
    """Keep one real gateway and client process, including across elections."""

    def __init__(self, router):
        self.router = router
        self.instance = None
        self.lose = False
        self.drops = []
        self.server = socketserver.ThreadingTCPServer((LOOP, 0), WorkspaceRoute)
        self.server.bridge = self
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        port = self.server.server_address[1]
        try:
            self.client = subprocess.Popen(
                ["node", "ops/ha/team-client.mjs", str(port)],
                cwd=ROOT,
                text=True,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        except Exception:
            self.server.server_close()
            raise
        self.thread.start()
        return self

    def __exit__(self, *_):
        try:
            if self.client.poll() is None:
                self.client.stdin.close()
                try:
                    self.client.wait(timeout=35)
                except subprocess.TimeoutExpired:
                    self.client.kill()
                    self.client.wait()
            self.client.stdout.close()
        finally:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join()

    def ask(self, actor, path, body=None, key=None, *, expected=200, lose=False):
        packet = {"actor": actor, "path": path}
        if body is not None:
            packet["body"] = body
        if key:
            packet["key"] = key
        self.lose = lose
        self.client.stdin.write(json.dumps(packet) + "\n")
        self.client.stdin.flush()
        ensure(
            select.select([self.client.stdout], [], [], 40)[0], "Team client timeout"
        )
        line = self.client.stdout.readline()
        ensure(line, "Team client stopped")
        message = json.loads(line)
        if not self.instance:
            self.instance = message["instance"]
        ensure(message["instance"] == self.instance, "Unexpected gateway restart")
        ensure(not self.lose, "Intentional response loss did not occur")
        status = message["status"]
        ensure(
            status == expected,
            f"Unexpected member response {status}, expected {expected}",
        )
        return message["data"]
