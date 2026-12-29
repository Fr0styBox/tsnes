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

/**
 * One line per instruction: its bits, and how to write it. Letters in the
 * bits are numbers for the text: `{d}` puts the number itself there, and
 * `{name:d}` what `NAMES` makes of it. `*` is a second instruction in the
 * lower byte. `=` at the end: another word follows, `{i}`.
 *
 * 1 行に 1 命令。ビットの並びと、その書き方。ビットの中の文字は、書き方の中で
 * 使う数を表す。`{d}` はその数自体を、`{name:d}` はそれを `NAMES` で変換した
 * ものを入れる。`*` は、下位バイトにある 2 つ目の命令。最後の `=` は、もう 1
 * ワード続くことを示し、その値は `{i}` になる。
 */
const TABLE = `
0000000000000000 nop
00000000000001dd dar {ar:d}
00000000000010dd iar {ar:d}
00000000000011dd subarn {ar:d}
000000000001ssdd addarn {ar:d}, {ix:s}
0000000000100001 halt
00000000010rrrrr loop {reg:r}
00000000011rrrrr bloop {reg:r}, {hex:i} =
00000000100ddddd lri {reg:d}, #{hex:i} =
00000000110ddddd lr {reg:d}, {at:i} =
00000000111sssss sr {at:i}, {reg:s} =
000000100111cccc if{cc:c}
000000101001cccc j{cc:c} {hex:i} =
000000101011cccc call{cc:c} {hex:i} =
000000101101cccc ret{cc:c}
000000101111cccc rti{cc:c}
0000001d00000000 addi {ac:d}, #{hex:i} =
0000001d00100000 xori {ac:d}.m, #{hex:i} =
0000001d01000000 andi {ac:d}.m, #{hex:i} =
0000001d01100000 ori {ac:d}.m, #{hex:i} =
0000001d10000000 cmpi {ac:d}, #{hex:i} =
0000001d10100000 andf {ac:d}.m, #{hex:i} =
0000001d11000000 andcf {ac:d}.m, #{hex:i} =
0000001011001010 lsrn
0000001011001011 asrn
0000001d000100ss ilrr {ac:d}.m, @{ar:s}
0000001d000101ss ilrrd {ac:d}.m, @{ar:s}
0000001d000110ss ilrri {ac:d}.m, @{ar:s}
0000001d000111ss ilrrn {ac:d}.m, @{ar:s}
0000010diiiiiiii addis {ac:d}, #{s8:i}
0000011diiiiiiii cmpis {ac:d}, #{s8:i}
00001dddiiiiiiii lris {r18:d}, #{s8:i}
00010000iiiiiiii loopi {i}
00010001nnnnnnnn bloopi {n}, {hex:i} =
0001001000000iii sbclr {i}
0001001100000iii sbset {i}
0001010r00iiiiii lsl {ac:r}, {i}
0001010r01iiiiii lsr {ac:r}, {right:i}
0001010r10iiiiii asl {ac:r}, {i}
0001010r11iiiiii asr {ac:r}, {right:i}
00010110mmmmmmmm si {io:m}, #{hex:i} =
00010111rrr0cccc jr{cc:c} {reg:r}
00010111rrr1cccc callr{cc:c} {reg:r}
000110000ssddddd lrr {reg:d}, @{ar:s}
000110001ssddddd lrrd {reg:d}, @{ar:s}
000110010ssddddd lrri {reg:d}, @{ar:s}
000110011ssddddd lrrn {reg:d}, @{ar:s}
000110100ddsssss srr @{ar:d}, {reg:s}
000110101ddsssss srrd @{ar:d}, {reg:s}
000110110ddsssss srri @{ar:d}, {reg:s}
000110111ddsssss srrn @{ar:d}, {reg:s}
000111dddddsssss mrr {reg:d}, {reg:s}
00100dddmmmmmmmm lrs {r18:d}, {io:m}
0010100smmmmmmmm srsh {io:m}, {ac:s}.h
001011ssmmmmmmmm srs {io:m}, {r1c:s}
001100sd0******* xorr {ac:d}.m, {ax:s}.h
001101sd0******* andr {ac:d}.m, {ax:s}.h
001110sd0******* orr {ac:d}.m, {ax:s}.h
0011110d0******* andc {ac:d}.m, {other:d}.m
0011111d0******* orc {ac:d}.m, {other:d}.m
0011000d1******* xorc {ac:d}.m, {other:d}.m
0011001d1******* not {ac:d}.m
001101sd1******* lsrnrx {ac:d}, {ax:s}.h
001110sd1******* asrnrx {ac:d}, {ax:s}.h
0011110d1******* lsrnr {ac:d}, {other:d}.m
0011111d1******* asrnr {ac:d}, {other:d}.m
01000ssd******** addr {ac:d}, {r18:s}
010010sd******** addax {ac:d}, {ax:s}
0100110d******** add {ac:d}, {other:d}
0100111d******** addp {ac:d}
01010ssd******** subr {ac:d}, {r18:s}
010110sd******** subax {ac:d}, {ax:s}
0101110d******** sub {ac:d}, {other:d}
0101111d******** subp {ac:d}
01100ssd******** movr {ac:d}, {r18:s}
011010sd******** movax {ac:d}, {ax:s}
0110110d******** mov {ac:d}, {other:d}
0110111d******** movp {ac:d}
011100sd******** addaxl {ac:d}, {ax:s}.l
0111010d******** incm {ac:d}
0111011d******** inc {ac:d}
0111100d******** decm {ac:d}
0111101d******** dec {ac:d}
0111110d******** neg {ac:d}
0111111d******** movnp {ac:d}
1000x000******** nx
1000r001******** clr {ac:r}
10000010******** cmp
10000011******** mulaxh
10000100******** clrp
10000101******** tstprod
1000011r******** tstaxh {ax:r}.h
10001010******** m2
10001011******** m0
10001100******** clr15
10001101******** set15
10001110******** set16
10001111******** set40
1001s000******** mul {ax:s}
1001r001******** asr16 {ac:r}
1001s01r******** mulmvz {ax:s}, {ac:r}
1001s10r******** mulac {ax:s}, {ac:r}
1001s11r******** mulmv {ax:s}, {ac:r}
1010d001******** abs {ac:d}
1011r001******** tst {ac:r}
101st000******** mulx ax0.{hl:s}, ax1.{hl:t}
101st01r******** mulxmvz ax0.{hl:s}, ax1.{hl:t}, {ac:r}
101st10r******** mulxac ax0.{hl:s}, ax1.{hl:t}, {ac:r}
101st11r******** mulxmv ax0.{hl:s}, ax1.{hl:t}, {ac:r}
110rs001******** cmpaxh {ac:s}, {ax:r}.h
110st000******** mulc {ac:s}.m, {ax:t}.h
110st01r******** mulcmvz {ac:s}.m, {ax:t}.h, {ac:r}
110st10r******** mulcac {ac:s}.m, {ax:t}.h, {ac:r}
110st11r******** mulcmv {ac:s}.m, {ax:t}.h, {ac:r}
111000st******** maddx ax0.{hl:s}, ax1.{hl:t}
111001st******** msubx ax0.{hl:s}, ax1.{hl:t}
111010st******** maddc {ac:s}.m, {ax:t}.h
111011st******** msubc {ac:s}.m, {ax:t}.h
1111000r******** lsl16 {ac:r}
1111001s******** madd {ax:s}
1111010r******** lsr16 {ac:r}
1111011s******** msub {ax:s}
111110sd******** addpaxz {ac:d}, {ax:s}
1111110r******** clrl {ac:r}
1111111d******** movpz {ac:d}
`;
/** The second instructions, in the same notation, for the bits marked with `*`.
 *  `*` のビットに入る 2 つ目の命令。書き方は同じ。 */
