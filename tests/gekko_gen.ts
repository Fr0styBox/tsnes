/**
 * Random programs for the GameCube's CPU (tests/gekko-jit.spec.ts). Like
 * n64_cpu_gen.ts: the whole instruction set evenly, registers that point at
 * memory, and values where behavior changes.
 *
 * ゲームキューブの CPU 用のランダムなプログラム（tests/gekko-jit.spec.ts）。
 * n64_cpu_gen.ts と同様に、命令セット全体をまんべんなく使い、一部のレジスタには
 * メモリを指させ、動作が変わる境目の値を使う。
 */

import * as A from "../src/cores/gamecube/bench/asm";
import { FPR, GPR, GQR0, RAM, RAM_MASK, SPR } from "../src/cores/gamecube/memory";
import type { Gekko } from "../src/cores/gamecube/cpu/gekko";
import { Rng } from "./n64_cpu_gen";

export const ENTRY = 0x80003e00; // across a 4 KB page border / 4 KB ページの境界をまたぐ
const WORDS = 400;
const DATA = 0x80100000;

export interface Options {
  /** Percentages. / 割合（%）。 */
  readonly float: number;
  readonly system: number;
  readonly branch: number;
}

// r20-r27 point at data, r28 and r29 at code; r19 is a cache line of code,
// r18 a small index, and r16 an instruction to write there.
// Results only go to r0-r15, so that these keep pointing at something useful.
// r20〜r27 はデータ、r28 と r29 はコードを指す。r19 はコードの
// キャッシュライン、r18 は小さなインデックス、r16 はそこに書き込む命令。結果は
// r0〜r15 にしか入れないので、これらは使える場所を指し続ける。
const pointer = (r: Rng): number => 20 + r.below(8);
const any = (r: Rng): number => (r.below(10) ? r.below(19) : r.below(32));
const dest = (r: Rng): number => r.below(16);

// Second opcodes of group 31: with the result in D (from 522 on, those that also
// report overflow, which aren't compiled), and in A.
// グループ 31 の拡張オペコード。XO_D は結果を D に入れるもの（522 から後ろは
// オーバーフローも報告する命令で、コンパイルされない）、XO_A は結果を A に
// 入れるもの。
const XO_D = [8, 10, 136, 138, 200, 202, 232, 234, 40, 266, 104, 75, 11, 235, 491, 459, 522, 520, 650, 778, 552, 616, 747, 1003, 971];
const XO_A = [24, 536, 792, 824, 26, 28, 60, 124, 284, 316, 412, 444, 476, 922, 954];
// Major opcodes: lwz, lbz, lhz, lha, each with update as well, and lmw; then stw,
// stb, sth, stmw.
// 主オペコード。LOADS は lwz、lbz、lhz、lha と、それぞれのアドレス更新付きの
// 形、そして lmw。STORES は stw、stb、sth、stmw。
const LOADS = [32, 33, 34, 35, 40, 41, 42, 43, 46];
const STORES = [36, 37, 38, 39, 44, 45, 47];

/** A load or store near one of the data pointers. Sometimes not aligned, and
 *  sometimes with any register as its base: then it's rarely in RAM.
 *  データ用ポインタのどれかに近い場所へのロードまたはストア。ときどき境界が
 *  ずれ、ときどき任意のレジスタをベースにする。後者が RAM を指すことはめったに
 *  ない。 */
function memory(r: Rng, op: number, d: number): number {
  const update = (op & 1) === 1 && op !== 47;
  // Not r19, r28 or r29: overwriting code without icbi has no defined result.
  // r19、r28、r29 は使わない。icbi なしでコードを上書きした場合、結果は定義され
  // ていない。
  const base = update || r.below(25) ? pointer(r) : r.below(19);
  const offset = update ? (r.below(17) - 8) * 4 : (r.below(0x200) - 0x100) * 4 + (r.below(12) ? 0 : r.below(4));
  return A.dform(op, d, base, offset);
}

