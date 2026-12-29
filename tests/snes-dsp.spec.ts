/**
 * S-DSP unit tests against a bare SDsp + 64 KiB RAM — no ROM, no SPC700.
 *
 * The DSP is the one SNES component without an external vector suite
 * (SingleStepTests covers both CPUs, PeterLemon the system), so the
 * contracts that bit us in bring-up are pinned here directly:
 *
 *  - PITCH: 0x1000 = play the source at 32 kHz, period-exact. The BRR
 *    decoder must hand the interpolator exactly 4 samples per 0x4000 of
 *    pitch-counter travel; decoding a whole half-block (8) per trigger
 *    transposed every game one octave sharp.
 *  - ECHO FIR: all 8 taps, $0F..$7F, FIR7 = newest. Games spread the
 *    filter's energy across the taps (ALTTP's tap 0 is ~9%), so a
 *    "first tap only" echo is effectively silent.
 */

import { describe, expect, it } from "vitest";
import { SDsp } from "../src/cores/snes/apu/dsp";

/** A DSP wired like a game would: master volume up, echo silent. */
function makeDsp(ram: Uint8Array): SDsp {
  const dsp = new SDsp(ram);
  dsp.write(0x6c, 0x20); // FLG: clear reset/mute, echo writes off
  dsp.write(0x0c, 0x7f); // MVOLL
  dsp.write(0x1c, 0x7f); // MVOLR
  return dsp;
}

describe("S-DSP BRR pitch", () => {
  it("a 16-sample loop at pitch $1000 plays with a 16-sample period", () => {
    const ram = new Uint8Array(0x10000);

    // Sample directory at $1000 (DIR=$10), source 0: start=loop=$2000.
    ram[0x1000] = 0x00;
    ram[0x1001] = 0x20;
    ram[0x1002] = 0x00;
    ram[0x1003] = 0x20;

    // One BRR block at $2000: shift 12, filter 0, loop+end → a clean
    // ±14336 square (8 samples up, 8 down — one cycle per block).
    ram[0x2000] = 0xc3;
    for (let i = 0; i < 4; i++) ram[0x2001 + i] = 0x77; // nibble 7 → +14336
    for (let i = 0; i < 4; i++) ram[0x2005 + i] = 0x99; // nibble 9 → -14336

    const dsp = makeDsp(ram);
    dsp.write(0x5d, 0x10); // DIR
    dsp.write(0x00, 0x7f); // voice 0 VOLL
    dsp.write(0x01, 0x7f); // VOLR
    dsp.write(0x02, 0x00); // PITCHL
    dsp.write(0x03, 0x10); // PITCHH → $1000 = 32 kHz
    dsp.write(0x04, 0x00); // SRCN
    dsp.write(0x05, 0x00); // ADSR1: GAIN mode
    dsp.write(0x07, 0x7f); // GAIN: direct, env pinned near max
    dsp.write(0x4c, 0x01); // KON voice 0

    for (let i = 0; i < 800; i++) dsp.sample();

    // Steady-state window: 480 L-channel samples well past key-on.
    const left: number[] = [];
    for (let k = 200; k < 680; k++) left.push(dsp.out[k * 2]);

    let crossings = 0;
    let peak = 0;
    for (let i = 1; i < left.length; i++) {
      if (left[i - 1] < 0 && left[i] >= 0) crossings++;
      peak = Math.max(peak, Math.abs(left[i]));
    }

    // 480 samples / period 16 = 30 cycles. The octave-up bug doubled
    // this to 60.
    expect(crossings).toBeGreaterThanOrEqual(28);
    expect(crossings).toBeLessThanOrEqual(32);
    expect(peak).toBeGreaterThan(0.3); // and it's actually audible
  });
});

describe("S-DSP BRR shift", () => {
  /** Output of a looping block with this header shift and these bytes. */
  function play(shift: number, bytes: number[]): number[] {
    const ram = new Uint8Array(0x10000);
    ram.set([0x00, 0x20, 0x00, 0x20], 0x1000); // directory: start = loop = $2000
    ram[0x2000] = (shift << 4) | 0x03; // filter 0, loop + end
    ram.set(bytes, 0x2001);
    const dsp = makeDsp(ram);
    dsp.write(0x5d, 0x10); // DIR
    dsp.write(0x00, 0x7f); // VOLL
    dsp.write(0x03, 0x10); // pitch $1000
    dsp.write(0x07, 0x7f); // GAIN: direct, maximum
    dsp.write(0x4c, 0x01); // KON voice 0
    for (let i = 0; i < 200; i++) dsp.sample();
    return Array.from({ length: 200 }, (_, i) => dsp.out[i * 2]);
  }

  // fullsnes: "When shift=13..15, decoding works as if shift=12 and
  // nibble=(nibble SAR 3)", which leaves 0 or -1.
  it.each([13, 14, 15])("invalid shift %i keeps only the sign, at shift 12", (shift) => {
    const loud = play(shift, [0x88, 0x88, 0x88, 0x88, 0x77, 0x77, 0x77, 0x77]);
    const spec = play(12, [0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]);
    expect(Math.min(...spec)).toBeLessThan(-0.05); // there is something to hear
    expect(loud).toEqual(spec);
  });
});

describe("S-DSP echo FIR", () => {
  /** Echo region at $4000 (EDL=1: 2 KiB) holding a single L/R impulse
   *  of +$4000 in the first frame; echo writes disabled so it stays. */
  function impulseDsp(): SDsp {
    const ram = new Uint8Array(0x10000);
    ram[0x4000] = 0x00;
    ram[0x4001] = 0x40;
    ram[0x4002] = 0x00;
    ram[0x4003] = 0x40;
    const dsp = new SDsp(ram);
    dsp.write(0x6c, 0x20); // FLG: echo writes off, not muted
    dsp.write(0x6d, 0x40); // ESA → $4000
    dsp.write(0x7d, 0x01); // EDL = 2 KiB
    dsp.write(0x2c, 0x7f); // EVOLL
    dsp.write(0x3c, 0x7f); // EVOLR
    // MVOL stays 0: the only path to the output is the echo unit.
    return dsp;
  }

  it("FIR7 weights the newest delay-line sample", () => {
    const dsp = impulseDsp();
    dsp.write(0x7f, 0x40); // FIR7 = 0.5
    dsp.sample();
    // impulse 16384 → halved 8192 → ×64>>6 = 8192 → ×127>>7 ≈ 8128
    expect(dsp.out[0]).toBeGreaterThan(0.2);
    expect(dsp.out[1]).toBeGreaterThan(0.2);
  });

  it("FIR0 weights the sample from 7 ticks ago", () => {
    const dsp = impulseDsp();
    dsp.write(0x0f, 0x40); // FIR0 = 0.5
    for (let i = 0; i < 8; i++) dsp.sample();
    for (let k = 0; k < 7; k++) {
      expect(Math.abs(dsp.out[k * 2])).toBeLessThan(1e-4);
    }
    expect(dsp.out[7 * 2]).toBeGreaterThan(0.2);
  });

  it("an all-zero FIR program silences the echo entirely", () => {
    const dsp = impulseDsp(); // EVOL max, impulse present, no coefficients
    for (let i = 0; i < 8; i++) dsp.sample();
    for (let k = 0; k < 8; k++) {
      expect(Math.abs(dsp.out[k * 2])).toBeLessThan(1e-4);
    }
  });
});
