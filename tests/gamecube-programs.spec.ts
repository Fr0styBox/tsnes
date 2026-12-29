/**
 * What programs need that come without a disc, such as those that people write for the
 * console at home: a file to start from, an empty drive, a processor that sleeps instead
 * of waiting in a loop, and pictures that it draws by itself.
 *
 * As in gamecube.spec.ts, small programs run on the interpreter and as compiled code, and
 * both have to do the same.
 *
 * ディスクを使わないプログラム、たとえば個人が家で作ったものに必要な機能のテスト。ファ
 * イルからの起動、空のドライブ、ループで待つ代わりに眠るプロセッサ、プロセッサ自身が描く
 * 画像を調べる。
 *
 * gamecube.spec.ts と同じく、小さなプログラムをインタプリタとコンパイル済みコードの両方
 * で動かし、結果が同じになることを確かめる。
 */

import { describe, expect, it } from "vitest";
import * as A from "../src/cores/gamecube/bench/asm";
import { bootProgram } from "../src/cores/gamecube/boot";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { PictureMaker } from "../src/cores/gamecube/gx/picture";
import { C, type Picture, RECORD, SHOW } from "../src/cores/gamecube/gx/records";
import { decodeTexture, VIDEO } from "../src/cores/gamecube/gx/texture";
import { CpuJit } from "../src/cores/gamecube/jit/cpu";
import { GPR, SKIPPED } from "../src/cores/gamecube/memory";

const FIELD = 8_108_100; // cycles / サイクル
const START = 0x80004000;
const RFI = 0x4c000064;
const HID0 = 1008;
const mtmsr = (s: number): number => A.xform(31, s, 0, 0, 146);
const mfspr = (d: number, n: number): number => A.xform(31, d, n & 31, n >> 5, 339);
const gpr = (gc: GameCube, n: number): number => gc.mem.u32[(GPR >> 2) + n];

/** A file like those of real programs: one part with instructions, one with data, and an
 *  area that shall be zero.
 *  実際のプログラムと同じ形のファイル。命令の部分、データの部分、0 で埋める領域が 1 つずつ
 *  ある。 */
function file(code: number[], data: number[] = [], entry = START): Uint8Array {
  const out = new DataView(new ArrayBuffer(0x100 + 4 * (code.length + data.length)));
  const part = (n: number, at: number, to: number, words: number[]): void => {
    out.setUint32(4 * n, at);
    out.setUint32(0x48 + 4 * n, to);
    out.setUint32(0x90 + 4 * n, 4 * words.length);
    words.forEach((w, i) => out.setUint32(at + 4 * i, w));
  };
  part(0, 0x100, START, code);
  part(7, 0x100 + 4 * code.length, 0x80006000, data); // the first 7 are for instructions / 最初の 7 つは命令用
  out.setUint32(0xd8, 0x80007000);
  out.setUint32(0xdc, 0x100);
  out.setUint32(0xe0, entry);
  return new Uint8Array(out.buffer);
}

/** Start it on both kinds of processor. `handlers`: programs for exceptions, by address.
 *  両方の方式のプロセッサで起動する。`handlers` は例外用のプログラムで、キーがアドレス。 */
function run(cycles: number, program: Uint8Array, handlers: Record<number, number[]> = {}): GameCube {
  const [a, b] = [false, true].map((compiled) => {
    const gc = new GameCube(Disc.none());
    gc.mem.writePhysical(0x7000, 0x12345678);
    bootProgram(gc, program);
    for (const [at, code] of Object.entries(handlers)) code.forEach((op, i) => gc.mem.writePhysical(Number(at) + 4 * i, op));
    if (compiled) {
      const jit = new CpuJit(gc.cpu, gc.mem);
      [jit.hot, jit.batch] = [1, 1];
      gc.runner = jit;
    }
    gc.run(cycles);
    return gc;
  });
  expect(b.now).toBe(a.now);
  expect(b.mem.u32.slice(GPR >> 2, (GPR >> 2) + 32)).toEqual(a.mem.u32.slice(GPR >> 2, (GPR >> 2) + 32));
  expect(b.mem.u32[SKIPPED >> 2]).toBe(a.mem.u32[SKIPPED >> 2]);
  return b;
}

describe("programs from a file", () => {
  const program = [
    A.lis(3, 0x8000), A.lwz(4, 0x6004, 3), A.lwz(5, 0x7000, 3), A.addi(4, 4, 1), A.stw(4, 0x3100, 3), A.b(0),
  ];
  it("are put where the file says, and find zeros where they expect them", () => {
    const gc = run(1000, file(program, [7, 41]));
    expect(gc.mem.readPhysical(0x3100)).toBe(42);
    expect(gpr(gc, 5)).toBe(0);
  });
  it("may begin at the real address, as if there was no translation yet", () => {
    const gc = run(1000, file(program, [7, 41], START & 0xffffff));
    expect(gc.mem.readPhysical(0x3100)).toBe(42);
    expect(gc.cpu.pc >>> 0).toBe(START + 4 * 5);
  });
  it("get compiled even if they are tiny", () => {
    const gc = new GameCube(Disc.none());
    bootProgram(gc, file([A.addi(3, 3, 1), A.cmpwi(3, 0), A.b(-2)]));
    const jit = new CpuJit(gc.cpu, gc.mem);
    gc.runner = jit;
    gc.run(FIELD / 10);
    expect(jit.stats.modules).toBe(1);
    expect(jit.stats.interpreted).toBeLessThan(FIELD / 20);
  });
});

