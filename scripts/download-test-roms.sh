#!/usr/bin/env bash
# Downloads the NES accuracy test ROMs the automated test suite runs against.
# Everything lands in roms/ which is gitignored — test ROMs are freely
# distributed but we don't vendor them into the repo.
#
# Sources:
#   - https://github.com/christopherpow/nes-test-roms — canonical collection
#     of blargg's (and others') test suites, incl. nestest.nes.
#   - https://www.qmtpro.com/~nes/misc/nestest.log — the canonical "golden
#     log" of nestest executing on a known-good emulator; our CPU trace is
#     diffed against it line by line.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p roms

if [ ! -d roms/nes-test-roms ]; then
  echo "Cloning nes-test-roms (shallow)..."
  git clone --depth 1 https://github.com/christopherpow/nes-test-roms.git roms/nes-test-roms
else
  echo "roms/nes-test-roms already present, skipping clone."
fi

if [ ! -f roms/AccuracyCoin.nes ]; then
  echo "Fetching AccuracyCoin.nes (100thCoin's accuracy suite)..."
  curl -fL --retry 3 -o roms/AccuracyCoin.nes \
    https://github.com/100thCoin/AccuracyCoin/raw/main/AccuracyCoin.nes
else
  echo "roms/AccuracyCoin.nes already present, skipping."
fi

if [ ! -f roms/nestest.log ]; then
  echo "Fetching nestest.log golden log..."
  curl -fL --retry 3 -o roms/nestest.log https://www.qmtpro.com/~nes/misc/nestest.log
else
  echo "roms/nestest.log already present, skipping."
fi

# Sanity-check the layout the tests expect.
missing=0
for p in \
  roms/nes-test-roms/other/nestest.nes \
  roms/nes-test-roms/instr_test-v5 \
  roms/nes-test-roms/ppu_vbl_nmi/ppu_vbl_nmi.nes \
  roms/nestest.log; do
  if [ ! -e "$p" ]; then
    echo "MISSING: $p" >&2
    missing=1
  fi
done

if [ "$missing" -eq 0 ]; then
  echo "All test ROMs in place."
else
  echo "Some expected paths are missing — tests that need them will be skipped." >&2
  exit 1
fi
