/**
 * GameShark (N64) code parsing.
 *
 * Codes are `TTAAAAAA VVVV`: a type byte, a 24-bit offset into the
 * KSEG0 view of RDRAM (the device patched addresses 0x80000000+off),
 * and a 16-bit value. v1 supports the constant-write types, which are
 * RAM freezes in this codebase's model (re-asserted every frame —
 * exactly what the real device's per-frame hook did):
 *
 *   80/A0 — 8-bit write   (A0 is the uncached mirror; same RDRAM byte)
 *   81/A1 — 16-bit write
 *
 * Conditionals (D0-D3) and GS-button codes (88/89) come with N6.
 * The write WIDTH isn't representable in the shared Cheat shape, so
 * the N64 machine re-derives it from the retained source text when it
 * applies freezes (see N64.runFrame).
 */

import type { Cheat } from "../shared/cheats";

export function parseN64Cheat(input: string, label?: string): Cheat {
  const m = /^([0-9a-f]{2})([0-9a-f]{6})\s*[: ]?\s*([0-9a-f]{4})$/i.exec(
    input.trim(),
  );
  if (!m) throw new Error("expected a GameShark code like 8011A5D9 00FF");
  const type = parseInt(m[1], 16);
  const offset = parseInt(m[2], 16);
  const value = parseInt(m[3], 16);
  if (type !== 0x80 && type !== 0x81 && type !== 0xa0 && type !== 0xa1) {
    throw new Error(
      `GameShark type ${m[1]} not supported yet (only 80/81/A0/A1 writes)`,
    );
  }
  const wide = (type & 0x0f) === 1;
  if (!wide && value > 0xff) {
    throw new Error("8-bit code (80/A0) with a value over FF");
  }
  return {
    source: input.trim(),
    label: label || input.trim(),
    // Address is the physical RDRAM offset; KSEG0/KSEG1 distinction is
    // a CPU cache attribute the emulator doesn't need for a poke.
    address: offset,
    value,
    compare: null,
    enabled: true,
    isRamFreeze: true,
  };
}

/** 16-bit codes (81/A1) write two bytes; everything else writes one. */
export function cheatWidth(cheat: Cheat): number {
  return /^(81|a1)/i.test(cheat.source) ? 2 : 1;
}
