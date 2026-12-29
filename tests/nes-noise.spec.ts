/**
 * The noise channel's pitch. No test ROM reports it (blargg's suites check
 * lengths, IRQs and volumes), so the NESDev table is pinned here: $400E's
 * period "determines how many CPU cycles happen between shift register
 * clocks" (https://www.nesdev.org/wiki/APU_Noise).
 */

import { describe, expect, it } from "vitest";
import { Apu } from "../src/cores/nes/apu/apu";

const NTSC_PERIODS = [4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068];

describe("NES noise channel", () => {
  it.each(NTSC_PERIODS.map((cycles, index) => ({ index, cycles })))(
    "period $index: $cycles CPU cycles per shift",
    ({ index, cycles }) => {
      const apu = new Apu();
      apu.write(0x4015, 0x08); // enable noise
      apu.write(0x400c, 0x3f); // constant volume 15, never times out
      apu.write(0x400e, 0x80 | index); // short mode: repeats every 93 (or 31) shifts
      apu.write(0x400f, 0x00);

      // The output switches between 0 and 15 with the register's lowest
      // bit, so the time between two switches is a whole number of shifts.
      const gaps: number[] = [];
      let level = apu.noise.output();
      let last = -1;
      for (let cycle = 0; cycle < cycles * 200; cycle++) {
        apu.cycleParityOdd = (cycle & 1) === 1; // the Bus's job
        apu.step();
        if (apu.noise.output() === level) continue;
        level = apu.noise.output();
        if (last >= 0) gaps.push(cycle - last);
        last = cycle;
      }
      expect(Math.min(...gaps)).toBe(cycles);
      expect(gaps.length).toBeGreaterThan(50);
      expect(gaps.filter((g) => g % cycles !== 0)).toEqual([]);
    },
  );
});