/** An instruction that works on general registers or condition bits.
 *  汎用レジスタまたは条件ビットを扱う命令。 */
export function integer(r: Rng): number {
  const rc = r.below(4) ? 0 : 1;
  switch (r.below(12)) {
    case 0: case 1: return A.xform(31, dest(r), any(r), any(r), r.below(30) ? r.pick(XO_D.slice(0, 16)) : r.pick(XO_D), rc);
    case 2: return A.xform(31, any(r), dest(r), any(r), r.pick(XO_A), rc);
    case 3: return A.dform(r.pick([7, 8, 12, 13, 14, 15]), dest(r), any(r), r.word());
    case 4: return A.dform(r.pick([24, 25, 26, 27, 28, 29]), any(r), dest(r), r.word());
    case 5: return ((r.pick([20, 21, 23]) << 26) | (any(r) << 21) | (dest(r) << 16) | (r.below(32) << 11) | (r.below(1024) << 1) | rc) >>> 0;
    case 6: return A.dform(r.pick([10, 11]), r.below(8) << 2, any(r), r.pick([0, 1, 0xffff, r.word()]));
    case 7: return A.xform(31, r.below(8) << 2, any(r), any(r), r.pick([0, 32]));
    case 8: { // lmw overwrites everything from D up, the pointers too: use stmw instead
              // lmw は D から上をポインタも含めてすべて上書きするので、代わりに stmw を使う
      const op = r.pick(LOADS);
      return op === 46 ? memory(r, 47, 24 + r.below(8)) : memory(r, op, dest(r));
    }
    case 9: return memory(r, r.pick(STORES), any(r));
    case 10: {
      const x = r.pick([23, 87, 279, 343, 151, 215, 407]);
      return A.xform(31, x & 128 ? any(r) : dest(r), pointer(r), 18, x);
    }
    default:
      return r.below(3) ? A.xform(19, r.below(32), r.below(32), r.below(32), r.pick([33, 129, 193, 225, 257, 289, 417, 449]))
        : A.xform(19, r.below(8) << 2, r.below(8) << 2, 0, 0);
  }
}

/** One that works on floating point registers. There are only eight in use, so
 *  that results are used again, in all formats that the compiler knows.
 *  浮動小数点レジスタを扱う命令。使うのは 8 個だけなので、結果が再び使われる。
 *  形式は、コンパイラが扱えるものすべてになる。 */
export function float(r: Rng): number {
  const f = (): number => r.below(8);
  switch (r.below(11)) {
    case 0: case 1: return memory(r, r.pick([48, 49, 50, 51, 52, 53, 54, 55]), f());
    case 2: return A.aform(59, f(), f(), f(), f(), r.pick([18, 20, 21, 24, 25, 28, 29, 30, 31]));
    case 3: return A.aform(63, f(), f(), f(), f(), r.pick([18, 20, 21, 23, 25, 26, 28, 29, 30, 31]));
    case 4: return A.xform(63, f(), 0, f(), r.pick([12, 14, 15, 72, 40, 136, 264]));
    case 5: return A.xform(r.pick([4, 63]), r.below(8) << 2, f(), f(), r.pick([0, 32]));
    case 6: return A.aform(4, f(), f(), f(), f(), r.pick([10, 11, 12, 13, 14, 15, 18, 20, 21, 23, 24, 25, 26, 28, 29, 30, 31]));
    case 7: return A.xform(4, f(), f(), f(), r.pick([72, 40, 136, 264, 528, 560, 592, 624]));
    case 8: return A.xform(4, r.below(8) << 2, f(), f(), r.pick([64, 96]));
    case 9: return A.xform(31, f(), pointer(r), 18, 983); // stfiwx
    default: {
      const update = r.below(4) === 0 ? 1 : 0;
      const offset = update ? (r.below(9) - 4) * 4 : (r.below(200) - 100) * 4 + (r.below(10) ? 0 : r.below(4));
      return ((r.pick([56, 60]) + update) << 26 | f() << 21 | pointer(r) << 16 | r.below(2) << 15 | r.below(8) << 12 | (offset & 0xfff)) >>> 0;
    }
  }
}

