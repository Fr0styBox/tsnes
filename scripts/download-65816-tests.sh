#!/usr/bin/env bash
# Fetches the SingleStepTests 65816 vectors (formerly TomHarte's
# ProcessorTests): per-opcode JSON files with initial/final CPU state and
# cycle-by-cycle bus activity — the golden data our 65816 is diffed
# against. ~3 GB raw, so each file is gzipped on arrival (~10x smaller);
# the test harness reads .json.gz directly.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p roms/65816/v1

BASE="https://raw.githubusercontent.com/SingleStepTests/65816/main/v1"

fetch() {
  local name="$1"
  local out="roms/65816/v1/$name.gz"
  [ -s "$out" ] && return 0
  curl -fsSL --retry 3 "$BASE/$name" | gzip -1 > "$out.tmp" && mv "$out.tmp" "$out"
}

export -f fetch
export BASE

# 256 opcodes x {e,n} modes, fetched with bounded parallelism.
for i in $(seq 0 255); do
  hex=$(printf "%02x" "$i")
  echo "$hex.e.json"
  echo "$hex.n.json"
done | xargs -P 8 -I {} bash -c 'fetch "$@"' _ {}

echo "65816 vectors ready: $(ls roms/65816/v1 | wc -l | tr -d ' ') files"
