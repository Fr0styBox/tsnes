/**
 * The GameCube's CPU interpreter against Dolphin: thousands of single
 * instructions with random operands, and what Dolphin made of them.
 *
 * gekko_golden.ts explains the program and its table. To record again after
 * changing it, see scripts/record-gekko-golden.ts.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Gekko } from "../src/cores/gamecube/cpu/gekko";
import { GameCubeMemory, RAM, RAM_MASK } from "../src/cores/gamecube/memory";
import { DONE, FLAG, goldenProgram, INSTRUCTIONS, SOMETIMES_DIFFERENT, RESULTS, summaries } from "./gekko_golden";

const file = readFileSync(new URL("./gekko-golden.bin", import.meta.url));
const recorded = new Uint32Array(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
const golden = goldenProgram(recorded.length / INSTRUCTIONS.length);

/** Check numbers of what this core makes of the program. */
function calculate(): Uint32Array {
  const mem = new GameCubeMemory();
  for (const [address, bytes] of golden.parts) {
    bytes.forEach((v, i) => (mem.u8[(RAM + ((address + i) & RAM_MASK)) ^ 3] = v));
  }
  const cpu = new Gekko(mem);
  cpu.pc = golden.entry;
  const word = (address: number): number => mem.u32[(RAM + (address & RAM_MASK)) >> 2];
  cpu.run(200 * golden.lines); // it takes about 170 instructions per line, and then waits
  expect(word(FLAG)).toBe(DONE);
  return summaries(golden, (at) => word(RESULTS + at));
}

describe("Gekko against Dolphin", () => {
  it("calculates the same", () => {
    const mine = calculate();
    const wrong = new Map<string, number[]>();
    golden.names.forEach((name, i) => {
      if (mine[i] !== recorded[i]) wrong.set(name, [...(wrong.get(name) ?? []), i]);
    });
    const each = golden.lines / INSTRUCTIONS.length;
    for (const [name, lines] of wrong) {
      if (SOMETIMES_DIFFERENT.test(name) && lines.length <= 0.08 * each) wrong.delete(name);
    }
    expect([...wrong].map(([name, lines]) => `${name}: line ${lines.slice(0, 5).join(", ")}`)).toEqual([]);
  });
});
