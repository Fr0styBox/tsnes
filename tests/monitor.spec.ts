/**
 * The performance monitor: does it calculate correctly from what the host tells
 * it, and do the cores count what they say they do?
 *
 * パフォーマンスモニターのテスト。ホストから渡された値を正しく計算できるか、コア
 * が数えるはずのものを正しく数えているかを調べる。
 */

import { describe, expect, it } from "vitest";
import { createMachine } from "../src/cores/factory";
import type { Machine } from "../src/cores/machine";
import { GRAPH_FRAMES, isMonitorMode, Monitor, type Reading } from "../src/web/monitor";
import { makeRom } from "./gameboy_helpers";

const reading = (r: Partial<Reading>): Reading => ({
  system: "nes", nominalFps: 60.0988, fps: 60, seconds: 1, meters: {}, sound: { waiting: 0.052, gaps: 0 }, ...r,
});
/** `n` frames of so many milliseconds. / 同じミリ秒の `n` フレーム。 */
const frames = (m: Monitor, n: number, ms: number): void => {
  for (let i = 0; i < n; i++) m.frame(ms);
};
const shown = (m: Monitor): Record<string, string> => Object.fromEntries(m.lines.map(({ label, value }) => [label, value]));

describe("numbers", () => {
  it("average and worst are those of the last second", () => {
    const m = new Monitor();
    frames(m, 59, 8);
    m.frame(20);
    m.second(reading({}));
    expect(m.summary).toBe("60 fps · 8.2 ms · max 20");
    expect(m.head.map(({ label, value }) => `${label}, ${value}`)).toEqual(["60 fps, of 60", "8.2 ms/frame, worst 20.0"]);
    expect(m.head.some(({ bad }) => bad)).toBe(false);
    frames(m, 40, 18);
    m.second(reading({ fps: 40 }));
    expect(m.summary).toBe("40 fps · 18.0 ms · max 18");
    expect(m.head.map(({ bad }) => bad)).toEqual([true, true]);
  });

  it("a European game may take longer", () => {
    const m = new Monitor();
    frames(m, 50, 18);
    m.second(reading({ system: "n64", nominalFps: 50, fps: 50 }));
    expect(m.budget).toBe(20);
    expect(m.head.map(({ bad }) => bad)).toEqual([false, false]);
  });

  it("the graph keeps the latest frames", () => {
    const m = new Monitor();
    for (let i = 0; i < GRAPH_FRAMES + 3; i++) m.frame(i);
    const oldestFirst = Array.from({ length: GRAPH_FRAMES }, (_, i) => m.times[(m.count + i) % GRAPH_FRAMES]);
    expect(oldestFirst).toEqual(Array.from({ length: GRAPH_FRAMES }, (_, i) => i + 3));
  });

  it("N64: what is nobody else's time is the CPU's", () => {
    const m = new Monitor();
    const at = { pictures: 100, leftOut: 0, rsp: 1000, rdp: 2000, video: 50, compiled: 7, compiling: 30, longest: 9 };
    frames(m, 60, 9);
    m.second(reading({ system: "n64", meters: at }));
    expect(Object.keys(shown(m))).toEqual(["sound"]); // nothing to compare with yet / まだ比べるものがない
    frames(m, 60, 9);
    m.second(reading({
      system: "n64", sound: null,
      meters: { ...at, pictures: 120, rsp: 1150, rdp: 2180, video: 68, compiled: 9, compiling: 34.9 },
    }));
    expect(shown(m)).toEqual({
      game: "20 pictures/s", CPU: "3.2 ms", RSP: "2.5 ms", RDP: "3.0 ms", video: "0.3 ms", compiled: "2x, 4.9 ms", sound: "off",
    });
  });

  it("NES: plugins are part of a frame, drawing isn't", () => {
    const m = new Monitor();
    m.second(reading({ meters: { updates: 5, plugins: 10, drawing: 10 } }));
    frames(m, 60, 2);
    m.second(reading({ meters: { updates: 62, plugins: 40, drawing: 28 }, sound: { waiting: 0.0401, gaps: 1 } }));
    expect(shown(m)).toEqual({
      game: "57 updates/s", "lag frames": "3", console: "1.5 ms", plugins: "0.5 ms", drawing: "0.3 ms", sound: "40 ms, 1 gap",
    });
  });

  it("GameCube: goes on showing what the drawing thread said last", () => {
    const m = new Monitor();
    const system = "gamecube";
    const game = { pictures: 0, graphics: 0, compiled: 0, compiling: 0, disc: 0 };
    m.second(reading({ system, meters: game }));
    frames(m, 60, 4);
    m.second(reading({ system, meters: { ...game, pictures: 30, graphics: 60, disc: 12, drawn: 50, drawing: 100, late: 5 } }));
    const before = shown(m);
    expect(before).toEqual({
      game: "30 pictures/s", processor: "3.0 ms", graphics: "1.0 ms", compiled: "nothing",
      drawing: "2.0 ms/picture", "drawn late": "10%", "disc wait": "12.0 ms", sound: "52 ms, 0 gaps",
    });
    frames(m, 60, 4);
    m.second(reading({ system, meters: { ...game, pictures: 60, graphics: 120, disc: 12, drawn: 50, drawing: 100, late: 5 } }));
    expect(shown(m)).toEqual({ ...before, "disc wait": "0.0 ms" });
  });

  it("a pause doesn't count, and what was shown stays", () => {
    const m = new Monitor();
    m.second(reading({ meters: { updates: 0 } }));
    frames(m, 60, 2);
    m.second(reading({ meters: { updates: 60 } }));
    const before = shown(m);
    frames(m, 10, 90);
    m.pause();
    frames(m, 60, 2);
    m.second(reading({ meters: { updates: 500 } }));
    expect(m.summary).toBe("60 fps · 2.0 ms · max 2");
    expect(shown(m)).toEqual(before);
  });

  it("a console that was switched off and on counts from 0 again", () => {
    const m = new Monitor();
    m.second(reading({ meters: { updates: 1000 } }));
    frames(m, 60, 2);
    m.second(reading({ meters: { updates: 3 } }));
    expect(shown(m).game).toBe("0 updates/s");
    m.restart();
    expect([m.summary, m.head, m.lines, m.count]).toEqual(["", [], [], 0]);
  });

  it("knows its modes", () => {
    expect(["off", "small", "full", "big", undefined].map(isMonitorMode)).toEqual([true, true, true, false, false]);
  });
});

