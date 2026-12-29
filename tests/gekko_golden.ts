/**
 * A GameCube program that tries out the processor: is the interpreter right?
 *
 * tests/gekko-jit.spec.ts shows that compiler and interpreter agree. That says
 * nothing about a mistake in both. So here is a program that can run anywhere,
 * on Dolphin or on a real console: it loads registers from a table, executes
 * one instruction, stores all registers, and goes on to the next line of the
 * table. scripts/record-gekko-golden.ts runs it on Dolphin and keeps the
 * results; gekko-golden.spec.ts runs it on the interpreter and compares.
 *
 * A line of the table is 256 bytes, and so is one of the results:
 *
 *     0  the instruction
 *     4  CR, XER, CTR
 *    16  r3 to r12
 *    56  GQR0; in the results, the upper half of `mffs`
 *    60  FPSCR
 *    64  64 bytes of memory for loads and stores
 *   128  f1 to f8, two doubles each
 *
 * プロセッサを試すゲームキューブ用のプログラム。インタプリタが正しいかどうかを
 * 調べる。
 *
 * tests/gekko-jit.spec.ts で分かるのは、コンパイラとインタプリタが一致すること
 * までで、両方にある誤りは見つからない。そこで、Dolphin でも実機でも動く
 * プログラムを用意した。表からレジスタに値を読み込み、命令を 1 つ実行し、すべて
 * のレジスタを保存して、表の次の行へ進む。scripts/record-gekko-golden.ts が
 * Dolphin で動かして結果を保存し、gekko-golden.spec.ts がインタプリタで動かして
 * 比較する。
 *
 * 表の 1 行は 256 バイトで、結果の 1 行も同じ。
 *
 *     0  命令
 *     4  CR、XER、CTR
 *    16  r3〜r12
 *    56  GQR0。結果では `mffs` の上位半分
 *    60  FPSCR
 *    64  ロードとストアに使う 64 バイトのメモリ
 *   128  f1〜f8、それぞれ倍精度の数 2 つ
 */

import * as A from "../src/cores/gamecube/bench/asm";
import { Rng } from "./n64_cpu_gen";

export const LINE = 256;
const CODE = 0x80004000;
export const TABLE = 0x80100000;
export const RESULTS = 0x80800000;
/** Becomes DONE when all is finished. / すべて終わると DONE になる。 */
export const FLAG = 0x80003f00;
export const DONE = 0x600d600d;
/** The memory that instructions under test work on. / テスト対象の命令が使うメモリ。 */
const PLAYGROUND = 0x80003f40;

const GQR0 = 912;
/** The usual shape: major opcode, three registers, second opcode.
 *  一般的な形式: 主オペコード、レジスタ 3 つ、拡張オペコード。 */
const f = (op: number, d: number, a: number, b: number, x: number): number => A.xform(op, d, a, b, x);

/** The program. Registers of its own are r26 and up, r0 and f0.
 *  プログラム本体。自分のために使うレジスタは、r26 以上、r0、f0。 */
