/**
 * alyosha's tests for the Game Boy Advance: small programs about what happens
 * when two things come together, such as an interrupt during a DMA during a
 * multiplication. They were compared with a real console.
 *
 * How to read a failure: the number is explained in the source next to the ROM.
 * Often it is what was measured, and the comparison is with what a console
 * gives.
 *
 * alyosha 氏によるゲームボーイアドバンスのテスト。乗算の途中の DMA の途中の
 * 割り込みのように、2 つのことが重なったときに何が起きるかを調べる小さな
 * プログラム。実機と比べてある。
 *
 * 失敗の読み方: 番号の意味は、ROM の隣にあるソースに書いてある。多くの場合、
 * それは測定した値で、実機の値と比べている。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { haveGbaTests, loadGba, verdict } from "./gba_suite";
import { romPath } from "./helpers";

/** What fails, and why. / 失敗するものと、その理由。 */
const KNOWN_FAILURES: Record<string, string> = {
  // BX with an encoding that no assembler produces. It switches to Thumb, but
  // forgets to jump, and the CPU executes instructions that it has fetched as
  // ARM ones. (The same goes for the test in unsafe/.)
  // どのアセンブラも作らない形の BX。Thumb に切り替わるがジャンプはせず、CPU は
  // ARM として読んだ命令をそのまま実行する。（unsafe/ のテストも同じ）
  "arm_branches/branches_2": "BX without a jump",
  "arm_branches/branches_LDM": "BX without a jump",
  // One jump from ARM to Thumb takes 4 cycles longer on a console, and we don't
  // know why.
  // ARM から Thumb へのあるジャンプが、実機では 4 サイクル長くかかる。
  // 理由はわかっていない。
  "prefetcher/prefetcher_branch_thumb_arm_3": "not understood",
  // Looks at what Nintendo's BIOS has left in timer 0.
  // 任天堂の BIOS がタイマー 0 に残した値を見る。
  "timer/timer_reset": "needs the original BIOS",
  // Plays 524,288 samples a second. The timer overflows again while DMA is still
  // copying the samples for the time before. On a console, five words are copied
  // then, and three the next time; here it is four and four. No game is anywhere
  // near that fast.
  // 1 秒に 524,288 サンプルを再生する。前回の分を DMA がまだコピーしている間に、
  // タイマーが次のオーバーフローを迎える。実機では、このとき 5 ワード、次に 3
  // ワードがコピーされる。ここでは 4 ワードずつになる。これほど速いゲームはない。
  "fifo_dma/fifo": "samples faster than DMA",
};

/** These only show a picture. / これらは画面を表示するだけ。 */
const PICTURES = [
  "ppu/hello", "ppu/shades", "ppu/stripes", "ppu/stripes_x_offset",
  "ppu/Sprite_Disable_Midline", "ppu/Sprite_Disable_on_VRAM_Access",
];

/** For hardware that has tests of its own, or, in unsafe/, tests that their
 *  author doesn't trust on every console.
 *  別のテストがあるハードウェア用のもの。または unsafe/ にあり、すべての
 *  本体で動くとは作者も保証していないもの。 */
const ELSEWHERE = ["Serial", "save", "unsafe", "lib"];

const have = haveGbaTests("alyosha");
const root = romPath("gba-tests/alyosha");
const folders = have
  ? readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !ELSEWHERE.includes(entry.name))
      .map((entry) => entry.name)
  : [];

describe.skipIf(!have)("alyosha's gba-tests", () => {
  it.each(folders)("%s", (folder) => {
    const names = readdirSync(join(root, folder))
      .filter((file) => file.endsWith(".gba"))
      .map((file) => `${folder}/${file.slice(0, -4)}`)
      .filter((name) => !PICTURES.includes(name));
    const failed: string[] = [];
    for (const name of names) {
      const result = verdict(loadGba(`alyosha/${name}.gba`), name in KNOWN_FAILURES ? 60 : 300);
      if (result !== "passed" && !(name in KNOWN_FAILURES)) failed.push(`${name}: ${result}`);
      if (result === "passed" && name in KNOWN_FAILURES) failed.push(`${name} works now`);
    }
    expect(failed).toEqual([]);
  });
});
