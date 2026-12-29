/**
 * The 2C02's color generation.
 *
 * The PPU doesn't know about RGB. A palette entry is a 6-bit code (hue in the
 * low nibble, brightness in bits 4-5) that directly controls an NTSC waveform
 * generator. Getting the colors right therefore means decoding NTSC, and some
 * emulators do that. Most, like this one, use a fixed table of 64 RGB colors
 * instead. Ours is the widely used one from Nestopia.
 *
 * $2001 bits 7-5 are the "color emphasis" pins: each one, when set, attenuates
 * the other two color channels by roughly 25% on the way to the TV. Games use
 * them to flash or dim the whole picture: Final Fantasy switches all three on
 * and off quickly when a battle begins. We compute all 8 emphasis variants
 * once, into a table of 512 entries, so that a pixel costs a single lookup.
 *
 * 2C02 の色の作り方。
 *
 * PPU に RGB という考え方はない。パレットの値は 6 ビットのコード（下位 4 ビット
 * が色相、ビット 4〜5 が明るさ）で、これが NTSC の波形を作る回路を直接動かす。
 * つまり、正しい色を出すには NTSC のデコードが必要になる。実際にそうする
 * エミュレーターもあるが、多くは固定の 64 色の RGB 表で済ませている。ここでも
 * その方法を採り、広く使われている Nestopia 由来の表を使う。
 *
 * $2001 のビット 7〜5 は「色の強調」（color emphasis）のピン。1 にすると、
 * テレビに送る信号のうち、ほかの 2 つの色のチャンネルが約 25% 弱まる。ゲームは
 * これを、画面全体を光らせたり暗くしたりするのに使う。
 * 「ファイナルファンタジー」は、戦闘が始まるときに 3 つを素早くオン、オフする。
 * 強調の組み合わせ 8 通りをあらかじめ計算し、512 エントリの参照表にまとめてある
 * ので、1 ピクセルにつき表を 1 回引くだけで済む。
 */

/** Base 64-color palette, 0xRRGGBB. / 基本の 64 色のパレット、0xRRGGBB。 */
// prettier-ignore
const BASE_RGB: readonly number[] = [
  0x666666, 0x002a88, 0x1412a7, 0x3b00a4, 0x5c007e, 0x6e0040, 0x6c0600, 0x561d00,
  0x333500, 0x0b4800, 0x005200, 0x004f08, 0x00404d, 0x000000, 0x000000, 0x000000,
  0xadadad, 0x155fd9, 0x4240ff, 0x7527fe, 0xa01acc, 0xb71e7b, 0xb53120, 0x994e00,
  0x6b6d00, 0x388700, 0x0c9300, 0x008f32, 0x007c8d, 0x000000, 0x000000, 0x000000,
  0xfffeff, 0x64b0ff, 0x9290ff, 0xc676ff, 0xf36aff, 0xfe6ecc, 0xfe8170, 0xea9e22,
  0xbcbe00, 0x88d800, 0x5ce430, 0x45e082, 0x48cdde, 0x4f4f4f, 0x000000, 0x000000,
  0xfffeff, 0xc0dfff, 0xd3d2ff, 0xe8c8ff, 0xfbc2ff, 0xfec4ea, 0xfeccc5, 0xf7d8a5,
  0xe4e594, 0xcfef96, 0xbdf4ab, 0xb3f3cc, 0xb5ebf2, 0xb8b8b8, 0x000000, 0x000000,
];

/** Measured attenuation an emphasis pin applies to the other channels.
 *  強調ピン 1 つにつき、ほかのチャンネルに掛かる倍率（実測値）。 */
const ATTENUATION = 0.746467;

/**
 * 512-entry lookup: index = (emphasisBits << 6) | colorCode, value =
 * ABGR32 (i.e. little-endian RGBA bytes, ready for a canvas ImageData
 * buffer aliased as Uint32Array).
 *
 * 512 エントリの参照表。番号 = (emphasisBits << 6) | colorCode、値 = ABGR32
 * （リトルエンディアンでは RGBA のバイト順になる。canvas の ImageData の
 * バッファを Uint32Array として扱い、そのまま書き込める）。
 */
export const PALETTE_ABGR: Uint32Array = (() => {
  const lut = new Uint32Array(512);
  for (let em = 0; em < 8; em++) {
    // NTSC $2001: bit5(=em bit0) red, bit6 green, bit7 blue. Each set bit
    // attenuates the other two channels. The effects stack, so setting all
    // three bits dims the whole picture (a known trick in games).
    // NTSC の $2001: ビット 5（= em のビット 0）が赤、ビット 6 が緑、ビット 7
    // が青。1 のビットは、それぞれほかの 2 つのチャンネルを弱める。効果は重なる
    // ので、3 つとも 1 にすると画面全体が暗くなる（ゲームでよく知られた
    // 使い方）。
    let keepR = 1, keepG = 1, keepB = 1;
    if (em & 1) { keepG *= ATTENUATION; keepB *= ATTENUATION; }
    if (em & 2) { keepR *= ATTENUATION; keepB *= ATTENUATION; }
    if (em & 4) { keepR *= ATTENUATION; keepG *= ATTENUATION; }
    for (let c = 0; c < 64; c++) {
      const rgb = BASE_RGB[c];
      const r = Math.min(255, Math.round(((rgb >> 16) & 0xff) * keepR));
      const g = Math.min(255, Math.round(((rgb >> 8) & 0xff) * keepG));
      const b = Math.min(255, Math.round((rgb & 0xff) * keepB));
      lut[(em << 6) | c] = (0xff << 24) | (b << 16) | (g << 8) | r;
    }
  }
  return lut;
})();
