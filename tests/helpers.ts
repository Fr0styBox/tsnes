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
import { createMachine } from "../src/cores/factory";
import type { Machine } from "../src/cores/machine";
import { parseInes } from "../src/cores/nes/cart/ines";
import { Nes } from "../src/cores/nes/nes";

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

/** Load any supported ROM through the system-sniffing factory. */
export function loadMachine(rel: string): Machine {
  return createMachine(new Uint8Array(readFileSync(romPath(rel))), rel);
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
  // A pressed reset leaves the stale $81 in $6000 while the ROM reboots
  // (~100 ms) — don't mistake it for a fresh request and double-press.
  let handled81 = false;

  while (nes.clock.cpuCycles < maxCycles) {
    nes.runCycles(10_000);

    const sigOk =
      nes.bus.peek(0x6001) === 0xde &&
      nes.bus.peek(0x6002) === 0xb0 &&
      nes.bus.peek(0x6003) === 0x61;
    if (!sigOk) continue;

    const status = nes.bus.peek(0x6000);
    if (status !== 0x81) handled81 = false;
    if (status === 0x80) continue; // still running
    if (status === 0x81) {
      // ROM asks for the RESET button; oblige ~120 ms later (the docs
      // ask for "at least 100 ms"), once per request.
      if (!handled81 && resetAt < 0) {
        resetAt = nes.clock.cpuCycles + Math.round(0.12 * CPU_HZ);
      }
      if (resetAt > 0 && nes.clock.cpuCycles >= resetAt) {
        nes.reset();
        resetAt = -1;
        handled81 = true;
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

/**
 * Read the text a ROM has drawn into the first nametable. blargg's
 * pre-2007 test ROMs report on screen instead of via $6000, but their
 * font is arranged so tile index == ASCII code, so the nametable IS the
 * text. (This is also far more robust headless than hashing pixels.)
 */
export function nametableText(nes: Nes): string {
  let out = "";
  for (let row = 0; row < 30; row++) {
    let line = "";
    for (let col = 0; col < 32; col++) {
      const tile = nes.mapper.ppuRead(0x2000 + row * 32 + col);
      line += tile >= 0x20 && tile < 0x7f ? String.fromCharCode(tile) : " ";
    }
    out += line.trimEnd() + "\n";
  }
  return out.replace(/\n{2,}/g, "\n").trim();
}

/**
 * Run a screen-reporting test ROM until a verdict appears in the
 * nametable (checked once per frame), or the time budget runs out.
 *
 * Two reporting dialects exist: the 2005.10 sprite suites print
 * PASSED/FAILED, while the 2005.09 PPU suite prints a result code as
 * "$NN" — $01 means pass, anything else is that test's failure number.
 */
export function runScreenTest(
  nes: Nes,
  maxSeconds = 30,
): { passed: boolean; text: string } {
  const maxFrames = Math.ceil(maxSeconds * 60.1);
  for (let f = 0; f < maxFrames; f++) {
    nes.runFrame();
    const text = nametableText(nes);
    if (/PASSED|Passed/.test(text)) return { passed: true, text };
    if (/FAILED|Failed|ERROR/.test(text)) return { passed: false, text };
    const code = /^\$([0-9A-F]{2})/m.exec(text);
    if (code) return { passed: code[1] === "01", text };
  }
  return { passed: false, text: "(timeout)\n" + nametableText(nes) };
}

/**
 * Scrape BG1's tilemap as text (PeterLemon's test ROMs load an ASCII
 * font where tile number == character code — the SNES sibling of the
 * NES nametableText trick).
 */
export function snesScreenText(machine: Machine): string {
  const snes = machine as unknown as {
    ppu: { vram: Uint16Array; bgSc?: Uint8Array };
  };
  const bgSc = (snes.ppu as unknown as { bgSc: Uint8Array }).bgSc;
  const base = ((bgSc[0] & 0xfc) << 8) & 0x7fff;
  let out = "";
  for (let row = 0; row < 28; row++) {
    let line = "";
    for (let x = 0; x < 32; x++) {
      const t = snes.ppu.vram[(base + row * 32 + x) & 0x7fff] & 0x3ff;
      line += t >= 0x20 && t < 0x7f ? String.fromCharCode(t) : " ";
    }
    out += line.trimEnd() + "\n";
  }
  return out.replace(/\n{2,}/g, "\n").trim();
}
