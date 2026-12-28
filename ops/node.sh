#!/bin/bash
# Both Ubuntu x86-64 hosts. Install a versioned, checksummed runtime, no global PATH change.
set -euo pipefail
umask 022
test "$(uname -m)" = x86_64
install -d -m 0755 /opt/automata-workers /opt/automata-workers/releases /etc/automata-workers
cd /opt/automata-workers
if ! test -x node/bin/node;then
  d=$(mktemp -d .runtime.XXXXXX)
  trap 'rm -rf -- "$d"' EXIT
  curl -fsSL --retry 2 --max-time 180 https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz -o "$d/node.xz"
  echo "d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2  $d/node.xz" |sha256sum -c -
  mkdir "$d/node"
  tar -xJf "$d/node.xz" -C "$d/node" --strip-components=1 --no-same-owner
  mv "$d/node" node
fi
node/bin/node -v
