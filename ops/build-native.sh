#!/bin/bash
# Called from a staged worker release, never for a submitted job.
set -euo pipefail
umask 022
src=app/worker/native.rs
binary=app/worker/aw-native
previous=../../current
if test -x "$previous/$binary" && cmp -s "$src" "$previous/$src" &&
   cmp -s ops/build-native.sh "$previous/ops/build-native.sh"; then
  install -m 0755 "$previous/$binary" "$binary"
  exit 0
fi
command -v gcc >/dev/null
test -s /usr/lib/x86_64-linux-gnu/libc.a
temp=$(mktemp -d /var/tmp/aw-compile.XXXXXXXX)
trap 'rm -rf -- "$temp"' EXIT
chmod 0755 "$temp"
install -m 0644 "$src" "$temp/native.rs"
install -d -m 0700 -o nobody -g nogroup "$temp/out"
# The fixed runner uses only std. On Ubuntu 24.04, unpack the compiler from
# the configured apt repository into scratch space when rustc is absent.
runuser -u nobody -- /bin/bash -seu -- "$temp/out" <<'BUILD'
set -o pipefail
cd "$1"
if test -x /usr/bin/rustc; then
  compiler=(/usr/bin/rustc)
else
  mkdir tools
  depends() {
    apt-cache depends "$1" | awk -v pattern="$2" '$1=="Depends:" && $2 ~ pattern {print $2}'
  }
  std=$(depends libstd-rust-dev '^libstd-rust-[0-9.]+$')
  llvm=$(depends "$std" '^libllvm[0-9]+(t64)?$')
  test -n "$std" && test -n "$llvm" || exit 1
  apt-get -qq -o Acquire::Retries=2 -o Acquire::http::Timeout=30 download rustc libstd-rust-dev "$std" "$llvm"
  for package in ./*.deb; do dpkg-deb -x "$package" tools; done
  export LD_LIBRARY_PATH="$PWD/tools/usr/lib/x86_64-linux-gnu"
  compiler=(tools/usr/bin/rustc --sysroot "$PWD/tools/usr")
fi
"${compiler[@]}" --edition=2021 --test ../native.rs -o tests
./tests
"${compiler[@]}" --edition=2021 -C target-feature=+crt-static -C overflow-checks=yes -C strip=symbols -O ../native.rs -o aw-native
test "$(./aw-native compute 'integer v0 c3 div' -4)" = -2
BUILD
test -f "$temp/out/aw-native" && test ! -L "$temp/out/aw-native"
install -m 0755 "$temp/out/aw-native" "$binary"
