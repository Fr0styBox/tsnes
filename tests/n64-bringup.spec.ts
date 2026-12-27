/**
 * N5 bring-up: real programs that push the whole stack at once.
 *
 * N64NICCC is krom's port of the ST-NICCC 2000 demo: a polygon-stream
 * player that feeds the RDP thousands of shaded triangles per frame —
 * the closest thing to game rendering the freely-downloadable corpus
 * offers. (The commercial boot ladder — SM64, Mario Kart 64, OoT —
 * needs user-supplied ROMs; drop them under roms/n64/ and see
 * docs/N64-PLAN.md.)
 */

import { describe, expect, it } from "vitest";
import { haveN64Rom, loadN64 } from "./n64_helpers";

describe.skipIf(!haveN64Rom("N64NICCC/N64NICCC.N64"))("n64 bring-up: N64NICCC demo", () => {
  it("streams RDP triangle scenes and animates deterministically", () => {
    const a = loadN64("N64NICCC/N64NICCC.N64");
    const hashes: number[] = [];
    for (let f = 0; f < 90; f++) {
      a.runFrame();
      if (f % 10 === 9) {
        const fb = a.framebuffer;
        let h = 0x811c9dc5;
        for (let i = 0; i < fb.length; i += 3) {
          h ^= fb[i];
          h = Math.imul(h, 0x01000193);
        }
        hashes.push(h >>> 0);
      }
    }
    // The demo animates: successive sampled frames differ.
    expect(new Set(hashes).size, "demo never changed frames").toBeGreaterThan(3);
    // And it actually rasterizes: a mid-run frame has substantial content.
    const fb = a.framebuffer;
    let lit = 0;
    for (let i = 0; i < fb.length; i++) if ((fb[i] & 0xffffff) !== 0) lit++;
    expect(lit, "no polygons rendered").toBeGreaterThan(5000);

    // Same demo, fresh machine: bit-identical stream (determinism).
    const b = loadN64("N64NICCC/N64NICCC.N64");
    const hashesB: number[] = [];
    for (let f = 0; f < 90; f++) {
      b.runFrame();
      if (f % 10 === 9) {
        const fb2 = b.framebuffer;
        let h = 0x811c9dc5;
        for (let i = 0; i < fb2.length; i += 3) {
          h ^= fb2[i];
          h = Math.imul(h, 0x01000193);
        }
        hashesB.push(h >>> 0);
      }
    }
    expect(hashesB).toEqual(hashes);
  });
});
