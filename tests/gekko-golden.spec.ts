/**
 * The GameCube's CPU interpreter against Dolphin: thousands of single
 * instructions with random operands, and what Dolphin made of them.
 *
 * gekko_golden.ts explains the program and its table. To record again after
 * changing it, see scripts/record-gekko-golden.ts.
 *
 * ゲームキューブの CPU インタプリタを Dolphin と比較する。ランダムなオペランド
 * を与えた何千もの命令を 1 つずつ実行し、Dolphin での結果と照合する。
 *
 * プログラムと、それが使う表については gekko_golden.ts で説明している。変更した
 * 後に記録し直す方法は scripts/record-gekko-golden.ts を参照。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Gekko } from "../src/cores/gamecube/cpu/gekko";
import { GameCubeMemory, RAM, RAM_MASK } from "../src/cores/gamecube/memory";
import { DONE, FLAG, goldenProgram, INSTRUCTIONS, SOMETIMES_DIFFERENT, RESULTS, summaries } from "./gekko_golden";

const file = readFileSync(new URL("./gekko-golden.bin", import.meta.url));
const recorded = new Uint32Array(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
const golden = goldenProgram(recorded.length / INSTRUCTIONS.length);

/** Check numbers of what this core makes of the program.
 *  このコアでプログラムを実行した結果から求めた、照合用の数。 */
function calculate(): Uint32Array {
  const mem = new GameCubeMemory();
  for (const [address, bytes] of golden.parts) {
    bytes.forEach((v, i) => (mem.u8[(RAM + ((address + i) & RAM_MASK)) ^ 3] = v));
  }
  const cpu = new Gekko(mem);
  cpu.pc = golden.entry;
  const word = (address: number): number => mem.u32[(RAM + (address & RAM_MASK)) >> 2];
  cpu.run(200 * golden.lines); // it takes about 170 instructions per line, and then waits
                               // 1 行に約 170 命令かかり、最後は待ち続ける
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
