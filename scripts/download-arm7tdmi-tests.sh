#!/usr/bin/env bash
# SingleStepTests ARM7TDMI vectors, for the GBA's CPU: one file per kind of
# instruction, with 50,000 cases each. A case is the CPU before and after one
# instruction, and every memory access in between.
#
# About 950 MB raw, so each file is gzipped on arrival, like the 65816's. The
# files are binary; tests/gba-cpu.spec.ts describes the format and reads them
# as they are.
#
# SingleStepTests の ARM7TDMI のテストデータ。GBA の CPU 用で、命令の種類ごとに
# 1 ファイル、それぞれ 50,000 件。1 件には、1 つの命令の前と後の CPU と、その
# 間のすべてのメモリアクセスが入っている。
#
# そのままだと約 950 MB あるので、65816 用のものと同じように、届いたファイルから
# gzip で圧縮する。中身はバイナリで、形式は tests/gba-cpu.spec.ts に書いてある。
# 展開せずにそのまま読む。
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p roms/arm7tdmi/v1

# A fixed commit, so that everybody tests against the same cases.
# 決まったコミットのものを使うので、誰が試しても同じ内容になる。
COMMIT=e3097d88d428752736b949d94c094d5da50f0db6
BASE="https://raw.githubusercontent.com/SingleStepTests/ARM7TDMI/$COMMIT/v1"

fetch() {
  local out="roms/arm7tdmi/v1/$1.gz"
  [ -s "$out" ] && return 0
  curl -fsSL --retry 3 "$BASE/$1" | gzip -1 > "$out.tmp" && mv "$out.tmp" "$out"
}
export -f fetch; export BASE

curl -fsSL --retry 3 "https://api.github.com/repos/SingleStepTests/ARM7TDMI/git/trees/$COMMIT?recursive=1" \
  | grep -o '"path": "v1/[^"]*\.json\.bin"' \
  | sed 's/"path": "v1\///;s/"$//' \
  | xargs -P 6 -I {} bash -c 'fetch "$@"' _ {}

echo "arm7tdmi vectors ready: $(ls roms/arm7tdmi/v1 | grep -c '\.gz$') files"
