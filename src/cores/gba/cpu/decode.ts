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
 */

import type { Arm7tdmi } from "./arm7tdmi";

export type Instruction = (cpu: Arm7tdmi, instruction: number) => void;
export type Row = readonly [pattern: string, instruction: Instruction];

/**
 * `deciding`: which bits of an instruction make up the index, most significant
 * first. Rows that come first win, so exceptions go before the rule.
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
