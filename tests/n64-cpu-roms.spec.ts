/**
 * krom's (PeterLemon/N64) test ROMs for the CPU, run as on a console: an HLE
 * boot, some frames, and then the PASS/FAIL table on the screen is read by its
 * colors. For the SNES, snes-cpu-roms.spec.ts does the same.
 *
 * The suite has three kinds of ROMs:
 *
 * - Self-checking ROMs print PASS (green) or FAIL (red) for each case. There
 *   must be no red.
 * - FPUCompare ROMs draw a 7x7 truth matrix for pairs of operands, as blocks of
 *   green and red words. Red means "compare is false", which is not a failure,
 *   so the number of blocks of each color is checked (see COMPARE_EXPECT for
 *   where these numbers come from).
 * - Viewer ROMs (COP0Register, COP1FullMode) only show the current state and
 *   don't judge it. The test checks that they draw something.
 *
 * Left out on purpose:
 *
 * - TIMINGNTSC ROMs measure the exact cycle counts of instructions. This core
 *   is game-accurate, not cycle-accurate (src/cores/n64/README.md).
 * - DMAAlignment ROMs are about PI DMA, not the CPU.
 *
 * krom（PeterLemon/N64）の CPU 用テスト ROM を、実機と同じように動かす。HLE で
 * 起動し、何フレームか実行した後、画面に出た PASS/FAIL の表を色で読み取る。SNES
 * では snes-cpu-roms.spec.ts が同じことをする。
 *
 * ROM は 3 種類ある。
 *
 * - 自己判定型の ROM は、項目ごとに PASS（緑）か FAIL（赤）を表示する。赤が 1
 *   つもないことを確認する。
 * - FPUCompare の ROM は、オペランドの組に対する 7x7 の真理値表を、緑と赤の単語
 *   のブロックで描く。赤は「比較の結果が偽」という意味で、失敗ではない。
 *   そのため、色ごとのブロック数を調べる（その数の根拠は COMPARE_EXPECT を
 *   参照）。
 * - 表示型の ROM（COP0Register、COP1FullMode）は現在の状態を表示するだけで、
 *   判定はしない。何かが描かれることだけを確認する。
 *
 * 次のものは意図的に除いている。
 *
 * - TIMINGNTSC の ROM は、命令の正確なサイクル数を測る。このコアの目標はゲーム
 *   が正しく動く精度で、サイクル単位の精度ではない
 *   （src/cores/n64/README.ja.md）。
 * - DMAAlignment の ROM が調べるのは CPU ではなく PI DMA。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { N64_ROMS, loadN64, runUntilStable, scanMatrixBlocks, scanResultCells } from "./n64_helpers";

function collectRoms(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(join(N64_ROMS, d), { withFileTypes: true })) {
      const rel = join(d, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".N64")) out.push(rel);
    }
  };
  try {
    walk(dir);
  } catch {
    // The ROMs aren't downloaded. The suite below is skipped.
    // ROM がダウンロードされていない。下のテストはスキップされる。
  }
  return out.sort();
}

const VIEWERS = ["COP0Register", "COP1FullMode"];

const all = collectRoms("CPUTest").filter(
  (r) => !r.includes("TIMINGNTSC") && !r.includes("DMAAlignment"),
);
const verdictRoms = all.filter(
  (r) => !r.includes("FPUCompare") && !VIEWERS.some((v) => r.includes(v)),
);
const compareRoms = all.filter((r) => r.includes("FPUCompare"));
const viewerRoms = all.filter((r) => VIEWERS.some((v) => r.includes(v)));

describe.skipIf(all.length === 0)("n64 krom CPU test ROMs", () => {
  it.each(verdictRoms)("%s renders PASS", (rel) => {
    const m = loadN64(rel);
    // COP0Cause busy-waits ~21 frames for its Count/Compare interrupt.
    // COP0Cause は Count/Compare 割り込みを約 21 フレームの間、ループで待つ。
    runUntilStable(m, rel.includes("COP0Cause") ? 40 : 8, rel.includes("COP0Cause") ? 30 : 2);
    const cells = scanResultCells(m);
    expect(cells.fail, `${rel}: ${cells.fail} FAIL / ${cells.pass} PASS`).toBe(0);
    expect(cells.pass, `${rel}: no PASS results rendered`).toBeGreaterThan(0);
  });

  // Expected numbers of green ("true") and red ("false") blocks in the 7x7
  // matrix of operand pairs that each ROM draws. They aren't copied from what
  // this core draws: every count fits one and the same set of pairs. It has 7
  // operands, one of them NaN, which gives U=13 unordered / L=14 less / E=8
  // equal / G=14 greater. All 16 IEEE conditions follow from that (un=U, eq=E,
  // lt=L, le=L+E, ueq=U+E, ult=U+L, ule/ngt=U+L+E, ngle=U, ngl=U+E, nge=U+L,
  // f=sf=0).
  //
  // The second eight also report NaN as "invalid". The ROMs compare all of
  // FCR31 with "true" and "false", and if it is neither they print it in white:
  // those 13 pairs then have no color.
  //
  // 各 ROM が描く 7x7 のオペランドの組の表に、緑（「真」）と赤（「偽」）の
  // ブロックがいくつあるべきか。このコアが描いたものを写した数ではなく、どの数
  // も同じ 1 通りの組の内訳に合っている。オペランドは 7 個で、そのうち 1 個が
  // NaN。内訳は、比較不能（unordered）U=13、小さい L=14、等しい E=8、大きい
  // G=14 となる。IEEE の 16 の条件は、すべてここから決まる（un=U、eq=E、lt=L、
  // le=L+E、ueq=U+E、ult=U+L、ule/ngt=U+L+E、ngle=U、ngl=U+E、nge=U+L、
  // f=sf=0）。
  //
  // 後半の 8 個は、NaN を「無効演算」（invalid）としても報告する。ROM は FCR31
  // 全体を「真」と「偽」の値と比べ、どちらでもなければ白で表示する。そのため、
  // 13 組には色が付かない。
  const COMPARE_EXPECT: Record<string, { pass: number; fail: number }> = {
    f: { pass: 0, fail: 49 },
    un: { pass: 13, fail: 36 },
    eq: { pass: 8, fail: 41 },
    ueq: { pass: 21, fail: 28 },
    olt: { pass: 14, fail: 35 },
    ult: { pass: 27, fail: 22 },
    ole: { pass: 22, fail: 27 },
    ule: { pass: 35, fail: 14 },
    sf: { pass: 0, fail: 36 },
    ngle: { pass: 0, fail: 36 },
    seq: { pass: 8, fail: 28 },
    ngl: { pass: 8, fail: 28 },
    lt: { pass: 14, fail: 22 },
    nge: { pass: 14, fail: 22 },
    le: { pass: 22, fail: 14 },
    ngt: { pass: 22, fail: 14 },
  };

  it.skipIf(compareRoms.length === 0).each(compareRoms)(
    "%s matches the IEEE truth table",
    (rel) => {
      const m = loadN64(rel);
      runUntilStable(m);
      const cells = scanMatrixBlocks(m);
      const cond = /FPUCompare-c\.(\w+)\.s/.exec(rel)![1];
      const want = COMPARE_EXPECT[cond];
      expect(cells, `${rel} (c.${cond})`).toEqual(want);
    },
  );

  it.each(viewerRoms)("%s renders its state dump (smoke)", (rel) => {
    const m = loadN64(rel);
    runUntilStable(m);
    const fb = m.framebuffer;
    let lit = 0;
    for (let i = 0; i < fb.length; i++) if ((fb[i] & 0xffffff) !== 0) lit++;
    expect(lit, `${rel}: blank screen`).toBeGreaterThan(2000);
  });
});
