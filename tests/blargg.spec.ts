/**
 * blargg test-ROM suites, run headless via the $6000 status protocol.
 *
 * The matrix grows with the milestones: M1 runs the CPU suites whose
 * single-test ROMs are mapper-0; the MMC1-based combined ROMs and the
 * PPU/APU/mapper suites join as their hardware lands (M2-M5).
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadNes, romPath, runBlargg } from "./helpers";

/** Collect the .nes files of a suite directory, in order. */
function suiteRoms(dir: string): string[] {
  const abs = romPath(dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => f.endsWith(".nes"))
    .sort()
    .map((f) => join(dir, f));
}

function runSuite(title: string, dir: string, opts?: { maxSeconds?: number }) {
  const roms = suiteRoms(dir);
  describe.skipIf(roms.length === 0)(title, () => {
    it.each(roms.map((r) => [r.split("/").pop()!, r]))(
      "%s",
      (_name, rel) => {
        const nes = loadNes(rel);
        const result = runBlargg(nes, opts?.maxSeconds ?? 120);
        expect(
          result.status,
          `status ${result.status}; ROM says:\n${result.text}`,
        ).toBe(0);
      },
    );
  });
}

// ---- M1: CPU correctness & timing (all mapper-0 singles) -------------------

runSuite("instr_test-v5 (singles)", "nes-test-roms/instr_test-v5/rom_singles");
runSuite("instr_timing (singles)", "nes-test-roms/instr_timing/rom_singles", {
  maxSeconds: 60,
});
