/**
 * The GameCube around its processor (src/cores/gamecube/gamecube.ts), with
 * small programs instead of a game: interrupts, clocks, waiting, the
 * graphics pipe, and disc images. Programs run on the interpreter and on
 * compiled code, which have to do the same at the same time.
 *
 * The programs are written with bench/asm.ts, a function per instruction. Jumps
 * count in instructions: A.bt(A.LT, -2) goes back by two if "less than". When an
 * interrupt or another exception happens, the processor goes to a fixed address
 * (0x500: a device, 0x800: floating point is off, 0x900: the decrementer), and
 * RFI returns from there.
 *
 * ゲームキューブのプロセッサ周辺（src/cores/gamecube/gamecube.ts）のテスト。
 * ゲームの代わりに小さなプログラムを使い、割り込み、タイマー、待ち、
 * グラフィックスパイプ、ディスクイメージを調べる。プログラムはインタプリタと
 * コンパイル済みコードの両方で動かす。両者は同じ時刻に同じことをしなければなら
 * ない。
 *
 * プログラムは bench/asm.ts で書く。命令ごとに関数が 1 つある。ジャンプの距離は
 * 命令の数で数える。A.bt(A.LT, -2)は、「より小さい」なら 2 命令戻る。割り込み
 * などの例外が起きると、プロセッサは決まったアドレスへ移り（0x500: 周辺機器、
 * 0x800: 浮動小数点が無効、0x900: デクリメンタ）、RFI でそこから戻る。
 */

