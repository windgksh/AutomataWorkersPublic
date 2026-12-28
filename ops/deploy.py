# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko==5.1.0"]
# ///
"""Install or update the two dedicated hosts. SSH host keys must be pinned first."""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import secrets
import subprocess
import sys
import tarfile
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

import paramiko

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = ROOT / ".aw"
BASE = "/opt/automata-workers"
ROLES = {1: "aw-main", 2: "aw-worker"}
logging.disable(logging.CRITICAL)


class Host:
    def __init__(self, n, settings):
        def value(k):
            return settings[f"DEV_SERVER_{n}_{k}"]

        self.n = n
        self.local_worker = False
        self.name = value("HOST")
        self.port = int(value("PORT"))
        if (
            not re.fullmatch(r"[a-zA-Z0-9_.:][a-zA-Z0-9_.:-]*", self.name)
            or value("USER") != "root"
        ):
            raise ValueError("Expected dedicated hosts and root access")
        self.conn = paramiko.SSHClient()
        self.conn.load_host_keys(str(PRIVATE / "known_hosts"))
        self.conn.set_missing_host_key_policy(paramiko.RejectPolicy())
        self.conn.connect(
            self.name,
            port=self.port,
            username=value("USER"),
            password=value("PASSWORD"),
            timeout=15,
            auth_timeout=15,
            banner_timeout=15,
            allow_agent=False,
            look_for_keys=False,
        )
        self.conn.get_transport().set_keepalive(15)

    def close(self):
        self.conn.close()

    def run(self, body):
        stdin, stdout, _ = self.conn.exec_command("bash -seu", timeout=1600)
        stdout.channel.set_combine_stderr(True)
        stdin.write("umask 077\nset -o pipefail\n" + body + "\n")
        stdin.channel.shutdown_write()
        data = stdout.read().decode("utf8", "replace")
        code = stdout.channel.recv_exit_status()
        if code:
            # No server output, shell commands or connection fields are copied to CI logs.
            raise RuntimeError(
                f"Host {self.n} exited with {code}. Inspect its service logs."
            )
        return data.strip()

    def put(self, src, dst, mode=0o600):
        with self.conn.open_sftp() as sftp:
            sftp.put(str(src), dst)
            sftp.chmod(dst, mode)

    def configure(self, path, value, mode=0o600):
        temp = path + ".tmp-" + secrets.token_hex(5)
        with self.conn.open_sftp() as sftp:
            with sftp.open(temp, "wx") as file:
                sftp.chmod(temp, mode)
                file.write(value.encode())
            sftp.posix_rename(temp, path)

    def bootstrap(self):
        print("Preparing dedicated host", self.n, flush=True)
        self.run(
            'test $(uname -m) = x86_64; . /etc/os-release; test "$ID" = ubuntu; test "$VERSION_ID" = 24.04'
        )
        if self.n == 1:
            if self.local_worker:
                self.run(
                    "test -c /dev/kvm; test -s /root/automata-workers/virtax/.virtax-state/api-key; systemctl is-active --quiet virtax-worker"
                )
            self.run(
                "export DEBIAN_FRONTEND=noninteractive; apt-get -qq update; apt-get -qq install -y postgresql-16 redis-server libgomp1 ca-certificates curl openssh-server"
                + (" gcc libc6-dev" if self.local_worker else "")
            )
        else:
            self.run(
                "test -c /dev/kvm; test -s /root/automata-workers/virtax/.virtax-state/api-key; command -v ssh; command -v curl; export DEBIAN_FRONTEND=noninteractive; apt-get -qq update; apt-get -qq install -y --no-install-recommends gcc libc6-dev"
            )
        for name in [
            "node.sh",
            "prepare-main.sh" if self.n == 1 else "prepare-worker.sh",
        ] + (["model.sh"] if self.n == 1 else []):
            self.run((ROOT / "ops" / name).read_text())

    def prepare_local_worker(self):
        # Dedicated OS principal. The local daemon never receives a bridge key,
        # a database identity, access to the console or a model credential.
        self.run("""
test -c /dev/kvm
test -s /root/automata-workers/virtax/.virtax-state/api-key
systemctl is-active --quiet virtax-worker
command -v gcc >/dev/null
test -s /usr/lib/x86_64-linux-gnu/libc.a
id aw-worker >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/aw-worker --shell /usr/sbin/nologin aw-worker
install -d -m 0750 -o aw-worker -g aw-worker /var/lib/aw-worker
""")
        self.local_worker = True

    def stage(self, archive, tag):
        print("Preparing release", tag, "on", self.n, flush=True)
        self.put(archive, f"{BASE}/{tag}.tgz")
        self.run(f"""
cd {BASE}
umask 022
export PATH=$PWD/node/bin:$PATH
mkdir releases/{tag}
tar -xzf {tag}.tgz -C releases/{tag}
rm {tag}.tgz
cd releases/{tag}
if [ -d ../../current/node_modules ] && cmp -s package-lock.json ../../current/package-lock.json; then
 cp -a ../../current/node_modules .
else
 npm ci --omit=dev --ignore-scripts --no-fund --no-audit --loglevel=error
fi
chmod -R a+rX .
node --check app/main/server.mjs
node --check app/worker/daemon.mjs
node --input-type=module -e 'import {{webAssets}} from "./app/main/assets.mjs";webAssets()'
{("runuser -u aw-main -- " + BASE + "/node/bin/node ops/check-leases.mjs") if self.n == 1 else ""}
""")
        if self.n == 2 or self.local_worker:
            print("Building and verifying Rust, Python and Node templates", flush=True)
            self.run(f"""
cd {BASE}/releases/{tag}
bash ops/build-native.sh
systemd-run --quiet --collect --wait --pipe --uid=aw-worker --gid=aw-worker \
 --unit=aw-release-probe --working-directory="$PWD" \
 -p 'LoadCredential=virtax:/root/automata-workers/virtax/.virtax-state/api-key' \
 -p NoNewPrivileges=true -p ProtectSystem=strict -p ProtectHome=true \
 -p PrivateDevices=true -p PrivateTmp=true -p MemoryMax=768M -p RuntimeMaxSec=480 \
 {BASE}/node/bin/node ops/check-runtimes.mjs
""")

    def activate(self, tag, bootstrap):
        role = ROLES[self.n]
        extra = ""
        if self.n == 1:
            extra = "install -m 0644 current/ops/bridge.py bridge.py\ninstall -m 0644 current/ops/aw-model.service /etc/systemd/system/\n"
            if self.local_worker:
                extra += """
install -d -m 0755 /etc/systemd/system/aw-main.service.d
printf '%s\\n' '[Service]' 'Environment=AW_LOCAL_QUEUE=1' 'ReadWritePaths=-/run/aw-local-queue' > /etc/systemd/system/aw-main.service.d/20-local-queue.conf
printf '%s\\n' 'd /run/aw-local-queue 2750 aw-main aw-worker -' > /etc/tmpfiles.d/aw-local-queue.conf
systemd-tmpfiles --create /etc/tmpfiles.d/aw-local-queue.conf
test "$(stat -c '%U:%G:%a' /run/aw-local-queue)" = aw-main:aw-worker:2750
install -m 0644 current/ops/aw-local-worker.service /etc/systemd/system/
"""
        start_model = (
            "systemctl enable --now aw-model" if bootstrap and self.n == 1 else ""
        )
        self.run(f"""
cd {BASE}
old=$(readlink current || true)
ln -s releases/{tag} next-{tag}
mv -Tf next-{tag} current
{extra}
install -m 0644 current/ops/{role}.service /etc/systemd/system/
systemctl daemon-reload
{start_model}
systemctl enable {role}
if ! systemctl restart {role}; then
 if [ -n "$old" ]; then
  ln -s -- "$old" revert-{tag}
  mv -Tf revert-{tag} current
  systemctl restart {role}
 fi
 exit 1
fi
systemctl is-active --quiet {role}
{"systemctl enable aw-local-worker; systemctl restart aw-local-worker" if self.local_worker else ""}
""")
        print(role, "started", flush=True)


