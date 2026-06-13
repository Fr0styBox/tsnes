/**
 * PeterLemon (krom) CPU test ROMs — full SNES programs that exercise
 * each instruction family on-console and print PASS/FAIL tables via
 * the PPU. Passing means the 65816, bus, DMA, NMI and PPU text path
 * all work together; "FAIL" anywhere is a regression.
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
    // These print page after page of results; run long enough for the
    // final page (MSC's STP row legitimately asks for a reset — honor
    // it once if requested).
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
