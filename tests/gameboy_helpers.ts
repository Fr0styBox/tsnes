/**
 * For testing the Game Boy: home-made cartridges, and running the test ROMs
 * (`npm run download-gameboy-tests`).
 *
 * There is no way of reporting that all authors of test ROMs agree on, so there
 * is one function for each of the three in use. All return "" if the test has
 * passed, otherwise what is wrong.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { headerChecksum } from "../src/cores/gameboy/cart/header";
import { GameBoy } from "../src/cores/gameboy/gameboy";
import type { Model } from "../src/cores/gameboy/model";
import { haveRom, romPath } from "./helpers";

const DIR = "gameboy-tests";

/**
 * A cartridge with this program at $0150. `at` puts other pieces elsewhere,
 * such as interrupt handlers. `type`, `ramSize` and `color` go into the header
 * as they are (cart/header.ts). Without a program: an endless loop.
 */
export function makeRom(options: {
  program?: readonly number[];
  at?: Record<number, readonly number[]>;
  type?: number;
  ramSize?: number;
  color?: number;
  banks?: number;
} = {}): Uint8Array {
  const { program = [0x18, 0xfe], at = {}, type = 0, ramSize = 0, color = 0, banks = 2 } = options;
  const rom = new Uint8Array(banks * 0x4000);
  rom.set([0x00, 0xc3, 0x50, 0x01], 0x100); // NOP, JP $0150
  rom.set([..."TEST"].map((c) => c.charCodeAt(0)), 0x134);
  rom[0x143] = color;
  rom[0x147] = type;
  rom[0x148] = Math.log2(banks / 2);
  rom[0x149] = ramSize;
  rom[0x14d] = headerChecksum(rom);
  rom.set(program, 0x150);
  for (const [address, bytes] of Object.entries(at)) rom.set(bytes, Number(address));
  return rom;
}

/** `rel` is the path in the collection, such as "blargg/halt_bug.gb". */
export function readRom(rel: string): Uint8Array {
  return new Uint8Array(readFileSync(romPath(join(DIR, rel))));
}

export function loadGameBoy(rel: string, model?: Model): GameBoy {
  const gb = new GameBoy(readRom(rel), model);
  gb.setShades("grey"); // as in the reference pictures
  return gb;
}

export function haveSuite(suite: string): boolean {
  return haveRom(join(DIR, suite));
}

/** All ROMs in a folder and those below it, sorted. */
export function romsIn(folder: string): string[] {
  if (!haveSuite(folder)) return [];
  const found: string[] = [];
  const visit = (rel: string): void => {
    for (const name of readdirSync(romPath(join(DIR, rel)))) {
      const path = join(rel, name);
      if (statSync(romPath(join(DIR, path))).isDirectory()) visit(path);
      else if (/\.gbc?$/.test(name)) found.push(path);
    }
  };
  visit(folder);
  return found.sort();
}

export function havePicture(rel: string): boolean {
  return haveRom(join(DIR, rel));
}

// ---------------------------------------------------------------------------
// The ways of reporting
// ---------------------------------------------------------------------------

/**
 * Mooneye's: the ROM executes `LD B,B`, which does nothing. If the first
 * Fibonacci numbers are in the registers, it has passed. SameSuite and AGE do
 * it, too. Older tests end with $ED, an opcode that doesn't exist and hangs the
 * CPU.
 */
export function runToBreakpoint(gb: GameBoy, seconds = 10): string {
  let done = false;
  gb.cpu.onBreakpoint = () => (done = true);
  const end = gb.clock.now + seconds * 4194304;
  while (!done && !gb.cpu.locked && gb.clock.now < end) gb.step();
  if (!done && !gb.cpu.locked) return "doesn't finish";
  const { b, c, d, e, h, l } = gb.cpu;
  const got = [b, c, d, e, h, l];
  if (got.join() === "3,5,8,13,21,34") return "";
  return `registers ${got.map((v) => v.toString(16).padStart(2, "0")).join(" ")}`;
}

/** GBMicrotest's: $FF82 is 1 if it has passed. $FF80 has the result, and $FF81
 *  what it should be. */
