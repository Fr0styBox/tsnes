/**
 * Headless test harness utilities.
 *
 * The emulator core is DOM-free, so accuracy tests run in plain node:
 * load a ROM from roms/ (fetched by `npm run download-roms`), spin the
 * machine, and inspect memory — no browser anywhere.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseInes } from "../src/core/cart/ines";
import { Nes } from "../src/core/nes";

export const ROMS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "roms",
);

export function romPath(rel: string): string {
  return join(ROMS_DIR, rel);
}

export function haveRom(rel: string): boolean {
  return existsSync(romPath(rel));
}

export function loadNes(rel: string): Nes {
  const rom = parseInes(new Uint8Array(readFileSync(romPath(rel))));
  return new Nes(rom);
}

/** NTSC CPU frequency: 21.477272 MHz master clock / 12. */
export const CPU_HZ = 1789773;

export interface BlarggResult {
  /** Final status byte from $6000 (0 = pass), or -1 on timeout. */
  status: number;
  /** The zero-terminated report text the ROM wrote at $6004. */
  text: string;
}

/**
 * Run a blargg-style test ROM to completion.
 *
 * Protocol (same across his suites): the ROM writes $DE $B0 $61 to
 * $6001-$6003 to say "result valid", keeps $80 in $6000 while running,
 * writes $81 to request a press of the reset button (we oblige ~120 ms
 * later, as the docs ask), and finally stores the result code — 0 for
 * pass, small numbers for specific failures — alongside human-readable
 * text at $6004.
 */
export function runBlargg(nes: Nes, maxSeconds = 120): BlarggResult {
  const maxCycles = maxSeconds * CPU_HZ;
  let resetAt = -1;

  while (nes.clock.cpuCycles < maxCycles) {
    nes.runCycles(10_000);

    const sigOk =
      nes.bus.peek(0x6001) === 0xde &&
      nes.bus.peek(0x6002) === 0xb0 &&
      nes.bus.peek(0x6003) === 0x61;
    if (!sigOk) continue;

    const status = nes.bus.peek(0x6000);
    if (status === 0x80) continue; // still running
    if (status === 0x81) {
      if (resetAt < 0) resetAt = nes.clock.cpuCycles + Math.round(0.12 * CPU_HZ);
      if (nes.clock.cpuCycles >= resetAt) {
        nes.reset();
        resetAt = -1;
      }
      continue;
    }
    return { status, text: blarggText(nes) };
  }
  return { status: -1, text: blarggText(nes) };
}

export function blarggText(nes: Nes): string {
  let s = "";
  for (let a = 0x6004; a < 0x6004 + 0x1000; a++) {
    const c = nes.bus.peek(a);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}