/** Where the program begins, and what is called at the start of each v-blank
 *  (the NMI handler).
 *  プログラムの開始位置と、VBlank が始まるたびに呼ばれる処理（NMI ハンドラ）の
 *  位置。 */
const [START, HANDLER] = [0x8000, 0x8010];
const vectors = [HANDLER & 0xff, HANDLER >> 8, START & 0xff, START >> 8];
/** Cartridges with this at $8000. / この内容を $8000 に置いたカートリッジ。 */
const cartridges: Record<"nes" | "snes", (code: Uint8Array) => Machine> = {
  nes: (code) => {
    const rom = new Uint8Array(16 + 16384 + 8192);
    rom.set([0x4e, 0x45, 0x53, 0x1a, 1, 1]);
    rom.set(code, 16);
    rom.set(vectors, 16 + 0x3ffa);
    return createMachine(rom, "game.nes");
  },
  snes: (code) => {
    const rom = new Uint8Array(0x8000);
    rom.set(code);
    rom.set([..."LAG TEST             "].map((c) => c.charCodeAt(0)), 0x7fc0);
    rom.set([0x20, 0x00, 0x08], 0x7fd5); // LoROM, without a battery / LoROM、バッテリーなし
    rom.set([0xff, 0xff, 0x00, 0x00], 0x7fdc);
    rom.set(vectors, 0x7ffa);
    return createMachine(rom, "game.sfc");
  },
};

