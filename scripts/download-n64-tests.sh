#!/usr/bin/env bash
# PeterLemon's N64 test ROMs (krom): real programs assembled for the
# console — per-instruction CPU/CP0/CP1 tests, the RSP CP2 vector-unit
# battery, and RDP feature tests. Each renders a golden-value table
# into the framebuffer (computed vs expected), which we verify
# headlessly by scraping VI output. The prebuilt .N64 images are
# committed to the repo (big-endian .z64 layout despite the name).
#
# nemu64-test (thelemmy), formerly n64-systemtest: thousands of checks
# whose expected results were measured on consoles.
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

# nemu64-test has no releases, but GitHub builds the ROM for every
# change. GitHub only gives those files to users who are logged in;
# nightly.link passes them on to everybody. So ask GitHub itself which
# build is the newest and what its checksum is, and compare.
ROM=roms/n64-tests/n64-systemtest.z64
if [ ! -s "$ROM" ]; then
  read -r ID SHA < <(curl -fsSL --retry 3 \
    "https://api.github.com/repos/thelemmy/nemu64-test/actions/artifacts?name=n64-systemtest-base-z64&per_page=100" \
    | node -e '
      const { artifacts } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const [newest] = artifacts
        .filter((a) => !a.expired && a.workflow_run.head_branch === "main")
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      if (newest) console.log(newest.id, newest.digest.replace("sha256:", ""));
    ') || true
  if [ -z "${SHA:-}" ]; then
    echo "nemu64-test: no build of it to download at the moment; its specs will be skipped"
  else
    curl -fsSL --retry 3 "https://nightly.link/thelemmy/nemu64-test/actions/artifacts/$ID.zip" -o "$ROM.zip"
    echo "$SHA  $ROM.zip" | shasum -a 256 -c - >/dev/null
    unzip -p "$ROM.zip" n64-systemtest.z64 > "$ROM.tmp"
    mv "$ROM.tmp" "$ROM"
    rm "$ROM.zip"
    echo "nemu64-test: build $ID"
  fi
fi
