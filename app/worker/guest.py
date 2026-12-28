"""Executed once at boot *inside* the disposable VM. No service lives on the host."""

import contextlib
import json
import os
import resource
import select
import signal
import socket
import sys
import time
from pathlib import Path


class Log:
    def __init__(self):
        self.text = ""

    def write(self, text):
        self.text += text[: max(0, 1024 - len(self.text))]
        return len(text)

    def flush(self):
        return None


def encode(obj):
    return json.dumps(
        obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()


def invoke(source, item, timeout):
    # The VM is the trust boundary. The process isolates module state, not tenants.
    os.setsid()
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
    assert os.getuid() == 65534
    os.umask(0o077)
    os.chdir("/tmp")
    os.environ.clear()
    for limit, n in [
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_NOFILE, 64),
        (resource.RLIMIT_NPROC, 12),
        (resource.RLIMIT_FSIZE, 1048576),
        (resource.RLIMIT_CPU, timeout + 1),
    ]:
        resource.setrlimit(limit, (n, n))
    logs = Log()
    try:
        with contextlib.redirect_stdout(logs), contextlib.redirect_stderr(logs):
            ctx = {"__name__": "automata_handler"}
            exec(compile(source, "handler.py", "exec"), ctx)  # noqa: S102
            if not callable(ctx.get("run")):
                raise TypeError("Define run(item) in handler.py")
            value = ctx["run"](item)
            if len(encode(value)) > 8192:
                raise ValueError("Return value exceeds 8 KiB")
            return encode({"ok": True, "value": value, "log": logs.text})
    except BaseException as exc:  # noqa: BLE001
        return encode(
            {
                "ok": False,
                "error": f"{type(exc).__name__}: {str(exc)[:360]}",
                "log": logs.text,
            }
        )


def fork_one(source, item, timeout, peer):
    started = time.monotonic()
    r, w = os.pipe()
    pid = os.fork()
    if not pid:
        try:
            peer.close()
            os.close(r)
            with open(os.devnull, "r+b", buffering=0) as blank:
                for fd in (0, 1, 2):
                    os.dup2(blank.fileno(), fd)
            with os.fdopen(w, "wb") as stream:
                stream.write(invoke(source, item, timeout))
        finally:
            os._exit(0)
    os.close(w)
    result = {"ok": False, "error": "process_exit"}
    try:
        data = bytearray()
        while True:
            remaining = timeout - (time.monotonic() - started)
            if remaining <= 0 or not select.select([r], [], [], remaining)[0]:
                result["error"] = "timeout"
                break
            chunk = os.read(r, 4096)
            if not chunk:
                if data:
                    result = json.loads(data)
                break
            data.extend(chunk)
            if len(data) > 16384:
                result["error"] = "output_limit"
                break
    except (ValueError, RecursionError):
        result = {"ok": False, "error": "invalid_output"}
    finally:
        os.close(r)
        with contextlib.suppress(ProcessLookupError):
            os.killpg(pid, signal.SIGKILL)
        with contextlib.suppress(ProcessLookupError):
            os.kill(pid, signal.SIGKILL)
        _, _, usage = os.wait4(pid, 0)
    if not isinstance(result, dict) or type(result.get("ok")) is not bool:
        result = {"ok": False, "error": "invalid_output"}
    result.update(
        pid=pid,
        durationMs=round((time.monotonic() - started) * 1000, 3),
        cpuMs=round((usage.ru_utime + usage.ru_stime) * 1000, 3),
        peakKiB=usage.ru_maxrss,
    )
    return result


def serve():
    assert os.getuid() == 0
    assert not any(k.startswith(("VIRTAX_", "AW_", "DEV_SERVER_")) for k in os.environ)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 17777))
        listener.listen(1)
        Path("/tmp/aw-ready").write_text(sys.version.split()[0])
        peer, _ = listener.accept()
    # The guest launcher closes its only listener before it receives any code.
    with peer:
        with peer.makefile("rb") as stream:
            msg = json.loads(stream.readline(1048576))
        for item in msg["inputs"]:
            record = fork_one(msg["source"], item, msg["timeout"], peer)
            peer.sendall(encode(record) + b"\n")
    time.sleep(600)


if __name__ == "__main__":
    serve()
