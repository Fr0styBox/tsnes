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
import { Access } from "../src/cores/gba/cpu/arm7tdmi";
import { CLOCK, Gba } from "../src/cores/gba/gba";
import { isOriginalBios } from "../src/cores/gba/hardware";
import { GbaButton } from "../src/cores/gba/keypad";
import { CYCLES_PER_FRAME } from "../src/cores/gba/ppu/ppu";
import type { Machine } from "../src/cores/machine";
import { exportTsm, importTsm, MovieCommand, MovieSession } from "../src/cores/shared/movie";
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

/**
 * Fields that may differ after loading, and why. Everything else is part of the
 * console, and belongs in the savestate.
 *
 * 読み込んだ後に違っていてもよいフィールドと、その理由。それ以外はすべて本体の一部で、
 * ステートセーブに入っていなければならない。
 */
const NOT_SAVED: readonly RegExp[] = [
  /^time\.next$/, // when to look at the alarm clocks again: at once / 目覚まし時計を次に見る時刻。すぐに見る
  /\.framebuffer$/, // what has been shown already / もう表示したもの
  // Worked out anew each time something is drawn / 描くたびに計算し直すもの
  /\.compositor\.(lines\.\d|mosaics\.\d|priority|spritesShown|windows|visible|bit|inside\.\d)$/,
  /\.apu\.(left|right)$/, // the same for each value of the sound / 音声の値ごとに、同じく計算し直す
  /\.cpu\.(unmixed|mixture)$/, // only used within one instruction / 1 命令の間だけ使うもの
  /^(updates|keypad\.reads)$/, // counted for the performance monitor / パフォーマンスモニター用の回数
  /^waiting\.|\.disturbed$/, // which only save work, and find it again / 手間を省くだけで、また見つかるもの
  /\.speaker\./, // sound that has been made already / もう作った音
];

/** The paths of all fields in which two consoles differ.
 *  2 つの本体で違っている、すべてのフィールドの場所。 */
function differences(a: unknown, b: unknown, path = "", seen = new Set<unknown>(), found: string[] = []): string[] {
  if (typeof a === "function" || seen.has(a)) return found;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    if (!Object.is(a, b)) found.push(path);
  } else if (ArrayBuffer.isView(a)) {
    const [x, y] = [a, b as ArrayBufferView].map((view) => Buffer.from(view.buffer, view.byteOffset, view.byteLength));
    if (!x.equals(y)) found.push(path);
  } else {
    seen.add(a);
    for (const key of Object.keys(a)) {
      differences(a[key as never], b[key as never], path ? `${path}.${key}` : key, seen, found);
    }
  }
  return found;
}

function forgotten(original: Gba, copy: Gba): string[] {
  return differences(original, copy).filter((path) => !NOT_SAVED.some((allowed) => allowed.test(path)));
}