describe("the processor", () => {
  it("sleeps until the next interrupt, if it may", () => {
    // r8 counts how often it wakes up; the decrementer does that every 101 * 12 cycles.
    // r8 で目を覚ました回数を数える。デクリメンタが 101 * 12 サイクルごとに起こす。
    const sleeper = (hid0: number): number[] => [
      A.lis(4, hid0), A.mtspr(HID0, 4), A.li(4, 100), A.mtspr(22, 4), A.li(8, 0),
      A.lis(5, 4), A.ori(5, 5, 0xb032), // POW, and interrupts are allowed / POW と、割り込みの許可
      mtmsr(5), A.addi(8, 8, 1), A.b(-2),
    ];
    const wake = { 0x900: [A.mtspr(22, 4), RFI] };
    const asleep = run(100_000, file(sleeper(0x80)), wake); // DOZE
    expect(gpr(asleep, 8)).toBeGreaterThan(70);
    expect(gpr(asleep, 8)).toBeLessThan(83);
    expect(asleep.mem.u32[SKIPPED >> 2]).toBeGreaterThan(95_000);
    // Without permission in HID0, the bit does nothing. / HID0 で許可されていなければ、このビットは何もしない。
    const awake = run(100_000, file(sleeper(0)), wake);
    expect(gpr(awake, 8)).toBeGreaterThan(10_000);
    expect(awake.mem.u32[SKIPPED >> 2]).toBe(0);
  });
  it("has loads and stores for other devices, which work like normal ones here", () => {
    const [eciwx, ecowx] = [310, 438].map((n) => (d: number, a: number, b: number): number => A.xform(31, d, a, b, n));
    const gc = run(1000, file([A.lis(3, 0x8000), A.li(4, 0x6000), eciwx(5, 3, 4), A.li(4, 0x3104), ecowx(5, 3, 4), A.b(0)], [0xcafe]));
    expect(gc.mem.readPhysical(0x3104)).toBe(0xcafe);
  });
  it("has a thermometer that only compares", () => {
    // Try 0, 1, 2 ... degrees until it isn't warmer than that any more.
    // 0 度、1 度、2 度…と、それより高くなくなるまで試す。
    const gc = run(10_000, file([
      A.li(3, -1), A.addi(3, 3, 1), A.rlwinm(4, 3, 23, 0, 8), A.ori(4, 4, 1), A.mtspr(1020, 4),
      mfspr(5, 1020), A.cmpwi(5, 0), A.bt(A.LT, -6), A.b(0),
    ]));
    expect(gpr(gc, 3)).toBe(45);
    expect(gpr(gc, 5) >>> 30).toBe(1); // the answer is there, and it's "no" / 答えは出ていて、「いいえ」
  });
  it("hears of it when nobody answers at an address", () => {
    const gc = run(1000, file([
      A.lis(3, 0xcc00), A.lwz(6, 0x3000, 3), A.lis(4, 0x1000), A.lwz(5, 0, 4), A.lwz(7, 0x3000, 3), A.b(0),
    ]));
    expect([gpr(gc, 6) & 1, gpr(gc, 7) & 1]).toEqual([0, 1]);
  });
});

describe("a drive without a disc", () => {
  it("reports an error, and says why when it's asked", () => {
    const gc = new GameCube(Disc.none());
    bootProgram(gc, file([A.b(0)]));
    const command = (first: number): number => {
      [first, 0, 0x20, 0x100000, 0x20, 3].forEach((v, i) => gc.di.write(8 + 4 * i, v));
      gc.run(FIELD);
      return gc.di.read(0) & 0x14; // 4: failed, 10: done / 4: 失敗、10: 完了
    };
    expect(command(0xa8000000)).toBe(4);
    gc.di.write(0, 0x14);
    expect(command(0xe0000000)).toBe(0x10);
    expect(gc.di.read(0x20) >>> 0).toBe(0x03023a00); // no disc / ディスクがない
  });
  it("has registers without the bits that a GameCube doesn't use", () => {
    const { di } = new GameCube(Disc.none());
    di.write(0x14, 0xffffffff);
    di.write(0x18, 0xffffffff);
    expect([di.read(0x14), di.read(0x18)]).toEqual([0x3ffffe0, 0x3ffffe0]);
  });
});

