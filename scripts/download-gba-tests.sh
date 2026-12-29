#!/usr/bin/env bash
# Test ROMs for the Game Boy Advance. All are ready to run, and come with
# their sources, which say what a failed test was about.
#
#   jsmolka   CPU, memory and save memory (MIT)
#   alyosha   the same, plus prefetch, DMA and interrupts in the middle of
#             things, compared with a real console (MIT)
#   hw-test   by the author of NanoBoyAdvance: what the picture chip, DMA and
#             timers do in which cycle, measured on a console (BSD-3-Clause)
#   fuzzarm   random instructions with the results of a real CPU (GPL-3; we
#             only run it)
#   mgba      the test suite of the emulator mGBA: thousands of checks, many
#             of them about time (MIT)
#
# Each comes from a fixed commit, so that everybody tests against the same.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=roms/gba-tests
mkdir -p "$OUT"

# Unpack one repository, without the first folder that archives have.
fetch() {
  local name="$1" url="$2"; shift 2
  [ -d "$OUT/$name" ] && return 0
  mkdir -p "$OUT/$name.tmp"
  curl -fsSL --retry 3 "$url" -o "$OUT/$name.tar.gz"
  tar -xzf "$OUT/$name.tar.gz" -C "$OUT/$name.tmp" --strip-components 1
  rm "$OUT/$name.tar.gz"
  # Only what is of use here: no programs for other computers.
  find "$OUT/$name.tmp" -type f ! \( -name '*.gba' -o -name '*.asm' -o -name '*.inc' -o -name '*.s' \
    -o -name '*.c' -o -name '*.h' -o -name '*.cpp' -o -name '*.hpp' -o -name '*.png' -o -name '*.jpg' \
    -o -iname '*readme*' -o -iname 'license*' \) -delete
  find "$OUT/$name.tmp" -type d -empty -delete
  mv "$OUT/$name.tmp" "$OUT/$name"
}

GITHUB=https://codeload.github.com
fetch jsmolka "$GITHUB/jsmolka/gba-tests/tar.gz/a7113b67e63f83a9b321696ddd7042ccfad6c881"
fetch alyosha "$GITHUB/alyosha-tas/gba-tests/tar.gz/1a56d4fea3f00e18552a2a640353908eb836ea1f"
fetch fuzzarm "$GITHUB/DenSinH/FuzzARM/tar.gz/a675329cd57da48e3e406216ba2d79dd7e09ee20"
fetch hw-test "https://codeberg.org/nba-emu/hw-test/archive/bdaa0b14ac102feb170e391706b583d4f406d448.tar.gz"

# mGBA's suite is only published as "latest". If it has changed since our
# expectations were written down, say so instead of failing mysteriously.
if [ ! -s "$OUT/mgba/suite.gba" ]; then
  mkdir -p "$OUT/mgba"
  curl -fsSL --retry 3 "https://s3.amazonaws.com/mgba/suite-latest.zip" -o "$OUT/mgba/suite.zip"
  echo "b802bb1a08566456f1820d09f8c5362ede30c838297fd05acdf862f1b1e790a5  $OUT/mgba/suite.zip" \
    | shasum -a 256 -c - >/dev/null \
    || echo "note: mGBA's suite is a newer build than the one tests/gba_suite.ts knows"
  unzip -p "$OUT/mgba/suite.zip" suite.gba > "$OUT/mgba/suite.gba"
  rm "$OUT/mgba/suite.zip"
fi

echo "gba test roms ready: $(find "$OUT/" -name '*.gba' | wc -l | tr -d ' ') images under $OUT/"
