/**
 * Have the cases of tests/gamecube_dsp_golden.ts run by Dolphin's DSP, and keep
 * checksums of the results for tests/gamecube-dsp.spec.ts. Says at once where ours
 * is different.
 *
 *   npx esbuild scripts/record-dsp-golden.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs /Applications/Dolphin.app <empty folder> <output file>
 *
 * No program of a game is needed. How it's run: see dolphin.ts. What the main
 * processor does: see dsp-talk.ts.
 *
 * tests/gamecube_dsp_golden.ts のケースを Dolphin の DSP に実行させ、結果の
 * チェックサムを tests/gamecube-dsp.spec.ts のために保存する。こちらと違うところが
 * あれば、その場で表示する。
 *
 *   npx esbuild scripts/record-dsp-golden.ts --bundle --platform=node --format=esm --outfile=<出力先>.mjs
 *   node <出力先>.mjs /Applications/Dolphin.app <空のフォルダ> <出力ファイル>
 *
 * ゲームのプログラムは必要ない。実行のしかたは dolphin.ts を、メインプロセッサがする
 * ことは dsp-talk.ts を参照。
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as A from "../src/cores/gamecube/bench/asm";
import { DspInterpreter } from "../src/cores/gamecube/dsp/interpreter";
import { CASE_WORDS, dspGolden, harness, playCase, sumsOf } from "../tests/gamecube_dsp_golden";
import { toDol } from "../tests/gekko_golden";
import { runOnDolphin } from "./dolphin";
import { Talk } from "./dsp-talk";

const CODE = 0x80004000;
const FLAG = 0x80003f00;
const DONE = 0x600d600d;
const PROGRAM = 0x80300000;
const CASES = 0x80400000;

const [app, folder, output] = process.argv.slice(2);
const golden = dspGolden();
const count = golden.words.length / CASE_WORDS;
/** Words in the console's order. / ワードを本体のバイト順にする。 */
const swapped = (words: Uint16Array): Uint8Array => Buffer.from(Uint8Array.from(new Uint8Array(words.buffer, words.byteOffset, words.byteLength))).swap16();

const talk = new Talk();
const at = 29;
const own = harness();
talk.boot(PROGRAM, own.byteLength, 0x10, false);
talk.load(at, CASES);
talk.repeat(count, () => {
  talk.mailRegister(at);
  talk.hear();
  talk.code.push(A.addi(at, at, 2 * CASE_WORDS));
});
const dol = toDol({
  parts: [[CODE, talk.finish(FLAG, DONE)], [PROGRAM, swapped(own)], [CASES, swapped(golden.words)]], entry: CODE,
} as Parameters<typeof toDol>[0]);

const settings: [string, string][] = [["Core", "CPUCore = 1"], ["Core", "DSPHLE = False"], ["DSP", "EnableJIT = False"], ["DSP", "DSPThread = False"]];
const started = Date.now();
const raw = await runOnDolphin({ app, folder, program: dol, settings, flag: FLAG, done: DONE, seconds: 180 }, (gdb) => gdb.read(CASES, golden.words.byteLength));
writeFileSync(join(folder, "results.bin"), raw); // for finding out what is wrong / 何が違うかを調べるため
raw.swap16();
const theirs = new Uint16Array(raw.length / 2);
new Uint8Array(theirs.buffer).set(raw);
console.log(`${count} cases, ${((Date.now() - started) / 1000).toFixed(1)} s`);

const dsp = new DspInterpreter();
const ours = golden.words.slice();
for (let i = 0; i < count; i++) playCase(dsp, ours.subarray(CASE_WORDS * i, CASE_WORDS * (i + 1)));
const [a, b] = [sumsOf(golden, ours), sumsOf(golden, theirs)];
const different = golden.groups.filter((_, i) => a[i] !== b[i]).map((g) => g.name);
console.log(different.length ? `DIFFERENT, ${different.length} of ${golden.groups.length}: ${different.join(" | ")}` : "ours does exactly the same");
writeFileSync(output, Buffer.from(b.buffer));
