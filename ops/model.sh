#!/bin/bash
set -euo pipefail
umask 022
install -d -m 0755 /opt/automata-workers/model
cd /opt/automata-workers/model
if ! id aw-model >/dev/null 2>&1; then useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin aw-model; fi
if ! test -x runtime/llama-server;then
  d=$(mktemp -d .model.XXXXXX)
  trap 'rm -rf -- "$d"' EXIT
  curl -fsSL --retry 2 --max-time 150 https://github.com/ggml-org/llama.cpp/releases/download/b13368/llama-b13368-bin-ubuntu-x64.tar.gz -o "$d/llama.tgz"
  echo "20bc773e5520fd593df1cd7f51d9845f4b7e565296fbda940db739727358ba83  $d/llama.tgz" | sha256sum -c -
  mkdir "$d/runtime"
  tar --no-same-owner --no-same-permissions --strip-components=1 -xzf "$d/llama.tgz" -C "$d/runtime"
  mv "$d/runtime" runtime
fi
if ! test -e coder.gguf;then
  curl --retry 2 --connect-timeout 20 --max-time 500 -fsSL https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf -o coder.part
  echo "cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046  coder.part"|sha256sum -c -
  mv coder.part coder.gguf
fi
chmod 644 coder.gguf