function program(lines: number): number[] {
  const [input, output, count, slot, play] = [28, 29, 30, 31, 27];
  const code: number[] = [];
  const address = (r: number, v: number): void => void code.push(A.lis(r, v >>> 16), A.ori(r, r, v & 0xffff));
  address(input, TABLE);
  address(output, RESULTS);
  address(count, lines);
  address(play, PLAYGROUND);
  address(slot, 0); // filled in below, once it's known where that is / 場所が決まってから下で埋める
  const fix = code.length - 2;
  const top = code.length;
  // Put the instruction where it will be executed. The processor may have
  // the old one in its instruction cache, and the new one is still in the
  // data cache: write that back, drop the other, and wait for both. (dcbst,
  // sync, icbi, sync, isync.)
  // 命令を実行する場所に置く。プロセッサの命令キャッシュには前の命令が残って
  // いるかもしれず、新しい命令はまだデータキャッシュの中にある。そこで、新しい
  // ほうを書き戻し、前のほうを捨て、両方が終わるのを待つ。（dcbst、sync、icbi、
  // sync、isync）
  code.push(A.lwz(0, 0, input), A.stw(0, 0, slot), f(31, 0, 0, slot, 54), 0x7c0004ac, A.icbi(0, slot), 0x7c0004ac, 0x4c00012c);
  for (let i = 0; i < 64; i += 4) code.push(A.lwz(0, 64 + i, input), A.stw(0, i, play));
  for (let i = 0; i < 8; i++) {
    const at = 128 + 16 * i;
    code.push(A.dform(50, 1 + i, input, at), A.dform(50, 0, input, at + 8)); // lfd: ps0, and what becomes ps1
                                                                             // lfd: ps0 と、ps1 になる値
    code.push(f(4, 1 + i, 1 + i, 0, 528)); // ps_merge00
  }
  code.push(A.dform(50, 0, input, 56), ((63 << 26) | (0xff << 17) | (711 << 1)) >>> 0); // mtfsf
  code.push(A.lwz(0, 56, input), A.mtspr(GQR0, 0));
  code.push(A.lwz(0, 12, input), A.mtctr(0), A.lwz(0, 8, input), A.mtspr(1, 0));
  code.push(A.lwz(0, 4, input), ((31 << 26) | (0xff << 12) | (144 << 1)) >>> 0); // mtcrf
  for (let r = 3; r <= 12; r++) code.push(A.lwz(r, 16 + 4 * (r - 3), input));
  const at = CODE + 4 * code.length;
  code[fix] = A.lis(slot, at >>> 16);
  code[fix + 1] = A.ori(slot, slot, at & 0xffff);
  code.push(A.NOP);
  for (let r = 3; r <= 12; r++) code.push(A.stw(r, 16 + 4 * (r - 3), output));
  code.push(f(31, 3, 0, 0, 19), A.stw(3, 4, output)); // mfcr
  code.push(f(31, 3, 1, 0, 339), A.stw(3, 8, output), f(31, 3, 9, 0, 339), A.stw(3, 12, output)); // mfxer, mfctr
  code.push(f(63, 0, 0, 0, 583), A.dform(54, 0, output, 56)); // mffs, stfd
  for (let i = 0; i < 8; i++) {
    const to = 128 + 16 * i;
    code.push(A.dform(54, 1 + i, output, to), f(4, 0, 1 + i, 1 + i, 624), A.dform(54, 0, output, to + 8)); // ps_merge11
  }
  for (let i = 0; i < 64; i += 4) code.push(A.lwz(0, i, play), A.stw(0, 64 + i, output));
  code.push(A.lwz(0, 0, input), A.stw(0, 0, output));
  code.push(A.addi(input, input, LINE), A.addi(output, output, LINE), A.addi(count, count, -1), A.cmpwi(count, 0));
  code.push(A.bf(A.EQ, top - code.length));
  address(3, FLAG);
  address(0, DONE);
  code.push(A.stw(0, 0, 3), A.b(0));
  return code;
}

// ---- instructions / 命令 -----------------------------------------------------------

type Make = (r: Rng) => number;
const g = (r: Rng): number => 3 + r.below(8); //  a general register, not the two for addresses
                                              //  汎用レジスタ。アドレス用の 2 つは除く
const p = (r: Rng): number => 1 + r.below(8); //  a floating point register / 浮動小数点レジスタ
const BASE = 11;
const INDEX = 12;

/** Everything the interpreter knows, except jumps (which the program itself
 *  and gekko-jit.spec.ts are full of) and privileged instructions.
 *  インタプリタが扱う命令すべて。ただし、ジャンプ（このプログラム自体と
 *  gekko-jit.spec.ts に多数ある）と特権命令は除く。 */
