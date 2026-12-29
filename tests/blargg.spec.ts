/**
 * blargg's test ROMs, run without a screen. Most suites report their result
 * through a status byte at $6000; the older ones that only print it are read
 * off the screen.
 *
 * blargg のテスト ROM を画面なしで実行する。ほとんどのスイートは、$6000 の状態
 * バイトで結果を知らせる。画面に表示するだけの古いスイートでは、画面の文字を
 * 読み取る。
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadNes, romPath, runBlargg, runScreenTest } from "./helpers";

/** Collect the .nes files of a suite directory, in order.
 *  スイートのフォルダにある.nes ファイルを順に集める。 */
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

/** Suites that render their verdict as text instead of writing $6000.
 *  結果を $6000 に書かず、文字で画面に表示するスイート。 */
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

// ---- CPU correctness & timing (single ROMs, mapper 0) / CPU の正しさとタイミング（単体の ROM、マッパー 0） ---

runSuite("instr_test-v5 (singles)", "nes-test-roms/instr_test-v5/rom_singles");
runSuite("instr_timing (singles)", "nes-test-roms/instr_timing/rom_singles", {
  maxSeconds: 60,
});

// ---- CPU suites that need the MMC1 (combined ROMs), and MMC3 / MMC1 が必要な CPU のスイート（統合 ROM）と MMC3 ---

runSuite("instr_test-v5 (combined)", "nes-test-roms/instr_test-v5", {
  maxSeconds: 300,
});
runSuite("instr_misc (singles)", "nes-test-roms/instr_misc/rom_singles");
runSuite(
  "cpu_interrupts_v2 (singles)",
  "nes-test-roms/cpu_interrupts_v2/rom_singles",
);
// 6-MMC6.nes is for the MMC6, a related chip used by StarTropics that protects
// its RAM differently. We don't implement it, so failing this test says nothing
// about the MMC3.
// 6-MMC6.nes は、StarTropics が使っている MMC6 用。MMC3 に近いチップだが、RAM
// の保護のしかたが違う。MMC6 は実装していないので、このテストに失敗しても MMC3
// が不正確だということにはならない。
runSuite("mmc3_test", "nes-test-roms/mmc3_test", {
  exclude: /6-MMC6/,
});

// ---- More of the CPU, PPU and APU / CPU、PPU、APU のそのほかのテスト ----------

// cpu_dummy_reads is older than the $6000 protocol and reports on the screen.
// cpu_dummy_reads は $6000 の方式より古く、結果を画面に表示する。
runScreenSuite("cpu_dummy_reads", "nes-test-roms/cpu_dummy_reads");
runSuite("cpu_dummy_writes", "nes-test-roms/cpu_dummy_writes");
runSuite("cpu_exec_space", "nes-test-roms/cpu_exec_space");
runSuite("ppu_open_bus", "nes-test-roms/ppu_open_bus");
runSuite("ppu_read_buffer", "nes-test-roms/ppu_read_buffer");
runSuite("cpu_reset", "nes-test-roms/cpu_reset");
runSuite("apu_reset", "nes-test-roms/apu_reset");
runScreenSuite("branch_timing_tests", "nes-test-roms/branch_timing_tests");
runScreenSuite("cpu_timing_test6", "nes-test-roms/cpu_timing_test6");
runScreenSuite("vbl_nmi_timing (2005)", "nes-test-roms/vbl_nmi_timing");

// ---- PPU, and APU basics / PPU と、APU の基本 -------------------------------

runSuite("ppu_vbl_nmi (singles)", "nes-test-roms/ppu_vbl_nmi/rom_singles");
runSuite("apu_test (singles)", "nes-test-roms/apu_test/rom_singles");
runSuite("oam_read", "nes-test-roms/oam_read");
runSuite("oam_stress", "nes-test-roms/oam_stress");
runScreenSuite("sprite_hit_tests", "nes-test-roms/sprite_hit_tests_2005.10.05");
runScreenSuite("sprite_overflow_tests", "nes-test-roms/sprite_overflow_tests");
runScreenSuite("blargg_ppu_tests", "nes-test-roms/blargg_ppu_tests_2005.09.15b");
