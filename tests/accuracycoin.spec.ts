/**
 * AccuracyCoin — 100thCoin's single-ROM NES accuracy suite (147 tests).
 * https://github.com/100thCoin/AccuracyCoin
 *
 * The ROM was written for an RP2A03G CPU + RP2C02G PPU NTSC front-loader,
 * which is exactly the machine this emulator models.
 *
 * Headless protocol (derived from AccuracyCoin.asm):
 *   - At boot the menu cursor sits on the page header (menuCursorYPos=$FF);
 *     pressing Start there runs every test in the ROM back-to-back
 *     (AutomaticallyRunEveryTestInROM).
 *   - $35 (RunningAllTests) is 1 while the batch runs, 0 when finished. But
 *     "Implied Dummy Reads" borrows all of zero page and blanks it for about
 *     36 frames, so the batch is only over once this has stayed 0 for longer.
 *   - Each test owns one result byte in $400-$4FF: bits 0-1 are the verdict
 *     (0=not run, 1=PASS, 2=FAIL, 3=running), bits 2-7 the failure code
 *     that the on-screen "FAIL x" would print. The README on GitHub
 *     documents what every failure code means, per test.
 *
 * The TESTS table below is extracted from the `table "name", $FF,
 * result_addr, entry` records in AccuracyCoin.asm. The five "Power On
 * State" entries are informational DRAW tests (results in page 3) that the
 * ROM itself skips in run-all mode, so they are not listed.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { Button } from "../src/cores/nes/controller";
import { haveRom, loadNes } from "./helpers";
import { TESTS } from "./accuracycoin_table";


const ROM = "AccuracyCoin.nes";

// RAM addresses from AccuracyCoin.asm.
const RUNNING_ALL_TESTS = 0x35; // 1 while the run-all batch is in flight
const POST_ALL_TEST_TALLY = 0x37; // tests completed so far, for diagnostics

/** Snapshot of $400-$4FF after the run-all batch finishes. */
let results: Uint8Array | null = null;
let runDiagnostic = "";

function runAllTests(): void {
  const nes = loadNes(ROM);

  // Let the menu finish booting (power-on probes, table drawing).
  for (let f = 0; f < 60; f++) nes.runFrame();

  // The boot code parks the cursor on the page header; Start there =
  // "run every test in the ROM". Hold it a few frames so the NMI's
  // controller poll can't miss it (controller_New edge-triggers anyway).
  nes.setButtons(0, Button.Start);
  for (let f = 0; f < 5; f++) nes.runFrame();
  nes.setButtons(0, 0);

  // The batch runs synchronously inside the NMI handler with NMI then
  // disabled; RunningAllTests ($35) drops back to 0 when it's done. A
  // full run is several minutes of emulated time (the DMA sweeps are
  // slow); cap at 20 to catch hangs.
  let sawRunning = false;
  let idleFrames = 0;
  const maxFrames = 20 * 60 * 60;
  for (let f = 0; f < maxFrames; f++) {
    nes.runFrame();
    if (nes.bus.peek(RUNNING_ALL_TESTS) !== 0) {
      sawRunning = true;
      idleFrames = 0;
    } else if (sawRunning && ++idleFrames >= 120) {
      break;
    }
  }

  if (!sawRunning) {
    runDiagnostic = "run-all mode never engaged (menu did not take Start)";
  } else if (nes.bus.peek(RUNNING_ALL_TESTS) !== 0) {
    runDiagnostic = `run-all mode hung after ${nes.bus.peek(
      POST_ALL_TEST_TALLY,
    )} tests`;
  }

  results = new Uint8Array(0x100);
  for (let i = 0; i < 0x100; i++) results[i] = nes.bus.peek(0x400 + i);
}

describe.skipIf(!haveRom(ROM))("AccuracyCoin", () => {
  beforeAll(() => {
    runAllTests();
  }, 600_000);

  const suites = [...new Set(TESTS.map((t) => t.suite))];
  for (const suite of suites) {
    describe(suite, () => {
      for (const t of TESTS.filter((t) => t.suite === suite)) {
        it(t.name, () => {
          const byte = results![t.addr - 0x400];
          const status = byte & 3;
          const failCode = byte >> 2;
          const label =
            status === 1
              ? "PASS"
              : status === 2
                ? `FAIL ${failCode}`
                : status === 0
                  ? `never ran${runDiagnostic ? ` (${runDiagnostic})` : ""}`
                  : "still running";
          expect(label, `result byte $${byte.toString(16)}`).toBe("PASS");
        });
      }
    });
  }
});