export const INSTRUCTIONS: readonly (readonly [name: string, make: Make])[] = (() => {
  const all: [string, Make][] = [];
  const add = (name: string, make: Make): void => void all.push([name, make]);
  const dot = (r: Rng): number => r.below(2);

  const immediate = { mulli: 7, subfic: 8, addic: 12, "addic.": 13, addi: 14, addis: 15, ori: 24, oris: 25, xori: 26, xoris: 27, "andi.": 28, "andis.": 29 };
  for (const [name, op] of Object.entries(immediate)) add(name, (r) => A.dform(op, g(r), g(r), r.below(65536)));
  add("cmplwi", (r) => A.cmplwi(g(r), r.below(65536), r.below(8)));
  add("cmpwi", (r) => A.cmpwi(g(r), r.below(65536), r.below(8)));
  add("cmpw", (r) => A.cmpw(g(r), g(r), r.below(8)));
  add("cmplw", (r) => f(31, r.below(8) << 2, g(r), g(r), 32));
  for (const [name, op] of Object.entries({ rlwimi: 20, rlwinm: 21, rlwnm: 23 })) {
    add(name, (r) => ((op << 26) | (g(r) << 21) | (g(r) << 16) | ((op === 23 ? g(r) : r.below(32)) << 11) | (r.below(1024) << 1) | dot(r)) >>> 0);
  }
  const arithmetic = {
    subfc: 8, addc: 10, subfe: 136, adde: 138, subfze: 200, addze: 202, subfme: 232, addme: 234, subf: 40, add: 266, neg: 104,
    mullw: 235, divw: 491, divwu: 459,
  };
  const oneOperand = new Set(["subfze", "addze", "subfme", "addme", "neg"]);
  for (const [name, x] of Object.entries(arithmetic)) {
    for (const o of [0, 512]) add(o ? `${name}o` : name, (r) => A.xform(31, g(r), g(r), oneOperand.has(name) ? 0 : g(r), x + o, dot(r)));
  }
  for (const [name, x] of Object.entries({ mulhw: 75, mulhwu: 11 })) add(name, (r) => A.xform(31, g(r), g(r), g(r), x, dot(r)));
  const logic = { slw: 24, srw: 536, sraw: 792, and: 28, andc: 60, nor: 124, eqv: 284, xor: 316, orc: 412, or: 444, nand: 476 };
  for (const [name, x] of Object.entries(logic)) add(name, (r) => A.xform(31, g(r), g(r), g(r), x, dot(r)));
  add("srawi", (r) => A.xform(31, g(r), g(r), r.below(32), 824, dot(r)));
  for (const [name, x] of Object.entries({ cntlzw: 26, extsh: 922, extsb: 954 })) add(name, (r) => A.xform(31, g(r), g(r), 0, x, dot(r)));
  for (const [name, x] of Object.entries({ crnor: 33, crandc: 129, crxor: 193, crnand: 225, crand: 257, creqv: 289, crorc: 417, cror: 449 })) {
    add(name, (r) => f(19, r.below(32), r.below(32), r.below(32), x));
  }
  add("mcrf", (r) => f(19, r.below(8) << 2, r.below(8) << 2, 0, 0));
  add("mtcrf", (r) => ((31 << 26) | (g(r) << 21) | (r.below(256) << 12) | (144 << 1)) >>> 0);
  add("mfcr", (r) => f(31, g(r), 0, 0, 19));
  add("mtxer", (r) => A.mtspr(1, g(r)));

  // Memory. BASE points into the playground, and offsets are small.
  // メモリ。BASE は PLAYGROUND の中を指し、オフセットは小さい。
  const near = (r: Rng, align: number): number => (r.below(40 / align) * align - 16) & 0xffff;
  const loads: [string, number, number][] = [["lwz", 32, 1], ["lbz", 34, 1], ["stw", 36, 1], ["stb", 38, 1], ["lhz", 40, 1], ["lha", 42, 1], ["sth", 44, 1]];
  for (const [name, op, align] of loads) {
    add(name, (r) => A.dform(op, g(r), BASE, near(r, align)));
    add(`${name}u`, (r) => A.dform(op + 1, g(r), BASE, near(r, align)));
    add(`${name}x`, (r) => f(31, g(r), BASE, INDEX, 32 * (op - 32) + 23));
  }
  for (const [name, op] of [["lfs", 48], ["lfd", 50], ["stfs", 52], ["stfd", 54]] as const) {
    add(name, (r) => A.dform(op, p(r), BASE, near(r, 4)));
    add(`${name}u`, (r) => A.dform(op + 1, p(r), BASE, near(r, 4)));
    add(`${name}x`, (r) => f(31, p(r), BASE, INDEX, 32 * (op - 32) + 23));
  }
  add("stfiwx", (r) => f(31, p(r), BASE, INDEX, 983));
  add("lwbrx", (r) => f(31, g(r), BASE, INDEX, 534));
  add("dcbz", () => f(31, 0, BASE, INDEX, 1014));
  const quantized = (op: number) => (r: Rng): number => ((op << 26) | (p(r) << 21) | (BASE << 16) | (dot(r) << 15) | (near(r, 4) & 0xfff)) >>> 0;
  for (const [name, op] of [["psq_l", 56], ["psq_lu", 57], ["psq_st", 60], ["psq_stu", 61]] as const) add(name, quantized(op));

  // Floating point. (A-form: D, A, B, C.)
  // 浮動小数点。（A 形式: D、A、B、C）
  const fp = (op: number, x: number, b: boolean, c: boolean) => (r: Rng): number => A.aform(op, p(r), p(r), b ? p(r) : 0, c ? p(r) : 0, x);
  const alone = (op: number, x: number) => (r: Rng): number => f(op, p(r), 0, p(r), x);
  for (const [op, end] of [[59, "s"], [63, ""]] as const) {
    add(`fdiv${end}`, fp(op, 18, true, false));
    add(`fsub${end}`, fp(op, 20, true, false));
    add(`fadd${end}`, fp(op, 21, true, false));
    add(`fmul${end}`, fp(op, 25, false, true));
    for (const [name, x] of [["fmsub", 28], ["fmadd", 29], ["fnmsub", 30], ["fnmadd", 31]] as const) add(name + end, fp(op, x, true, true));
  }
  add("fres", alone(59, 24));
  add("frsqrte", alone(63, 26));
  add("fsel", fp(63, 23, true, true));
  for (const [name, x] of Object.entries({ frsp: 12, fctiw: 14, fctiwz: 15, fmr: 72, fneg: 40, fnabs: 136, fabs: 264 })) add(name, alone(63, x));
  add("fcmpu", (r) => f(63, r.below(8) << 2, p(r), p(r), 0));
  add("fcmpo", (r) => f(63, r.below(8) << 2, p(r), p(r), 32));
  for (const [name, x, b, c] of [
    ["ps_sum0", 10, true, true], ["ps_sum1", 11, true, true], ["ps_muls0", 12, false, true], ["ps_muls1", 13, false, true],
    ["ps_madds0", 14, true, true], ["ps_madds1", 15, true, true], ["ps_div", 18, true, false], ["ps_sub", 20, true, false],
    ["ps_add", 21, true, false], ["ps_sel", 23, true, true], ["ps_mul", 25, false, true], ["ps_msub", 28, true, true],
    ["ps_madd", 29, true, true], ["ps_nmsub", 30, true, true], ["ps_nmadd", 31, true, true],
  ] as const) add(name, fp(4, x, b, c));
  add("ps_res", alone(4, 24));
  add("ps_rsqrte", alone(4, 26));
  for (const [name, x] of Object.entries({ ps_mr: 72, ps_neg: 40, ps_nabs: 136, ps_abs: 264 })) add(name, alone(4, x));
  for (const [name, x] of Object.entries({ ps_merge00: 528, ps_merge01: 560, ps_merge10: 592, ps_merge11: 624 })) add(name, (r) => f(4, p(r), p(r), p(r), x));
  for (const [name, x] of Object.entries({ ps_cmpu0: 0, ps_cmpo0: 32, ps_cmpu1: 64, ps_cmpo1: 96 })) add(name, (r) => f(4, r.below(8) << 2, p(r), p(r), x));
  return all;
})();

