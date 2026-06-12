/**
 * The 2C02's color generation.
 *
 * The PPU doesn't know about RGB: a palette entry is a 6-bit code
 * (hue in the low nibble, brightness in bits 4-5) that directly keys an
 * NTSC waveform generator. Faithful color therefore means *decoding
 * NTSC*, which every emulator approximates with a fixed 64-entry RGB
 * table; we use the widely-adopted Nestopia-derived set.
 *
 * $2001 bits 7-5 are the "color emphasis" pins: each one, when set,
 * attenuates the OTHER two color channels by roughly 25% on its way to
 * the TV (games use them for flashes/dimming — Zelda's "low health" red
 * tint, Final Fantasy's spell flashes). We bake all 8 emphasis variants
 * into one 512-entry lookup so the per-pixel cost is a single index.
 */

/** Base 64-color palette, 0xRRGGBB. */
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

/** Measured attenuation an emphasis pin applies to the other channels. */
const ATTENUATION = 0.746467;

/**
 * 512-entry lookup: index = (emphasisBits << 6) | colorCode, value =
 * ABGR32 (i.e. little-endian RGBA bytes, ready for a canvas ImageData
 * buffer aliased as Uint32Array).
 */
export const PALETTE_ABGR: Uint32Array = (() => {
  const lut = new Uint32Array(512);
  for (let em = 0; em < 8; em++) {
    // NTSC $2001: bit5(=em bit0) red, bit6 green, bit7 blue. Each set
    // bit attenuates the other two channels; the effects stack, so
    // all-bits-set dims the whole picture (a known game trick).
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
