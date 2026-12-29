/**
 * Fast mode leaves out whole pictures and never shows one it left out. A
 * tiny "game" made of RDP commands: it fills one of two images with a color
 * while the VI shows the other, then swaps them.
 *
 * 高速モードは画面を 1 枚丸ごと省略し、省略した画面は決して表示しない。ここで
 * 使うのは、RDP コマンドだけでできた小さな「ゲーム」。VI が 2 つの画像の片方を
 * 表示している間に、もう片方を 1 色で塗りつぶし、それから入れ替える。
 */

import { describe, expect, it } from "vitest";
import type { N64 } from "../src/cores/n64/n64";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "HelloWorld/16BPP/HelloWorldCPU320x240/HelloWorldCPU16BPP320X240.N64";
const IMAGES = [0x200000, 0x240000];
const LIST = 0x1f0000;

const DPC_START = 0x04100000;
const VI_STATUS = 0x04400000;
const VI_ORIGIN = 0x04400004;
const VI_WIDTH = 0x04400008;

/** Run a list of commands on the RDP, as a game's CPU could.
 *  ゲームの CPU と同じように、コマンドのリストを RDP で実行する。 */
function send(m: N64, ...words: number[]): void {
  words.forEach((w, i) => m.bus.write32(LIST + 4 * i, w));
  m.bus.write32(DPC_START, LIST);
  m.bus.write32(DPC_START + 4, LIST + 4 * words.length);
}

const START = (image: number): number[] => [
  0x2f300000, 0, //          fill mode / フィルモード
  0x3f10013f, image, //      color image: 16-bit, 320 wide / カラーイメージ: 16 ビット、幅 320
  0x2d000000, 0x005003c0, // scissor: 320x240 / シザー: 320x240
];
const FILL = (color: number, y0: number, y1: number): number[] => [
  0x37000000, color * 0x10001,
  (0x36000000 | (319 << 14) | ((y1 - 1) << 2)) >>> 0, y0 << 2,
];
const FULL_SYNC = [0x29000000, 0];

describe.skipIf(!haveN64Rom(ROM))("n64 fast mode", () => {
  let color = 0; // a new one for every picture, to recognize it by
                 // 画面ごとに新しい色にして、見分けられるようにする

  /** Draw `count` pictures. Returns for each: was it drawn, and is what's
   *  shown after the swap known to be missing?
   *  `count` 枚の画面を描く。それぞれについて、描かれたかどうかと、入れ替え後に
   *  表示されるものが未描画だと分かっているかどうかを返す。 */
  function play(m: N64, count: number, lists: 1 | 2): { drawn: string; missing: boolean }[] {
    const out = [];
    m.bus.write32(VI_STATUS, 2); // 16-bit pixels / 16 ビットのピクセル
    m.bus.write32(VI_WIDTH, 320);
    for (let i = 1; i <= count; i++) {
      const image = IMAGES[i & 1];
      color++;
      const top = FILL(color, 0, 120);
      const bottom = FILL(color, 120, 240);
      if (lists === 1) send(m, ...START(image), ...top, ...bottom, ...FULL_SYNC);
      else {
        send(m, ...START(image), ...top, ...FULL_SYNC);
        send(m, ...START(image), ...bottom, ...FULL_SYNC);
      }
      m.bus.write32(VI_ORIGIN, image + 640); // libultra shows it from line 1
                                             // libultra はライン 1 から表示する
      const has = (y: number): string => (m.bus.read16(image + 640 * y + 100) === color ? "y" : "n");
      out.push({ drawn: has(10) + has(200), missing: m.bus.rdp.shownIsUndrawn() });
    }
    return out;
  }

  it.each([1, 2] as const)("draws a picture completely or not at all (%i lists each)", (lists) => {
    const m = loadN64(ROM);
    expect(play(m, 4, lists).every((p) => p.drawn === "yy" && !p.missing)).toBe(true);

    m.skipPictures(1);
    const half = play(m, 12, lists);
    for (const p of half) expect(p).toEqual(p.missing ? { drawn: "nn", missing: true } : { drawn: "yy", missing: false });
    expect(half.map((p) => +p.missing).join("")).toMatch(/^0?(10)+1?$/); // every other one / 1 枚おき

    m.skipPictures(2);
    expect(play(m, 12, lists).map((p) => +p.missing).join("")).toContain("110110110");

    m.skipPictures(0);
    const after = play(m, 6, lists);
    expect(after.slice(1).every((p) => p.drawn === "yy" && !p.missing)).toBe(true);
  });

  it("doesn't get stuck on a game that draws into the image being shown", () => {
    const m = loadN64(ROM);
    m.bus.write32(VI_ORIGIN, IMAGES[0] + 640);
    m.skipPictures(1);
    let drawn = 0;
    for (let i = 1; i <= 64; i++) {
      send(m, ...START(IMAGES[0]), ...FILL(i, 0, 240), ...FULL_SYNC);
      if (m.bus.read16(IMAGES[0] + 100) === i) drawn++;
    }
    expect(drawn).toBeGreaterThan(20);
  });

  it("keeps showing the last picture that was drawn", () => {
    const m = loadN64(ROM);
    for (let f = 0; f < 3; f++) m.runFrame();
    const before = m.framebuffer.slice();
    m.skipPictures(1);
    m.bus.rdp.shownIsUndrawn = () => true;
    m.bus.write32(VI_ORIGIN, 0x300000); // black / 黒
    m.runFrame();
    expect(m.pictureSkipped).toBe(true);
    expect(before.every((v, i) => v === m.framebuffer[i])).toBe(true);
  });
});
