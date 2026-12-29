/**
 * iNES / NES 2.0 ROM file parsing.
 *
 * Virtually every NES ROM file uses the iNES container: a 16-byte header, an
 * optional 512-byte "trainer", then PRG ROM (CPU program/data, in 16 KiB units)
 * and CHR ROM (PPU pattern data, in 8 KiB units). The most important thing in
 * the header is the number of the mapper, the cartridge's banking hardware. The
 * NES gives the cartridge only 32 KiB of CPU address space and 8 KiB of pattern
 * space, and nearly every game past 1985 switches banks to reach more memory
 * through those windows.
 *
 * NES 2.0 is a backwards-compatible header extension (detected via bits 2-3 of
 * byte 7 == 2) adding more mapper bits, submapper numbers, RAM size fields, and
 * a CPU/PPU timing (region) field.
 *
 * Reference: https://www.nesdev.org/wiki/INES and /wiki/NES_2.0
 *
 * iNES / NES 2.0 形式の ROM ファイルの解析。
 *
 * NES（ファミコン）の ROM ファイルは、ほぼすべて iNES 形式になっている。16
 * バイトのヘッダ、省略可能な 512 バイトの「トレーナー」（trainer）、PRG ROM
 * （CPU のプログラムとデータ、16 KiB 単位）、CHR ROM（PPU のパターンデータ、8
 * KiB 単位）の順に並ぶ。ヘッダで最も重要なのはマッパーの番号で、カートリッジの
 * バンク切り替え回路の種類を表す。NES がカートリッジに割り当てているのは、CPU
 * のアドレス空間 32 KiB と、パターン用の 8 KiB しかない。1985 年より後のゲーム
 * のほとんどは、この窓を通してより多くのメモリを使うために、バンクを切り替えて
 * いる。
 *
 * NES 2.0 は、互換性を保ってヘッダを拡張した形式（バイト 7 のビット 2〜3 が 2
 * なら、この形式）。マッパー番号のビットが増え、サブマッパー番号、RAM の
 * サイズ、CPU/PPU のタイミング（地域）の欄が加わった。
 *
 * 参考: https://www.nesdev.org/wiki/INES と /wiki/NES_2.0
 */

export type Mirroring = "horizontal" | "vertical" | "fourScreen";

export interface RomImage {
  prg: Uint8Array;
  /** CHR ROM. Empty when the cart uses CHR RAM instead (chrRamSize > 0).
   *  CHR ROM。カートリッジが代わりに CHR RAM を使う場合は空（chrRamSize > 0）。 */
  chr: Uint8Array;
  mapperId: number;
  submapper: number;
  /** Hard-wired nametable arrangement (mappers may override dynamically).
   *  配線で固定されたネームテーブルの配置（マッパーが動作中に変えることも
   *  ある）。 */
  mirroring: Mirroring;
  /** Cart has battery-backed PRG RAM (e.g. Zelda saves).
   *  電池で保持される PRG RAM がある（「ゼルダの伝説」のセーブなど）。 */
  battery: boolean;
  prgRamSize: number;
  chrRamSize: number;
  /** "ntsc" | "pal" | "multi". NES 2.0 only; iNES 1 ROMs report "ntsc".
   *  "ntsc" | "pal" | "multi"。NES 2.0 だけの情報で、iNES 1 の ROM では"ntsc"に
   *  なる。 */
  timing: "ntsc" | "pal" | "multi";
}

export function parseInes(data: Uint8Array): RomImage {
  if (data.length < 16) throw new Error("file too small to be a ROM");
  if (
    data[0] !== 0x4e || // 'N'
    data[1] !== 0x45 || // 'E'
    data[2] !== 0x53 || // 'S'
    data[3] !== 0x1a
  ) {
    throw new Error("not an iNES file: the NES<EOF> signature is missing");
  }

  const flags6 = data[6];
  const flags7 = data[7];
  const isNes2 = (flags7 & 0x0c) === 0x08;

  // PRG/CHR sizes. NES 2.0 adds 4 more bits of each in byte 9 (and an exponent
  // encoding for very large sizes, which none of our mappers need).
  // PRG と CHR のサイズ。NES 2.0 では、バイト 9 にそれぞれ 4 ビットずつ追加さ
  // れる（とても大きなサイズのための指数形式もあるが、ここで対応している
  // マッパーには必要ない）。
  let prgUnits = data[4];
  let chrUnits = data[5];
  if (isNes2) {
    prgUnits |= (data[9] & 0x0f) << 8;
    chrUnits |= (data[9] & 0xf0) << 4;
  }
  const prgSize = prgUnits * 16384;
  const chrSize = chrUnits * 8192;

  let mapperId = (flags6 >> 4) | (flags7 & 0xf0);
  let submapper = 0;
  if (isNes2) {
    mapperId |= (data[8] & 0x0f) << 8;
    submapper = data[8] >> 4;
  }

  // Bit 3 (four-screen) overrides bit 0 (vertical/horizontal). The iNES
  // convention can be confusing: bit0=1 means "vertical mirroring", which
  // yields a horizontal arrangement of nametables.
  // ビット 3（4 画面）は、ビット 0（垂直/水平）より優先される。iNES の決まりは
  // まぎらわしい。ビット 0 が 1 なら「垂直ミラーリング」だが、ネームテーブルの
  // 並びは水平になる。
  const mirroring: Mirroring =
    flags6 & 0x08 ? "fourScreen" : flags6 & 0x01 ? "vertical" : "horizontal";

  const battery = (flags6 & 0x02) !== 0;
  const hasTrainer = (flags6 & 0x04) !== 0;

  // RAM sizes: NES 2.0 encodes them as 64 << shift. iNES 1 doesn't say, so we
  // default to the usual 8 KiB PRG RAM (the blargg test ROMs and most boards
  // assume it) and 8 KiB CHR RAM when there's no CHR ROM.
  // RAM のサイズ。NES 2.0 では 64 << shift の形で書かれている。iNES 1 には情報
  // がないので、一般的な 8 KiB の PRG RAM があるものとし（blargg のテスト ROM
  // やほとんどの基板がこれを前提にしている）、CHR ROM がなければ 8 KiB の CHR
  // RAM も用意する。
  let prgRamSize = 8192;
  let chrRamSize = chrSize === 0 ? 8192 : 0;
  if (isNes2) {
    const prgShift = data[10] & 0x0f;
    const prgNvShift = data[10] >> 4;
    const chrShift = data[11] & 0x0f;
    prgRamSize = Math.max(
      prgShift ? 64 << prgShift : 0,
      prgNvShift ? 64 << prgNvShift : 0,
    );
    chrRamSize = chrShift ? 64 << chrShift : 0;
  }

  const timing: RomImage["timing"] = !isNes2
    ? "ntsc"
    : (data[12] & 0x03) === 1
      ? "pal"
      : (data[12] & 0x03) === 3
        ? "multi"
        : "ntsc";

  let offset = 16 + (hasTrainer ? 512 : 0);
  if (data.length < offset + prgSize + chrSize) {
    throw new Error(
      `ROM truncated: header promises ${prgSize + chrSize} bytes of PRG+CHR`,
    );
  }
  const prg = data.slice(offset, offset + prgSize);
  offset += prgSize;
  const chr = data.slice(offset, offset + chrSize);

  return {
    prg,
    chr,
    mapperId,
    submapper,
    mirroring,
    battery,
    prgRamSize,
    chrRamSize,
    timing,
  };
}
