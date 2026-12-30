/**
 * Turns the tables in ARM's manual into tables for the emulator.
 *
 * An instruction is a number whose bits are divided into fields: some are
 * fixed and say what kind of instruction it is, the others hold its operands.
 * The manual shows that as a row of 0s, 1s and names. arm.ts and thumb.ts have
 * the same rows as text, one per kind of instruction:
 *
 *   "cond 000 oooo S nnnn dddd aaaaa tt 0 mmmm"
 *
 * 0 and 1 are fixed bits, and each letter is one bit of a field. Spaces only
 * help reading.
 *
 * Comparing an instruction with all rows each time would be far too slow. But
 * a few of its bits are enough to tell the kinds apart. So at start-up, find
 * the row for each combination of those bits, once, and put its function into
 * an array. After that, decoding is a single look into the array.
 *
 * ARM のマニュアルの表を、エミュレーター用の表に変える。
 *
 * 命令は 1 つの数で、そのビットはいくつかのフィールドに分かれている。ある
 * フィールドは固定で、命令の種類を表す。残りにはオペランドが入る。
 * マニュアルでは、これを 0 と 1 と名前の並びで示す。arm.ts と thumb.ts には、
 * 同じ並びが、命令の種類ごとに 1 行ずつ文字列で書いてある。
 *
 *   "cond 000 oooo S nnnn dddd aaaaa tt 0 mmmm"
 *
 * 0 と 1 は固定のビットで、文字はそれぞれフィールドの 1 ビットを表す。空白は
 * 読みやすくするためだけのもの。
 *
 * 命令のたびにすべての行と比べていては、遅すぎる。しかし、種類を
 * 見分けるだけなら、いくつかのビットで足りる。そこで起動時に、そのビットの
 * 組み合わせごとに合う行を 1 回だけ探し、その関数を配列に入れておく。あとは、
 * 配列を 1 回引くだけでデコードできる。
 */

import type { Arm7tdmi } from "./arm7tdmi";

export type Instruction = (cpu: Arm7tdmi, instruction: number) => void;
export type Row = readonly [pattern: string, instruction: Instruction];

/**
 * `deciding`: which bits of an instruction make up the index, most significant
 * first. Rows that come first win, so exceptions go before the rule.
 *
 * `deciding`: 命令のどのビットで配列の添字を作るか。上位のビットから順に
 * 並べる。先にある行が優先なので、例外は一般的な行より前に置く。
 */
export function buildTable(rows: readonly Row[], width: number, deciding: readonly number[]): Instruction[] {
  const compiled = rows.map(([pattern, instruction]) => {
    const bits = pattern.replaceAll(" ", "");
    if (bits.length !== width) throw new Error(`"${pattern}" has ${bits.length} bits, not ${width}`);
    return { bits, instruction };
  });
  const table: Instruction[] = [];
  for (let index = 0; index < 1 << deciding.length; index++) {
    const row = compiled.find(({ bits }) =>
      deciding.every((bit, i) => {
        const expected = bits[width - 1 - bit];
        const actual = (index >> (deciding.length - 1 - i)) & 1;
        return (expected !== "0" && expected !== "1") || Number(expected) === actual;
      }),
    );
    if (!row) throw new Error(`no row for index ${index.toString(2)}`);
    table.push(row.instruction);
  }
  return table;
}