describe("GBA savestates contain everything", () => {
  // Write random numbers to registers, memory and the cartridge, let it run for a
  // while, and look at each field after loading. This finds what would only make a
  // difference much later.
  // レジスタ、メモリ、カートリッジにでたらめな数を書いてしばらく動かし、読み込んだ後に
  // すべてのフィールドを調べる。ずっと後になってから違いが出るものも、これで見つかる。
  it.each(["FLASH1M_V103 SIIRTC_V001", "EEPROM_V120", "SRAM_V113"])("%s", (libraries) => {
    const rom = new Uint8Array(0x1000);
    new Uint32Array(rom.buffer)[0] = 0xeafffffe; // b .
    rom.set(new TextEncoder().encode(libraries), 0x200);
    for (let seed = 1; seed <= 12; seed++) {
      const random = randomNumbers(seed);
      const gba = new Gba(rom);
      for (let i = 0; i < 0x18000; i += 4) gba.bus.poke(0x06000000 + i, random(2 ** 32), 4);
      for (let round = 0; round < 5; round++) {
        for (let register = 0; register < 0x208; register += 2) {
          if (random(2)) gba.io.write(register, random(0x10000), 0xffff);
        }
        // Switch the sound on, and let all voices begin. / 音声をオンにし、全部の音を鳴らし始める。
        gba.io.write(0x84, 0x80, 0xffff);
        for (let register = 0x60; register < 0x80; register += 2) gba.io.write(register, random(0x10000) | 0x8000, 0xffff);
        for (let i = 0; i < 6; i++) gba.io.write(0xa0 + 2 * (i & 3), random(0x10000), 0xffff);
        for (let i = 0; i < 300; i++) gba.bus.poke(0x05000000 + random(0x3000000), random(0x10000), 2);
        // Half a command for a flash chip, some bits for the clock, and a complete
        // request for EEPROM: read a block, or write one.
        // フラッシュへの途中までの命令、時計へのビット、EEPROM への完全な要求（ブロックの
        // 読み込みか書き込み）。
        gba.bus.write8(0x0e005555, 0xaa, 0);
        gba.bus.write8(0x0e002aaa, 0x55, 0);
        gba.bus.write8(0x0e005555, [0x90, 0xa0, 0x80, 0xb0][random(4)], 0);
        if (random(2)) gba.bus.write8(0x0e000000, 1, 0);
        for (let i = 0; i < 40; i++) gba.bus.write16(0x080000c4 + 2 * random(3), random(16), 0);
        const reading = random(2);
        for (let i = 0; i < (reading ? 17 : 81); i++) {
          gba.bus.write16(0x0d000000, i === 0 ? 1 : i === 1 ? reading : random(2), i === 0 ? 0 : Access.Sequential);
        }
        if (random(2)) for (let i = 0; i < 20; i++) gba.bus.read16(0x0d000000, i === 0 ? 0 : Access.Sequential);
        for (let i = random(3000); i > 0; i--) gba.step();
        const copy = new Gba(rom);
        copy.loadState(gba.saveState());
        expect(forgotten(gba, copy), `seed ${seed}, round ${round}`).toEqual([]);
      }
    }
  });
});

/** The same numbers each time, from 0 up to `limit`.
 *  毎回同じ乱数。0 から `limit` の手前まで。 */
function randomNumbers(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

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

  it("in a movie that was partly recorded again, written to a file and read back", () => {
    const recorder = loadGba("mgba/suite.gba");
    const session = new MovieSession();
    session.startRecording({ romFilename: "suite", hardware: recorder.hardwareText });
    const step = (gba: Gba, pressed: number, command: number) => {
      if (command === MovieCommand.SoftReset) gba.reset();
      gba.setButtons(0, pressed);
      gba.runFrame();
    };
    const record = (pressed: number, command = MovieCommand.None) => {
      session.record([pressed], command);
      step(recorder, pressed, command);
    };
    for (let i = 0; i < 60; i++) record(buttons(i));
    const bookmark = { state: recorder.saveState(), frame: session.frameIndex };
    for (let i = 60; i < 80; i++) record(GbaButton.Down);
    recorder.loadState(bookmark.state);
    session.rewindTo(bookmark.frame);
    record(GbaButton.L | GbaButton.R, MovieCommand.SoftReset);
    for (let i = 61; i < FRAMES; i++) record(buttons(i));

    const { movie, system } = importTsm(exportTsm(session.movie, recorder.system));
    expect([system, movie.length, movie.meta.rerecordCount]).toEqual(["gba", FRAMES, 1]);
    expect(movie.meta.hardware).toBe(recorder.hardwareText);
    const player = loadGba("mgba/suite.gba");
    const playback = new MovieSession();
    playback.startPlayback(movie);
    for (let frame = playback.play(); frame; frame = playback.play()) step(player, frame.pads[0], frame.cmd);
    expect(Buffer.compare(player.saveState(), recorder.saveState())).toBe(0);
  });
});

/** Save, and see whether a second console is the same, and goes on in the same way.
 *  保存し、もう 1 つの本体が同じ状態になり、同じように続くかを見る。 */
function compareFromHere(original: Gba): void {
  const state = original.saveState();
  const copy = new Gba(new Uint8Array(original.cart.rom16.buffer));
  copy.loadState(state);
  const moment = original.time.now;
  expect(forgotten(original, copy), `saved at cycle ${moment}`).toEqual([]);
  for (let i = 0; i < 60; i++) {
    copy.step();
    original.step();
  }
  expect(copy.time.now, `saved at cycle ${moment}`).toBe(original.time.now);
  expect(Buffer.compare(copy.saveState(), original.saveState()), `saved at cycle ${moment}`).toBe(0);
  original.loadState(state);
}
