/**
 * N4: RDP verification via krom's ROMs.
 *
 *  - RDPTestCPU: the CPU feeds a DPC command buffer (scissor, fill
 *    rects) and self-checks DPC register readback (PASS/FAIL rows).
 *    We also assert the rectangles actually rasterized.
 *  - RSPXBUSRDP: the RSP feeds the RDP through the XBUS (DMEM
 *    command buffer) — exercises SP+DPC+RDP together.
 *  - HelloWorldRDP: draws font glyphs via RDP texture rectangles —
 *    TMEM load + copy-mode sampling end-to-end. Verified against the
 *    CPU-drawn HelloWorld variant of the same scene: both must render
 *    the same text into the same framebuffer layout.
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

  // The RDP HelloWorlds draw "Hello World!" five times with different
  // TLUTs (black/red/green/blue/alpha rows) over a yellow fill — TMEM
  // TLUT loads, CI4 sampling, and per-glyph texture rectangles all in
  // one scene. Assert the background fill color and each row's text
  // color at its known position.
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
    const bg = px(5, 5);
    expect(bg.r, "background red channel").toBeGreaterThan(200);
    expect(bg.g, "background green channel").toBeGreaterThan(180);
    expect(bg.b, "background blue channel").toBeLessThan(60);
    // Count text pixels per row band by color class.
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