def initialize_keys(main, worker):
    identity = PRIVATE / "operator"
    if not identity.exists():
        subprocess.run(
            [
                "ssh-keygen",
                "-q",
                "-t",
                "ed25519",
                "-N",
                "",
                "-C",
                "automata-operator",
                "-f",
                str(identity),
            ],
            check=True,
        )
    operator = identity.with_suffix(".pub").read_text().strip()
    public = worker.run("cat /etc/automata-workers/worker_ed25519.pub")
    if any(
        not re.fullmatch("ssh-ed25519 [A-Za-z0-9/+=]+ automata-(worker|operator)", k)
        for k in [operator, public]
    ):
        raise ValueError("Unexpected SSH public key")
    key = main.conn.get_transport().get_remote_server_key()
    worker.configure(
        "/etc/automata-workers/known_hosts",
        f"aw-primary {key.get_name()} {key.get_base64()}\n",
        0o644,
    )
    worker.configure(
        "/etc/automata-workers/worker.env",
        f"AW_MAIN_HOST={main.name}\nAW_MAIN_PORT={main.port}\n",
    )
    lines = "".join(
        f'restrict,command="/usr/bin/python3 -I {BASE}/bridge.py {name}" {pub}\n'
        for name, pub in [("console", operator), ("worker", public)]
    )
    auth = "/var/lib/aw-bridge/.ssh/authorized_keys"
    original = main.run(f"if [ -s {auth} ]; then cat {auth}; fi")
    if original and original != lines.strip():
        raise ValueError(
            "Existing bridge keys differ. Review the dedicated account first."
        )
    main.configure(auth, lines, 0o644)


