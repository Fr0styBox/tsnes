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
import { loadNes, romPath, runBlargg, runScreenTest } from "./helpers";

/** Collect the .nes files of a suite directory, in order. */
function suiteRoms(dir: string): string[] {
  const abs = romPath(dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => f.endsWith(".nes"))
    .sort()
    .map((f) => join(dir, f));
}

function runSuite(
  title: string,
  dir: string,
  opts?: { maxSeconds?: number; exclude?: RegExp },
) {
  const roms = suiteRoms(dir).filter((r) => !opts?.exclude?.test(r));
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

/** Suites that render their verdict as text instead of writing $6000. */
function runScreenSuite(title: string, dir: string) {
  const roms = suiteRoms(dir);
  describe.skipIf(roms.length === 0)(title, () => {
    it.each(roms.map((r) => [r.split("/").pop()!, r]))("%s", (_name, rel) => {
      const nes = loadNes(rel);
      const result = runScreenTest(nes);
      expect(result.passed, `screen says:\n${result.text}`).toBe(true);
    });
  });
}

// ---- M1: CPU correctness & timing (all mapper-0 singles) -------------------

runSuite("instr_test-v5 (singles)", "nes-test-roms/instr_test-v5/rom_singles");
runSuite("instr_timing (singles)", "nes-test-roms/instr_timing/rom_singles", {
  maxSeconds: 60,
});

// ---- M4: mapper-dependent CPU suites (MMC1 combined ROMs) + MMC3 ------------

runSuite("instr_test-v5 (combined)", "nes-test-roms/instr_test-v5", {
  maxSeconds: 300,
});
runSuite("instr_misc (singles)", "nes-test-roms/instr_misc/rom_singles");
runSuite(
  "cpu_interrupts_v2 (singles)",
  "nes-test-roms/cpu_interrupts_v2/rom_singles",
);
// 6-MMC6.nes targets the MMC6 chip (StarTropics' RAM-protect variant),
// which we don't implement — sibling hardware, not an accuracy gap.
runSuite("mmc3_test", "nes-test-roms/mmc3_test", {
  exclude: /6-MMC6/,
});

// ---- M2: PPU ----------------------------------------------------------------

runSuite("ppu_vbl_nmi (singles)", "nes-test-roms/ppu_vbl_nmi/rom_singles");
runSuite("apu_test (singles)", "nes-test-roms/apu_test/rom_singles");
runSuite("oam_read", "nes-test-roms/oam_read");
runSuite("oam_stress", "nes-test-roms/oam_stress");
runScreenSuite("sprite_hit_tests", "nes-test-roms/sprite_hit_tests_2005.10.05");
runScreenSuite("sprite_overflow_tests", "nes-test-roms/sprite_overflow_tests");
runScreenSuite("blargg_ppu_tests", "nes-test-roms/blargg_ppu_tests_2005.09.15b");
