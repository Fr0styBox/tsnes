/**
 * The CPU recompiler against the interpreter on krom's CPU test ROMs. See
 * n64-cpu-jit.spec.ts for what has to be equal and why. Halfway through,
 * the compiled machine continues from the interpreter's savestate: a
 * state made with one has to work with the other.
 *
 * krom の CPU テスト ROM で、CPU の再コンパイラをインタプリタと比較する。何が、
 * なぜ同じでなければならないかは n64-cpu-jit.spec.ts を参照。途中で、コンパイル
 * 側の本体はインタプリタ側のステートセーブから続きを始める。片方で作った
 * ステートは、もう片方でも使えなければならない。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadN64, N64_ROMS } from "./n64_helpers";

function romsIn(dir: string): string[] {
  try {
    return readdirSync(join(N64_ROMS, dir), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".N64"))
      .map((f) => join(dir, f))
      .sort();
  } catch {
    return []; // not downloaded / ダウンロードされていない
  }
}

const roms = romsIn("CPUTest");
describe.skipIf(roms.length === 0)("N64 CPU recompiler on test ROMs", () => {
  it.each(roms)("%s: identical states, interchangeable with the interpreter's", (rel) => {
    const jit = loadN64(rel);
    const reference = loadN64(rel);
    jit.cpu.jit!.hot = 2;
    reference.cpu.jit = null;
    for (let f = 0; f < 8; f++) {
      jit.runFrame();
      reference.runFrame();
      if (f === 4) jit.loadState(reference.saveState());
    }
    expect(Buffer.from(jit.saveState()).equals(Buffer.from(reference.saveState()))).toBe(true);
    expect(jit.cpu.jit!.stats.regions).toBeGreaterThan(0);
  });
});
