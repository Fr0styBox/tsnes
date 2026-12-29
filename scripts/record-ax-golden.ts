/**
 * Have the voices of tests/ax_golden.ts mixed by the original AX program, on
 * Dolphin's exact emulation of the DSP, and keep the results for
 * tests/gamecube-sound.spec.ts.
 *
 *   npx esbuild scripts/record-ax-golden.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs /Applications/Dolphin.app <empty folder> <AX program> <output file>
 *
 * The AX program is Nintendo's, from a disc of your own; it isn't part of
 * this repository and isn't put in the output. Dolphin has free replacements
 * for the DSP's ROMs. How it's run: see dolphin.ts.
 *
 * What runs on it is a small program for the main processor, which does what
 * a game does: put samples into ARAM, start the DSP, hand it the AX program,
 * and send one list after the other. The DSP's side of that conversation, and
 * its registers, are explained in src/cores/gamecube/hw/dsp.ts.
 *
 * tests/ax_golden.ts のボイスを、Dolphin の DSP の正確なエミュレーションの上
 * で、本物の AX プログラムにミックスさせる。結果は tests/gamecube-sound.spec.ts
 * のために保存する。
 *
 *   npx esbuild scripts/record-ax-golden.ts --bundle --platform=node --format=esm --outfile=<出力先>.mjs
 *   node <出力先>.mjs /Applications/Dolphin.app <空のフォルダ> <AX プログラム> <出力ファイル>
 *
 * AX プログラムは任天堂のもので、自分のディスクから取り出す。このリポジトリには
 * 含まれず、出力にも入らない。DSP の ROM については、Dolphin が自由に使える
 * 代替品を持っている。実行のしかたは dolphin.ts を参照。
 *
 * この上で動くのは、メインプロセッサ用の小さなプログラムで、ゲームと同じことを
 * する。サンプルを ARAM に置き、DSP を起動し、AX プログラムを渡し、リストを 1
 * つずつ送る。このやりとりの DSP 側と、そのレジスタについては、
 * src/cores/gamecube/hw/dsp.ts で説明している。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as A from "../src/cores/gamecube/bench/asm";
import { axGolden, CASE, CASES_AT, listAt, LISTS_PER_CASE, playCases, soundOf, sumOf } from "../tests/ax_golden";
import { toDol } from "../tests/gekko_golden";
import { runOnDolphin } from "./dolphin";

/** Where things are in RAM: this program, where it writes DONE at the end, the AX
 *  program, and the samples.
 *  RAM の中での配置。このプログラム、終わったときに DONE を書く場所、AX
 *  プログラム、サンプル。 */
const CODE = 0x80004000;
const FLAG = 0x80003f00;
const DONE = 0x600d600d;
const PROGRAM = 0x80300000;
const SOUNDS = 0x80200000;
/** Addresses of all lists. / 全リストのアドレス。 */
const LISTS = 0x80380000;

const [app, folder, axFile, output] = process.argv.slice(2);
const golden = axGolden();
const ax = readFileSync(axFile);

/** The program, in the assembler of bench/asm.ts: each A.something() is one
 *  instruction. r30: the DSP's registers.
 *  プログラム。bench/asm.ts のアセンブラで書いてあり、A.something()が 1 つの
 *  命令になる。r30: DSP のレジスタ。 */