import { describe, expect, it } from "vitest";
import * as A from "../src/cores/gamecube/bench/asm";
import { isIdleLoop } from "../src/cores/gamecube/cpu/idle";
import { MSR_EE, MSR_FP } from "../src/cores/gamecube/cpu/gekko";
import { Disc, HEAD_BYTES, looksLikeDisc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { Parser } from "../src/cores/gamecube/gx/parser";
import { CpuJit } from "../src/cores/gamecube/jit/cpu";
import { CLOCK } from "../src/cores/gamecube/hw/machine";
import { GcButton, packMore, packPad, UNPLUGGED } from "../src/cores/gamecube/pad";
import { GameCubeMemory, GPR, MSR, PIPE_COUNT, SKIPPED } from "../src/cores/gamecube/memory";

const RFI = 0x4c000064;
// Read a special register; write and read MSR, which allows interrupts.
// 特殊レジスタの読み出しと、MSR の書き込みと読み出し。割り込みを許可するか
// どうかは MSR で決まる。
const mfspr = (d: number, n: number): number => A.xform(31, d, n & 31, n >> 5, 339);
const mtmsr = (s: number): number => A.xform(31, s, 0, 0, 146);
const mfmsr = (d: number): number => A.xform(31, d, 0, 0, 83);
const DEC = 22;
const SRR1 = 27;
const START = 0x80004000;

/** An image with nothing on it but the magic number and what is given.
 *  マジックナンバーと引数で与えたもの以外は、何も入っていないディスクイメージ。 */
function image(size: number, id = "TEST01"): Uint8Array {
  const out = new Uint8Array(size);
  out.set([...id].map((c) => c.charCodeAt(0)));
  new DataView(out.buffer).setUint32(0x1c, 0xc2339f3d);
  return out;
}
const discOf = (bytes: Uint8Array): Disc => new Disc((at, n) => {
  const part = new Uint8Array(n);
  part.set(bytes.subarray(at, at + n));
  return part;
});

/** Two machines with the same program, which run for `cycles`: interpreted, and
 *  compiled. `handlers`: programs for exceptions, by address.
 *  同じプログラムを持つ 2 台の本体を `cycles` サイクル動かす。1 台は
 *  インタプリタ、もう 1 台はコンパイル済みコード。`handlers` は例外用の
 *  プログラムで、キーがアドレス。 */
function run(cycles: number, main: number[], handlers: Record<number, number[]> = {}): GameCube[] {
  const machines = [false, true].map((compiled) => {
    const gc = new GameCube(discOf(image(0x1000)));
    const put = (at: number, code: number[]): void => code.forEach((op, i) => gc.mem.writePhysical(at + 4 * i, op));
    put(START, main);
    for (const [vector, code] of Object.entries(handlers)) put(Number(vector), code);
    gc.cpu.pc = START;
    if (compiled) {
      const jit = new CpuJit(gc.cpu, gc.mem);
      jit.hot = 1;
      jit.batch = 1;
      gc.runner = jit;
    }
    gc.run(cycles);
    return gc;
  });
  const [a, b] = machines;
  expect(b.now).toBe(a.now);
  expect(b.cpu.pc).toBe(a.cpu.pc);
  expect(gpr(b)).toEqual(gpr(a));
  expect(b.mem.u32[SKIPPED >> 2]).toBe(a.mem.u32[SKIPPED >> 2]);
  return machines;
}
const gpr = (gc: GameCube): number[] => [...gc.mem.u32.subarray(GPR >> 2, (GPR >> 2) + 32)];

describe("GameCube", () => {
  it("interrupts once per field, and skips the waiting", () => {
    const fields = 10; // of 8,108,100 cycles: 525 half lines of 429 * 36
                       // 1 つ 8,108,100 サイクル: 429 * 36 サイクルの半走査線が 525 本
    const [gc] = run(8_108_100 * fields + 1000, [
      A.lis(3, 0xcc00), A.lis(4, 0x1001), A.ori(4, 4, 1), A.stw(4, 0x2034, 3), // comparator 1: line 1, column 1
                                                                               // 比較器 1: ライン 1、カラム 1
      A.lis(4, 0x1107), A.ori(4, 4, 430), A.stw(4, 0x2030, 3), //                 comparator 0: the middle of line 263
                                                               //                 比較器 0: ライン 263 の中央
      A.li(4, 0x100), A.stw(4, 0x3004, 3), // allow the video interrupt / ビデオ割り込みを許可
      A.lis(6, 0x8000), A.li(5, 0), A.stw(5, 0x3000, 6),
      A.ori(5, 5, 0xb032), mtmsr(5), // allow interrupts / 割り込みを許可
      A.lwz(0, 0x3000, 6), A.cmpwi(0, 100), A.bt(A.LT, -2), // wait / 待つ
    ], {
      0x500: [ // count, and tell the comparators that it has been seen
               // 回数を数え、確認済みであることを比較器に伝える
        A.lwz(7, 0x3000, 6), A.addi(7, 7, 1), A.stw(7, 0x3000, 6),
        A.lis(4, 0x1001), A.ori(4, 4, 1), A.stw(4, 0x2034, 3),
        A.lis(4, 0x1107), A.ori(4, 4, 430), A.stw(4, 0x2030, 3), RFI,
      ],
    });
    expect(gc.mem.readPhysical(0x3000)).toBe(fields);
    expect(gc.vi.fields).toBe(fields);
    expect(gc.now - gc.mem.u32[SKIPPED >> 2]).toBeLessThan(1000); // hardly anything was executed
                                                                  // ほとんど何も実行していない
  });

  it("has a decrementer that interrupts when it goes below zero", () => {
    const [gc] = run(100_000, [
      A.lis(6, 0x8000), A.li(5, 0), A.stw(5, 0x3000, 6), A.li(4, 100), A.mtspr(DEC, 4),
      A.li(5, 0), A.ori(5, 5, 0xb032), mtmsr(5), A.b(0),
    ], { 0x900: [A.lwz(7, 0x3000, 6), A.addi(7, 7, 1), A.stw(7, 0x3000, 6), A.mtspr(DEC, 4), mfspr(9, SRR1), RFI] });
    // Every 101 ticks of 12 cycles, and a few instructions to start it again.
    // 12 サイクルの刻みで 101 回ごと。それに、再び始めるための命令が数個
    // 加わる。
    expect(gc.mem.readPhysical(0x3000)).toBe(Math.floor(100_000 / (101 * 12 + 4)));
    expect(gpr(gc)[9]).toBe(0xb032);
    expect(gc.mem.u32[MSR >> 2] & MSR_EE).toBe(MSR_EE);
  });

  it("has a time base whose halves can be set in any order", () => {
    const [TBL, TBU, SET_TBL, SET_TBU] = [268, 269, 284, 285];
    const gc = new GameCube(discOf(image(0x1000)));
    // Running for so long would take hours, so set the time from outside.
    // それだけ長く動かすと何時間もかかるので、時刻を外から設定する。
    const time = gc as unknown as { turnStart: number };
    time.turnStart = 12 * 1000; // 1000 ticks have gone by / 1000 刻みが過ぎた
    gc.writeSpr(SET_TBL, 0);
    gc.writeSpr(SET_TBU, 7);
    gc.writeSpr(SET_TBL, 5000); // no reason for the upper half to change / 上位の半分が変わる理由はない
    expect([gc.readSpr(TBU), gc.readSpr(TBL)]).toEqual([7, 5000]);
    time.turnStart += 12 * (2 ** 32 - 5000); // until the lower half is full / 下位の半分がいっぱいになるまで
    expect([gc.readSpr(TBU), gc.readSpr(TBL)]).toEqual([8, 0]);
  });

  it("makes an exception of floating point when that is off", () => {
    const [gc] = run(2000, [
      A.li(5, 0x1030), mtmsr(5), A.li(6, 0), A.lis(8, 0x8000),
      A.addi(6, 6, 1), A.dform(48, 1, 8, 0x100), A.cmpwi(6, 5), A.bt(A.LT, -3), A.b(0), // five loads of a float
                                                                                        // float のロードを 5 回
    ], { 0x800: [A.addi(7, 7, 1), mfspr(9, SRR1), A.ori(9, 9, MSR_FP), A.mtspr(SRR1, 9), RFI] });
    expect(gpr(gc).slice(6, 8)).toEqual([5, 1]); // it's on after the first / 1 回目の後は有効になっている
  });

  // First the ring buffer is set up, from 0x100000 to 0x101000. Then 7 bytes are
  // written 64 times: 1, 4 and 2 of them. They must arrive in RAM in this
  // order, but only as many as make up whole pieces of 32.
  // まず、0x100000 から 0x101000 までをリングバッファに設定する。次に 7 バイト
  // を 64 回書き込む。1 回分は 1、4、2 バイトに分ける。この順番で RAM に届かな
  // ければならないが、届くのは 32 バイトのまとまりが完成した分だけ。
  it("sends graphics commands through the pipe, in pieces of any size", () => {
    const [gc, compiled] = run(5000, [
      A.lis(3, 0xcc00), A.lis(4, 0x0010), A.stw(4, 0x300c, 3), A.stw(4, 0x3014, 3), A.ori(5, 4, 0x1000), A.stw(5, 0x3010, 3),
      A.lis(3, 0xcc01), A.li(6, 0),
      A.li(4, 0x61), A.stb(4, -0x8000, 3), A.lis(4, 0x4500), A.or(4, 4, 6), A.stw(4, -0x8000, 3), A.sth(6, -0x8000, 3), // 7 bytes
                                                                                                                        // 7 バイト
      A.addi(6, 6, 1), A.cmpwi(6, 64), A.bt(A.LT, -8), A.b(0),
    ]);
    for (const m of [gc, compiled]) {
      expect(m.mem.u32[PIPE_COUNT >> 2]).toBe((64 * 7) % 32);
      const bytes = m.mem.load(0x100000, 64 * 7 & ~31);
      for (let i = 0; i < bytes.length; i++) expect(bytes[i]).toBe([0x61, 0x45, 0, 0, Math.floor(i / 7), 0, Math.floor(i / 7)][i % 7]);
    }
  });

  it("lets a waiting interrupt in as soon as it's allowed", () => {
    const [gc] = run(50_000, [
      A.li(4, 5), A.mtspr(DEC, 4), A.li(9, 0), A.li(10, 0),
      // Off for a while, in which the decrementer goes off. Then on, and a call.
      // しばらく禁止し、その間にデクリメンタが割り込みを要求する。それから許可
      // し、関数を呼ぶ。
      mfmsr(5), A.li(11, 100), A.mtctr(11), A.bdnz(0),
      A.addi(9, 9, 1), A.ori(6, 5, 0x8000), mtmsr(6), A.addi(8, 8, 1), A.bl(1), mtmsr(5), A.addi(10, 10, 1), A.b(-10),
    ], { 0x900: [A.addi(7, 7, 1), A.mtspr(DEC, 4), RFI] });
    const [taken, , rounds] = gpr(gc).slice(7, 10);
    expect(rounds).toBeGreaterThan(300);
    expect(Math.abs(taken - rounds)).toBeLessThanOrEqual(1); // one each time around / 1 周に 1 回
  });
});

describe("idle loops", () => {
  /** The code ends with the jump back. / コードの最後は、先頭へ戻るジャンプ。 */
  const check = (code: number[]): boolean => isIdleLoop(0, 4 * (code.length - 1), (pc) => code[pc >> 2]);
  it("are those where nothing changes", () => {
    expect(check([A.lwz(0, 4, 3), A.cmpwi(0, 0), A.bt(A.EQ, -2)])).toBe(true);
    expect(check([A.b(0)])).toBe(true);
    expect(check([A.lis(3, 0x8040), A.lwz(3, 4, 3), A.cmpwi(3, 0), A.bt(A.EQ, -3)])).toBe(true);
  });
  it("don't count, store, or follow a list", () => {
    expect(check([A.addi(3, 3, 1), A.cmpwi(3, 100), A.bt(A.LT, -2)])).toBe(false);
    expect(check([A.lwz(3, 0, 3), A.cmpwi(3, 0), A.bf(A.EQ, -2)])).toBe(false);
    expect(check([A.lwz(0, 4, 3), A.stw(0, 8, 3), A.b(-2)])).toBe(false);
    expect(check([A.NOP, A.bdnz(-1)])).toBe(false);
  });
});

describe("disc images", () => {
  it("come with empty blocks left out", () => {
    const block = 0x8000;
    const full = image(4 * block, "GABC01");
    full.fill(7, 2 * block, 3 * block); // blocks 1 and 3 are empty / ブロック 1 と 3 は空
    const ciso = new Uint8Array(0x8000 + 2 * block);
    ciso.set([..."CISO"].map((c) => c.charCodeAt(0)));
    new DataView(ciso.buffer).setUint32(4, block, true);
    ciso.set([1, 0, 1], 8);
    ciso.set(full.subarray(0, block), 0x8000);
    ciso.set(full.subarray(2 * block, 3 * block), 0x8000 + block);
    for (const disc of [discOf(full), discOf(ciso)]) {
      expect(disc.id).toBe("GABC01");
      expect(disc.read(block + 100, 2 * block)).toEqual(full.slice(block + 100, 3 * block + 100));
    }
    expect(() => discOf(new Uint8Array(0x9000))).toThrow("not a GameCube disc");
  });
});

describe("compiling ahead", () => {
  it("does the same as compiling when it's hot, and leaves nothing to compile", () => {
    // Two loops, one in the other.
    // 二重のループ。
    const main = [
      A.addi(3, 0, 0), A.addi(4, 0, 200),
      A.addi(5, 0, 30),
      A.addi(3, 3, 7), A.addi(5, 5, -1), A.add(6, 3, 5),
      A.cmpwi(5, 0), A.bc(4, 2, -4),
      A.addi(4, 4, -1), A.cmpwi(4, 0), A.bc(4, 2, -8),
      0x48000000,
    ];
    const machine = (): { gc: GameCube; jit: CpuJit } => {
      const gc = new GameCube(discOf(image(0x1000)));
      main.forEach((op, i) => gc.mem.writePhysical(START + 4 * i, op));
      gc.cpu.pc = START;
      const jit = new CpuJit(gc.cpu, gc.mem);
      jit.batch = 1;
      gc.runner = jit;
      return { gc, jit };
    };
    const [first, second] = [machine(), machine()];
    first.gc.run(200_000);
    const { learned } = first.jit;
    expect(learned.places.length).toBeGreaterThan(0);
    expect(second.jit.hasFormats(learned)).toBe(true);
    expect([...second.jit.compileAhead(learned)].at(-1)).toBe(1);
    const { regions } = second.jit.stats;
    expect(regions).toBeGreaterThan(0);
    second.gc.run(200_000);
    expect(second.jit.stats.regions).toBe(regions);
    expect(second.jit.stats.interpreted).toBeLessThan(first.jit.stats.interpreted);
    expect(gpr(second.gc)).toEqual(gpr(first.gc));
    expect(second.gc.now).toBe(first.gc.now);
  });
});

describe("code for other number formats", () => {
  /** A loop reads numbers in two formats in turn. After 8 rounds, one of its
   *  instructions is replaced, and there are 4 more.
   *  2 つの形式の数を交互に読むループ。8 周した後で命令の 1 つが置き換えられ、
   *  さらに 4 周する。 */
  const GQR7 = 919;
  const SUM = 0x3100;
  const [add, subtract] = [A.aform(59, 2, 2, 1, 0, 21), A.aform(59, 2, 2, 1, 0, 20)];
  const program = [
    A.lis(6, 0x8000), A.lis(20, 4), A.lis(21, 5), // bytes; 16 bits / バイト、16 ビット
    A.lis(9, subtract >>> 16), A.ori(9, 9, subtract & 0xffff), A.li(23, 2), A.li(24, 8), A.addi(7, 6, 0x3000),
    // 8: again
    // 命令 8: もう一度
    A.addi(4, 24, 0),
    // 9: round
    // 命令 9: 1 周
    A.mtspr(GQR7, 20), A.li(5, 50),
    // 11: the loop
    // 命令 11: ループ
    A.psq_l(1, 0, 7, 0, 7), add, A.addi(5, 5, -1), A.cmpwi(5, 0), A.bc(4, 2, -4),
    A.addi(22, 20, 0), A.addi(20, 21, 0), A.addi(21, 22, 0),
    A.addi(4, 4, -1), A.cmpwi(4, 0), A.bc(4, 2, -12),
    // 22
    A.stw(9, 0x4000 + 4 * 12, 6), A.addi(10, 6, 0x4000 + 4 * 12), A.icbi(0, 10), A.li(24, 4),
    A.addi(23, 23, -1), A.cmpwi(23, 0), A.bc(4, 2, -20),
    A.stfs(2, SUM, 6),
    0x48000000,
  ];
  const make = (compiled: boolean): { gc: GameCube; jit: CpuJit } => {
    const gc = new GameCube(discOf(image(0x1000)));
    program.forEach((op, i) => gc.mem.writePhysical(START + 4 * i, op));
    gc.mem.writePhysical(0x3000, 0x01020304);
    gc.mem.i32[MSR >> 2] = MSR_FP;
    gc.cpu.pc = START;
    const jit = new CpuJit(gc.cpu, gc.mem);
    [jit.hot, jit.batch] = [5, 1];
    if (compiled) gc.runner = jit;
    return { gc, jit };
  };
  const sum = (gc: GameCube): number => new Float32Array(Uint32Array.of(gc.mem.readPhysical(SUM)).buffer)[0];
  // The number is 1 as a byte, and 0x102 with 16 bits. Each is added in 4
  // rounds of 50, and subtracted in 2.
  // この数は、バイトなら 1、16 ビットなら 0x102 になる。それぞれ、50 回ずつの 4
  // 周で足され、2 周で引かれる。
  const RESULT = (4 - 2) * 50 * (1 + 0x102);
  const TIME = 100_000;

  it("comes back when the format does, but not if the program has changed", () => {
    const [slow, fast] = [make(false), make(true)];
    for (const { gc } of [slow, fast]) gc.run(TIME);
    expect(sum(slow.gc)).toBe(RESULT);
    expect(sum(fast.gc)).toBe(RESULT);
    expect(gpr(fast.gc)).toEqual(gpr(slow.gc));
    expect(fast.jit.stats.returned).toBeGreaterThan(5);
  });
  it("is there before the format is, if it was needed the last time", () => {
    const [first, second] = [make(true), make(true)];
    first.gc.run(TIME);
    const { learned } = first.jit;
    const formats = [0, 0, 0, 0, 0, 0, 0, 4 << 16];
    for (const _ of second.jit.compileAhead({ ...learned, formats }));
    const { regions } = second.jit.stats;
    expect(second.jit.stats.returned).toBe(0);
    second.gc.run(200); // into the first round, which has 250 instructions
                        // 最初の 1 周の途中まで。1 周は 250 命令
    expect(second.jit.stats.returned).toBeGreaterThan(0);
    expect(second.jit.stats.regions).toBe(regions);
    second.gc.run(TIME);
    expect(sum(second.gc)).toBe(RESULT);
    expect(gpr(second.gc)).toEqual(gpr(first.gc));
  });
});

describe("the disc drive", () => {
  it("needs time to move its head, but not for what comes next on the disc", () => {
    const gc = new GameCube(discOf(image(0x400000)));
    gc.mem.writePhysical(START, 0x48000000); // wait here / ここで待つ
    gc.cpu.pc = START;
    const PIECE = 0x4000;
    /** Milliseconds until a piece has been read.
     *  1 かたまりを読み終わるまでのミリ秒数。 */
    const read = (offset: number, PIECE = 0x4000): number => {
      const [start, before] = [gc.now, gc.di.total];
      // The registers from COMMAND to CONTROL: see hw/di.ts.
      // COMMAND から CONTROL までのレジスタ。hw/di.ts を参照。
      [0xa8000000, offset / 4, PIECE, 0x100000, PIECE, 3].forEach((v, i) => gc.di.write(8 + 4 * i, v));
      while (gc.di.total === before) gc.run(CLOCK / 10000);
      return ((gc.now - start) / CLOCK) * 1000;
    };
    expect(read(0x40000)).toBeGreaterThan(100);
    expect(read(0x40000 + PIECE)).toBeLessThan(6);
    expect(read(0x40000 + 2 * PIECE)).toBeLessThan(6);
    // It has read on meanwhile, so what comes next is in its buffer.
    // その間に先まで読んでいるので、続きはバッファにある。
    gc.run(CLOCK / 10);
    expect(read(0x40000 + 3 * PIECE)).toBeLessThan(2);
    // So is what came before, and the rest of the block of 32 KB.
    // 手前の部分と、32 KB のブロックの残りも同じ。
    expect(read(0x40000, 32)).toBeLessThan(1);
    expect(read(0x100000 + 0x7000, 32)).toBeGreaterThan(100); // far away / 遠く離れた場所
    expect(read(0x100000, 32)).toBeLessThan(1);
    // The buffer has 1 MB. Read more than that, and the beginning is gone.
    // バッファは 1 MB。それより多く読むと、初めの部分は残っていない。
    for (let at = 0x108000; at < 0x280000; at += 0x20000) read(at, 0x20000);
    expect(read(0x100000)).toBeGreaterThan(100);
  });
});

describe("graphics commands", () => {
  it("have vertices of the size that registers say", () => {
    const parser = new Parser(new GameCubeMemory(), { pixel: () => {} });
    expect(parser.vertexSize(0)).toBe(0);
    // Position: three floats; a normal by 8-bit index; one RGBA colour; one
    // texture coordinate by 16-bit index; and which matrix to use.
    // 位置は浮動小数点数 3 つ、法線は 8 ビットのインデックス、RGBA の色が 1
    // つ、テクスチャ座標は 16 ビットのインデックスで 1 つ。それに、どの行列を
    // 使うか。
    parser.cp[0x50] = 1 | (1 << 9) | (2 << 11) | (1 << 13);
    parser.cp[0x60] = 3;
    parser.cp[0x71] = 1 | (4 << 1) | (5 << 14);
    expect(parser.vertexSize(1)).toBe(1 + 12 + 1 + 4 + 2);
  });
});

describe("controllers", () => {
  /** Which controllers to ask. Each one's three registers are from 0xcc006400
   *  on: command, and two for the answer (hw/si.ts).
   *  どのコントローラーに問い合わせるか。各コントローラーに 3 つずつある
   *  レジスタは 0xcc006400 から並ぶ。コマンドが 1 つ、応答が 2 つ（hw/si.ts）。 */
  const POLL = 0xcc006430;
  it("answer in the hardware's format, say if they aren't there, and rumble", () => {
    const gc = new GameCube(discOf(image(0x1000)));
    gc.write(POLL, 4, 0x00f0_00f0); // ask all four, on their own / 4 つすべてに自動で問い合わせる
    gc.write(0xcc006400, 4, 0x0040_0301); // the first one's motor: on / 1 つ目のモーター: オン
    gc.write(0xcc006424, 4, 0x0040_0301); // the last one's, too, but there's none
                                          // 4 つ目もオンにするが、接続されていない
    gc.si.poll();
    const answers = (): number[] => [0, 1, 2, 3].flatMap((i) => [gc.read(0xcc006404 + 12 * i, 4) >>> 0, gc.read(0xcc006408 + 12 * i, 4) >>> 0]);
    expect(answers()).toEqual([0x0080_8080, 0x8080_0000, 0x8000_0000, 0, 0x8000_0000, 0, 0x8000_0000, 0]);
    expect(gc.si.rumble).toBe(1);

    gc.si.setPad(0, UNPLUGGED, 0);
    gc.si.setPad(1, packPad(GcButton.Start | GcButton.B, -128, 127), packMore(1, -1, 200, 3));
    gc.si.poll();
    expect(answers().slice(0, 4)).toEqual([0x8000_0000, 0, 0x1280_00ff, 0x817f_c803]);
    expect(gc.si.rumble).toBe(0);
  });

  it("the reset button interrupts, and is up again some fields later", () => {
    const gc = new GameCube(discOf(image(0x1000)));
    // In PI: bit 1 is the interrupt, and bit 16 says "not pressed".
    // PI では、ビット 1 が割り込み、ビット 16 が「押されていない」を表す。
    const cause = (): number => gc.read(0xcc003000, 4) & 0x10002;
    expect(cause()).toBe(0x10000);
    gc.pressReset();
    expect(cause()).toBe(2);
    gc.write(0xcc003000, 4, 2); // seen / 確認した
    expect(cause()).toBe(0);
    for (let i = 0; i < 6; i++) gc.vi.onField();
    expect(cause()).toBe(0x10000);
  });
});

describe("recognizing a disc", () => {
  it("needs only the beginning of its file", () => {
    const disc = image(0x10000, "GTSE01");
    disc[6] = 1; // the second one / 2 枚目のディスク
    disc[7] = 2;
    disc.set([..."A Test"].map((c) => c.charCodeAt(0)), 0x20);
    expect(looksLikeDisc(disc.subarray(0, 32))).toBe(true);
    expect(looksLikeDisc(disc.subarray(0, 31))).toBe(false);
    expect(looksLikeDisc(new Uint8Array(100))).toBe(false);
    const ciso = new Uint8Array(0x8000 + 0x10000);
    ciso.set([..."CISO"].map((c) => c.charCodeAt(0)));
    new DataView(ciso.buffer).setUint32(4, 0x10000, true);
    ciso[8] = 1;
    ciso.set(disc, 0x8000);
    for (const file of [disc, ciso]) {
      const { id, version, number, title } = discOf(file.subarray(0, HEAD_BYTES));
      expect([id, version, number, title]).toEqual(["GTSE01", 2, 1, "A Test"]);
    }
  });
});
