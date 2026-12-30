/**
 * Turn a program for the GameCube's sound processor (DSP) into readable text.
 *
 *   npx esbuild scripts/disassemble-dsp.ts --bundle --platform=node --format=esm --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs <program> [address of its first word, in hex]
 *
 * Programs come from the user's own discs; games send them to the DSP when
 * they start. They are never part of this repository.
 *
 * == The DSP in short ==
 *
 * It counts in words of 16 bits, not in bytes. Its registers:
 *
 *   ar0-3   addresses                 ix0-3  steps that can be added to them
 *   wr0-3   "wrapping": where an address starts over, for ring buffers
 *   ac0-1   two sums of 40 bits: .h (8 bits), .m and .l
 *   ax0-1   two factors of 32 bits: .h and .l
 *   prod    the last product
 *   sr      flags and modes           st0-3  tops of the stacks for calls,
 *                                            data, loop ends, loop counts
 *
 * Most calculations leave the lower byte of the instruction unused. It then
 * holds a second instruction that moves something, done at the same time.
 * That's written as `add'l`: an addition and a load.
 *
 * "Conditional" instructions end in what must be true: `jnz` jumps if the last
 * result wasn't zero, `calll` calls if it was less. `loop` repeats the next
 * instruction, `bloop` all up to an address. The last letter of loads and stores
 * like `lrri` says what happens to the address afterwards: i goes up by one, d
 * down by one, n adds a step from an ix register.
 *
 * This was made to understand what AX does, for src/cores/gamecube/sound/ax.ts.
 *
 * ゲームキューブのサウンドプロセッサ（DSP）用のプログラムを、読める文字にする。
 *
 *   npx esbuild scripts/disassemble-dsp.ts --bundle --platform=node --format=esm --outfile=<出力先>.mjs
 *   node <出力先>.mjs <プログラム> [先頭のワードのアドレス（16 進数）]
 *
 * プログラムは、ユーザー自身のディスクから取り出す。ゲームが起動時に DSP へ送る
 * もので、このリポジトリに含めることはない。
 *
 * == DSP の概要 ==
 *
 * バイトではなく、16 ビットのワード単位で数える。レジスタは次のとおり。
 *
 *   ar0-3   アドレス                  ix0-3  アドレスに足せる増分
 *   wr0-3   折り返し。リングバッファ用に、アドレスが先頭に戻る場所を決める
 *   ac0-1   40 ビットの和が 2 つ。.h（8 ビット）、.m、.l に分かれる
 *   ax0-1   32 ビットの因数が 2 つ。.h と .l に分かれる
 *   prod    最後の積
 *   sr      フラグとモード            st0-3  各スタックの一番上。呼び出し、
 *                                            データ、ループの終わり、ループ回数
 *
 * ほとんどの計算命令は、命令の下位バイトを使わない。そこにはもう 1 つの命令が
 * 入り、データの移動を同時に行う。これを `add'l` のように書く。加算とロード
 * という意味になる。
 *
 * 条件付きの命令は、名前の最後が、成り立つべき条件を表す。`jnz` は最後の結果が
 * 0 でなければジャンプし、`calll` は 0 より小さければ（less）呼び出す。`loop`
 * は次の命令を、`bloop` は指定したアドレスまでのすべてを繰り返す。`lrri` のよう
 * なロードやストアでは、最後の文字が、そのあとアドレスをどう変えるかを表す。i
 * は 1 増やす、d は 1 減らす、n は ix レジスタの増分を足す。
 *
 * これは、src/cores/gamecube/sound/ax.ts のために、AX が何をしているかを理解
 * しようとして作った。
 */

import { readFileSync } from "node:fs";
import { INSTRUCTIONS, parse, type Row, SECOND_INSTRUCTIONS } from "../src/cores/gamecube/dsp/instructions";

/** Registers by their 5-bit number. / レジスタ。5 ビットの番号順。 */
const REGS = [
  "ar0", "ar1", "ar2", "ar3", "ix0", "ix1", "ix2", "ix3", "wr0", "wr1", "wr2", "wr3", "st0", "st1", "st2", "st3",
  "ac0.h", "ac1.h", "config", "sr", "prod.l", "prod.m1", "prod.h", "prod.m2", "ax0.l", "ax1.l", "ax0.h", "ax1.h", "ac0.l", "ac1.l", "ac0.m", "ac1.m",
];
/** By 4-bit number: greater or equal, less, ... The last one is "always". Those
 *  with x aren't known by a name.
 *  条件。4 ビットの番号順で、以上、未満、と続く。最後は「常に」。x の付いたもの
 *  は名前がわかっていない。 */
