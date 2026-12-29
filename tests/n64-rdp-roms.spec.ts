/**
 * The RDP, tested with krom's ROMs.
 *
 * - RDPTestCPU: the CPU fills a DPC command buffer (scissor, fill rectangles),
 *   and the ROM checks what it reads back from the DPC registers (rows of
 *   PASS/FAIL). We also check that the rectangles were drawn.
 * - RSPXBUSRDP: the RSP feeds the RDP through the XBUS (a command buffer in
 *   DMEM), which needs SP, DPC and RDP together.
 * - HelloWorldRDP: draws the characters of a font as texture rectangles, from
 *   loading TMEM to sampling in copy mode. We check the color of the background
 *   and of each line of text.
 *
 * krom の ROM を使った RDP のテスト。
 *
 * - RDPTestCPU: CPU が DPC のコマンドバッファ（シザー、長方形の塗りつぶし）を
 *   用意し、DPC レジスタから読み戻した値を ROM 自身が判定する（PASS/FAIL の
 *   行）。ここではさらに、長方形が描かれたことも確認する。
 * - RSPXBUSRDP: RSP が XBUS 経由（DMEM のコマンドバッファ）で RDP にコマンドを
 *   渡す。SP、DPC、RDP がそろって動く必要がある。
 * - HelloWorldRDP: フォントの文字をテクスチャ付き長方形として描く。TMEM への
 *   読み込みからコピーモードでのサンプリングまでを通して使う。背景の色と、文字
 *   の各行の色を確認する。
 */

import { describe, expect, it } from "vitest";
import { haveN64Rom, loadN64, runUntilStable, scanResultCells } from "./n64_helpers";

describe.skipIf(!haveN64Rom("RDPTest/CPU/RDPTestCPU.N64"))("n64 krom RDP tests", () => {
  it("RDPTestCPU: DPC registers read back and rectangles rasterize", () => {
    const m = loadN64("RDPTest/CPU/RDPTestCPU.N64");
    runUntilStable(m);
    const cells = scanResultCells(m);
    expect(cells.fail, `${cells.fail} FAIL / ${cells.pass} PASS`).toBe(0);
    expect(cells.pass).toBeGreaterThan(0);
    // The command list fills the screen then draws a bright rectangle
    // at (192..312, 160..224): its center must differ from the border.
    // コマンドリストは画面を塗りつぶしてから、(192..312, 160..224)に明るい
    // 長方形を描く。その中央は周辺と違う色でなければならない。
    const fb = m.framebuffer;
    const w = m.screenWidth;
    expect(fb[190 * w + 250]).not.toBe(fb[100 * w + 20]);
  });

  it.skipIf(!haveN64Rom("RSPTest/XBUS/RSPXBUSRDP.N64"))(
    "RSPXBUSRDP: RSP drives the RDP over the XBUS",
    () => {
      const m = loadN64("RSPTest/XBUS/RSPXBUSRDP.N64");
      runUntilStable(m);
      const fb = m.framebuffer;
      let lit = 0;
      for (let i = 0; i < fb.length; i++) if ((fb[i] & 0xffffff) !== 0) lit++;
      expect(lit, "XBUS command list rendered nothing").toBeGreaterThan(1000);
    },
  );

  // The RDP HelloWorlds draw "Hello World!" five times over a yellow fill, each
  // time with a different TLUT (black/red/green/blue/alpha rows). So one scene
  // has TLUT loads into TMEM, CI4 sampling, and a texture rectangle for each
  // character. We check the color of the background and the color of the text
  // in each row, at its known position.
  // RDP 版の HelloWorld は、黄色で塗りつぶした上に"Hello World!"を 5 回、毎回
  // 違う TLUT で描く（黒、赤、緑、青、アルファの行）。1 つの場面に、TMEM への
  // TLUT の読み込み、CI4 のサンプリング、文字ごとのテクスチャ付き長方形がすべて
  // 含まれる。背景の色と、決まった位置にある各行の文字の色を確認する。
  const rdpHellos = [
    "HelloWorld/16BPP/HelloWorldRDP320x240/HelloWorldRDP16BPP320X240.N64",
    "HelloWorld/32BPP/HelloWorldRDP320x240/HelloWorldRDP32BPP320X240.N64",
  ];

  it.each(rdpHellos.filter(haveN64Rom))("%s renders the TLUT text scene", (rel) => {
    const m = loadN64(rel);
    runUntilStable(m);
    const fb = m.framebuffer;
    const w = m.screenWidth;
    const px = (x: number, y: number) => {
      const p = fb[y * w + x];
      return { r: p & 0xff, g: (p >>> 8) & 0xff, b: (p >>> 16) & 0xff };
    };
    // Yellow background from the initial fill.
    // 最初の塗りつぶしによる黄色の背景。
    const bg = px(5, 5);
    expect(bg.r, "background red channel").toBeGreaterThan(200);
    expect(bg.g, "background green channel").toBeGreaterThan(180);
    expect(bg.b, "background blue channel").toBeLessThan(60);
    // Count text pixels per row band by color class.
    // 行ごとの帯の中で、文字のピクセルを色の種類別に数える。
    const count = (y0: number, cls: (r: number, g: number, b: number) => boolean): number => {
      let n = 0;
      for (let y = y0; y < y0 + 8; y++) {
        for (let x = 0; x < w; x++) {
          const { r, g, b } = px(x, y);
          if (cls(r, g, b)) n++;
        }
      }
      return n;
    };
    expect(count(32, (r, g, b) => r < 50 && g < 50 && b < 50), "black row").toBeGreaterThan(80);
    expect(count(72, (r, g, b) => r > 200 && g < 80 && b < 80), "red row").toBeGreaterThan(80);
    expect(count(112, (r, g, b) => g > 200 && r < 80 && b < 80), "green row").toBeGreaterThan(80);
    expect(count(152, (r, g, b) => b > 200 && r < 80 && g < 80), "blue row").toBeGreaterThan(80);
  });
});