const SECOND = `
000000xx
000001rr 'dr {ar:r}
000010rr 'ir {ar:r}
000011rr 'nr {ar:r}
0001ddss 'mv {r18:d}, {r1c:s}
001ss0dd 's @{ar:d}, {r1c:s}
001ss1dd 'sn @{ar:d}, {r1c:s}
01ddd0ss 'l {r18:d}, @{ar:s}
01ddd1ss 'ln {r18:d}, @{ar:s}
10dd000s 'ls {r18:d}, {ac:s}.m
10dd001s 'sl {ac:s}.m, {r18:d}
10dd010s 'lsn {r18:d}, {ac:s}.m
10dd011s 'sln {ac:s}.m, {r18:d}
10dd100s 'lsm {r18:d}, {ac:s}.m
10dd101s 'slm {ac:s}.m, {r18:d}
10dd110s 'lsnm {r18:d}, {ac:s}.m
10dd111s 'slnm {ac:s}.m, {r18:d}
11sr0011 'ldax {ax:r}, @{ar:s}
11sr0111 'ldaxn {ax:r}, @{ar:s}
11sr1011 'ldaxm {ax:r}, @{ar:s}
11sr1111 'ldaxnm {ax:r}, @{ar:s}
11dr00ss 'ld ax0.{hl:d}, ax1.{hl:r}, @{ar:s}
11dr01ss 'ldn ax0.{hl:d}, ax1.{hl:r}, @{ar:s}
11dr10ss 'ldm ax0.{hl:d}, ax1.{hl:r}, @{ar:s}
11dr11ss 'ldnm ax0.{hl:d}, ax1.{hl:r}, @{ar:s}
`;
/** How to write a field: a register of some kind, a number, an address.
 *  フィールドの書き方。いろいろな種類のレジスタ、数、アドレスがある。 */
