/**
 * Does our DSP (src/cores/gamecube/dsp/) do what the real one does? Here are
 * small pieces of code, each with registers and memory to start from, all made up
 * at random: every instruction alone, and short programs with loops and calls.
 * scripts/record-dsp-golden.ts has Dolphin's DSP run them, one instruction at a
 * time, and keeps checksums of the results. gamecube-dsp.spec.ts runs them on ours
 * and compares.
 *
 * A case has 256 bytes: the 32 registers before, two pieces of data memory,
 * the code, and the registers afterwards. `harness` is a program for the DSP that
 * fetches a case, sets the registers, jumps to the code, and saves everything. The
 * code ends with a jump back to it.
 *
 * このエミュレーターの DSP（src/cores/gamecube/dsp/）は、本物と同じ動作をするか。
 * ここでは、短いコードと、始めるときのレジスタとメモリを、すべて乱数で作る。命令を
 * 1 つずつ試すものと、ループや呼び出しを含む短いプログラムがある。
 * scripts/record-dsp-golden.ts は、それを Dolphin の DSP に 1 命令ずつ実行させ、結果の
 * チェックサムを保存する。gamecube-dsp.spec.ts は、同じものをこちらで実行して比べ
 * る。
 *
 * 1 つのケースは 256 バイトで、実行前のレジスタ 32 個、データメモリの 2 か所分、
 * コード、実行後のレジスタからなる。`harness` は DSP 用のプログラムで、ケースを取り
 * 込み、レジスタを設定し、コードにジャンプし、すべてを保存する。コードの最後には、
 * そこへ戻るジャンプがある。
 */

import type { DspJit } from "../src/cores/gamecube/dsp/compiler";
import { INSTRUCTIONS, parse, type Row, SECOND_INSTRUCTIONS } from "../src/cores/gamecube/dsp/instructions";
import { DspInterpreter } from "../src/cores/gamecube/dsp/interpreter";
import { R } from "../src/cores/gamecube/dsp/state";
import { checksum } from "../src/cores/gamecube/hw/dsp";
import { Rng } from "./n64_cpu_gen";

/** In words, as the DSP counts. / DSP と同じく、ワード単位。 */
export const CASE_WORDS = 128;
const REGISTERS = 0x00;
const DATA = [0x20, 0x30]; // 16 words each / 16 ワードずつ
const CODE = 0x40;
const RESULT = 0x60;
/** Where that goes in the DSP. The two pieces of data are in different parts of its
 *  RAM (see 'ld in interpreter.ts).
 *  DSP の中での置き場所。2 か所のデータは、RAM の別々の部分に置く
 *  （interpreter.ts の 'ld を参照）。 */
const WINDOWS = [0x0400, 0x0800];
const SLOT = 0x0200;
const SLOT_WORDS = 32;
const AFTER = 0x0100;

export interface DspGroup {
  name: string;
  /** Numbers of its cases, from the first. / ケースの番号。先頭から数える。 */
  from: number;
  count: number;
}
export interface DspGolden {
  groups: DspGroup[];
  /** All cases, one after the other. / すべてのケースを順に並べたもの。 */
  words: Uint16Array;
}

const IS_STACK = (n: number): boolean => n >= R.Calls && n <= R.LoopCount;

/** Make all cases. The same ones every time. / すべてのケースを作る。毎回同じもの
 *  になる。 */
