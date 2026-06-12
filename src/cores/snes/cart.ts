/**
 * SNES cartridge loading: header detection and memory mapping mode.
 *
 * Unlike iNES, SNES ROMs have no container format — the file IS the ROM
 * (sometimes preceded by a 512-byte junk header old copier devices
 * added; size % 1024 == 512 betrays it). The cartridge header lives
 * INSIDE the ROM at a mapping-dependent offset:
 *
 *   LoROM  $7FB0-$7FFF  (32 KiB banks mapped at $8000-$FFFF)
 *   HiROM  $FFB0-$FFFF  (64 KiB banks mapped at $C0-$FF:0000)
 *
 * Since the offset depends on the mapping and the mapping is what we're
 * trying to learn, every loader does the same dance: score both
 * candidate locations on plausibility (sane checksum pair, legal mode
 * byte, printable title, vectors that point at ROM) and pick the better.
 */

export interface SnesCart {
  rom: Uint8Array;
  mapping: "lorom" | "hirom" | "exhirom";
  title: string;
  /** Cartridge SRAM (battery-backed when sramSize > 0; we persist all). */
  sram: Uint8Array;
  sramSize: number;
  hasBattery: boolean;
  fastRom: boolean;
}

function scoreHeader(rom: Uint8Array, base: number, hirom: boolean): number {
  if (base + 0x50 > rom.length) return -1000;
  let score = 0;

  // Checksum + complement should XOR to $FFFF (weight: strong).
  const checksum = rom[base + 0x2e] | (rom[base + 0x2f] << 8);
  const complement = rom[base + 0x2c] | (rom[base + 0x2d] << 8);
  if ((checksum ^ complement) === 0xffff) score += 8;

  // Mode byte's mapping bits should agree with where we're looking.
  const mode = rom[base + 0x25];
  if ((mode & 0x0f) === (hirom ? 0x01 : 0x00)) score += 4;
  if ((mode & 0x0f) === 0x05 && hirom) score += 4; // ExHiROM
  if ((mode & 0xe0) === 0x20) score += 2; // high bits always 001

  // Reset vector must land in ROM space ($8000+ of bank 0).
  const reset = rom[base + 0x4c] | (rom[base + 0x4d] << 8);
  if (reset >= 0x8000) score += 4;

  // Title is 21 bytes of (mostly) printable JIS X 0201.
  let printable = 0;
  for (let i = 0; i < 21; i++) {
    const c = rom[base + 0x10 + i];
    if (c === 0x20 || (c >= 0x20 && c < 0x7f)) printable++;
  }
  if (printable >= 18) score += 2;

  return score;
}

export function parseSnesRom(fileBytes: Uint8Array): SnesCart {
  // Strip a copier header if present.
  let rom =
    fileBytes.length % 1024 === 512 ? fileBytes.slice(512) : fileBytes;
  if (rom.length < 0x8000) throw new Error("file too small to be an SNES ROM");

  // Pad to a power-of-two-ish size so bank mirroring math stays simple.
  if ((rom.length & (rom.length - 1)) !== 0) {
    let size = 1;
    while (size < rom.length) size <<= 1;
    const padded = new Uint8Array(size);
    padded.set(rom);
    // Mirror the tail region instead of zero-filling (what most carts'
    // address decoding does with partial chips).
    padded.set(rom.subarray(rom.length - (size - rom.length)), rom.length);
    rom = padded;
  }

  const loScore = scoreHeader(rom, 0x7fb0, false);
  const hiScore = rom.length >= 0x10000 ? scoreHeader(rom, 0xffb0, true) : -1000;
  const hirom = hiScore > loScore;
  const base = hirom ? 0xffb0 : 0x7fb0;

  const mode = rom[base + 0x25];
  const mapping: SnesCart["mapping"] =
    (mode & 0x0f) === 0x05 ? "exhirom" : hirom ? "hirom" : "lorom";
  const fastRom = (mode & 0x10) !== 0;

  const chipset = rom[base + 0x26];
  // RAM size byte: 1 KiB << n (0 = none).
  const sramShift = rom[base + 0x28];
  const sramSize = sramShift > 0 && sramShift <= 12 ? 1024 << sramShift : 0;
  // Chipset values with battery: 02 (ROM+RAM+battery), 05/06, etc.
  const hasBattery = sramSize > 0 && [0x02, 0x05, 0x06, 0x09, 0x0a].includes(chipset);

  let title = "";
  for (let i = 0; i < 21; i++) {
    const c = rom[base + 0x10 + i];
    title += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : " ";
  }

  return {
    rom,
    mapping,
    title: title.trim(),
    sram: new Uint8Array(sramSize || 0),
    sramSize,
    hasBattery,
    fastRom,
  };
}
