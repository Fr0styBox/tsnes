/**
 * krom (PeterLemon/N64) CPU test ROMs, run on-console style: HLE boot,
 * execute frames, then color-scan the rendered PASS/FAIL table. The
 * N64 answer to snes-cpu-roms.spec.ts.
 *
 * Three tiers, because the suite mixes ROM styles:
 *  - Self-checking ROMs print PASS (green) / FAIL (red) per case —
 *    assert zero red.
 *  - FPUCompare ROMs render a 7x7 operand-pair truth matrix as
 *    green/red word blocks. Red means "compare is false", NOT failure,
 *    so we assert the exact expected block counts (see COMPARE_EXPECT
 *    for why those counts are ground truth).
 *  - Viewer ROMs (COP0Register, COP1FullMode) just dump live state
 *    with no verdicts: smoke-tested for rendering non-trivial output.
 *
 * Excluded, on purpose:
 *  - TIMINGNTSC ROMs measure exact instruction cycle counts — outside
 *    the "game-accurate" bar (docs/N64-PLAN.md, timing approximation).
 *  - DMAAlignment ROMs need PI DMA (milestone N2).
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { N64_ROMS, loadN64, runUntilStable, scanMatrixBlocks, scanResultCells } from "./n64_helpers";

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

const VIEWERS = ["COP0Register", "COP1FullMode"];

const all = collectRoms("CPUTest").filter(
  (r) => !r.includes("TIMINGNTSC") && !r.includes("DMAAlignment"),
);
const verdictRoms = all.filter(
  (r) => !r.includes("FPUCompare") && !VIEWERS.some((v) => r.includes(v)),
);
const compareRoms = all.filter((r) => r.includes("FPUCompare"));
const viewerRoms = all.filter((r) => VIEWERS.some((v) => r.includes(v)));

describe.skipIf(all.length === 0)("n64 krom CPU test ROMs", () => {
  it.each(verdictRoms)("%s renders PASS", (rel) => {
    const m = loadN64(rel);
    // COP0Cause busy-waits ~21 frames for its Count/Compare interrupt.
    runUntilStable(m, rel.includes("COP0Cause") ? 40 : 8, rel.includes("COP0Cause") ? 30 : 2);
    const cells = scanResultCells(m);
    expect(cells.fail, `${rel}: ${cells.fail} FAIL / ${cells.pass} PASS`).toBe(0);
    expect(cells.pass, `${rel}: no PASS results rendered`).toBeGreaterThan(0);
  });

  // Expected green("true")/red("false") blocks in the 7x7 operand-pair
  // truth matrix each ROM renders. Ground truth, not self-captured
  // noise: every count fits ONE pair composition — 7 operands, one of
  // them NaN, giving U=13 unordered / L=14 less / E=8 equal / G=14
  // greater — through all 16 IEEE conditions (un=U, eq=E, lt=L,
  // le=L+E, ueq=U+E, ult=U+L, ule/ngt=U+L+E, ngle=U, ngl=U+E,
  // nge=U+L, f=sf=0).
  //
  // The second eight also report NaN as "invalid". The ROMs compare all of
  // FCR31 with "true" and "false", and if it is neither they print it in
  // white: those 13 pairs then have no color.
  const COMPARE_EXPECT: Record<string, { pass: number; fail: number }> = {
    f: { pass: 0, fail: 49 },
    un: { pass: 13, fail: 36 },
    eq: { pass: 8, fail: 41 },
    ueq: { pass: 21, fail: 28 },
    olt: { pass: 14, fail: 35 },
    ult: { pass: 27, fail: 22 },
    ole: { pass: 22, fail: 27 },
    ule: { pass: 35, fail: 14 },
    sf: { pass: 0, fail: 36 },
    ngle: { pass: 0, fail: 36 },
    seq: { pass: 8, fail: 28 },
    ngl: { pass: 8, fail: 28 },
    lt: { pass: 14, fail: 22 },
    nge: { pass: 14, fail: 22 },
    le: { pass: 22, fail: 14 },
    ngt: { pass: 22, fail: 14 },
  };

  it.skipIf(compareRoms.length === 0).each(compareRoms)(
    "%s matches the IEEE truth table",
    (rel) => {
      const m = loadN64(rel);
      runUntilStable(m);
      const cells = scanMatrixBlocks(m);
      const cond = /FPUCompare-c\.(\w+)\.s/.exec(rel)![1];
      const want = COMPARE_EXPECT[cond];
      expect(cells, `${rel} (c.${cond})`).toEqual(want);
    },
  );

  it.each(viewerRoms)("%s renders its state dump (smoke)", (rel) => {
    const m = loadN64(rel);
    runUntilStable(m);
    const fb = m.framebuffer;
    let lit = 0;
    for (let i = 0; i < fb.length; i++) if ((fb[i] & 0xffffff) !== 0) lit++;
    expect(lit, `${rel}: blank screen`).toBeGreaterThan(2000);
  });
});