/** One or more instructions that belong together.
 *  ひとまとまりになる、1 つ以上の命令。 */
function piece(r: Rng, options: Options): number[] {
  const kind = r.below(100);
  if (kind < options.float) return [float(r)];
  if (kind < options.float + options.system) {
    switch (r.below(9)) {
      case 0: return [A.mtspr(GQR0 + r.below(8), 30)]; // r30: set to a format / r30: 形式の設定
      case 1: return [A.xform(31, dest(r), 0, 0, 19)]; // mfcr
      case 2: return [((31 << 26) | (any(r) << 21) | (r.below(256) << 12) | (144 << 1)) >>> 0]; // mtcrf
      case 3: return [A.xform(31, dest(r), 1, 0, 339)]; // mfxer
      case 4: return [A.mtspr(1, r.below(4) ? 31 : any(r))]; // mtxer, mostly r31 = 0 / mtxer、多くは r31 = 0
      case 5: return [A.xform(31, 0, pointer(r), 18, 1014)]; // dcbz
      // Change an instruction in the line at r19, and say so.
      // r19 のキャッシュラインにある命令を 1 つ書き換え、そのことを知らせる。
      case 6: return [A.stw(16, 0, 19), A.icbi(0, 19)];
      case 7: return [A.mflr(dest(r))];
      default: return [A.xform(31, dest(r), 9, 0, 339)];
    }
  }
  return [integer(r)];
}

/** Write a program. Returns the places it can be started at.
 *  プログラムを書く。戻り値は、実行を始められる場所。 */
export function randomProgram(cpu: Gekko, r: Rng, options: Options): number[] {
  const code: number[] = [];
  const starts: number[] = [];
  /** Jumps to fill in once it's known where everything is.
   *  すべての位置が決まった後で埋めるジャンプ。 */
  const jumps: { at: number; make: (n: number) => number }[] = [];
  /** Functions so small that the compiler makes them part of their callers.
   *  Some return early, some skip an instruction or two.
   *  コンパイラが呼び出し側に取り込むほど小さい関数。途中で戻るものや、命令を 1
   *  つか 2 つ飛ばすものもある。 */
  const small: number[] = [];
  for (let i = 0; i < 12; i++) {
    small.push(code.length);
    starts.push(code.length);
    for (let n = r.below(7); n > 0; n--) {
      code.push(...piece(r, options));
      if (r.below(4) === 0) code.push(A.xform(19, r.pick([12, 4]), r.below(32), 0, 16));
      if (r.below(4) === 0) code.push(A.bc(r.pick([12, 4]), r.below(32), 2), integer(r));
    }
    code.push(A.BLR);
  }
  while (code.length < WORDS) {
    starts.push(code.length);
    if (r.below(100) >= options.branch) {
      code.push(...piece(r, options));
      continue;
    }
    const jump = (make: (n: number) => number): void => {
      jumps.push({ at: code.length, make });
      code.push(0);
    };
    const bit = r.below(32);
    switch (r.below(14)) {
      case 12: case 13: code.push(A.bl(r.pick(small) - code.length)); break;
      case 0: jump(A.b); break;
      case 1: case 2: jump(A.bl); break;
      case 3: code.push(A.BLR); break;
      case 4: code.push(A.mtctr(28), r.pick([A.BCTR, A.BCTRL])); break;
      case 5: code.push(A.mtlr(29), A.BLR + (r.below(4) ? 0 : 1)); break;
      case 6: jump((n) => A.bc(r.pick([16, 18, 0, 2, 8, 10]), bit, n)); break;
      case 7: code.push(A.xform(19, r.pick([12, 4]), bit, 0, 16)); break; // beqlr and so on / beqlr など
      case 8: { // compare, then branch on it / 比較し、その結果で分岐する
        const field = r.below(8);
        code.push(r.below(2) ? A.cmpw(any(r), any(r), field) : A.fcmpo(r.below(8), r.below(8), field));
        jump((n) => A.bc(r.pick([12, 4]), 4 * field + r.below(4), n));
        break;
      }
      default: jump((n) => A.bc(r.pick([12, 4]), bit, n));
    }
  }
  for (const { at, make } of jumps) code[at] = make(r.pick(starts) - at);
  code.push(A.b(-code.length));
  // A line that the program overwrites: nothing but additions.
  // プログラムが上書きするキャッシュライン。中身は加算だけ。
  while (code.length % 8) code.push(A.NOP);
  const line = code.length;
  for (let i = 0; i < 7; i++) code.push(A.addi(3 + i, 3 + i, i));
  code.push(A.BLR);
  starts.push(line);
  cpu.mem.u32.set(code, (RAM + (ENTRY & RAM_MASK)) >> 2);
  for (let i = 0; i < 0x4000; i++) cpu.mem.u32[((RAM + (DATA & RAM_MASK)) >> 2) + i] = r.word();
  return starts.map((n) => ENTRY + 4 * n);
}

