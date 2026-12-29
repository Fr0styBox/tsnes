/**
 * All instructions of the DSP, and how to tell which one a word is. Used by
 * scripts/disassemble-dsp.ts, and by the tests, which try each of them.
 *
 * What the names of registers mean is explained in state.ts, and what an
 * instruction does in interpreter.ts.
 *
 * DSP のすべての命令と、あるワードがどの命令かの見分け方。
 * scripts/disassemble-dsp.ts と、命令を 1 つずつ試すテストで使う。
 *
 * レジスタ名の意味は state.ts、命令の動作は interpreter.ts で説明している。
 */

/**
 * One line per instruction: its bits, and how to write it. Letters in the
 * bits are numbers for the text: `{d}` puts the number itself there, and
 * `{name:d}` a name for it. `*` is a second instruction in the
 * lower byte. `=` at the end: another word follows, `{i}`.
 *
 * 1 行に 1 命令。ビットの並びと、その書き方。ビットの中の文字は、書き方の中で
 * 使う数を表す。`{d}` はその数自体を、`{name:d}` はそれを名前に変換した
 * ものを入れる。`*` は、下位バイトにある 2 つ目の命令。最後の `=` は、もう 1
 * ワード続くことを示し、その値は `{i}` になる。
 */
export const INSTRUCTIONS = `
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
export const SECOND_INSTRUCTIONS = `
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
/** A line of the tables: an instruction is this one if its bits in `mask` are
 *  those of `bits`. `fields`: for each letter, its bits, and how far they are from
 *  the right. `second`: the bits of a second instruction. `wide`: it has two
 *  words.
 *  表の 1 行。命令のうち `mask` のビットが `bits` と同じなら、この命令だと
 *  わかる。`fields`: 文字ごとのビットと、それが右端からどれだけ離れているか。
 *  `second`: 2 つ目の命令のビット。`wide`: 2 ワードの命令。 */
export interface Row { mask: number; bits: number; fields: Map<string, [number, number]>; text: string; second: number; wide: boolean }
export const parse = (table: string): Row[] => table.trim().split("\n").map((line) => {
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