function program(): Uint8Array {
  const code: number[] = [];
  /** A number of 32 bits into a register, in two halves.
   *  32 ビットの数を、半分ずつレジスタに入れる。 */
  const load = (r: number, v: number): void => void code.push(A.lis(r, v >>> 16), A.ori(r, r, v & 0xffff));
  const [arg, tmp, dsp, list, count] = [3, 4, 30, 29, 28];
  const andi = (a: number, s: number, v: number): number => A.dform(28, s, a, v);
  /** Wait until a bit of a register is as wanted.
   *  レジスタのビットが望みの値になるまで待つ。 */
  const wait = (reg: number, bit: number, set: boolean): void => {
    const top = code.length;
    code.push(A.lhz(tmp, reg, dsp), andi(tmp, tmp, bit));
    code.push((set ? A.bt : A.bf)(A.EQ, top - code.length));
  };
  /** Write 16 bits to a register of the DSP. / DSP のレジスタに 16 ビットを書き込む。 */
  const set = (reg: number, v: number): void => {
    load(tmp, v);
    code.push(A.sth(tmp, reg, dsp));
  };
  /** Mail to the DSP: what is in `arg`, once it has read the last one. The upper
   *  half first; the lower one sends it.
   *  DSP へのメール。DSP が前のメールを読み終えてから、`arg` の中身を送る。上位
   *  の半分を先に書き、下位の半分を書くと送信される。 */
  const send = (): void => {
    wait(0x00, 0x8000, false);
    code.push(A.rlwinm(tmp, arg, 16, 16, 31), A.sth(tmp, 0x00, dsp), A.sth(arg, 0x02, dsp));
  };
  const mail = (v: number): void => {
    load(arg, v);
    send();
  };
  /** Wait for mail from the DSP, and read it. What it says doesn't matter.
   *  DSP からのメールを待って読む。内容は問わない。 */
  const hear = (): void => {
    wait(0x04, 0x8000, true);
    code.push(A.lhz(tmp, 0x06, dsp));
  };

  load(dsp, 0xcc005000);
  // Sounds to ARAM: from where in RAM, to where, how many bytes. The last one
  // starts it, and bit 9 of 0a says that it's still going on.
  // サンプルを ARAM へ送る。RAM のどこから、どこへ、何バイトかを指定する。最後
  // の書き込みで転送が始まり、0a のビット 9 が転送中であることを示す。
  const copy = (reg: number, v: number): void => {
    set(reg, v >>> 16);
    set(reg + 2, v & 0xffff);
  };
  copy(0x20, SOUNDS & 0x1ffffff);
  copy(0x24, 0);
  copy(0x28, golden.aram.length);
  wait(0x0a, 0x0200, false);
  // Start the DSP with its ROM. It asks for a program. The mails say, in pairs:
  // where it is in RAM, where to put it, how long it is, that there are no data
  // to load, and at which of its instructions to begin.
  // DSP を、その ROM から起動する。DSP はプログラムを要求してくる。メールは 2
  // 通で 1 組で、順に、プログラムの RAM 上の場所、置く場所、長さ、読み込む
  // データがないこと、どの命令から始めるかを伝える。
  set(0x0a, 0x0801);
  wait(0x0a, 0x0001, false);
  set(0x0a, 0x0800);
  hear();
  const boot: [number, number][] = [[0x80f3a001, PROGRAM & 0x1ffffff], [0x80f3c002, 0], [0x80f3a002, ax.length], [0x80f3b002, 0], [0x80f3d001, 0x10]];
  for (const [what, v] of boot) {
    mail(what);
    mail(v);
  }
  hear();
  // All lists: say that one comes and where, wait until it's done, say to go on.
  // 全リストを送る。リストが来ることとその場所を伝え、終わるまで待ち、続けて
  // よいと伝える。
  load(list, LISTS - 4);
  load(count, golden.cases.length * LISTS_PER_CASE);
  code.push(A.mtctr(count));
  const top = code.length;
  mail(0xbabe0100); // the list has 256 bytes / リストは 256 バイト
  code.push(A.lwz(arg, 4, list), A.addi(list, list, 4));
  send();
  hear();
  mail(0xcdd10003); // go on / 続行
  code.push(A.bdnz(top - code.length));
  load(arg, FLAG);
  load(tmp, DONE);
  code.push(A.stw(tmp, 0, arg), A.b(0));
  return bytes(code);
}
/** Words as bytes, in the console's order.
 *  ワードを、本体のバイト順でバイト列にする。 */
const bytes = (words: number[]): Uint8Array => {
  const out = Buffer.alloc(4 * words.length);
  words.forEach((w, i) => out.writeUInt32BE(w >>> 0, 4 * i));
  return out;
};

const lists = golden.cases.flatMap((_, i) => Array.from({ length: LISTS_PER_CASE }, (_, k) => listAt(i, k)));
const all = new Uint8Array(golden.cases.length * CASE);
golden.cases.forEach((c, i) => all.set(c.ram, CASE * i));
const dol = toDol({
  parts: [[CODE, program()], [SOUNDS, golden.aram], [PROGRAM, ax], [LISTS, bytes(lists)], [CASES_AT, all]],
  entry: CODE,
} as Parameters<typeof toDol>[0]);

// The DSP's instructions one by one (no "HLE", no compiler), in step with the
// processor.
// DSP の命令を 1 つずつ実行し（"HLE"もコンパイラも使わない）、メインプロセッサ
// と足並みをそろえる。
const settings: [string, string][] = [["Core", "CPUCore = 1"], ["Core", "DSPHLE = False"], ["DSP", "EnableJIT = False"], ["DSP", "DSPThread = False"]];
const started = Date.now();
const results = await runOnDolphin({ app, folder, program: dol, settings, flag: FLAG, done: DONE }, (gdb) => gdb.read(CASES_AT, all.length));
console.log(`${golden.cases.length} cases, ${((Date.now() - started) / 1000).toFixed(1)} s`);
writeFileSync(join(folder, "results.bin"), results); // for finding out what is wrong / 何が違うかを調べるため

// With the same table for the filters as Dolphin, ours must do exactly the same.
// フィルタに Dolphin と同じ表を使えば、このエミュレーターの結果は完全に一致しな
// ければならない。
const rom = readFileSync(join(app, "Contents/Resources/Sys/GC/dsp_coef.bin"));
const filters = Int16Array.from({ length: 3 * 128 * 4 }, (_, i) => rom.readInt16BE(2 * i));
const theirs = golden.cases.map((_, i) => results.subarray(CASE * i, CASE * (i + 1)));
const different = playCases(golden, filters).flatMap((ours, i) =>
  sumOf(golden.cases[i], ours) === sumOf(golden.cases[i], theirs[i]) ? [] : [golden.cases[i].name]);
console.log(different.length ? `DIFFERENT: ${different.join(", ")}` : "ours does exactly the same");

/** The file: a checksum for each case, then the sound of those with filters.
 *  ファイルの中身。ケースごとのチェックサム、続いてフィルタを使うケースの音。 */
const sums = Uint32Array.from(golden.cases.map((c, i) => sumOf(c, theirs[i])));
const sound = golden.cases.flatMap((c, i) => (c.filtered ? [Buffer.from(soundOf(theirs[i]).buffer)] : []));
writeFileSync(output, Buffer.concat([Buffer.from(sums.buffer), ...sound]));
