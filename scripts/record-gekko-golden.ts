/**
 * Run the processor test program (tests/gekko_golden.ts) on Dolphin, and
 * keep what it calculated for tests/gekko-golden.spec.ts.
 *
 *   npx esbuild scripts/record-gekko-golden.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs /Applications/Dolphin.app <empty folder> <output file> [lines per instruction] [FPSCR]
 *
 * All results stay in the folder as results.bin; the output file only has a
 * check number per line. How Dolphin is run: see dolphin.ts.
 *
 * FPSCR is the start value of the register for rounding and exceptions of
 * floating point numbers. A last parameter chooses Dolphin's CPUCore: 0, its
 * interpreter, is the exact one, and what we compare with.
 *
 * プロセッサのテストプログラム（tests/gekko_golden.ts）を Dolphin で実行し、
 * 計算結果を tests/gekko-golden.spec.ts のために保存する。
 *
 *   npx esbuild scripts/record-gekko-golden.ts --bundle --platform=node --format=esm --outfile=<出力先>.mjs
 *   node <出力先>.mjs /Applications/Dolphin.app <空のフォルダ> <出力ファイル> [命令ごとの行数] [FPSCR]
 *
 * 結果はすべて results.bin としてフォルダに残る。出力ファイルに入るのは、1 行
 * につき 1 つの確認用の数だけ。Dolphin の実行のしかたは dolphin.ts を参照。
 *
 * FPSCR は、浮動小数点数の丸めと例外を決めるレジスタの初期値。さらに最後の引数
 * で、Dolphin の CPUCore を選べる。0 はインタプリタで、これが正確なので、比較に
 * はこれを使う。
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DONE, FLAG, goldenProgram, LINE, RESULTS, summaries, toDol } from "../tests/gekko_golden";
import { runOnDolphin } from "./dolphin";

const [app, folder, output, each = "24", fpscr = "0", core = "0"] = process.argv.slice(2);
const golden = goldenProgram(Number(each), Number(fpscr));
const settings: [string, string][] = [["Core", `CPUCore = ${core}`], ["Core", "AccurateNaNs = True"]];
const results = await runOnDolphin({ app, folder, program: toDol(golden), settings, flag: FLAG, done: DONE }, (gdb) =>
  gdb.read(RESULTS, golden.lines * LINE));
writeFileSync(join(folder, "results.bin"), results); // all of it, for finding out what is wrong
                                                     // 全結果。何が違うかを調べるため
writeFileSync(output, summaries(golden, (at) => results.readUInt32BE(at)));
console.log(`${golden.lines} results`);
