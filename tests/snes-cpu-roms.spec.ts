/**
 * CPU test ROMs by PeterLemon (krom). These are complete SNES programs that try
 * each family of instructions and print tables of PASS/FAIL through the PPU. If
 * they pass, the 65816, the bus, DMA, NMI and the PPU's text path work
 * together. "FAIL" anywhere means that something broke.
 *
 * PeterLemon（krom）の CPU テスト ROM。1 つ 1 つが完全な SNES
 * （スーパーファミコン）のプログラムで、命令の種類ごとに試し、PASS/FAIL の表を
 * PPU で画面に出す。合格すれば、65816、バス、DMA、NMI、PPU の文字表示が正しく
 * 連携していることになる。どこかに"FAIL"があれば、何かが壊れている。
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { loadMachine, romPath, snesScreenText } from "./helpers";

const DIR = "snes-tests/cpu";
const roms = existsSync(romPath(DIR))
  ? readdirSync(romPath(DIR)).filter((f) => f.endsWith(".sfc")).sort()
  : [];

describe.skipIf(roms.length === 0)("PeterLemon CPU ROMs", () => {
  it.each(roms.map((r) => [r]))("%s", (name) => {
    const machine = loadMachine(`${DIR}/${name}`);
    // These print one page of results after another, so run long enough to get
    // to the last one. (The STP row of the MSC test really does ask for a
    // reset: press it once if so.)
    // 結果は 1 ページずつ順に表示されるので、最後のページに届くまで十分長く実行
    // する。（MSC の STP の行は本当にリセットを求めてくる。求められたら 1 回
    // 押す。）
    let text = "";
    for (let f = 0; f < 900; f++) {
      machine.runFrame();
      if (f === 600 && /Please Reset/i.test(snesScreenText(machine))) {
        machine.reset();
      }
    }
    text = snesScreenText(machine);
    expect(text, text).toContain("PASS");
    expect(text, text).not.toContain("FAIL");
  });
});
