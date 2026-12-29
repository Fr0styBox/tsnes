/**
 * Tests that the NES core is deterministic, and that savestates are complete.
 *
 * Movies, savestates and rewinding depend on two things:
 *
 * 1. The same ROM with the same input per frame runs identically, bit for bit.
 *    (Replaying a TAS movie is this plus a recorded list of inputs.)
 *
 * 2. saveState() contains everything that can change. After loading a snapshot,
 *    running on must give the same result as it did the first time. If a
 *    component forgets a field in its saveState, the hashes here start to
 *    differ.
 *
 * The ROM uses the MMC3 on purpose: that way bank switching, the mapper's IRQ
 * counter, rendering and the APU's state are all covered at once.
 *
 * NES コアが決定的であることと、ステートセーブに漏れがないことを確かめる。
 *
 * ムービー、ステートセーブ、巻き戻しは、次の 2 つに支えられている。
 *
 * 1. 同じ ROM にフレームごとに同じ入力を与えれば、1 ビットの違いもなく同じ動作
 *    をする。（TAS ムービーの再生は、これに入力の記録を加えたもの。）
 *
 * 2. saveState()には、変化するものがすべて入っている。スナップショットを読み込
 *    んで先へ進めると、最初に実行したときと同じ結果にならなければならない。
 *    どこかの部品が saveState でフィールドを 1 つでも忘れると、ここのハッシュが
 *    食い違う。
 *
 * ROM には、わざと MMC3 を使うものを選んだ。バンク切り替え、マッパーの IRQ
 * カウンタ、描画、APU の状態を一度に確かめられる。
 */

import { describe, expect, it } from "vitest";
import { Button } from "../src/cores/nes/controller";
import type { Nes } from "../src/cores/nes/nes";
import { haveRom, loadNes } from "./helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";

/** FNV-1a over the framebuffer: cheap, and it depends on the order of the
 *  pixels.
 *  フレームバッファの FNV-1a ハッシュ。計算が軽く、ピクセルの順番にも左右さ
 *  れる。 */
function hashFrame(nes: Nes): number {
  const fb = nes.framebuffer;
  let h = 0x811c9dc5;
  for (let i = 0; i < fb.length; i++) {
    h ^= fb[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic scripted input: mash around with a varying pattern.
 *  毎回同じになる入力の台本。パターンを変えながらボタンを押す。 */
function scriptedButtons(frame: number): number {
  if (frame % 7 === 0) return Button.A | Button.Right;
  if (frame % 11 === 0) return Button.B | Button.Left | Button.Down;
  if (frame % 3 === 0) return Button.Start;
  return 0;
}

function runFrames(nes: Nes, fromFrame: number, count: number): number[] {
  const hashes: number[] = [];
  for (let i = 0; i < count; i++) {
    nes.setButtons(0, scriptedButtons(fromFrame + i));
    nes.runFrame();
    hashes.push(hashFrame(nes));
  }
  return hashes;
}

describe.skipIf(!haveRom(ROM))("determinism", () => {
  it("two fresh runs produce identical framebuffer streams", () => {
    const a = loadNes(ROM);
    const b = loadNes(ROM);
    expect(runFrames(a, 0, 120)).toEqual(runFrames(b, 0, 120));
  });

  it("savestate roundtrip reproduces the exact future", () => {
    const nes = loadNes(ROM);
    runFrames(nes, 0, 90); // get deep into the ROM's work / ROM の処理がかなり進むまで

    const snapshot = nes.saveState();
    const future1 = runFrames(nes, 90, 90);
    const after1 = nes.saveState();

    nes.loadState(snapshot);
    const future2 = runFrames(nes, 90, 90);
    const after2 = nes.saveState();

    expect(future2).toEqual(future1);
    expect(Buffer.from(after2).equals(Buffer.from(after1))).toBe(true);
  });

  it("save → load → save is byte-identical", () => {
    const nes = loadNes(ROM);
    runFrames(nes, 0, 45);
    const s1 = nes.saveState();
    nes.loadState(s1);
    const s2 = nes.saveState();
    expect(Buffer.from(s2).equals(Buffer.from(s1))).toBe(true);
  });

  it("a state loads into a brand-new console instance", () => {
    const a = loadNes(ROM);
    runFrames(a, 0, 60);
    const snapshot = a.saveState();
    const future1 = runFrames(a, 60, 60);

    const b = loadNes(ROM);
    b.loadState(snapshot);
    const future2 = runFrames(b, 60, 60);
    expect(future2).toEqual(future1);
  });
});
