/**
 * Helpers shared by the N64's accuracy tests.
 *
 * krom's test ROMs draw a table of computed and expected values on a 640x480
 * screen, with a result for each check in a column on the right: PASS (green,
 * 8x8 font) or FAIL (red). The tests read it without a display, by sorting the
 * cells of the framebuffer by color: in the right part of the screen (x >= 200)
 * and below the header row, red text only ever comes from FAIL, and green text
 * only from PASS. (The opcode labels on the far left are also red, which is why
 * there is a limit for x.)
 *
 * N64 の精度テストで共有する補助関数。
 *
 * krom のテスト ROM は、計算結果と期待値の表を 640x480 の画面に描き、右側の列に
 * 項目ごとの結果を PASS（緑、8x8 のフォント）か FAIL（赤）で表示する。画面を見
 * ずに確かめるため、フレームバッファのセルを色で分類する。見出しの行より下で、
 * 画面の右側（x >= 200）にある赤い文字は FAIL だけ、緑の文字は PASS だけに
 * なる。（左端にある命令名も赤いので、x に制限を設けている。）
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
 *  Count/Compare interrupt). Returns frames run.
 *  画面が変わらなくなるまでフレームを進める（krom のテストは終わると無限ループ
 *  に入る）。上限は maxFrames。`minFrames` は、タイマーを待つ間は画面が変わら
 *  ないテストのためのもの（COP0Cause は Count/Compare 割り込みを約 21 フレーム
 *  待つ）。戻り値は実行したフレーム数。 */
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
 *  PASS/FAIL verdicts).
 *  真理値表にある、8 セル幅の色付きブロックを数える（FPUCompare は比較の結果
 *  を、PASS/FAIL の判定ではなく、緑と赤の単語のブロックで描く）。 */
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
 * Count green (PASS) and red (FAIL) verdict words. A verdict is a short run
 * (2-6 glyph cells: "PASS" or "FAIL") of colored text that starts in the right
 * half of the screen (x >= 200: krom prints verdicts at x=252/256 on 320-wide
 * layouts, 528/560 on 640-wide). Long colored runs are descriptions and headers
 * (some red description lines reach past the verdict column), and short runs at
 * the far left are opcode labels. Neither is a verdict.
 *
 * 緑（PASS）と赤（FAIL）の判定の単語を数える。判定とみなすのは、画面の右側から
 * 始まる、色の付いた短い文字列（2〜6 セルの"PASS"か"FAIL"）。右側とは x >= 200
 * のことで、krom は判定を、幅 320 の画面では x=252/256 に、幅 640 の画面では
 * 528/560 に表示する。色の付いた長い文字列は説明や見出し（赤い説明文には判定の
 * 列を越えるものもある）、左端の短い文字列は命令名で、どちらも判定ではない。
 */
export function scanResultCells(m: N64): ResultCells {
  const fb = m.framebuffer;
  const w = m.screenWidth;
  const h = m.screenHeight;
  const cols = w >> 3;
  let pass = 0;
  let fail = 0;
  const rowColors = new Int8Array(cols); // 0 none, 1 red, 2 green / 0 なし、1 赤、2 緑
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
      // フォントの 1 文字は、64 ピクセルのうち約 8〜24 個を光らせる。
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
