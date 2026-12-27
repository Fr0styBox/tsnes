/**
 * Shared helpers for N64 accuracy suites.
 *
 * krom's test ROMs render a table of computed-vs-expected values and
 * print PASS (green 8x8 font) or FAIL (red) per check in a result
 * column on the right side of a 640x480 screen. We verify headlessly
 * by classifying framebuffer cells by color: red text right of x=400
 * below the header row only ever comes from FAIL glyphs, green only
 * from PASS. (Opcode labels on the far left are also red — hence the
 * x cutoff.)
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { N64 } from "../src/cores/n64/n64";

export const N64_ROMS = join(__dirname, "..", "roms", "n64-tests");

export function haveN64Rom(rel: string): boolean {
  return existsSync(join(N64_ROMS, rel));
}

export function loadN64(rel: string): N64 {
  return new N64(new Uint8Array(readFileSync(join(N64_ROMS, rel))));
}

/** Run frames until the picture stops changing (krom tests finish and
 *  spin forever), up to a budget. `minFrames` guards tests that idle
 *  visually while waiting on a timer (COP0Cause waits ~21 frames for a
 *  Count/Compare interrupt). Returns frames run. */
export function runUntilStable(m: N64, maxFrames = 8, minFrames = 2): number {
  let last = -1;
  for (let f = 1; f <= maxFrames; f++) {
    m.runFrame();
    const fb = m.framebuffer;
    let hash = 0;
    for (let i = 0; i < fb.length; i += 7) hash = (hash * 31 + fb[i]) >>> 0;
    if (f >= minFrames && hash === last && hash !== 0) return f;
    last = hash;
  }
  return maxFrames;
}

export interface ResultCells {
  pass: number;
  fail: number;
}

/** Count the 8-cell-wide colored blocks of a truth-table matrix
 *  (FPUCompare renders compare results as green/red word blocks, not
 *  PASS/FAIL verdicts). */
export function scanMatrixBlocks(m: N64): ResultCells {
  const fb = m.framebuffer;
  const w = m.screenWidth;
  const h = m.screenHeight;
  let pass = 0;
  let fail = 0;
  for (let cy = 16; cy + 8 <= h; cy += 8) {
    let run = 0;
    let runColor = 0;
    const flush = (): void => {
      if (run >= 7 && run <= 8) {
        if (runColor === 1) fail++;
        else if (runColor === 2) pass++;
      }
      run = 0;
    };
    for (let cx = 0; cx + 8 <= w; cx += 8) {
      let red = 0;
      let green = 0;
      for (let y = 0; y < 8; y++) {
        let idx = (cy + y) * w + cx;
        for (let x = 0; x < 8; x++, idx++) {
          const p = fb[idx];
          const r = p & 0xff;
          const g = (p >>> 8) & 0xff;
          const b = (p >>> 16) & 0xff;
          if (r > 127 && g < 96 && b < 96) red++;
          else if (g > 127 && r < 96 && b < 96) green++;
        }
      }
      const color = red >= 6 ? 1 : green >= 6 ? 2 : 0;
      if (color === runColor) run++;
      else {
        flush();
        runColor = color;
        run = 1;
      }
    }
    flush();
  }
  return { pass, fail };
}

/**
 * Count green (PASS) and red (FAIL) verdict words. A verdict is a
 * SHORT run (2-6 glyph cells — "PASS"/"FAIL") of colored text starting
 * in the right half of the screen (x >= 200: krom prints verdicts at
 * x=252/256 on 320-wide layouts, 528/560 on 640-wide). Long colored
 * runs are descriptions/headers (some red description lines reach past
 * the verdict column), and short runs at the far left are opcode
 * labels — neither is a verdict.
 */
export function scanResultCells(m: N64): ResultCells {
  const fb = m.framebuffer;
  const w = m.screenWidth;
  const h = m.screenHeight;
  const cols = w >> 3;
  let pass = 0;
  let fail = 0;
  const rowColors = new Int8Array(cols); // 0 none, 1 red, 2 green
  for (let cy = 16; cy + 8 <= h; cy += 8) {
    for (let cx = 0; cx + 8 <= w; cx += 8) {
      let red = 0;
      let green = 0;
      for (let y = 0; y < 8; y++) {
        let idx = (cy + y) * w + cx;
        for (let x = 0; x < 8; x++, idx++) {
          const p = fb[idx];
          const r = p & 0xff;
          const g = (p >>> 8) & 0xff;
          const b = (p >>> 16) & 0xff;
          if (r > 127 && g < 96 && b < 96) red++;
          else if (g > 127 && r < 96 && b < 96) green++;
        }
      }
      // A font glyph lights ~8-24 of 64 pixels.
      rowColors[cx >> 3] = red >= 6 ? 1 : green >= 6 ? 2 : 0;
    }
    for (let c = 0; c < cols; ) {
      const color = rowColors[c];
      if (color === 0) {
        c++;
        continue;
      }
      let end = c;
      while (end < cols && rowColors[end] === color) end++;
      const len = end - c;
      if (c * 8 >= 200 && len >= 2 && len <= 6) {
        if (color === 1) fail++;
        else pass++;
      }
      c = end;
    }
  }
  return { pass, fail };
}
