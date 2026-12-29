/**
 * The noise channel's pitch. No test ROM reports it (blargg's suites check
 * lengths, IRQs and volumes), so the NESDev table is pinned here: $400E's
 * period "determines how many CPU cycles happen between shift register
 * clocks" (https://www.nesdev.org/wiki/APU_Noise).
 *
 * ノイズチャンネルの音程。これを報告するテスト ROM はない（blargg のスイートが
 * 調べるのは長さ、IRQ、音量）。そこで、NESDev の表をここで確かめる。$400E の
 * 周期は「シフトレジスタのクロックとクロックの間の CPU サイクル数を決める」
 * （https://www.nesdev.org/wiki/APU_Noise）。
 */

import { describe, expect, it } from "vitest";
import { Apu } from "../src/cores/nes/apu/apu";

const NTSC_PERIODS = [4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068];

describe("NES noise channel", () => {
  it.each(NTSC_PERIODS.map((cycles, index) => ({ index, cycles })))(
    "period $index: $cycles CPU cycles per shift",
    ({ index, cycles }) => {
      const apu = new Apu();
      apu.write(0x4015, 0x08); // enable noise / ノイズを有効にする
      apu.write(0x400c, 0x3f); // constant volume 15, never times out / 音量は 15 で一定。時間切れで止まらない
      apu.write(0x400e, 0x80 | index); // short mode: repeats every 93 (or 31) shifts
                                       // 短いモード: 93 回（または 31 回）のシフトで繰り返す
      apu.write(0x400f, 0x00);

      // The output switches between 0 and 15 with the register's lowest
      // bit, so the time between two switches is a whole number of shifts.
      // 出力は、レジスタの最下位ビットに応じて 0 と 15 の間で切り替わる。
      // そのため、切り替わりの間隔は必ずシフトの整数回分になる。
      const gaps: number[] = [];
      let level = apu.noise.output();
      let last = -1;
      for (let cycle = 0; cycle < cycles * 200; cycle++) {
        apu.cycleParityOdd = (cycle & 1) === 1; // the Bus's job / 本来は Bus の仕事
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
