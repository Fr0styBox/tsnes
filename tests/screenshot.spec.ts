/**
 * Debug utility, not a test: dump the framebuffer after running a ROM.
 *
 *   SHOT_ROM=nes-test-roms/...rom.nes SHOT_FRAMES=120 npx vitest run tests/screenshot.spec.ts
 *
 * Writes /tmp/tsnes-shot.bmp (24-bit uncompressed — trivial to emit with
 * zero dependencies; convert with `sips -s format png` if needed).
 */

import { it } from "vitest";
import { writeFileSync } from "node:fs";
import { loadMachine } from "./helpers";

const rom = process.env.SHOT_ROM;

it.skipIf(!rom)("screenshot", () => {
  const machine = loadMachine(rom!);
  const frames = Number(process.env.SHOT_FRAMES ?? 120);
  for (let i = 0; i < frames; i++) machine.runFrame();

  const fb = machine.framebuffer;
  const SCREEN_W = machine.screenWidth;
  const SCREEN_H = machine.screenHeight;
  const rowSize = SCREEN_W * 3;
  const dataSize = rowSize * SCREEN_H;
  const buf = Buffer.alloc(54 + dataSize);
  buf.write("BM", 0);
  buf.writeUInt32LE(54 + dataSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(SCREEN_W, 18);
  buf.writeInt32LE(SCREEN_H, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(dataSize, 34);
  for (let y = 0; y < SCREEN_H; y++) {
    for (let x = 0; x < SCREEN_W; x++) {
      const px = fb[(SCREEN_H - 1 - y) * SCREEN_W + x]; // BMP is bottom-up
      const off = 54 + y * rowSize + x * 3;
      buf[off] = (px >> 16) & 0xff; // B
      buf[off + 1] = (px >> 8) & 0xff; // G
      buf[off + 2] = px & 0xff; // R
    }
  }
  writeFileSync("/tmp/tsnes-shot.bmp", buf);
  console.log("wrote /tmp/tsnes-shot.bmp");
});
