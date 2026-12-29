/**
 * The GameCube's sound (src/cores/gamecube/sound/), compared with what the
 * original program does. See ax_golden.ts for how that's known.
 */

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { axGolden, playCases, soundOf, sumOf } from "./ax_golden";

const golden = axGolden();
const file = readFileSync(new URL("./gamecube-ax-golden.bin", import.meta.url));
const { cases } = golden;
const results = playCases(golden);

test("AX mixes voices exactly as the original", () => {
  const wrong = cases.filter((c, i) => !c.filtered && sumOf(c, results[i]) !== file.readUInt32LE(4 * i));
  expect(wrong.map((c) => c.name)).toEqual([]);
  expect(cases.filter((c) => !c.filtered).length).toBeGreaterThan(100);
});

test("voices that go through the filters sound nearly the same", () => {
  // The voices are noise, which is hard for a filter. Real sounds have less
  // at the top, where the tables differ, and come out much closer.
  let at = 4 * cases.length;
  cases.forEach((c, i) => {
    if (!c.filtered) return;
    const ours = soundOf(results[i]);
    let [difference, loudness] = [0, 0];
    for (let k = 0; k < ours.length; k++, at += 2) {
      const theirs = file.readInt16LE(at);
      difference += (ours[k] - theirs) ** 2;
      loudness += theirs ** 2;
    }
    const decibels = 10 * Math.log10((difference + 1) / (loudness + 1));
    if (process.env.SHOW) console.log(c.name, decibels.toFixed(1));
    expect(decibels, c.name).toBeLessThan(-30);
  });
  expect(at).toBe(file.length);
});
