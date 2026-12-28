"""Two fixed, stateless service profiles. Only Virtax guest tunnels reach them."""

import json
import os
import platform
import signal
import socket
import time
from importlib import metadata
from pathlib import Path

profile = None
os.setgroups([])
os.setgid(65534)
os.setuid(65534)
system = {
    "os": platform.freedesktop_os_release().get("PRETTY_NAME", "Linux"),
    "arch": platform.machine(),
    "kernel": platform.release(),
    "python": platform.python_version(),
    "packages": sorted(f"{p.name}=={p.version}" for p in metadata.distributions())[:16],
}
started = None
count = 0
with socket.socket() as listener:
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 17779))
    listener.listen(5)
    # Capture only the unconfigured, idle service. Never copy user inputs.
    Path("/tmp/aw-service-ready").write_text("1")
    while True:
        peer, _ = listener.accept()
        with peer:
            peer.settimeout(3)
            try:
                with peer.makefile("rb") as request:
                    kind, remaining, values = json.loads(request.readline(1024))
                if (
                    kind not in ("orders", "checks")
                    or type(remaining) is not int
                    or not 0 <= remaining <= 86400
                    or not isinstance(values, list)
                    or len(values) != 2
                    or any(type(v) is not int or abs(v) > 100000 for v in values)
                ):
                    continue
                if profile is None:
                    profile = kind
                    started = int(time.time())
                    if remaining:
                        signal.signal(signal.SIGALRM, lambda *_: os._exit(0))
                        signal.alarm(remaining)
                if kind != profile:
                    continue
                count += 1
                result = (
                    values[0] * values[1]
                    if profile == "orders"
                    else all(v >= 0 for v in values)
                )
                peer.sendall(
                    json.dumps(
                        {
                            "service": profile,
                            "system": system,
                            "result": result,
                            "started": started,
                            "requests": count,
                        }
                    ).encode()
                    + b"\n"
                )
            except (ValueError, TypeError, OSError):
                continue