export function dspGolden(perInstruction = 40, programs = 1500): DspGolden {
  const rng = new Rng(20261229);
  const rows = parse(INSTRUCTIONS);
  const seconds = parse(SECOND_INSTRUCTIONS);
  const cases: Uint16Array[] = [];
  const groups: DspGroup[] = [];

  /** Numbers at which something changes are more likely than others.
   *  境目になる数が、ほかの数より出やすいようにする。 */
  const value = (): number => (rng.below(3) ? rng.next() & 0xffff : rng.pick([0, 1, 2, 0x7fff, 0x8000, 0xffff, 0xfffe, 0x4000, 0xc000, 0x3fff, 0x00ff]));
  const start = (): Uint16Array => {
    const c = new Uint16Array(CASE_WORDS);
    for (let i = 0; i < 0x40; i++) c[i] = value();
    for (const n of [0, 1]) if (rng.below(2)) c[R.AcH + n] = c[R.AcM + n] & 0x8000 ? 0xffff : 0; // fits in 32 bits / 32 ビットに収まる
    c[R.Page] = WINDOWS[rng.below(2)] >> 8;
    if (rng.below(2)) c[R.ProdH] = c[R.ProdM] & 0x8000 ? 0xff : 0;
    return c;
  };
  const place = (): number => rng.pick(WINDOWS) + rng.below(16);

  /** Fill in an instruction. `calm`: nothing that changes where addresses point.
   *  命令のフィールドを埋める。`calm`: アドレスの指す場所を変えるものは選ばな
   *  い。 */
  const instruction = (row: Row, second: Row | null, calm: boolean): number[] => {
    const put = (r: Row, name: string, [mask, shift]: [number, number]): number => {
      const isRegister = new RegExp(`\\{reg:${name}\\}`).test(r.text);
      for (;;) {
        const v = rng.next() & (mask >> shift);
        if (isRegister && (IS_STACK(v) || (calm && (v < R.AcH || v === R.Page)))) continue;
        if (r.text.includes(`{io:${name}}`)) return (v & 15) << shift;
        return v << shift;
      }
    };
    let op = row.bits;
    for (const [name, field] of row.fields) op |= put(row, name, field);
    if (second) {
      op |= second.bits;
      for (const [name, field] of second.fields) op |= put(second, name, field);
    }
    if (!row.wide) return [op];
    return [op, row.text.includes("{at:i}") ? place() : value()];
  };

  const name = (row: Row): string => row.text.split(" ")[0];
  /** What changes the order of instructions is only in the programs below, and `si`
   *  only writes to ports.
   *  実行の順序を変える命令は、下のプログラムでだけ使う。`si` はポートにしか書き込
   *  まない。 */
  const FLOW = /^(halt|loopi?|bloopi?|if|j|call|ret|rti|jr|callr|si)(\{|$)/;
  const plain = rows.filter((r) => !FLOW.test(name(r)));

  const end = (c: Uint16Array, code: number[]): void => {
    c.set([...code, 0x029f, AFTER], CODE);
    cases.push(c);
  };
  const single = (row: Row, second: Row | null): void => {
    const c = start();
    const text = row.text + (second?.text ?? "");
    if (/ilrr/.test(text)) for (let i = 0; i < 4; i++) c[R.Ar + i] = SLOT + rng.below(4);
    else if (/@|'(ls|sl)/.test(text)) for (let i = 0; i < 4; i++) c[R.Ar + i] = place();
    end(c, instruction(row, second, false));
  };
  const group = (what: string, count: number, make: () => void): void => {
    groups.push({ name: what, from: cases.length, count });
    for (let i = 0; i < count; i++) make();
  };
  for (const row of plain) group(row.text, perInstruction, () => single(row, null));
  // Second instructions with any first one, so that both write the same register at
  // times.
  // 2 つ目の命令は、いろいろな 1 つ目と組み合わせる。同じレジスタに書き込むことも
  // ある。
  const calculations = plain.filter((r) => r.second);
  for (const second of seconds) {
    if (!second.text) continue;
    group(second.text, 2 * perInstruction, () => {
      let row = rng.pick(calculations);
      while ((second.bits | second.mask) & ~row.second) row = rng.pick(calculations);
      single(row, second);
    });
  }

  // Programs. Addresses stay in their 16 words, as ring buffers.
  // プログラム。アドレスは、リングバッファとして 16 ワードの中にとどまる。
  const calm = plain.filter((r) => !/ilrr|^subarn|^addarn/.test(r.text));
  const program = (): void => {
    const c = start();
    for (let i = 0; i < 4; i++) {
      c[R.Ar + i] = place();
      c[R.Ix + i] = rng.below(32) - 16;
      c[R.Wr + i] = 15;
    }
    const code: number[] = [];
    const here = (): number => SLOT + code.length;
    const one = (): void => {
      const row = rng.pick(calm);
      const fitting = seconds.filter((s) => !((s.bits | s.mask) & ~row.second));
      code.push(...instruction(row, row.second && rng.below(2) ? rng.pick(fitting) : null, true));
    };
    const some = (depth: number): void => {
      for (let n = 1 + rng.below(3); n > 0; n--) {
        if (code.length > SLOT_WORDS - 12) return one();
        const kind = depth < 3 ? rng.below(9) : 8;
        if (kind === 0) { // loopi
          code.push(0x1000 | rng.below(4));
          const at = code.length;
          for (one(); code.length > at + 1; one()) code.length = at; // of one word / 1 ワードのもの
        } else if (kind === 1 || kind === 2) { // bloopi
          code.push(0x1100 | rng.below(4), 0);
          const at = code.length - 1;
          some(depth + 1);
          code.push(0x0000); // a loop can't end with the end of another / ループの終わりが、別のループの終わりと重なってはならない
          code[at] = here() - 1;
        } else if (kind === 3) { // if
          code.push(0x0270 | rng.below(16));
          one();
        } else if (kind === 4) { // j, forward / j。前方へ
          code.push(0x0290 | rng.below(16), 0);
          const at = code.length - 1;
          one();
          code[at] = here();
        } else if (kind === 5) { // call, over the routine to its start / call。ルーチンを飛び越えてから呼ぶ
          code.push(0x029f, 0);
          const at = code.length - 1;
          const routine = here();
          one();
          code.push(0x02d0 | rng.below(16));
          one(); // makes a difference if the program hasn't returned / 戻っていなければ、結果が変わる
          code.push(0x02df);
          code[at] = here();
          code.push(0x02b0 | rng.below(16), routine);
        } else one();
      }
    };
    some(0);
    if (code.length > SLOT_WORDS - 2) return program();
    end(c, code);
  };
  for (let i = 0; i < programs; i += 50) group(`programs ${i}`, 50, program);

  const words = new Uint16Array(cases.length * CASE_WORDS);
  cases.forEach((c, i) => words.set(c, i * CASE_WORDS));
  return { groups, words };
}

// ---- on ours / このエミュレーターで実行する ------------------------------------------

/** Run a case, and write the results into it. `compiled`: with that, not in the
 *  interpreter.
 *  ケースを実行し、結果をその中に書き込む。`compiled`: 指定すれば、インタプリタの代わりに
 *  それを使う。 */
export function playCase(dsp: DspInterpreter, c: Uint16Array, compiled?: DspJit): void {
  dsp.reset();
  dsp.r[R.Sr] &= 0xbfff;
  dsp.data.set(c.subarray(DATA[0], DATA[0] + 16), WINDOWS[0]);
  dsp.data.set(c.subarray(DATA[1], DATA[1] + 16), WINDOWS[1]);
  dsp.code.set(c.subarray(CODE, CODE + SLOT_WORDS), SLOT);
  for (let n = 0; n < 32; n++) if (!IS_STACK(n) && n !== R.Sr) dsp.writeRegister(n, c[REGISTERS + n]);
  dsp.writeRegister(R.Sr, c[REGISTERS + R.Sr]);
  dsp.pc = SLOT;
  compiled?.compileHere();
  for (let steps = 0; dsp.pc !== AFTER && steps < 10000; steps++) (compiled ?? dsp).run(1);
  for (let n = 0; n < 32; n++) c[RESULT + n] = IS_STACK(n) ? 0 : dsp.r[n];
  c.set(dsp.data.subarray(WINDOWS[0], WINDOWS[0] + 16), DATA[0]);
  c.set(dsp.data.subarray(WINDOWS[1], WINDOWS[1] + 16), DATA[1]);
}

// ---- on the real one / 本物で実行する --------------------------------------------------

/**
 * The program that does it on a DSP. The main processor mails the address of a
 * case, and gets a mail when it's done. It begins at 0x10.
 *
 * DSP の上でそれを行うプログラム。メインプロセッサがケースのアドレスをメールで送り、
 * 終わるとメールが返ってくる。0x10 から始まる。
 */
export function harness(): Uint16Array {
  const code = new Uint16Array(0x200);
  let at = 0x10;
  const put = (...words: number[]): void => {
    code.set(words, at);
    at += words.length;
  };
  const [HIGH, LOW, BEFORE, LATER] = [0x0010, 0x0011, 0x0020, 0x0060];
  const lri = (r: number, v: number): void => put(0x0080 | r, v);
  const lr = (r: number, from: number): void => put(0x00c0 | r, from);
  const sr = (to: number, r: number): void => put(0x00e0 | r, to);
  const SET16 = 0x8e00;
  const [AC0M, AC1M] = [R.AcM, R.AcM + 1];
  /** Copy between a case and the DSP. `how`: 1 from the DSP, 2 instructions.
   *  ケースと DSP の間のコピー。`how`: 1 は DSP から、2 は命令メモリ。 */
  const dma = (offset: number, address: number, count: number, how: number): void => {
    lr(AC1M, HIGH);
    sr(0xffce, AC1M);
    lr(AC1M, LOW);
    put(0x0360, 2 * offset); // ori ac1.m
    sr(0xffcf, AC1M);
    lri(AC1M, address);
    sr(0xffcd, AC1M);
    lri(AC1M, how);
    sr(0xffc9, AC1M);
    lri(AC1M, 2 * count);
    sr(0xffcb, AC1M);
    const wait = at;
    lr(AC1M, 0xffc9);
    put(0x03a0, 4, 0x029c, wait); // andf ac1.m, jlnz
  };
  const start = at;
  put(SET16);
  const poll = at;
  lr(AC0M, 0xfffe);
  put(0x02c0, 0x8000, 0x029c, poll); // andcf ac0.m, jlnz
  put(0x0240, 0x7fff); // andi ac0.m
  sr(HIGH, AC0M);
  lr(AC0M, 0xffff);
  sr(LOW, AC0M);
  dma(REGISTERS, BEFORE, 32, 0);
  dma(DATA[0], WINDOWS[0], 16, 0);
  dma(DATA[1], WINDOWS[1], 16, 0);
  dma(CODE, SLOT, SLOT_WORDS, 2);
  for (let n = 0; n < 32; n++) if (!IS_STACK(n) && n !== R.Sr) lr(n, BEFORE + n);
  lr(R.Sr, BEFORE + R.Sr);
  put(0x029f, SLOT);
  if (at > AFTER) throw new Error("harness too long");
  at = AFTER;
  sr(LATER + R.Sr, R.Sr);
  put(SET16);
  for (let n = 0; n < 32; n++) if (!IS_STACK(n) && n !== R.Sr) sr(LATER + n, n);
  dma(RESULT, LATER, 32, 1);
  dma(DATA[0], WINDOWS[0], 16, 1);
  dma(DATA[1], WINDOWS[1], 16, 1);
  const full = at;
  lr(AC0M, 0xfffc);
  put(0x02a0, 0x8000, 0x029c, full); // andf ac0.m, jlnz
  lri(AC0M, 0x8000);
  sr(0xfffc, AC0M);
  sr(0xfffd, AC0M);
  put(0x029f, start);
  if (at > SLOT) throw new Error("harness too long");
  return code;
}

/** A checksum for each group. The stacks aren't saved, so what's in their places
 *  isn't looked at.
 *  グループごとのチェックサム。スタックは保存されないので、その場所の値は見ない。 */
export function sumsOf(golden: DspGolden, words: Uint16Array): Uint32Array {
  return Uint32Array.from(golden.groups.map(({ from, count }) => {
    const all = words.slice(CASE_WORDS * from, CASE_WORDS * (from + count));
    for (let i = 0; i < count; i++) all.fill(0, CASE_WORDS * i + RESULT + R.Calls, CASE_WORDS * i + RESULT + R.LoopCount + 1);
    return checksum(new Uint8Array(all.buffer));
  }));
}
