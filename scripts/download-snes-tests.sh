#!/usr/bin/env bash
# PeterLemon's (krom's) SNES test ROMs, programs written for the real console.
# Each shows a table of PASS and FAIL on the screen, so they test the CPU, the
# bus and the PPU together.
# PeterLemon（krom）氏の SNES 用テスト ROM。実機向けに書かれたプログラムで、どれも
# PASS と FAIL の表を画面に表示する。そのため、CPU、バス、PPU をまとめてテストできる。
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p roms/snes-tests/cpu
BASE="https://raw.githubusercontent.com/PeterLemon/SNES/master"
fetch() {
  local path="$1" out="$2"
  [ -s "$out" ] && return 0
  curl -fsSL --retry 3 "$BASE/$path" -o "$out.tmp" && mv "$out.tmp" "$out"
}
export -f fetch; export BASE
for op in ADC AND ASL BIT BRA CMP DEC EOR INC JMP LDR LSR MOV MSC ORA PHL PSR RET ROL ROR SBC STR TRN; do
  echo "CPUTest/CPU/$op/CPU$op.sfc roms/snes-tests/cpu/CPU$op.sfc"
done | xargs -P 8 -L1 bash -c 'fetch "$@"' _
fetch "HelloWorld/HelloWorld.sfc" "roms/snes-tests/HelloWorld.sfc"
echo "snes test roms: $(ls roms/snes-tests/cpu | wc -l | tr -d ' ') cpu + extras"
