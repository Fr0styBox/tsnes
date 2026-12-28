#!/usr/bin/env bash
# PeterLemon's N64 test ROMs (krom): real programs assembled for the
# console — per-instruction CPU/CP0/CP1 tests, the RSP CP2 vector-unit
# battery, and RDP feature tests. Each renders a golden-value table
# into the framebuffer (computed vs expected), which we verify
# headlessly by scraping VI output. The prebuilt .N64 images are
# committed to the repo (big-endian .z64 layout despite the name).
#
# n64-systemtest (lemmy-64) has no prebuilt release — it needs a Rust
# nightly cross build. scripts note: build it manually and drop
# n64-systemtest.z64 into roms/n64-tests/ when the N2 bus work needs
# it; the specs skip when it's absent.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p roms/n64-tests
BASE="https://raw.githubusercontent.com/PeterLemon/N64/master"

fetch() {
  local path="$1" out="$2"
  [ -s "$out" ] && return 0
  mkdir -p "$(dirname "$out")"
  curl -fsSL --retry 3 "$BASE/$path" -o "$out.tmp" && mv "$out.tmp" "$out"
}
export -f fetch; export BASE

# One tree query enumerates every prebuilt ROM; we mirror the test
# suites (CPUTest/RSPTest/RDPTest) plus the HelloWorld smoke ROMs,
# flattening the repo's deep paths to the ROM's own (unique) filename.
TREE=$(curl -fsSL --retry 3 \
  "https://api.github.com/repos/PeterLemon/N64/git/trees/master?recursive=1")
echo "$TREE" \
  | grep -o '"path": "[^"]*\.N64"' \
  | sed 's/"path": "//;s/"$//' \
  | grep -E '^(CPUTest|RSPTest|RDPTest|RDP|HelloWorld|Interrupt|Input/CPU|N64NICCC)/' \
  | while read -r path; do
      echo "$path roms/n64-tests/$path"
    done \
  | xargs -P 8 -L1 bash -c 'fetch "$@"' _

echo "n64 test roms: $(find roms/n64-tests -name '*.N64' | wc -l | tr -d ' ') images under roms/n64-tests/"