// ---- the table / 表 ------------------------------------------------------------------

// Numbers where behavior changes: around zero, the limits of 8, 16 and 32
// bits, and shifts by a whole register.
// 動作が変わる境目の数。0 の周辺、8、16、32 ビットの限界、レジスタの幅と同じ量
// のシフト。
const INTEGERS = [0, 1, 2, 31, 32, 33, 63, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe, 0xffffffff];
const FLOATS = [
  0, -0, 1, -1, 0.5, -0.5, 1.5, 2.5, -2.5, 3, 255.5, 65535, -32768.5, 2147483647, -2147483648, 2147483648, 4294967296, 1e10, 3.4028234663852886e38,
  1.1754943508222875e-38, 1.401298464324817e-45, 1e-40, Infinity, -Infinity,
  // where the estimate of 1/x stops being an ordinary number, on both sides
  // 1/x の推定値が普通の数ではなくなる境目。大きい側と小さい側の両方
  2 ** 125, 1.5 * 2 ** 125, 2 ** 126, 1.5 * 2 ** 126, -(2 ** 127), 2 ** -127, 1.5 * 2 ** -128, 2 ** -128, -1.5 * 2 ** -129, 2 ** -129,
];
/** Words that are no numbers when loaded as floats, but may well be data.
 *  float として読み込むと数にならないが、データとしては十分ありうるワード。 */
