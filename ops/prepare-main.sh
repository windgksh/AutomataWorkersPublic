#!/bin/bash
# For a dedicated, freshly provisioned Ubuntu 24.04 host with the Ubuntu
# postgresql-16, redis-server and libgomp1 packages installed.
set -euo pipefail
umask 022
id aw-main >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/aw-main --shell /usr/sbin/nologin aw-main
id aw-bridge >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/aw-bridge --shell /bin/sh aw-bridge
install -d -m 0750 -o aw-main -g aw-main /var/lib/aw-main
install -d -m 0755 -o root -g root /var/lib/aw-bridge /var/lib/aw-bridge/.ssh
install -d -m 0755 /etc/automata-workers /opt/automata-workers
if ! runuser -u postgres -- psql -Atqc "SELECT 1 FROM pg_roles WHERE rolname='aw-main'" |grep -qx 1; then
  runuser -u postgres -- createuser --no-superuser --no-createrole --no-createdb aw-main
fi
if ! runuser -u postgres -- psql -Atqc "SELECT 1 FROM pg_database WHERE datname='automata_workers'" |grep -qx 1; then
  runuser -u postgres -- createdb --owner=aw-main automata_workers
fi
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET listen_addresses = ''" -c "REVOKE CONNECT ON DATABASE automata_workers FROM PUBLIC"
systemctl restart postgresql@16-main
if ! grep -qF '# Automata Workers private queue' /etc/redis/redis.conf; then
  cp -p /etc/redis/redis.conf /etc/redis/redis.conf.before-aw
  cat >> /etc/redis/redis.conf <<'END'

# Automata Workers private queue
port 0
unixsocket /run/redis/redis-server.sock
unixsocketperm 770
maxmemory 192mb
maxmemory-policy noeviction
END
fi
systemctl restart redis-server
systemctl enable postgresql redis-server
runuser -u aw-main -- psql -X -d automata_workers -Atqc "SELECT current_user, current_database()"
redis-cli -s /run/redis/redis-server.sock PING
