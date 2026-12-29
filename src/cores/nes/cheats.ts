/**
 * NES cheat-code dialects: the Game Genie letter cipher and raw hex
 * codes. (The engine that applies them is shared across systems — see
 * ../shared/cheats.ts; this file only knows how NES codes are spelled.)
 *
 * The Game Genie cipher: each of the 16 letters (APZLGITYEOXUKSVN)
 * encodes a nibble, and the nibbles' bits are interleaved across
 * positions — not for security, just a side effect of how the device's
 * shift registers were wired. Decoding is pure bit transposition.
 */

import type { Cheat, DecodedCode } from "../shared/cheats";

const LETTERS = "APZLGITYEOXUKSVN";

/** Decode a 6- or 8-letter Game Genie code. Throws on bad input. */
export function decodeGameGenie(codeRaw: string): DecodedCode {
  const code = codeRaw.toUpperCase().trim();
  if (!/^[APZLGITYEOXUKSVN]{6}$|^[APZLGITYEOXUKSVN]{8}$/.test(code)) {
    throw new Error(`not a Game Genie code: "${codeRaw}"`);
  }
  // Letter -> number 0-15.
  const n = [...code].map((ch) => LETTERS.indexOf(ch));

  // The hardware's bit shuffle, straight from the shift-register wiring.
  const address =
    0x8000 |
    ((n[3] & 7) << 12) |
    ((n[5] & 7) << 8) |
    ((n[4] & 8) << 8) |
    ((n[2] & 7) << 4) |
    ((n[1] & 8) << 4) |
    (n[4] & 7) |
    (n[3] & 8);

  // Six letters replace the byte at an address. Eight letters add a compare
  // value: replace it only where the original byte matches, so the code
  // leaves other banks at the same address alone.
  if (n.length === 6) {
    const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[5] & 8);
    return { address, value, compare: null };
  }
  const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[7] & 8);
  const compare =
    ((n[7] & 7) << 4) | ((n[6] & 8) << 4) | (n[6] & 7) | (n[5] & 8);
  return { address, value, compare };
}

/** Parse user input: a Game Genie code or "AAAA:VV" / "AAAA?CC:VV" hex. */
export function parseCheat(input: string, label = ""): Cheat {
  const text = input.trim();
  const rawMatch = /^([0-9a-fA-F]{1,4})(?:\?([0-9a-fA-F]{1,2}))?:([0-9a-fA-F]{1,2})$/.exec(
    text,
  );
  if (rawMatch) {
    const address = parseInt(rawMatch[1], 16);
    return {
      source: text,
      label: label || text,
      enabled: true,
      address,
      value: parseInt(rawMatch[3], 16),
      compare: rawMatch[2] !== undefined ? parseInt(rawMatch[2], 16) : null,
      // Below $8000 is RAM, where a value has to be written again every
      // frame. Above it is ROM, where the read itself is intercepted.
      isRamFreeze: address < 0x8000,
    };
  }
  const decoded = decodeGameGenie(text);
  return {
    source: text.toUpperCase(),
    label: label || text.toUpperCase(),
    enabled: true,
    ...decoded,
    isRamFreeze: false,
  };
}

