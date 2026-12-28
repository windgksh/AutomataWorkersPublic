"""Loopback links over existing, pinned admin SSH sessions for the lab only.

No authorized_keys changes, new public listener or firewall rule. The laptop
relays the peer links too, so it is a test harness, not production topology.
"""

import socket
import threading
from contextlib import suppress
from functools import partial

from paramiko import SSHException
from topology import LOOP, MEMBERS, port


def background(target, *args):
    threading.Thread(target=target, args=args, daemon=True).start()


def close(stream):
    with suppress(OSError, EOFError):
        stream.shutdown(socket.SHUT_RDWR)
    with suppress(OSError, EOFError):
        stream.close()


def pipe(source, destination):
    try:
        while buf := source.recv(65536):
            destination.sendall(buf)
    except (OSError, EOFError):
        pass
    finally:
        with suppress(OSError, EOFError):
            destination.shutdown(socket.SHUT_WR)


def relay(left, right):
    returning = threading.Thread(target=pipe, args=(right, left), daemon=True)
    returning.start()
    pipe(left, right)
    returning.join()


class Links:
    def __init__(self, hosts, copies, base):
        self.transports = {i: h.conn.get_transport() for i, h in hosts.items()}
        self.copies = {i: h.conn.get_transport() for i, h in copies.items()}
        self.base = base
        self.routes = {}
        self.blocked = set()
        self.active = {}
        self.lock = threading.Lock()
        self.stopped = False

    def connect(self, member, target):
        if member == 3:
            s = socket.create_connection((LOOP, target), 3)
            s.settimeout(None)
            return s
        transport = (
            self.copies if target == port(self.base, "pg", member) else self.transports
        )
        return transport[member].open_channel(
            "direct-tcpip", (LOOP, target), (LOOP, 0), timeout=6
        )

    def forward(self, source, incoming, origin, server):
        # Never open a channel inside Paramiko's transport reader thread.
        background(self.bridge, source, incoming, server[1])

    def blocked_edge(self, edge):
        # Keep replication online when exercising just the two data votes.
        return bool(self.blocked.intersection(edge)) or (
            "data-votes" in self.blocked and edge[1] != 3 and edge[2] == "vote"
        )

    def bridge(self, source, incoming, target):
        route = self.routes.get((source, target))
        outgoing = None
        try:
            if route is None:
                return
            dest, kind = route
            edge = (source, dest, kind)
            with self.lock:
                if self.stopped or self.blocked_edge(edge):
                    return
            outgoing = self.connect(dest, target)
            with self.lock:
                if self.stopped or self.blocked_edge(edge):
                    return
                self.active[incoming] = (edge, outgoing)
            relay(incoming, outgoing)
        except (EOFError, OSError, SSHException):
            pass
        finally:
            with self.lock:
                self.active.pop(incoming, None)
            close(incoming)
            if outgoing:
                close(outgoing)

    def isolate(self, member, blocked=True):
        with self.lock:
            if not blocked:
                self.blocked.discard(member)
                return
            self.blocked.add(member)
            pairs = [
                (a, b)
                for a, (edge, b) in self.active.items()
                if self.blocked_edge(edge)
            ]
        for a, b in pairs:
            close(a)
            close(b)

    def start(self):
        for source in (1, 2):
            for dest in MEMBERS:
                if source == dest:
                    continue
                services = ("vote",) if dest == 3 else ("vote", "pg")
                for kind in services:
                    target = port(self.base, kind, dest)
                    self.routes[source, target] = (dest, kind)
                    transports = self.copies if kind == "pg" else self.transports
                    transports[source].request_port_forward(
                        LOOP, target, handler=partial(self.forward, source)
                    )

    def stop(self):
        self.stopped = True
        for member in MEMBERS:
            self.isolate(member)
        # The caller closes all SSH transports immediately afterwards, which
        # releases all of their remote loopback listeners.
