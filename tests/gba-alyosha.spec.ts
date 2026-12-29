/**
 * alyosha's tests for the Game Boy Advance: small programs about what happens
 * when two things come together, such as an interrupt during a DMA during a
 * multiplication. They were compared with a real console.
 *
 * How to read a failure: the number is explained in the source next to the ROM.
 * Often it is what was measured, and the comparison is with what a console
 * gives.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { haveGbaTests, loadGba, verdict } from "./gba_suite";
import { romPath } from "./helpers";

/** What fails, and why. */
const KNOWN_FAILURES: Record<string, string> = {
  // BX with an encoding that no assembler produces. It switches to Thumb, but
  // forgets to jump, and the CPU executes instructions that it has fetched as
  // ARM ones. (The same goes for the test in unsafe/.)
  "arm_branches/branches_2": "BX without a jump",
  "arm_branches/branches_LDM": "BX without a jump",
  // One jump from ARM to Thumb takes 4 cycles longer on a console, and we don't
  // know why.
  "prefetcher/prefetcher_branch_thumb_arm_3": "not understood",
  // Looks at what Nintendo's BIOS has left in timer 0.
  "timer/timer_reset": "needs the original BIOS",
  // The CPU has to wait while the picture chip uses OAM.
  "Interactions/Halt_DMA_IRQ_Read_OAM": "needs the picture chip",
  "ppu/Sprite_Disable_Midline": "needs the picture chip",
  "ppu/Sprite_Disable_on_VRAM_Access": "needs the picture chip",
  "ppu/Sprite_Last_VRAM_Access": "needs the picture chip",
  "ppu/Sprite_Last_VRAM_Access_Free": "needs the picture chip",
};

/** These only show a picture. */
const PICTURES = ["ppu/hello", "ppu/shades", "ppu/stripes", "ppu/stripes_x_offset"];

/** For hardware that has tests of its own, or, in unsafe/, tests that their
 *  author doesn't trust on every console. */
const ELSEWHERE = ["Serial", "fifo_dma", "save", "unsafe", "lib"];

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
