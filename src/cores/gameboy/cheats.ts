/**
 * How cheat codes for the Game Boy are written. (What they do:
 * ../shared/cheats.ts.)
 *
 * == Game Genie ==
 *
 * A cartridge between console and game. Whenever the game reads a certain
 * address in ROM, it answers in its place. Codes have nine digits, or six if
 * there is nothing to compare with:
 *
 *   ABC-DEF-GHI    AB   the new value
 *                  FCDE the address, with the first digit's bits flipped
 *                  GI   the old value, turned by two bits and scrambled
 *                  H    not used for anything we know of
 *
 * It replaces the value only where the old one matches. In a game with many
 * banks, that is how it hits the right one.
 *
 * == GameShark ==
 *
 * Writes values into RAM instead, once per picture. Eight digits:
 *
 *   TTVVLLHH    TT   $01, or $90-$97 to say which bank of the Color's RAM
 *               VV   the value
 *               HHLL the address, with its halves swapped, as in memory
 *
 * == Raw ==
 *
 *   D123:09      write $09 to $D123, once per picture
 *   4A7B:00      answer reads of $4A7B in ROM with $00...
 *   4A7B?35:00   ...but only where there would be $35
 */

import type { Cheat, DecodedCode } from "../shared/cheats";

const ROM_END = 0x8000;

export function decodeGameGenie(code: string): DecodedCode | null {
  const digits = code.replace(/-/g, "");
  if (!/^([0-9A-F]{6}|[0-9A-F]{9})$/i.test(digits)) return null;
  const d = [...digits].map((digit) => parseInt(digit, 16));
  const address = ((d[5] ^ 0xf) << 12) | (d[2] << 8) | (d[3] << 4) | d[4];
  // The device only watches ROM.
  if (address >= ROM_END) return null;
  const value = (d[0] << 4) | d[1];
  if (d.length === 6) return { address, value, compare: null };
  const scrambled = (d[6] << 4) | d[8];
  const compare = (((scrambled >> 2) | (scrambled << 6)) & 0xff) ^ 0xba;
  return { address, value, compare };
}

export function decodeGameShark(code: string): DecodedCode | null {
  const m = /^(01|9[0-7])([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})$/i.exec(code);
  if (!m) return null;
  const [type, value, low, high] = m.slice(1).map((s) => parseInt(s, 16));
  const address = (high << 8) | low;
  if (address < 0xa000) return null;
  // The bank goes above the address, as everywhere in this core (see peek()
  // in gameboy.ts).
  const bank = type >= 0x90 ? type & 7 || 1 : 0;
  return { address: (bank << 16) | address, value, compare: null };
}

/** Throws if it is none of these. */
export function parseGameBoyCheat(input: string, label = ""): Cheat {
  const source = input.trim().toUpperCase();
  const raw = /^([0-9A-F]{1,6})(?:\?([0-9A-F]{1,2}))?:([0-9A-F]{1,2})$/.exec(source);
  const code: DecodedCode | null = raw
    ? {
        address: parseInt(raw[1], 16),
        value: parseInt(raw[3], 16),
        compare: raw[2] === undefined ? null : parseInt(raw[2], 16),
      }
    : (decodeGameShark(source) ?? decodeGameGenie(source));
  if (!code) throw new Error(`not a Game Boy cheat code: "${input}"`);
  return { ...code, source, label: label || source, enabled: true, isRamFreeze: code.address >= ROM_END };
}
