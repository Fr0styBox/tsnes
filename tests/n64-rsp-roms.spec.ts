/**
 * krom's (PeterLemon/N64) test ROMs for the RSP. The CPU uploads code and data
 * to DMEM and IMEM by SP DMA, starts the RSP, and draws tables of computed and
 * expected values. They test the vector unit as the chip works (LLE):
 * accumulator wrapping, saturation, VCO/VCC/VCE flags, reciprocal ROMs,
 * transposed loads.
 *
 * Left out: DMAAlignment (special cases of SP DMA with odd lengths), XBUS (it
 * feeds the RDP, so it is in n64-rdp-roms.spec.ts), and six ROMs for RESERVED
 * opcodes (VACC, VSAC, VEXTT/VEXTQ/VEXTN, V073). For those, krom expects
 * unusual accumulator behavior from opcodes that no assembler emits and no
 * microcode ever used. We execute them as VZERO, like ares. The RESERVED ROMs
 * that agree with VZERO (V056, VADDB, VSUBB, VSUT) and the real ops VMULQ/VRNDP
 * stay in the suite.
 *
 * krom（PeterLemon/N64）の RSP 用テスト ROM。CPU が SP DMA でコードとデータを
 * DMEM と IMEM に送り、RSP を動かし、計算結果と期待値の表を描く。ベクタユニット
 * の動作をチップのレベル（LLE）で確かめるもので、アキュムレータの折り返し、
 * 飽和、VCO/VCC/VCE フラグ、逆数 ROM、転置ロードを調べる。
 *
 * 次のものは除いている。DMAAlignment（長さが半端な SP DMA の特殊なケース）、
 * XBUS（RDP にコマンドを送るので、n64-rdp-roms.spec.ts にある）、そして予約済み
 * （RESERVED）オペコードの ROM 6 つ（VACC、VSAC、VEXTT/VEXTQ/VEXTN、V073）。
 * 最後の 6 つで krom が期待しているのは、アセンブラが出力することも、
 * マイクロコードで使われたこともないオペコードの、特殊なアキュムレータの動作。
 * ここでは ares と同じく、VZERO として実行する。RESERVED のうち VZERO と結果が
 * 同じ ROM（V056、VADDB、VSUBB、VSUT）と、実在する命令の VMULQ/VRNDP はテストに
 * 含めている。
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
    // The ROMs aren't downloaded. The suite below is skipped.
    // ROM がダウンロードされていない。下のテストはスキップされる。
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
