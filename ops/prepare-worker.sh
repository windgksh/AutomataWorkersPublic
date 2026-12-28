#!/bin/bash
set -euo pipefail
umask 027
id aw-worker >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/aw-worker --shell /usr/sbin/nologin aw-worker
install -d -m 0750 -o aw-worker -g aw-worker /var/lib/aw-worker
install -d -m 0755 -o root -g root /etc/automata-workers /opt/automata-workers
cd /etc/automata-workers
if ! test -s worker_ed25519; then
  ssh-keygen -q -t ed25519 -N '' -f worker_ed25519 -C automata-worker
fi
chmod 600 worker_ed25519
test -s /root/automata-workers/virtax/.virtax-state/api-key