const NANS = [0x7fc00000, 0xffc00000, 0x7fc12345, 0xffffffff, 0x7f800001, 0xffa00000];
const DOUBLES = [1e300, -1e300, 2.2250738585072014e-308, 5e-324, 1.7976931348623157e308, 3.5e38, 1.0000000000000002];

export interface Golden {
  /** What to load where, as (address, bytes).
   *  何をどこに読み込むか。（アドレス、バイト列）の組。 */
  readonly parts: readonly (readonly [number, Uint8Array])[];
  readonly entry: number;
  readonly lines: number;
  /** Name of the instruction in each line. / 各行の命令の名前。 */
  readonly names: readonly string[];
}

/** `each`: lines per instruction. `fpscr`: what to put there first; 0 is
 *  round to nearest, no exceptions. 4 is "non-IEEE mode", see gekko.ts.
 *  `each`: 命令 1 つあたりの行数。`fpscr`: 最初に設定する値。0 は最近接丸め、
 *  例外なし。4 は「non-IEEE モード」で、gekko.ts を参照。 */
export function goldenProgram(each: number, fpscr = 0): Golden {
  const lines = each * INSTRUCTIONS.length;
  const table = new DataView(new ArrayBuffer(lines * LINE));
  const names: string[] = [];
  const r = new Rng(0x6e6b6f);
  const single = (): number => {
    switch (r.below(4)) {
      case 0: return Math.fround(r.pick(FLOATS));
      case 1: return Math.fround((r.below(20001) - 10000) / 2 ** r.below(12));
      default: return Math.fround((r.next() / 2 ** 32 + 1) * 2 ** (r.below(60) - 30) * (r.below(2) ? 1 : -1));
    }
  };
  const double = (): number => {
    switch (r.below(4)) {
      case 0: return r.pick(DOUBLES);
      case 1: return single();
      default: return (r.next() / 2 ** 32 + r.next() / 2 ** 64 + 1) * 2 ** (r.below(200) - 100) * (r.below(2) ? 1 : -1);
    }
  };
  for (let i = 0; i < lines; i++) {
    const [name, make] = INSTRUCTIONS[i % INSTRUCTIONS.length];
    names.push(name);
    const at = i * LINE;
    const op = make(r);
    table.setUint32(at, op);
    table.setUint32(at + 4, r.next());
    table.setUint32(at + 8, r.below(8) * 2 ** 29);
    table.setUint32(at + 12, r.next());
    for (let k = 3; k <= 12; k++) table.setUint32(at + 16 + 4 * (k - 3), r.below(3) ? r.next() : r.pick(INTEGERS));
    table.setUint32(at + 16 + 4 * (BASE - 3), PLAYGROUND + 24);
    table.setInt32(at + 16 + 4 * (INDEX - 3), 4 * r.below(9) - 16);
    const format = (): number => (r.below(64) << 8) | r.pick([0, 4, 5, 6, 7]);
    table.setUint32(at + 56, format() * 65536 + format());
    table.setUint32(at + 60, fpscr);
    for (let k = 0; k < 64; k += 4) {
      if (r.below(2)) table.setFloat32(at + 64 + k, single());
      else table.setUint32(at + 64 + k, r.below(4) ? r.next() : r.pick(NANS));
    }
    // Doubles only for instructions that are made for them, and for stores
    // of singles, which have to do something with the bits that don't fit.
    // 倍精度の値は、倍精度用の命令と、単精度のストアにだけ使う。単精度のストア
    // は、収まらないビットを何らかの形で処理しなければならない。
    const wide = op >>> 26 === 63 || ((op >>> 26 | 1) === 53 || (op >>> 26 | 1) === 61) && r.below(2) === 1;
    for (let k = 0; k < 16; k++) table.setFloat64(at + 128 + 8 * k, wide && k % 2 === 0 ? double() : single());
  }
  const code = program(lines);
  const bytes = new DataView(new ArrayBuffer(4 * code.length));
  code.forEach((op, i) => bytes.setUint32(4 * i, op));
  return { parts: [[CODE, new Uint8Array(bytes.buffer)], [TABLE, new Uint8Array(table.buffer)]], entry: CODE, lines, names };
}

