/**
 * A few PowerPC instructions as functions, for tests and benchmark programs.
 * Named as in assembly language, with the operands in the same order. Each
 * returns the 32-bit number that the processor reads.
 *
 * All instructions have the same size, and similar ones have their parts in the
 * same places. The manual calls such a group a "form":
 *
 *           31    26 25  21 20  16 15  11 10         1 0
 *   D-form  opcode | D    | A    |  constant, 16 bits     lwz r3, 8(r4)
 *   X-form  opcode | D    | A    | B    | more opcode |Rc add r3, r4, r5
 *   A-form  opcode | D    | A    | B    | C   | more  |Rc fmadds fD, fA, fC, fB
 *
 * D is where the result goes, A and B (and C) are registers to calculate with,
 * and Rc asks for the result to be compared with 0 as well. Instructions that
 * store something have it in the place of D. Those that calculate with bits
 * (or, rlwinm...) have result and first operand the other way round, which is
 * why their functions name the parameters (a, s).
 *
 * PowerPC の命令をいくつか、関数にしたもの。テストと、速度を測るプログラムで
 * 使う。名前はアセンブリ言語と同じで、オペランドの順序も同じ。どの関数も、
 * プロセッサが読む 32 ビットの数を返す。
 *
 * 命令の長さはすべて同じで、似た命令どうしは各部分が同じ位置にある。このような
 * 分類を、マニュアルでは「形式」（form）と呼ぶ。
 *
 *           31    26 25  21 20  16 15  11 10         1 0
 *   D-form  opcode | D    | A    |  定数（16 ビット）     lwz r3, 8(r4)
 *   X-form  opcode | D    | A    | B    | opcode 続き |Rc add r3, r4, r5
 *   A-form  opcode | D    | A    | B    | C   | 続き  |Rc fmadds fD, fA, fC, fB
 *
 * D は結果の書き込み先、A と B（と C）は計算に使うレジスタ。Rc を 1 にすると、
 * 結果を 0 とも比較する。ストア命令では、書き込む値のレジスタが D の位置に
 * 入る。ビット演算の命令（or、rlwinm など）では、結果と第 1 オペランドの位置が
 * 逆になる。それらの関数の引数名が(a, s)なのはそのため。
 */

/** D, A, 16-bit constant: addi, lwz, stw...
 *  D、A、16 ビットの定数: addi、lwz、stw など。 */
export const dform = (op: number, d: number, a: number, imm: number): number =>
  ((op << 26) | (d << 21) | (a << 16) | (imm & 0xffff)) >>> 0;
/** D, A, B and an extended opcode: add, lwzx...
 *  D、A、B、拡張オペコード: add、lwzx など。 */
export const xform = (op: number, d: number, a: number, b: number, x: number, rc = 0): number =>
  ((op << 26) | (d << 21) | (a << 16) | (b << 11) | (x << 1) | rc) >>> 0;
/** D, A, B, C: multiply-add and relatives. / D、A、B、C: 積和演算とその仲間。 */
export const aform = (op: number, d: number, a: number, b: number, c: number, x: number): number =>
  ((op << 26) | (d << 21) | (a << 16) | (b << 11) | (c << 6) | (x << 1)) >>> 0;

export const addi = (d: number, a: number, v: number): number => dform(14, d, a, v);
export const li = (d: number, v: number): number => dform(14, d, 0, v);
export const lis = (d: number, v: number): number => dform(15, d, 0, v);
export const ori = (a: number, s: number, v: number): number => dform(24, s, a, v);
export const lwz = (d: number, v: number, a: number): number => dform(32, d, a, v);
export const lbz = (d: number, v: number, a: number): number => dform(34, d, a, v);
export const stw = (d: number, v: number, a: number): number => dform(36, d, a, v);
export const stwu = (d: number, v: number, a: number): number => dform(37, d, a, v);
export const stb = (d: number, v: number, a: number): number => dform(38, d, a, v);
export const lhz = (d: number, v: number, a: number): number => dform(40, d, a, v);
export const sth = (d: number, v: number, a: number): number => dform(44, d, a, v);
export const lfs = (d: number, v: number, a: number): number => dform(48, d, a, v);
export const stfs = (d: number, v: number, a: number): number => dform(52, d, a, v);
export const cmpwi = (a: number, v: number, field = 0): number => dform(11, field << 2, a, v);
export const cmplwi = (a: number, v: number, field = 0): number => dform(10, field << 2, a, v);
export const cmpw = (a: number, b: number, field = 0): number => xform(31, field << 2, a, b, 0);
export const add = (d: number, a: number, b: number): number => xform(31, d, a, b, 266);
export const subf = (d: number, a: number, b: number): number => xform(31, d, a, b, 40);
export const mullw = (d: number, a: number, b: number): number => xform(31, d, a, b, 235);
export const mr = (a: number, s: number): number => xform(31, s, a, s, 444);
export const and = (a: number, s: number, b: number): number => xform(31, s, a, b, 28);
export const or = (a: number, s: number, b: number): number => xform(31, s, a, b, 444);
export const xor = (a: number, s: number, b: number): number => xform(31, s, a, b, 316);
export const lwzx = (d: number, a: number, b: number): number => xform(31, d, a, b, 23);
export const lfsx = (d: number, a: number, b: number): number => xform(31, d, a, b, 535);
export const rlwinm = (a: number, s: number, sh: number, mb: number, me: number): number =>
  ((21 << 26) | (s << 21) | (a << 16) | (sh << 11) | (mb << 6) | (me << 1)) >>> 0;
