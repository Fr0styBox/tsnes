#!/usr/bin/env bash
# SingleStepTests SPC700 vectors — same deal as the 65816 set.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p roms/spc700/v1
BASE="https://raw.githubusercontent.com/SingleStepTests/spc700/main/v1"
fetch() {
  local out="roms/spc700/v1/$1.gz"
  [ -s "$out" ] && return 0
  curl -fsSL --retry 3 "$BASE/$1" | gzip -1 > "$out.tmp" && mv "$out.tmp" "$out"
}
export -f fetch; export BASE
for i in $(seq 0 255); do printf "%02x.json\n" "$i"; done | xargs -P 8 -I {} bash -c 'fetch "$@"' _ {}
echo "spc700 vectors ready: $(ls roms/spc700/v1 | wc -l | tr -d ' ') files"
