#!/usr/bin/env bash
# Downloads the test ROMs for the NES that `npm test` uses. They go to roms/,
# which is gitignored: they may be passed on freely, but we don't keep copies in
# this repository.
#
# Sources:
#   - https://github.com/christopherpow/nes-test-roms
#     The usual collection of tests by blargg and others, with nestest.nes.
#   - https://www.qmtpro.com/~nes/misc/nestest.log
#     The "golden log" of nestest, from an emulator known to be right. The trace
#     of our CPU is compared with it line by line.
#
# `npm test` で使う、NES のテスト ROM をダウンロードする。保存先の roms/ は
# gitignore の対象。自由に配布されているものだが、このリポジトリには入れない。
#
# 入手元:
#   - https://github.com/christopherpow/nes-test-roms
#     blargg 氏らのテストを集めたもの。nestest.nes も入っている。
#   - https://www.qmtpro.com/~nes/misc/nestest.log
#     正しいとわかっているエミュレーターで記録した、nestest の基準ログ。この
#     エミュレーターの CPU のトレースを、これと 1 行ずつ比較する。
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

# Check that the files are where the tests look for them.
# テストが探す場所にファイルがあるかを確かめる。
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
  echo "Some files are missing. Tests that need them will be skipped." >&2
  exit 1
fi