export const srawi = (a: number, s: number, sh: number): number => xform(31, s, a, sh, 824);
export const mflr = (d: number): number => xform(31, d, 8, 0, 339);
export const mtlr = (d: number): number => xform(31, d, 8, 0, 467);
export const mtctr = (d: number): number => xform(31, d, 9, 0, 467);
export const mtspr = (n: number, d: number): number => xform(31, d, n & 31, n >> 5, 467);
export const icbi = (a: number, b: number): number => xform(31, 0, a, b, 982);
export const fadds = (d: number, a: number, b: number): number => aform(59, d, a, b, 0, 21);
export const fsubs = (d: number, a: number, b: number): number => aform(59, d, a, b, 0, 20);
export const fmuls = (d: number, a: number, c: number): number => aform(59, d, a, 0, c, 25);
export const fmadds = (d: number, a: number, c: number, b: number): number => aform(59, d, a, b, c, 29);
export const fcmpo = (a: number, b: number, field = 0): number => xform(63, field << 2, a, b, 32);
/** Paired singles in RAM as floats are GQR 0's format, by convention.
 *  RAM 上のペアードシングル（paired singles）を float のまま読み書きする形式
 *  は、慣習として GQR 0 に入っている。 */
export const psq_l = (d: number, v: number, a: number, one = 0, gqr = 0): number =>
  ((56 << 26) | (d << 21) | (a << 16) | (one << 15) | (gqr << 12) | (v & 0xfff)) >>> 0;
export const psq_st = (d: number, v: number, a: number, one = 0, gqr = 0): number =>
  ((60 << 26) | (d << 21) | (a << 16) | (one << 15) | (gqr << 12) | (v & 0xfff)) >>> 0;
export const ps = (d: number, a: number, b: number, c: number, x: number): number => aform(4, d, a, b, c, x);

export const BLR = 0x4e800020;
export const BCTR = 0x4e800420;
export const BCTRL = 0x4e800421;
export const NOP = 0x60000000;
/** Jumps, by distance in instructions. `b` goes there; `bl` also notes in LR
 *  where to come back to, which makes it a call.
 *  ジャンプ。距離は命令数で指定する。`b` はそこへ飛ぶだけ。`bl` は戻り先も LR
 *  に残すので、関数呼び出しになる。 */
export const b = (n: number): number => ((18 << 26) | ((n << 2) & 0x3fffffc)) >>> 0;
export const bl = (n: number): number => (b(n) | 1) >>> 0;
/** With a condition. `bo` says which kind: 12, if a bit is set; 4, if it
 *  isn't; 16, count CTR down by one, and go there if it isn't 0 yet.
 *  条件付きのジャンプ。`bo` は条件の種類。12 はビットが 1 なら、4 はビットが 0
 *  なら飛ぶ。16 は CTR を 1 減らし、まだ 0 でなければ飛ぶ。 */
export const bc = (bo: number, bi: number, n: number): number => dform(16, bo, bi, (n << 2) & 0xfffc);
export const bdnz = (n: number): number => bc(16, 0, n);
/** Branch if a bit of the condition register is set, or if it isn't. These are
 *  the bits that comparing leaves there: less, greater, equal.
 *  条件レジスタのビットが 1 なら分岐（bt）、0 なら分岐（bf）。次の 3 つは比較
 *  命令が結果を残すビットで、順に「より小さい」「より大きい」「等しい」。 */
export const [LT, GT, EQ] = [0, 1, 2];
export const bt = (bit: number, n: number): number => bc(12, bit, n);
export const bf = (bit: number, n: number): number => bc(4, bit, n);
