/**
 * krom (PeterLemon/N64) RSP test ROMs: the CPU uploads code/data to
 * DMEM/IMEM over SP DMA, kicks the RSP, and renders computed-vs-golden
 * tables — certifying the LLE vector unit (accumulator wrapping,
 * saturation, VCO/VCC/VCE flags, reciprocal ROMs, transposed loads).
 *
 * Excluded: DMAAlignment (odd-length SP DMA edge cases — N5 polish),
 * XBUS (feeds the RDP, which lands in N4), and six RESERVED-opcode
 * ROMs (VACC, VSAC, VSUM, VEXTT/VEXTQ/VEXTN, V073): krom pins exotic
 * accumulator behavior for garbage opcodes no assembler emits and no
 * microcode ever used; we (like ares) execute them as VZERO. The
 * RESERVED ROMs that agree with VZERO (V056, VADDB, VSUBB) and the
 * real ops VMULQ/VRNDP stay in the suite.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { N64_ROMS, loadN64, runUntilStable, scanResultCells } from "./n64_helpers";

function collectRoms(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(join(N64_ROMS, d), { withFileTypes: true })) {
      const rel = join(d, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".N64")) out.push(rel);
    }
  };
  try {
    walk(dir);
  } catch {
    // ROMs not downloaded — the suite skips below.
  }
  return out.sort();
}

const RESERVED_EXOTICA = ["VACC", "VSAC", "VEXTN", "VEXTQ", "VEXTT", "V073"];

const roms = collectRoms("RSPTest").filter(
  (r) =>
    !r.includes("DMAAlignment") &&
    !r.includes("XBUS") &&
    !RESERVED_EXOTICA.some((x) => r.includes(`/${x}/`)),
);

describe.skipIf(roms.length === 0)("n64 krom RSP test ROMs", () => {
  it.each(roms)("%s renders PASS", (rel) => {
    const m = loadN64(rel);
    runUntilStable(m);
    const cells = scanResultCells(m);
    expect(cells.fail, `${rel}: ${cells.fail} FAIL / ${cells.pass} PASS`).toBe(0);
    expect(cells.pass, `${rel}: no PASS results rendered`).toBeGreaterThan(0);
  });
});
