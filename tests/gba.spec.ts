/**
 * The Game Boy Advance as a whole: is it deterministic, and do savestates
 * contain everything?
 *
 * ゲームボーイアドバンス全体のテスト。決定的に動くか、ステートセーブにすべてが
 * 入っているか。
 */

import { describe, expect, it } from "vitest";
import { Gba } from "../src/cores/gba/gba";
import { haveGbaTests, loadGba } from "./gba_suite";

/** Programs in which a lot is under way at the same time.
 *  同時に多くのことが進んでいるプログラム。 */
const PROGRAMS = [
  "alyosha/Interactions/Internal_Cycle_DMA_MUL_IRQ.gba",
  "alyosha/Interactions/Halt_DMA_IRQ.gba",
  "alyosha/DMA/DMA_pause_timing_mid_1.gba",
  "alyosha/irq/halt_pc.gba",
  "alyosha/prefetcher/prefetcher_branch_thumb_3.gba",
  "alyosha/LDM/LDM_ALU.gba",
];

describe.skipIf(!haveGbaTests("alyosha"))("GBA savestates", () => {
  it.each(PROGRAMS)("%s", (path) => {
    const original = loadGba(path);
    // These programs do what they are about within some 300 instructions. Then
    // they wait for the next picture, and write a line of text.
    // これらのプログラムは、本題を 300 命令ほどで終える。そのあとは次の画面を
    // 待って、1 行を書く。
    for (let i = 0; i < 400; i++) {
      compareFromHere(original);
      original.step();
    }
    // One of them first waits for a certain line. So look for halts, too.
    // このうちの 1 つは、最初に特定のラインを待つ。そのため Halt も探す。
    for (let i = 0, saves = 0; i < 40_000 && saves < 100; i++) {
      if (original.irq.halted || original.irq.active) {
        compareFromHere(original);
        saves++;
      }
      original.step();
    }
  });
});

describe("GBA savestates of another console", () => {
  const rom = new Uint8Array(0x100);

  it("another BIOS", () => {
    const [ours, other] = [new Gba(rom), new Gba(rom, { bios: new Uint8Array(0x4000).fill(1) })];
    expect(() => other.loadState(ours.saveState())).toThrow("another BIOS");
    expect(() => new Gba(rom, { bios: new Uint8Array(100) })).toThrow("16 KB");
  });

  it("another kind of save memory", () => {
    const [sram, flash] = [new Gba(rom, { saveType: "sram" }), new Gba(rom, { saveType: "flash64" })];
    expect(() => flash.loadState(sram.saveState())).toThrow("save memory");
  });
});

/** Save, and see whether a second console goes on in the same way.
 *  保存し、もう 1 つの本体が同じように続くかを見る。 */
function compareFromHere(original: Gba): void {
  const state = original.saveState();
  const copy = new Gba(new Uint8Array(original.cart.rom16.buffer));
  copy.loadState(state);
  expect(Buffer.compare(copy.saveState(), state), "loading and saving again").toBe(0);

  const moment = original.time.now;
  for (let i = 0; i < 60; i++) {
    copy.step();
    original.step();
  }
  expect(copy.time.now, `saved at cycle ${moment}`).toBe(original.time.now);
  expect(Buffer.compare(copy.saveState(), original.saveState()), `saved at cycle ${moment}`).toBe(0);
  original.loadState(state);
}