/** Limits of the integers that psq_st makes, ties, numbers that are too small or
 *  too large for a single, or that a single rounds.
 *  psq_st が作る整数の限界、ちょうど中間の値、単精度には小さすぎる数と大き
 *  すぎる数、単精度にすると丸められる数。 */
const FLOATS = [0, -0, 1, -1, 0.5, 1.5, 2.5, 255, 256, 32767.5, -32769, 1e10, -1e10, 2 ** 31, -(2 ** 31), 1e-40, 1e300, 3e38,
  Infinity, -Infinity, NaN, 1.0000001, 16777217];

/** Every register, and where to go on.
 *  すべてのレジスタと、次に実行する場所を設定する。 */
export function randomRegisters(cpu: Gekko, r: Rng, starts: readonly number[]): void {
  const { i32, u32, f64 } = cpu.mem;
  for (let i = 0; i < 19; i++) i32[(GPR >> 2) + i] = r.word();
  i32[(GPR >> 2) + 16] = A.addi(3 + r.below(8), 3, r.below(100));
  i32[(GPR >> 2) + 18] = r.below(64) * 4;
  for (let i = 20; i < 28; i++) i32[(GPR >> 2) + i] = DATA + 0x4000 + r.below(0x1000) * 4;
  // Some of them at things that aren't RAM.
  // 一部には、RAM ではないものを指させる。
  if (r.below(3) === 0) i32[(GPR >> 2) + 27] = r.pick([0xcc008000, 0xe0000400, DATA + 0x4001, 0xc0104000]);
  // And some in RAM, but not at a multiple of 4.
  // RAM を指すが、4 の倍数ではないものも混ぜる。
  for (let i = 24; i < 27; i++) if (r.below(3) === 0) i32[(GPR >> 2) + i] += r.pick([1, 2, 2, 3]);
  i32[(GPR >> 2) + 19] = starts[starts.length - 1];
  i32[(GPR >> 2) + 28] = r.pick(starts);
  i32[(GPR >> 2) + 29] = r.pick(starts);
  const format = (): number => (r.below(64) << 8) | r.pick([0, 4, 5, 6, 7]);
  i32[(GPR >> 2) + 30] = (format() << 16) | format();
  i32[(GPR >> 2) + 31] = 0;
  for (let i = 0; i < 8; i++) if (r.below(2)) u32[(SPR >> 2) + GQR0 + i] = (format() << 16) | format();
  for (let i = 0; i < 64; i++) {
    f64[(FPR >> 3) + i] = r.below(3) ? Math.fround((r.next() - 2 ** 23) / 2 ** r.below(24)) : r.pick(FLOATS);
  }
  cpu.setSpr(8, r.pick(starts));
  cpu.setSpr(9, r.below(20));
  cpu.setSpr(1, r.below(2) << 29);
  for (let i = 0; i < 8; i++) cpu.setCr(i, r.below(16));
  cpu.pc = r.pick(starts);
}
