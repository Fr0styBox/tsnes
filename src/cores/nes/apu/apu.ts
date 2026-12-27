/**
 * The Audio Processing Unit — actually part of the 2A03 CPU die.
 *
 * Five channels (two pulses, triangle, noise, DMC sample playback) are
 * sequenced by a "frame counter": a divider ticking ~240 times a second
 * that clocks the channels' envelope/sweep/length units. The frame
 * counter can also raise an IRQ at the end of its 4-step sequence —
 * several blargg CPU tests use that IRQ as their stopwatch.
 *
 * == Timing ==
 *
 * step() runs once per CPU cycle (driven by the Bus). The sequence
 * positions below are in CPU cycles; NESDev documents them in "APU
 * cycles" (CPU/2) with half-cycle offsets — doubling keeps us integral.
 *
 * NTSC 4-step sequence (mode 0), in our seqCycle counts (calibrated
 * against blargg's 4-jitter/5-len_timing/6-irq_flag_timing to the cycle):
 *   7458  quarter clock (envelopes + triangle linear counter)
 *   14914 quarter + half (also length counters + sweeps)
 *   22372 quarter
 *   29829 frame IRQ assert #1 (if not inhibited)
 *   29830 quarter + half + IRQ assert #2 + wrap (period = 29830)
 *   +1    IRQ assert #3 rides the first cycle after the wrap
 *
 * 5-step (mode 1): quarters at 7458, 14914, 22372, 37282; halves at
 * 14914 and 37282; no IRQ; period 37282.
 *
 * == Mixing ==
 *
 * The DACs are nonlinear: channels load each other, so "pulse1 at 15"
 * gets quieter as other channels rise. We use NESDev's measured lookup
 * formulas, then decimate the 1.79 MHz mixer stream to the host sample
 * rate with a box filter + the console's approximate output filters
 * (90 Hz and 440 Hz high-pass, 14 kHz low-pass).
 *
 * Reference: https://www.nesdev.org/wiki/APU_Frame_Counter, /wiki/APU_Mixer
 */

import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";
import { Dmc, Noise, Pulse, Triangle } from "./channels";

const CPU_HZ = 1789773;

/** Nonlinear mixer lookups (see header). */
const PULSE_TABLE = (() => {
  const t = new Float32Array(31);
  for (let i = 1; i < 31; i++) t[i] = 95.52 / (8128 / i + 100);
  return t;
})();

const TND_TABLE = (() => {
  const t = new Float32Array(203);
  for (let i = 1; i < 203; i++) t[i] = 163.67 / (24329 / i + 100);
  return t;
})();

export class Apu implements Serializable {
  readonly pulse1 = new Pulse(true);
  readonly pulse2 = new Pulse(false);
  readonly triangle = new Triangle();
  readonly noise = new Noise();
  readonly dmc = new Dmc();

  /** CPU cycles since the current frame-counter sequence began. */
  private seqCycle = 0;
  /** Mode 1 = 5-step (set via $4017 bit 7). */
  private fiveStep = false;
  /** $4017 bit 6: holds the frame IRQ line low and clears the flag. */
  private irqInhibit = false;
  private frameIrqFlag = false;

  /**
   * $4017 writes don't take effect immediately: the divider reset lands
   * a few cycles later, and one cycle later still when the write hits an
   * odd CPU cycle — the "jitter" blargg's 4-jitter measures. (Delays of
   * 4-even/3-odd calibrated against that test with our write timing.)
   */
  private resetDelay = 0;
  private pendingMode = 0;
  /** The frame IRQ's trailing assert, carried across the wrap. */
  private wrapIrqPending = false;
  /** A $4015 read happened; clear the frame IRQ flag at the next get. */
  private frameIrqClearPending = false;

  /** Parity for the $4017 delay and DMA alignment, maintained by Bus. */
  cycleParityOdd = false;

  /** Last $4017 value — a RESET re-writes it to the frame counter
   *  (whereas power acts like a $00 write). apu_reset/4017_written. */
  private last4017 = 0;

  /** Pulses/noise tick at APU rate = every other CPU cycle. */
  private apuCycleToggle = false;

