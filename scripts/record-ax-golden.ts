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
 * and send one list after the other (dsp-talk.ts).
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
 * つずつ送る（dsp-talk.ts）。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as A from "../src/cores/gamecube/bench/asm";
import { axGolden, CASE, CASES_AT, listAt, LISTS_PER_CASE, playCases, soundOf, sumOf } from "../tests/ax_golden";
import { toDol } from "../tests/gekko_golden";
import { runOnDolphin } from "./dolphin";
import { bytes, Talk } from "./dsp-talk";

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

/** Mix all lists. / すべてのリストをミックスさせる。 */
function program(): Uint8Array {
  const talk = new Talk();
  const list = 29;
  talk.fillAram(SOUNDS, golden.aram.length);
  talk.boot(PROGRAM, ax.length, 0x10);
  // For each: say that a list comes and where, wait until it's done, say to go
  // on.
  // リストごとに、リストが来ることとその場所を伝え、終わるまで待ち、続けてよいと
  // 伝える。
  talk.load(list, LISTS);
  talk.repeat(golden.cases.length * LISTS_PER_CASE, () => {
    talk.mail(0xbabe0100); // the list has 256 bytes / リストは 256 バイト
    talk.mailFrom(0, list);
    talk.code.push(A.addi(list, list, 4));
    talk.hear();
    talk.mail(0xcdd10003); // go on / 続行
  });
  return talk.finish(FLAG, DONE);
}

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