describe.each([
  // The register that switches the NMI on with bit 7, and the one with the
  // controller. $4218 is where the SNES puts what it has read by itself.
  // ビット 7 で NMI を有効にするレジスタと、コントローラーのレジスタ。$4218 に
  // は、SNES が自動で読み取った結果が入る。
  { system: "nes", control: 0x2000, pad: 0x4016, name: "$4016" },
  { system: "snes", control: 0x4200, pad: 0x4218, name: "$4218" },
  { system: "snes", control: 0x4200, pad: 0x4016, name: "$4016" },
] as const)("$system, $name: frames in which the game reads the controller", ({ system, control, pad }) => {
  const read = [0xad, pad & 0xff, pad >> 8]; // LDA pad
  const updates = (handler: number[]): number => {
    const code = new Uint8Array(0x40);
    code.set([0xa9, 0x80, 0x8d, control & 0xff, control >> 8, 0x4c, START & 0xff, START >> 8]); // LDA #$80; STA control; JMP START
    code.set([0x48, ...handler, 0x68, 0x40], HANDLER - START); // PHA; the handler; PLA; RTI
    const machine = cartridges[system](code);
    for (let i = 0; i < 5; i++) machine.runFrame(); // the NES's PPU has to warm up / NES の PPU が動き出すまで待つ
    const before = machine.meters().updates;
    for (let i = 0; i < 60; i++) {
      machine.runFrame();
      machine.peek(pad); // a plugin looks, too / プラグインも見ている
    }
    return machine.meters().updates - before;
  };

  it("in every one", () => expect(updates(read)).toBe(60));
  it("in every second one", () => {
    // INC $10; LDA $10; LSR A; BCS past the reading / 読み込みを飛ばす
    expect(updates([0xe6, 0x10, 0xa5, 0x10, 0x4a, 0xb0, read.length, ...read])).toBe(30);
  });
  it("in none", () => expect(updates([])).toBe(0));
});

describe("gameboy, $FF00: frames in which the game looks at the buttons", () => {
  const look = (rows: number): number[] => [0x3e, rows, 0xe0, 0x00, 0xf0, 0x00]; // LD A,rows; LDH ($00),A; LDH A,($00)
  const updates = (handler: number[]): number => {
    const machine = createMachine(makeRom({
      program: [0x3e, 0x01, 0xe0, 0xff, 0xfb, 0x76, 0x00, 0x18, 0xfc], // LD A,1; LDH ($FF),A; EI; then HALT; NOP; JR to the HALT
      at: {
        0x40: [0xc3, 0x00, 0x02], // VBlank: JP $0200
        0x200: [0xf5, ...handler, 0xf1, 0xd9], // PUSH AF; the handler; POP AF; RETI
      },
    }), "game.gb");
    for (let i = 0; i < 5; i++) machine.runFrame();
    const before = machine.meters().updates;
    for (let i = 0; i < 60; i++) {
      machine.runFrame();
      machine.peek(0xff00); // a plugin looks, too / プラグインも見ている
    }
    return machine.meters().updates - before;
  };

  it("in every one", () => expect(updates(look(0x20))).toBe(60));
  it("in every second one", () => {
    // LD HL,$C000; INC (HL); BIT 0,(HL); JR NZ past the looking / 読み込みを飛ばす
    expect(updates([0x21, 0x00, 0xc0, 0x34, 0xcb, 0x46, 0x20, look(0x20).length, ...look(0x20)])).toBe(30);
  });
  it("in none", () => expect(updates([])).toBe(0));
  it("reading without a row of buttons selected doesn't count", () => expect(updates(look(0x30))).toBe(0));
});

describe("gba: frames in which the game reads the buttons", () => {
  const read = 0xe5940130; // ldr r0, [r4, #0x130]
  /** A program that does `work` each time the picture has reached line 160.
   *  画面が 160 ラインに達するたびに `work` を行うプログラム。 */
  const updates = (...work: number[]): number => {
    const rom = new Uint8Array(0x400);
    new Uint32Array(rom.buffer).set([
      0xe3a04301, // mov r4, #0x04000000: the registers / レジスタ
      0xe3a05000, // mov r5, #0
      0xe1d400b6, 0xe35000a0, 0x1afffffc, // ldrh r0, [r4, #6]; cmp r0, #160; bne: wait for it / 待つ
      ...work,
      0xe1d400b6, 0xe35000a0, 0x0afffffc, // and until it is over / 過ぎるまで待つ
      0xea000000 | ((-8 - work.length) & 0xffffff), // b: to the first ldrh / 最初の ldrh へ
    ]);
    const machine = createMachine(rom, "game.gba");
    for (let i = 0; i < 5; i++) machine.runFrame();
    const before = machine.meters().updates;
    for (let i = 0; i < 60; i++) {
      machine.runFrame();
      machine.peek(0x04000130); // a plugin looks, too / プラグインも見ている
    }
    return machine.meters().updates - before;
  };

  it("in every one", () => expect(updates(read)).toBe(60));
  // eors r5, r5, #1; ldrne r0, [r4, #0x130]
  it("in every second one", () => expect(updates(0xe2355001, 0x15940130)).toBe(30));
  it("in none", () => expect(updates()).toBe(0));
});
