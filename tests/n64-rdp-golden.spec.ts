/**
 * What the RDP draws for each of krom's demo programs, compared by hash.
 *
 * The hashes were recorded after replaying every program's commands through
 * angrylion's RDP, a software model of the chip, and finding RDRAM identical.
 * (Exceptions: AlphaCompare is dithered with noise, which can't be compared;
 * RDPTex0And1 asks for TEXEL1 in the second cycle, which is the next pixel's on
 * the chip and this one's here.)
 *
 *   UPDATE_GOLDEN=1 npx vitest run tests/n64-rdp-golden.spec.ts
 *
 * records new ones. Only do that if you know why they changed.
 *
 * krom のデモプログラムそれぞれについて、RDP が描いた結果をハッシュで比較する。
 *
 * ハッシュは、各プログラムのコマンドを、チップをソフトウェアで再現した
 * angrylion の RDP でも再生し、RDRAM の内容が同じになることを確かめてから記録
 * した。（例外は 2 つ。AlphaCompare はノイズでディザリングするので比較でき
 * ない。RDPTex0And1 は 2 サイクル目に TEXEL1 を使う。チップではそれが次の
 * ピクセルのものになるが、ここでは現在のピクセルのものになる。）
 *
 *   UPDATE_GOLDEN=1 npx vitest run tests/n64-rdp-golden.spec.ts
 *
 * とすると、新しいハッシュを記録する。変わった理由が分かっているときにだけ使う
 * こと。
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { haveN64Rom, loadN64, N64_ROMS } from "./n64_helpers";

const GOLDEN = join(__dirname, "n64-rdp-golden.json");
const FRAMES = 3;

describe.skipIf(!haveN64Rom("RDPTest/CPU/RDPTestCPU.N64"))("n64 krom RDP demos", () => {
  it("draw what they drew when last verified", { timeout: 60_000 }, async () => {
    const roms = readdirSync(N64_ROMS, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".N64") && f.includes("RDP")).sort();
    const got: Record<string, string> = {};
    for (const rom of roms) {
      const m = loadN64(rom);
      for (let f = 0; f < FRAMES; f++) m.runFrame();
      let ram = 0;
      const { u32 } = m.bus.mem;
      for (let i = 0; i < 0x200000; i++) ram = (Math.imul(ram, 31) + u32[i]) | 0;
      got[rom] = (ram >>> 0).toString(16);
      await new Promise((r) => setImmediate(r)); // give vitest's worker a turn
                                                 // vitest のワーカーに処理を回す
    }
    if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
    expect(got).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });
});
