"""Forward exactly one lab Unix socket over a pinned, already open SSH connection."""

import os
import re
import selectors
import socket
import stat
import sys
from pathlib import Path


def relay(peer):
    with selectors.DefaultSelector() as events:
        events.register(0, selectors.EVENT_READ)
        events.register(peer, selectors.EVENT_READ)
        while True:
            for key, _ in events.select():
                if key.fd == 0:
                    data = os.read(0, 65536)
                    if not data:
                        events.unregister(0)
                        peer.shutdown(socket.SHUT_WR)
                    else:
                        peer.sendall(data)
                else:
                    data = peer.recv(65536)
                    if not data:
                        return
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()


def main(unit, mode):
    if not re.fullmatch(r"aw-ha-[0-9a-f]{12}", unit) or mode not in (
        "agent",
        "queue",
        "http",
    ):
        raise ValueError("Invalid lab channel")
    directory = Path("/run") / (unit + "-guest" if mode == "agent" else unit)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid < 1 or info.st_mode & 0o077:
        raise ValueError("Expected private dynamic user directory")
    os.setgroups([])
    os.setgid(info.st_gid)
    os.setuid(info.st_uid)
    os.umask(0o077)
    path = directory / ("http.sock" if mode == "http" else "queue.sock")
    with socket.socket(socket.AF_UNIX) as conn:
        if mode == "agent":
            path.unlink(missing_ok=True)
            conn.bind(str(path))
            conn.listen(1)
            conn.settimeout(8)
            peer, _ = conn.accept()
            with peer:
                print("connected", flush=True)
                relay(peer)
        else:
            conn.connect(str(path))
            relay(conn)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except OSError:
        sys.exit(1)