describe("pictures that the processor draws", () => {
  const shown = { even: 0x100000, odd: 0x100000 + 16, pitch: 32, width: 8, height: 4 };
  function screen(): { gc: GameCube; maker: PictureMaker; pictures: Picture[] } {
    const gc = new GameCube(Disc.none());
    const maker = new PictureMaker(gc.mem, gc.parser);
    const pictures: Picture[] = [];
    gc.parser.drawing = maker;
    maker.onPicture = (p) => void pictures.push({ ...p, records: p.records.slice(0) });
    return { gc, maker, pictures };
  }
  it("are shown when they have changed", () => {
    const { gc, maker, pictures } = screen();
    // Rows are 16 bytes, those of the two fields in turn. / 1 行は 16 バイト。2 つのフィールドの行が交互に並ぶ。
    for (let i = 0; i < 64; i += 4) gc.mem.writePhysical(0x100000 + i, i < 32 ? 0xeb80eb80 : 0x10801080);
    maker.field(shown);
    maker.field(shown);
    expect(pictures.length).toBe(1);
    const [{ records, recordCount, textures }] = pictures;
    const last = new Int32Array(records, 4 * RECORD * (recordCount - 1), RECORD);
    expect([last[0], last[C.texture]]).toEqual([SHOW, textures[0].id]);
    const { format, width, height, bytes } = textures[0];
    expect([format, width, height]).toEqual([VIDEO, 8, 4]);
    const texels = decodeTexture(format, width, height, bytes, null, 0);
    expect([...texels].map((v) => v >>> 0)).toEqual([...Array(16).fill(0xffffffff), ...Array(16).fill(0xff000000)]);
    gc.mem.writePhysical(0x100000, 0x10801080);
    maker.field(shown);
    expect(pictures.length).toBe(2);
  });
  it("consist of brightness and colour differences", () => {
    const colour = (...bytes: number[]): number[] => [...new Uint8Array(decodeTexture(VIDEO, 2, 1, Uint8Array.from(bytes), null, 0).buffer)];
    const [red, , blue] = colour(81, 90, 81, 240); // the red of a television signal / テレビ信号の赤
    expect(red).toBeGreaterThan(250);
    expect(blue).toBeLessThan(5);
    const [r1, , , , r2] = colour(16, 128, 235, 128); // both pixels have their own brightness / 明るさは 2 ピクセルで別々
    expect([r1, r2]).toEqual([0, 255]);
  });

  const at = (x: number, y: number): number => 0xc8000000 + (y << 12) + (x << 2);
  const ready = (blend = 0x18): ReturnType<typeof screen> => { // write colour (8) and alpha (10) / 色（8）とアルファ（10）を書く
    const all = screen();
    all.gc.write(0xcc001002, 2, blend);
    all.gc.write(0xcc001006, 2, 7 << 8); // whatever its alpha is / アルファが何であっても
    all.gc.write(0xcc001008, 2, 2); //      read the alpha as it is / アルファをそのまま読む
    return all;
  };
  it("can be single pixels on the chip's screen", () => {
    const { gc } = ready();
    const { bp, cp, xf } = gc.parser;
    [bp, xf].forEach((unit) => unit.forEach((_, i) => i !== 0x43 && (unit[i] = (i * 0x9e3779) & 0xffffff)));
    [cp[0x50], cp[0x70]] = [0x600, 0x41e01f03];
    const before = [bp, cp, xf].map((unit) => [...unit]);
    bp[0x43] = before[0][0x43] = 1; // a screen with alpha / アルファのある画面
    gc.write(at(10, 20), 4, 0xff102030);
    gc.write(at(11, 20), 4, 0xff102030); // these three become one rectangle / この 3 つは 1 つの長方形になる
    gc.write(at(12, 20), 4, 0xff102030);
    gc.write(at(12, 21), 4, 0x80ffffff);
    const read = (x: number, y: number): number => gc.read(at(x, y), 4) >>> 0;
    expect([read(10, 20), read(11, 20), read(12, 20)]).toEqual([0xff102030, 0xff102030, 0xff102030]);
    expect(read(12, 21)).toBe(0x82ffffff); // this screen has only 6 bits for each part / この画面は、各成分が 6 ビットしかない
    expect([read(9, 20), read(13, 20), read(10, 19), read(10, 21)]).toEqual([0, 0, 0, 0]);
    expect(gc.parser.vertices).toBe(8);
    expect([bp, cp, xf].map((unit) => [...unit])).toEqual(before); // the game's registers / ゲームのレジスタ
  });
  it("which are mixed as the pixel engine's registers say", () => {
    const { gc } = ready(0x18 | 1 | (1 << 5) | (1 << 8)); // add: both times 1 / 足す。どちらも 1 倍
    gc.write(at(5, 5), 4, 0xff102030);
    gc.write(at(6, 5), 4, 0xff000000);
    gc.write(at(5, 5), 4, 0xff010203);
    expect(gc.read(at(5, 5), 4) & 0xffffff).toBe(0x112233);
    gc.write(0xcc001002, 2, 0); // write nothing / 何も書かない
    gc.write(at(5, 5), 4, 0xffffffff);
    expect(gc.read(at(5, 5), 4) & 0xffffff).toBe(0x112233);
  });
});