const CONDITIONS = ["ge", "l", "g", "le", "nz", "z", "nc", "c", "x8", "x9", "xa", "xb", "lnz", "lz", "o", ""];
/** The hardware's registers, from 0xff00: DMA between RAM and the DSP, the
 *  decoder for samples, and the mailboxes.
 *  ハードウェアのレジスタ（0xff00 から）。RAM と DSP の間の DMA、サンプルの
 *  デコーダ、メールボックスがある。 */
const IO: Record<number, string> = {
  0xc9: "DMA_CONTROL", 0xcb: "DMA_LENGTH", 0xcd: "DMA_DSP", 0xce: "DMA_RAM_H", 0xcf: "DMA_RAM_L",
  0xd1: "FORMAT", 0xd2: "ACUNK1", 0xd3: "RAW", 0xd4: "START_H", 0xd5: "START_L", 0xd6: "END_H", 0xd7: "END_L", 0xd8: "AT_H", 0xd9: "AT_L",
  0xda: "PRED_SCALE", 0xdb: "YN1", 0xdc: "YN2", 0xdd: "SAMPLE", 0xde: "GAIN", 0xdf: "ACIN", 0xef: "AMDM",
  0xfb: "IRQ", 0xfc: "TO_CPU_H", 0xfd: "TO_CPU_L", 0xfe: "FROM_CPU_H", 0xff: "FROM_CPU_L",
};
/** A number, and an address: hardware registers by name.
 *  数と、アドレス。ハードウェアのレジスタは名前で書く。 */
const hex = (v: number): string => `0x${v.toString(16).padStart(4, "0")}`;
const at = (v: number): string => (v >= 0xff00 && IO[v & 0xff] ? `@${IO[v & 0xff]}` : `@${hex(v)}`);

/** How to write a field: a register of some kind, a number, an address.
 *  フィールドの書き方。いろいろな種類のレジスタ、数、アドレスがある。 */
const NAMES: Record<string, (v: number) => string> = {
  reg: (v) => REGS[v], r18: (v) => REGS[0x18 + v], r1c: (v) => REGS[0x1c + v],
  ar: (v) => `ar${v}`, ix: (v) => `ix${v}`, ac: (v) => `ac${v}`, ax: (v) => `ax${v}`, other: (v) => `ac${1 - v}`,
  hl: (v) => (v ? "h" : "l"), cc: (v) => CONDITIONS[v], hex, at, io: (v) => at(0xff00 | v),
  s8: (v) => String((v << 24) >> 24), right: (v) => String((64 - v) & 63), // shifts to the right are stored as negative ones
                                                                           // 右シフトは負の左シフトとして入っている
};

const rows = parse(INSTRUCTIONS);
const seconds = parse(SECOND_INSTRUCTIONS);

/** Fill in a row's text for the instruction `v`. `next`: the word after it.
 *  命令 `v` に合わせて、行の書き方に値を入れる。`next`: 次のワード。 */
const write = (row: Row, v: number, next: number): string =>
  row.text.replace(/\{(?:(\w+):)?(\w)\}/g, (_, name: string | undefined, letter: string) => {
    const [mask, shift] = row.fields.get(letter) ?? [0, 0];
    const n = mask ? (v & mask) >> shift : next;
    return name ? NAMES[name](n) : String(n);
  });

/** One instruction as text, and how many words it has.
 *  1 つの命令を文字にしたものと、そのワード数。 */
export function disassemble(v: number, next: number): { text: string; words: number } {
  const row = rows.find((r) => (v & r.mask) === r.bits);
  if (!row) return { text: `?? ${hex(v)}`, words: 1 };
  let text = write(row, v, next);
  if (row.second) {
    const low = v & row.second;
    const second = seconds.find((r) => (low & r.mask) === r.bits);
    const extra = second ? write(second, low, 0) : "'??";
    if (extra) {
      const [name, ...operands] = text.split(" ");
      const [other, ...others] = extra.split(" ");
      text = `${name}${other} ${operands.join(" ")}${operands.length ? " : " : ""}${others.join(" ")}`;
    }
  }
  return { text, words: row.wide ? 2 : 1 };
}

// The whole file: address, the words themselves, text.
// ファイル全体を、アドレス、元のワード、文字の順に出力する。
const [file, base = "0"] = process.argv.slice(2);
if (file) {
  const bytes = readFileSync(file);
  const word = (i: number): number => (i * 2 + 1 < bytes.length ? bytes.readUInt16BE(i * 2) : 0);
  const from = parseInt(base, 16);
  for (let i = 0; i < bytes.length / 2;) {
    const { text, words } = disassemble(word(i), word(i + 1));
    const raw = Array.from({ length: words }, (_, k) => word(i + k).toString(16).padStart(4, "0")).join(" ");
    console.log(`${(from + i).toString(16).padStart(4, "0")}  ${raw.padEnd(9)}  ${text}`);
    i += words;
  }
}