/**
 * The same as a DOL, the GameCube's format for programs: where in the file
 * up to 7 pieces of code and 11 of data are, where they go in memory, how
 * long they are, and where to start. Everything in big-endian words.
 *
 * 同じ内容を DOL にしたもの。DOL はゲームキューブのプログラムの形式で、最大 7
 * 個のコードと 11 個のデータについて、ファイル内の位置、メモリでの置き場所、長
 * さを記録し、開始アドレスも持つ。すべてビッグエンディアンのワード。
 */
export function toDol({ parts, entry }: Golden): Uint8Array {
  const size = 0x100 + parts.reduce((n, [, b]) => n + ((b.length + 31) & ~31), 0);
  const out = new Uint8Array(size);
  const header = new DataView(out.buffer);
  let at = 0x100;
  parts.forEach(([address, bytes], i) => {
    const place = i === 0 ? 0 : 7 + i - 1; // the first is code / 1 つ目がコード
    header.setUint32(4 * place, at);
    header.setUint32(0x48 + 4 * place, address);
    header.setUint32(0x90 + 4 * place, (bytes.length + 31) & ~31);
    out.set(bytes, at);
    at += (bytes.length + 31) & ~31;
  });
  header.setUint32(0xe0, entry);
  return out;
}

// ---- comparing / 比較 ------------------------------------------------------------------

/** Instructions with a known gap (see gekko.ts) that shows now and then:
 *  multiply-add rounds twice, and psq_st doesn't make tiny numbers zero.
 *  違いがあると分かっている命令（gekko.ts を参照）。違いはときどきしか現れ
 *  ない。積和演算は 2 回丸められ、psq_st はごく小さい数を 0 にしない。 */
export const SOMETIMES_DIFFERENT = /^(fn?m(add|sub)s?|ps_n?m(add|sub)|ps_madds[01]|psq_stu?)$/;

/**
 * One number per line of results, to keep instead of 256 bytes. Left out are
 * FPSCR and what is known to be different: `word` gets the results, one
 * 32-bit number at a time.
 *
 * 結果の 1 行を表す 1 つの数。256 バイトの代わりにこれを保存する。FPSCR と、
 * 違うことが分かっているものは含めない。`word` は結果を 32 ビットずつ取り出す。
 */
export function summaries({ lines, names }: Golden, word: (at: number) => number): Uint32Array {
  const out = new Uint32Array(lines);
  for (let i = 0; i < lines; i++) {
    let hash = 0x811c9dc5;
    for (let at = 0; at < LINE; at += 4) {
      if (at === 56 || at === 60) continue;
      let v = word(i * LINE + at) >>> 0;
      if (at >= 128) {
        // An integer that was negative and rounded to 0 is marked in the
        // unused upper half. Dolphin's own recompiler doesn't do that either.
        // 負の数が 0 に丸められてできた整数には、使われない上位半分に印が付く。
        // これは Dolphin 自身の再コンパイラもしていない。
        if (names[i].startsWith("fctiw") && v === 0xfff80001) v = 0xfff80000;
        // Loading a NaN keeps its bits; here there is only one NaN.
        // NaN をロードしてもビットは変わらない。このコアの NaN は 1 種類だけ。
        if (/^(lfs|psq_l)/.test(names[i])) {
          const high = word(i * LINE + (at & ~7)) & 0x7fffffff;
          if (high >= 0x7ff00000 && (high > 0x7ff00000 || word(i * LINE + (at | 4)) !== 0)) v = at & 4 ? 0 : 0x7ff80000;
        }
      }
      for (let k = 0; k < 32; k += 8) hash = Math.imul(hash ^ ((v >>> k) & 255), 0x01000193); // FNV-1a
    }
    out[i] = hash;
  }
  return out;
}