  // ---- sample generation -----------------------------------------------------
  private sampleRate = 48000;
  private cyclesPerSample = CPU_HZ / 48000;
  private sampleClock = 0;
  private boxAcc = 0;
  private boxN = 0;
  // Output filter state (NES-ish analog chain).
  private hp90 = { prevIn: 0, prevOut: 0 };
  private hp440 = { prevIn: 0, prevOut: 0 };
  private lp14k = 0;
  /** Ring of produced samples, drained by the frontend each frame. */
  private samples = new Float32Array(16384);
  private sampleWrite = 0;

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
    this.cyclesPerSample = CPU_HZ / hz;
  }

  // ---- per-CPU-cycle tick ------------------------------------------------------

  step(): void {
    // A $4015 read doesn't clear the frame IRQ flag immediately: the
    // clear registers on the APU's next put→get transition — i.e. when
    // the next get (even) cycle begins. A read on a get cycle therefore
    // leaves the flag visible for one more cycle (AccuracyCoin "Frame
    // Counter IRQ" 6/7 read $4015 on consecutive cycles via DMC DMA
    // stalls to pin this down). Resolved before the sequencer below so
    // a same-cycle assert wins over the clear.
    if (this.frameIrqClearPending && !this.cycleParityOdd) {
      this.frameIrqFlag = false;
      this.frameIrqClearPending = false;
    }
    this.dmc.tickDma();

    if (this.resetDelay > 0 && --this.resetDelay === 0) {
      this.fiveStep = (this.pendingMode & 0x80) !== 0;
      this.seqCycle = 0;
      if (this.fiveStep) {
        // Entering 5-step mode clocks quarter+half units immediately.
        this.clockQuarter();
        this.clockHalf();
      }
    }

    this.seqCycle++;
    if (!this.fiveStep) {
      switch (this.seqCycle) {
        case 1:
          // Tail of the IRQ window: the flag's third consecutive assert
          // lands on the wrap cycle's successor (hardware: APU sequence
          // position 14915 ≡ 0 of the next pass). This is where the
          // inhibit bit finally matters: suppressed, the 2-cycle pulse
          // ends and the flag DROPS instead of latching.
          if (this.wrapIrqPending) {
            if (this.irqInhibit) this.frameIrqFlag = false;
            else this.frameIrqFlag = true;
          }
          this.wrapIrqPending = false;
          break;
        case 7458:
          this.clockQuarter();
          break;
        case 14914:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 22372:
          this.clockQuarter();
          break;
        case 29829:
          // The sequencer DRIVES the flag high for the first two cycles
          // of the IRQ window regardless of the inhibit bit — a real
          // 2-cycle pulse visible in $4015 even when interrupts are
          // suppressed (AccuracyCoin Frame Counter IRQ I-L). Only the
          // trailing assert latches persistently, and only the IRQ
          // *line* is gated by the inhibit bit (see irqAsserted).
          this.frameIrqFlag = true;
          break;
        case 29830:
          // Final step: quarter+half clocks, the IRQ's second assert,
          // and the sequence wraps on this same cycle (period 29830).
          this.clockQuarter();
          this.clockHalf();
          this.frameIrqFlag = true;
          this.wrapIrqPending = true;
          this.seqCycle = 0;
          break;
      }
    } else {
      switch (this.seqCycle) {
        case 7458:
        case 22372:
          this.clockQuarter();
          break;
        case 14914:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 37282:
          // 5-step: no IRQ, longer tail; wrap folds into the last event.
          this.clockQuarter();
          this.clockHalf();
          this.seqCycle = 0;
          break;
      }
    }

    // Channel timers. Triangle runs at CPU rate; the rest at CPU/2 —
    // the DMC specifically on the get (even) half of the grid, which is
    // what makes its reload DMAs halt on put cycles.
    this.triangle.clockTimer();
    if (!this.cycleParityOdd) this.dmc.clockTimer();
    this.apuCycleToggle = !this.apuCycleToggle;
    if (this.apuCycleToggle) {
      this.pulse1.clockTimer();
      this.pulse2.clockTimer();
      this.noise.clockTimer();
    }

    this.generateSample();
  }

  private clockQuarter(): void {
    this.pulse1.clockQuarter();
    this.pulse2.clockQuarter();
    this.triangle.clockQuarter();
    this.noise.clockQuarter();
  }

  private clockHalf(): void {
    this.pulse1.clockHalf();
    this.pulse2.clockHalf();
    this.triangle.clockHalf();
    this.noise.clockHalf();
  }

  // ---- mixing & decimation ------------------------------------------------------

  private generateSample(): void {
    const p = PULSE_TABLE[this.pulse1.output() + this.pulse2.output()];
    const tnd =
      TND_TABLE[
        3 * this.triangle.output() + 2 * this.noise.output() + this.dmc.output()
      ];
    this.boxAcc += p + tnd;
    this.boxN++;

    if (++this.sampleClock < this.cyclesPerSample) return;
    this.sampleClock -= this.cyclesPerSample;

    // Box-filtered mean of the cycles inside this output sample.
    let s = this.boxAcc / this.boxN;
    this.boxAcc = 0;
    this.boxN = 0;

    // First-order approximations of the console's output network.
    const dt = 1 / this.sampleRate;
    const hp = (f: { prevIn: number; prevOut: number }, rc: number) => {
      const a = rc / (rc + dt);
      const out = a * (f.prevOut + s - f.prevIn);
      f.prevIn = s;
      f.prevOut = out;
      s = out;
    };
    hp(this.hp90, 1 / (2 * Math.PI * 90));
    hp(this.hp440, 1 / (2 * Math.PI * 440));
    const bLp = dt / (dt + 1 / (2 * Math.PI * 14000));
    this.lp14k += bLp * (s - this.lp14k);
    s = this.lp14k;

    if (this.sampleWrite < this.samples.length) {
      this.samples[this.sampleWrite++] = s;
    }
  }

  /** Frontend drain: copies pending samples out, returns the count. */
  drainSamples(out: Float32Array): number {
    const n = Math.min(this.sampleWrite, out.length);
    out.set(this.samples.subarray(0, n));
    // Anything beyond `out` is dropped — only happens when the frontend
    // stalls far longer than the ring (~340 ms).
    this.sampleWrite = 0;
    return n;
  }

  // ---- CPU-visible registers -------------------------------------------------------

  /** $4015 read: channel length status + IRQ flags. Reading clears the
   *  frame IRQ flag (but NOT the DMC IRQ flag) — deferred to the next
   *  get cycle; see step(). */
  readStatus(): number {
    const v = this.peekStatus();
    this.frameIrqClearPending = true;
    return v;
  }

  /** Side-effect-free $4015 view for tracing/debuggers. */
  peekStatus(): number {
    return (
      (this.dmc.irqFlag ? 0x80 : 0) |
      (this.frameIrqFlag ? 0x40 : 0) |
      (this.dmc.bytesRemaining > 0 ? 0x10 : 0) |
      (this.noise.lengthCounter > 0 ? 0x08 : 0) |
      (this.triangle.lengthCounter > 0 ? 0x04 : 0) |
      (this.pulse2.lengthCounter > 0 ? 0x02 : 0) |
      (this.pulse1.lengthCounter > 0 ? 0x01 : 0)
    );
  }

  write(addr: number, value: number): void {
    switch (addr & 0x1f) {
      case 0x00: case 0x01: case 0x02: case 0x03:
        this.pulse1.write(addr & 3, value);
        break;
      case 0x04: case 0x05: case 0x06: case 0x07:
        this.pulse2.write(addr & 3, value);
        break;
      case 0x08: case 0x09: case 0x0a: case 0x0b:
        this.triangle.write(addr & 3, value);
        break;
      case 0x0c: case 0x0d: case 0x0e: case 0x0f:
        this.noise.write(addr & 3, value);
        break;
      case 0x10: case 0x11: case 0x12: case 0x13:
        this.dmc.write(addr & 3, value);
        break;
      case 0x15:
        this.pulse1.setEnabled((value & 0x01) !== 0);
        this.pulse2.setEnabled((value & 0x02) !== 0);
        this.triangle.setEnabled((value & 0x04) !== 0);
        this.noise.setEnabled((value & 0x08) !== 0);
        this.dmc.setEnabled((value & 0x10) !== 0, this.cycleParityOdd);
        break;
      case 0x17:
        this.last4017 = value;
        this.pendingMode = value;
        this.irqInhibit = (value & 0x40) !== 0;
        if (this.irqInhibit) this.frameIrqFlag = false;
        // 3 cycles on even ("put") cycles, 4 on odd — the write lands
        // mid-cycle, hardware-internally aligned to the APU's 2-cycle grid.
        this.resetDelay = this.cycleParityOdd ? 3 : 4;
        break;
    }
  }

  /** Soft reset: silence everything; the frame counter behaves as if
   *  the LAST $4017 value were written again (power acts like $00). */
  reset(): void {
    this.write(0x4015, 0);
    this.frameIrqFlag = false;
    this.write(0x4017, this.last4017);
  }

  /** Level of the 2A03's internal IRQ sources (frame + DMC). The frame
   *  flag's forced 2-cycle pulse never reaches the IRQ level detector
   *  while inhibited. */
  irqAsserted(): boolean {
    return (this.frameIrqFlag && !this.irqInhibit) || this.dmc.irqFlag;
  }

  // ---- savestate ----------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.i32(this.seqCycle);
    w.bool(this.fiveStep);
    w.bool(this.irqInhibit);
    w.bool(this.frameIrqFlag);
    w.u8(this.resetDelay);
    w.u8(this.pendingMode);
    w.u8(this.last4017);
    w.bool(this.wrapIrqPending);
    w.bool(this.frameIrqClearPending);
    w.bool(this.cycleParityOdd);
    w.bool(this.apuCycleToggle);
    this.pulse1.save(w);
    this.pulse2.save(w);
    this.triangle.save(w);
    this.noise.save(w);
    this.dmc.save(w);
    // Sampler state is host-facing, not machine state: omitted on
    // purpose (a loaded state just begins with an empty sample box).
  }

  loadState(r: StateReader): void {
    this.seqCycle = r.i32();
    this.fiveStep = r.bool();
    this.irqInhibit = r.bool();
    this.frameIrqFlag = r.bool();
    this.resetDelay = r.u8();
    this.pendingMode = r.u8();
    this.last4017 = r.u8();
    this.wrapIrqPending = r.bool();
    this.frameIrqClearPending = r.bool();
    this.cycleParityOdd = r.bool();
    this.apuCycleToggle = r.bool();
    this.pulse1.load(r);
    this.pulse2.load(r);
    this.triangle.load(r);
    this.noise.load(r);
    this.dmc.load(r);
    this.sampleWrite = 0;
    this.boxAcc = 0;
    this.boxN = 0;
  }
}
