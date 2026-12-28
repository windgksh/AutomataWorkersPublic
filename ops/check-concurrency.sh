#!/bin/sh
# Disposable PostgreSQL cluster. The optional service check also owns a
# temporary Redis socket. Only --restore compares against the live DB,
# with read-only queries. Restore always targets the temporary cluster.
set -eu
if [ "$(id -u)" = 0 ]; then
  echo 'Run as an unprivileged user with local PostgreSQL tools.' >&2
  exit 1
fi
umask 077
bin="$(pg_config --bindir)"
test -x "$bin/pg_ctl" && test -x "$bin/initdb"
dir="$(mktemp -d /tmp/aw-concurrency.XXXXXXXX)"
cleanup() {
  if [ -s "$dir/data/postmaster.pid" ]; then
    "$bin/pg_ctl" -D "$dir/data" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS PGPASSWORD PGPASSFILE
export PGHOST="$dir" PGUSER="$(id -un)" PGDATABASE=postgres PGPORT=5432
"$bin/initdb" -D "$dir/data" --no-locale -E UTF8 --no-sync --auth-local=peer --auth-host=reject >/dev/null
"$bin/pg_ctl" -D "$dir/data" -l "$dir/log" -w start \
  -o "-k $dir -h '' -p 5432 -c deadlock_timeout=100ms -c shared_buffers=16MB" >/dev/null
case "${1-}" in
  "") check=check-concurrency ;;
  --services) check=check-services ;;
  --leases) check=check-leases ;;
  --restore) python3 -B "$(dirname "$0")/check-restore.py"; exit ;;
  *) echo "Usage: $0 [--services | --leases | --restore < trusted.dump]" >&2; exit 2 ;;
esac
export AW_PG_BIN="$bin"
"${AW_NODE:-node}" "$(dirname "$0")/$check.mjs"