def package(archive):
    # Explicit paths and suffixes only. No SSH key, config, job, fixture, or .env.
    with tarfile.open(archive, "w:gz") as tar:
        files = [ROOT / "package.json", ROOT / "package-lock.json"]
        for name in ("app", "ops"):
            files.extend(
                f
                for f in (ROOT / name).rglob("*")
                if f.suffix
                in {
                    ".sql",
                    ".sh",
                    ".py",
                    ".mjs",
                    ".css",
                    ".svg",
                    ".html",
                    ".service",
                    ".rs",
                }
            )
        for f in files:
            if (
                f.is_file()
                and not f.is_symlink()
                and not any(part.startswith(".") for part in f.relative_to(ROOT).parts)
            ):
                tar.add(f, arcname=f.relative_to(ROOT), recursive=False)


def settings():
    if (ROOT / ".env").stat().st_mode & 0o077:
        raise ValueError("Set .env permissions to 600")
    parse = """process.stdout.write(JSON.stringify(require("node:util").parseEnv(require("node:fs").readFileSync(".env","utf8"))))"""
    return json.loads(subprocess.check_output(["node", "-e", parse], cwd=ROOT))


def check(host, timeout=120, expect_rust=True):
    endpoint = "curl -fsS --max-time 4 --unix-socket /run/aw-main/http.sock http://localhost/v1/status"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            state = json.loads(host.run(endpoint))
            if (
                all(
                    state[key]["online"]
                    for key in ["postgres", "redis", "worker", "planner"]
                )
                and state["worker"].get("accepting", True)
                and not state["worker"].get("degraded", False)
                and (
                    not host.local_worker
                    or {n["id"] for n in state["worker"].get("nodes", [])}
                    == {"worker-1", "worker-2"}
                )
                and (state["worker"].get("inventory") or {}).get("templateReady")
                and (
                    not expect_rust
                    or (
                        state["worker"]["inventory"].get("rustReady")
                        and state["worker"]["profile"].get("rust", {}).get("abi") == 1
                    )
                )
            ):
                print(
                    "Both nodes online. Worker slots",
                    state["worker"]["slots"],
                    flush=True,
                )
                return
        except (RuntimeError, ValueError, AttributeError):
            pass
        time.sleep(1)
    raise RuntimeError("Health check timed out")


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument(
        "--bootstrap",
        action="store_true",
        help="Only for two dedicated Ubuntu 24.04 hosts. Reconfigures PostgreSQL and Redis.",
    )
    args.add_argument(
        "--target", choices=["both", "main", "worker", "check"], default="both"
    )
    args.add_argument(
        "--enable-main-worker",
        action="store_true",
        help="Also use an existing, independent Virtax installation on host 1.",
    )
    opt = args.parse_args()
    if opt.bootstrap and opt.target != "both":
        args.error("Bootstrap both hosts together.")
    if opt.enable_main_worker and opt.target not in ("both", "main"):
        args.error("Enabling the local worker requires staging the main host")
    os.umask(0o077)
    cfg = settings()
    if cfg["DEV_SERVER_1_HOST"] == cfg["DEV_SERVER_2_HOST"]:
        raise ValueError("Use two distinct hosts")
    with ExitStack() as ctx:
        hosts = [Host(1, cfg)]
        ctx.callback(hosts[0].close)
        hosts[0].local_worker = (
            opt.enable_main_worker
            or hosts[0].run(
                "if test -f /etc/systemd/system/aw-main.service.d/20-local-queue.conf; then echo enabled; fi"
            )
            == "enabled"
        )
        if opt.target == "check":
            check(hosts[0])
            return
        if opt.target != "main":
            hosts.append(Host(2, cfg))
            ctx.callback(hosts[-1].close)
        targets = hosts[1:] if opt.target == "worker" else hosts
        pool = ctx.enter_context(ThreadPoolExecutor(2))
        if opt.bootstrap:
            list(pool.map(lambda h: h.bootstrap(), hosts))
            initialize_keys(*hosts)
        else:
            busy = hosts[0].run(
                """runuser -u aw-main -- psql -X -d automata_workers -Atqc 'SELECT count(*) FROM aw_jobs WHERE ended IS NULL'"""
            )
            if busy != "0":
                raise RuntimeError(
                    "A run is active. Allow it to finish before deployment."
                )
        if hosts[0] in targets and hosts[0].local_worker:
            hosts[0].prepare_local_worker()
        tag = time.strftime("%Y%m%d%H%M%S", time.gmtime()) + "-" + secrets.token_hex(3)
        archive = Path(ctx.enter_context(tempfile.TemporaryDirectory())) / "release.tgz"
        package(archive)
        list(pool.map(lambda h: h.stage(archive, tag), targets))
        for h in targets:
            h.activate(tag, opt.bootstrap)
        check(hosts[0], expect_rust=opt.target != "main" or hosts[0].local_worker)


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        ValueError,
        RuntimeError,
        paramiko.SSHException,
        KeyError,
        subprocess.SubprocessError,
    ) as error:
        print(
            "Deployment failed.",
            str(error)
            if type(error) in (ValueError, RuntimeError)
            else type(error).__name__,
            file=sys.stderr,
        )
        sys.exit(1)