export function runForMemory(gb: GameBoy, frames: number): string {
  for (let i = 0; i < frames; i++) gb.runFrame();
  if (gb.peek(0xff82) === 0x01) return "";
  return `$${gb.peek(0xff80).toString(16)} instead of $${gb.peek(0xff81).toString(16)}`;
}

/** A few pictures have a little noise in them. Colours of the Game Boy Color
 *  are at least 8 apart, so anything closer is meant to be the same. */
function sameColor(a: number, b: number): boolean {
  if (a === b) return true;
  for (let shift = 0; shift < 24; shift += 8) {
    if (Math.abs(((a >> shift) & 0xff) - ((b >> shift) & 0xff)) >= 8) return false;
  }
  return true;
}

/**
 * Everybody else's: the screen has to look like a picture.
 *
 * `anyColors` is for a few pictures that come from an emulator with colours of
 * its own. Then it is enough if each colour always stands for the same one.
 */
export function comparePicture(gb: GameBoy, reference: string, anyColors = false): string {
  const wanted = readPng(readFileSync(romPath(join(DIR, reference))));
  if (wanted.length !== gb.framebuffer.length) throw new Error(`${reference} has the wrong size`);
  const partner = new Map<number, number>();
  const partnerOf = new Map<number, number>();
  let different = 0;
  let first = -1;
  for (let i = 0; i < wanted.length; i++) {
    const got = gb.framebuffer[i];
    if (anyColors) {
      if (!partner.has(got) && !partnerOf.has(wanted[i])) {
        partner.set(got, wanted[i]);
        partnerOf.set(wanted[i], got);
      }
      if (partner.get(got) === wanted[i]) continue;
    } else if (sameColor(wanted[i], got)) continue;
    if (different++ === 0) first = i;
  }
  if (!different) return "";
  return `${different} pixels differ, the first at ${first % 160},${Math.floor(first / 160)}`;
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

/**
 * Reads a picture into ABGR pixels, like a framebuffer. Only what the reference
 * pictures need: no interlacing, up to 8 bits per channel.
 *
 * A PNG is a list of chunks. IHDR says how pixels are stored, PLTE has the
 * palette, and the IDATs together are one zlib stream with the lines. Each line
 * begins with a byte that says how it was "filtered": instead of the bytes
 * themselves it has their differences from the ones to the left or above.
 */
export function readPng(file: Uint8Array): Uint32Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let width = 0, height = 0, depth = 0, type = 0;
  let palette = new Uint8Array();
  const parts: Uint8Array[] = [];
  for (let at = 8; at < file.length; ) {
    const length = view.getUint32(at);
    const name = String.fromCharCode(...file.subarray(at + 4, at + 8));
    const data = file.subarray(at + 8, at + 8 + length);
    if (name === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      [depth, type] = data.subarray(8);
      if (depth > 8 || data[12] !== 0) throw new Error("this kind of PNG isn't supported");
    } else if (name === "PLTE") palette = data.slice();
    else if (name === "IDAT") parts.push(data);
    at += length + 12;
  }

  const channels = [1, 0, 3, 1, 2, 0, 4][type];
  const stride = Math.ceil((width * channels * depth) / 8);
  const step = Math.max(1, (channels * depth) >> 3);
  const raw = inflateSync(Buffer.concat(parts));
  const pixels = new Uint32Array(width * height);
  let above = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = new Uint8Array(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= step ? line[i - step] : 0;
      const b = above[i];
      const c = i >= step ? above[i - step] : 0;
      if (filter === 1) line[i] += a;
      else if (filter === 2) line[i] += b;
      else if (filter === 3) line[i] += (a + b) >> 1;
      else if (filter === 4) line[i] += paeth(a, b, c);
    }
    for (let x = 0; x < width; x++) {
      const sample = (channel: number): number => {
        if (depth === 8) return line[x * channels + channel];
        const v = (line[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
        return type === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
      };
      let r: number, g: number, b: number;
      if (type === 3) [r, g, b] = palette.subarray(sample(0) * 3);
      else if (channels < 3) r = g = b = sample(0);
      else [r, g, b] = [sample(0), sample(1), sample(2)];
      pixels[y * width + x] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
    }
    above = line;
  }
  return pixels;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