const NAMES: Record<string, (v: number) => string> = {
  reg: (v) => REGS[v], r18: (v) => REGS[0x18 + v], r1c: (v) => REGS[0x1c + v],
  ar: (v) => `ar${v}`, ix: (v) => `ix${v}`, ac: (v) => `ac${v}`, ax: (v) => `ax${v}`, other: (v) => `ac${1 - v}`,
  hl: (v) => (v ? "h" : "l"), cc: (v) => CONDITIONS[v], hex, at, io: (v) => at(0xff00 | v),
  s8: (v) => String((v << 24) >> 24), right: (v) => String((64 - v) & 63), // shifts to the right are stored as negative ones
                                                                           // 右シフトは負の左シフトとして入っている
};

/** A line of the tables: an instruction is this one if its bits in `mask` are
 *  those of `bits`. `fields`: for each letter, its bits, and how far they are from
 *  the right. `second`: the bits of a second instruction. `wide`: it has two
 *  words.
 *  表の 1 行。命令のうち `mask` のビットが `bits` と同じなら、この命令だと
 *  わかる。`fields`: 文字ごとのビットと、それが右端からどれだけ離れているか。
 *  `second`: 2 つ目の命令のビット。`wide`: 2 ワードの命令。 */
interface Row { mask: number; bits: number; fields: Map<string, [number, number]>; text: string; second: number; wide: boolean }
const parse = (table: string): Row[] => table.trim().split("\n").map((line) => {
  const [bits, ...rest] = line.split(" ");
  const row: Row = { mask: 0, bits: 0, fields: new Map(), text: rest.join(" "), second: 0, wide: false };
  if (row.text.endsWith(" =")) { row.wide = true; row.text = row.text.slice(0, -2); }
  [...bits].forEach((c, i) => {
    const bit = 1 << (bits.length - 1 - i);
    if (c === "0" || c === "1") { row.mask |= bit; if (c === "1") row.bits |= bit; }
    else if (c === "*") row.second |= bit;
    else {
      const [mask, shift] = row.fields.get(c) ?? [0, 0];
      row.fields.set(c, [mask | bit, Math.min(shift || 99, bits.length - 1 - i)]);
    }
  });
  return row;
});
const rows = parse(TABLE);
const seconds = parse(SECOND);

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
