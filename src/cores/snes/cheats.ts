/**
 * SNES cheat-code dialects.
 *
 *  - Game Genie: "XXXX-YYYY" — same idea as the NES device (intercept
 *    cartridge reads) but a different cipher: each character is hex
 *    through the substitution alphabet DF4709156BC8A23E, the first
 *    byte is the patch value, and the remaining 24 bits are the ROM
 *    address run through a fixed bit transposition (transcribed from
 *    snes9x, the de-facto reference).
 *  - Pro Action Replay: "AAAAAA:VV" / "AAAAAAVV" — a raw 24-bit
 *    address + value; WRAM/SRAM addresses freeze every frame, ROM
 *    addresses patch reads.
 */

import type { Cheat, DecodedCode } from "../shared/cheats";

const GENIE = "DF4709156BC8A23E";

export function decodeSnesGameGenie(codeRaw: string): DecodedCode {
  const code = codeRaw.toUpperCase().trim();
  if (!/^[DF4709156BC8A23E]{4}-[DF4709156BC8A23E]{4}$/.test(code)) {
    throw new Error(`not an SNES Game Genie code: "${codeRaw}"`);
  }
  let hex = "";
  for (const c of code.replace("-", "")) {
    hex += GENIE.indexOf(c).toString(16);
  }
  const data = parseInt(hex, 16);
  const value = data >>> 24;
  const a = data & 0xffffff;
  // The hardware's address-line transposition (via snes9x).
  const address =
    ((a & 0x003c00) << 10) +
    ((a & 0x00003c) << 14) +
    ((a & 0xf00000) >> 8) +
    ((a & 0x000003) << 10) +
    ((a & 0x00c000) >> 6) +
    ((a & 0x0f0000) >> 12) +
    ((a & 0x0003c0) >> 6);
  return { address, value, compare: null };
}

function isRamAddress(address: number): boolean {
  const bank = (address >> 16) & 0xff;
  return bank === 0x7e || bank === 0x7f || (address & 0xffff) < 0x2000;
}

/** Parse any SNES cheat: Game Genie, PAR, or raw addr?compare:value. */
export function parseSnesCheat(input: string, label = ""): Cheat {
  const text = input.trim();

  // Raw / PAR with optional compare: AAAAAA:VV, AAAAAA VV, AAAAAAVV.
  const raw =
    /^([0-9a-fA-F]{6})(?:\?([0-9a-fA-F]{1,2}))?[\s:]?([0-9a-fA-F]{2})$/.exec(text);
  if (raw) {
    const address = parseInt(raw[1], 16);
    return {
      source: text.toUpperCase(),
      label: label || text.toUpperCase(),
      enabled: true,
      address,
      value: parseInt(raw[3], 16),
      compare: raw[2] !== undefined ? parseInt(raw[2], 16) : null,
      isRamFreeze: isRamAddress(address),
    };
  }

  const decoded = decodeSnesGameGenie(text);
  return {
    source: text.toUpperCase(),
    label: label || text.toUpperCase(),
    enabled: true,
    ...decoded,
    isRamFreeze: false,
  };
}
