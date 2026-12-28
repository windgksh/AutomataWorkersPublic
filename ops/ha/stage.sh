#!/bin/bash
# No package scripts or system services. Run inside the disposable lab only.
set -euo pipefail
test "$(id -u)" = 0
[[ $PWD =~ ^/var/tmp/aw-ha-[a-f0-9]{12}$ ]]
[[ ! -e packages ]]
. /etc/os-release
test "$ID" = ubuntu
test "$VERSION_ID" = 24.04
test "$(uname -m)" = x86_64
umask 022
mkdir packages
mkdir -m 0700 downloads
cd downloads
apt-get -qq download postgresql-16 postgresql-client-16 libpq5 redis-tools redis-server liblzf1 libjemalloc2
for p in *.deb; do dpkg-deb -x "$p" ../packages; done
cd ../packages
export LD_LIBRARY_PATH=$PWD/usr/lib/x86_64-linux-gnu
usr/lib/postgresql/16/bin/postgres --version
usr/bin/redis-server --version
cd ..
rm -- downloads/*.deb
rmdir downloads
