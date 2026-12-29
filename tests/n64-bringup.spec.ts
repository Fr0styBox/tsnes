/**
 * A real program that needs all parts of the emulator at once.
 *
 * N64NICCC is krom's port of the ST-NICCC 2000 demo. It plays back a stream of
 * polygons and sends the RDP thousands of shaded triangles per frame. Among the
 * programs that can be downloaded freely, nothing comes closer to what a game
 * renders. (Commercial games need user-supplied ROMs, so tests with them aren't
 * in the repository.)
 *
 * エミュレーターのすべての部分を同時に使う、実際のプログラムを動かすテスト。
 *
 * N64NICCC は、ST-NICCC 2000 デモを krom が移植したもの。ポリゴンのデータを連続
 * して再生し、シェーディングされた三角形を毎フレーム何千個も RDP に送る。自由に
 * ダウンロードできるプログラムの中では、ゲームの描画に最も近い。（市販のゲーム
 * の ROM は利用者が用意する必要があるので、それを使うテストはこのリポジトリに含
 * めていない。）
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
    // デモは動いている。間隔をあけて取り出したフレームに違いがある。
    expect(new Set(hashes).size, "demo never changed frames").toBeGreaterThan(3);
    // And it actually rasterizes: a mid-run frame has substantial content.
    // 実際にラスタライズもしている。途中のフレームには十分な量の絵がある。
    const fb = a.framebuffer;
    let lit = 0;
    for (let i = 0; i < fb.length; i++) if ((fb[i] & 0xffffff) !== 0) lit++;
    expect(lit, "no polygons rendered").toBeGreaterThan(5000);

    // Same demo, fresh machine: bit-identical stream (determinism).
    // 同じデモを新しい本体で動かしても、結果は 1 ビットも違わない（決定性）。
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
