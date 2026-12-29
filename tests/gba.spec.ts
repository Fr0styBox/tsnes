/**
 * The Game Boy Advance as a whole: is it deterministic, do savestates contain
 * everything, and does it do what the page and movies expect of a machine?
 *
 * ゲームボーイアドバンス全体のテスト。決定的に動くか、ステートセーブにすべてが
 * 入っているか、ページやムービーがゲーム機に求めることをするか。
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMachine, gameName, parseHardware, romSystem } from "../src/cores/factory";
import { CLOCK, Gba } from "../src/cores/gba/gba";
import { isOriginalBios } from "../src/cores/gba/hardware";
import { GbaButton } from "../src/cores/gba/keypad";
import { CYCLES_PER_FRAME } from "../src/cores/gba/ppu/ppu";
import type { Machine } from "../src/cores/machine";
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

describe("the GBA as a machine", () => {
  /** An endless loop, with a header as real cartridges have it.
   *  無限ループだけの ROM。ヘッダーは本物のカートリッジと同じ形。 */
  function cartridge(...names: string[]): Uint8Array {
    const rom = new Uint8Array(0x400);
    new Uint32Array(rom.buffer)[0] = 0xea00002e; // b 0x080000c0
    new Uint32Array(rom.buffer)[0xc0 / 4] = 0xeafffffe; // b .
    rom.set(new TextEncoder().encode("TESTGAME"), 0xa0);
    rom[0xb2] = 0x96;
    let sum = 0x19;
    for (let i = 0xa0; i < 0xbd; i++) sum += rom[i];
    rom[0xbd] = -sum;
    names.forEach((name, i) => rom.set(new TextEncoder().encode(name), 0x200 + 32 * i));
    return rom;
  }

  it("is recognized by its header, whatever the file is called, or by its name", () => {
    expect(romSystem(cartridge(), "game.bin")).toBe("gba");
    expect(romSystem(cartridge().subarray(0, 200), "x")).toBe("gba");
    expect(romSystem(new Uint8Array(0x400), "homebrew.GBA")).toBe("gba");
    const broken = cartridge();
    broken[0xa3]++;
    expect(romSystem(broken, "game.bin")).toBeNull();
    expect(gameName("My game v1.2.gba")).toBe("My game v1.2");
  });

  it("says what it is made of, and can be built from that again", () => {
    const text = createMachine(cartridge("FLASH1M_V103"), "a.gba").hardwareText!;
    expect(text).toBe("saves=flash128 bios=own");
    expect(parseHardware(text)).toEqual({ saveType: "flash128", bios: "own" });
    expect(parseHardware("saves=tape bios=own")).toBeNull();
    const other = createMachine(cartridge("FLASH1M_V103"), "a.gba", { saveType: "sram" });
    expect([other.hardwareText, other.soldWith?.saveType]).toEqual(["saves=sram bios=own", "flash128"]);
  });

  it("uses the original BIOS if there is one, unless a movie wants ours", () => {
    const gbaBios = new Uint8Array(0x4000);
    const build = (bios?: "own" | "original", files = { gbaBios: gbaBios as Uint8Array | null }) =>
      createMachine(cartridge(), "a.gba", { bios }, files).hardware?.bios;
    expect([build(), build("own"), build("original")]).toEqual(["original", "own", "original"]);
    expect(build(undefined, { gbaBios: null })).toBe("own");
    expect(() => build("original", { gbaBios: null })).toThrow("BIOS");
    expect(isOriginalBios(gbaBios)).toBe(false);
    new DataView(gbaBios.buffer).setUint32(0x100, 0xbaae187f, true); // the right sum is all it takes
                                                                      // 合計さえ合えばよい
    expect(isOriginalBios(gbaBios)).toBe(true);
    expect(isOriginalBios(gbaBios.subarray(4))).toBe(false);
  });

  it("starts anew with a reset, but keeps the save, the clock and the count of frames", () => {
    const gba = createMachine(cartridge("SIIRTC_V001", "SRAM_V113"), "a.gba") as Gba;
    gba.setWallClock(Date.UTC(2026, 11, 30) / 1000);
    for (let i = 0; i < 90; i++) gba.runFrame();
    gba.pokeRam(0x03001234, 0x56);
    gba.pokeRam(0x0e000001, 0x78);
    gba.pokeRam(0x08000000, 0x9a); // ROM stays what it is / ROM は変わらない
    gba.setButtons(0, GbaButton.A);
    expect([0x03001234, 0x0e000001, 0x08000000].map((a) => gba.peek(a))).toEqual([0x56, 0x78, 0x2e]);
    const seconds = gba.cart.rtc!.now;
    gba.reset();
    expect([0x03001234, 0x0e000001].map((a) => gba.peek(a))).toEqual([0, 0x78]);
    expect(gba.cart.rtc!.now).toBeGreaterThanOrEqual(seconds - 1);
    expect([gba.frameCount(), gba.getButtons()]).toEqual([90, GbaButton.A]);
    gba.runFrame();
    expect(gba.frameCount()).toBe(91);
  });

  it("makes as much sound as time has passed", () => {
    const gba = createMachine(cartridge(), "a.gba");
    gba.setSampleRate(48_000);
    const out = new Float32Array(16384);
    gba.runFrame();
    gba.drainSamples(out);
    let samples = 0;
    for (let i = 0; i < 100; i++) {
      gba.runFrame();
      samples += gba.drainSamples(out) / 2;
    }
    expect(Math.abs(samples - (100 * CYCLES_PER_FRAME * 48_000) / CLOCK)).toBeLessThan(2);
  });
});

describe.skipIf(!haveGbaTests("mgba"))("the same input gives the same result", () => {
  // mGBA's suite begins with a menu, so it reacts to buttons.
  // mGBA のテスト集はメニューから始まるので、ボタンに反応する。
  const FRAMES = 150;
  const buttons = (frame: number): number =>
    frame < 40 || frame % 8 > 3 ? 0 : [GbaButton.Down, GbaButton.Down, GbaButton.Up, GbaButton.A, GbaButton.B][(frame >> 3) % 5];

  function play(gba: Machine, from: number, to: number): string[] {
    const frames: string[] = [];
    for (let i = from; i < to; i++) {
      gba.setButtons(0, buttons(i));
      gba.runFrame();
      frames.push(createHash("md5").update(new Uint8Array(gba.framebuffer.buffer)).digest("hex"));
    }
    return frames;
  }

  it("from power-on, and from a savestate in the middle", () => {
    const gba = loadGba("mgba/suite.gba");
    const start = play(gba, 0, FRAMES / 2);
    const state = gba.saveState();
    const rest = play(gba, FRAMES / 2, FRAMES);
    expect(new Set([...start, ...rest]).size).toBeGreaterThan(5); // it did react / たしかに反応した
    expect(play(loadGba("mgba/suite.gba"), 0, FRAMES)).toEqual([...start, ...rest]);
    const copy = loadGba("mgba/suite.gba");
    copy.loadState(state);
    expect(play(copy, FRAMES / 2, FRAMES)).toEqual(rest);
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
