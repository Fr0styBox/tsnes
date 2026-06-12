/**
 * The Audio Processing Unit — actually part of the 2A03 CPU die.
 *
 * Five channels (two pulses, triangle, noise, DMC sample playback) are
 * sequenced by a "frame counter": a divider that ticks ~240 times a
 * second and clocks the channels' envelope/sweep/length units. Crucially
 * for CPU accuracy work, the frame counter can raise an IRQ at the end of
 * its 4-step sequence — several blargg CPU tests use that IRQ as their
 * stopwatch, which is why the frame counter lands in M1 while the actual
 * sound generators wait for M3.
 *
 * Timing model: step() is called once per CPU cycle by the Bus. The
 * sequence positions below are in CPU cycles (NESDev documents them in
 * "APU cycles" = CPU/2, with half-cycle offsets; doubling everything
 * keeps us in integers).
 *
 * NTSC 4-step sequence (mode 0), CPU cycles from sequence start:
 *   7457  quarter clock (envelopes + triangle linear counter)
 *   14913 quarter + half (also length counters + sweeps)
 *   22371 quarter
 *   29828 \
 *   29829  > frame IRQ asserted on all three (if not inhibited);
 *   29830 /  quarter + half at 29829; wrap to 0 at 29830
 *
 * 5-step (mode 1): quarters at 7457, 14913, 22371, 37281; halves at
 * 14913 and 37281; no IRQ; wraps at 37282.
 *
 * Reference: https://www.nesdev.org/wiki/APU_Frame_Counter
 */

import type { StateReader, StateWriter, Serializable } from "../serialize";

/**
 * Length counter load table. Games don't write a duration directly:
 * the 5-bit index in $4003/$4007/$400B/$400F bits 7-3 picks from this
 * ROM-baked table (values chosen so common musical note lengths exist
 * at both 60 Hz and 50 Hz... mostly).
 */
const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30,
];

export class Apu implements Serializable {
  /** CPU cycles since the current frame-counter sequence began. */
  private seqCycle = 0;
  /** Mode 1 = 5-step (set via $4017 bit 7). */
  private fiveStep = false;
  /** $4017 bit 6: holds the frame IRQ line low and clears the flag. */
  private irqInhibit = false;
  private frameIrqFlag = false;
  private dmcIrqFlag = false;

  /**
   * $4017 writes don't take effect immediately: the divider reset lands
   * 3 CPU cycles later if the write hit an even ("put") cycle, 4 if odd.
   * Several apu_test ROMs measure exactly this.
   */
  private resetDelay = 0;
  private pendingMode = 0;

  /** Parity for the $4017 delay and DMA alignment, maintained by Bus. */
  cycleParityOdd = false;

  /**
   * Length counters — the "play a note for N frames" mechanism, and the
   * only channel state M1 needs: blargg's CPU timing tests use a length
   * counter's expiry (polled via $4015) as their stopwatch. Full channel
   * synthesis arrives in M3. Index: 0/1 pulses, 2 triangle, 3 noise.
   */
  private lengthCounters = new Int32Array(4);
  private lengthHalt = [false, false, false, false];
  private channelEnabled = [false, false, false, false];

  // ---- per-CPU-cycle tick ---------------------------------------------------

  step(): void {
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
        case 7457:
          this.clockQuarter();
          break;
        case 14913:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 22371:
          this.clockQuarter();
          break;
        case 29828:
          this.setFrameIrq();
          break;
        case 29829:
          this.clockQuarter();
          this.clockHalf();
          this.setFrameIrq();
          break;
        case 29830:
          this.setFrameIrq();
          this.seqCycle = 0;
          break;
      }
    } else {
      switch (this.seqCycle) {
        case 7457:
        case 22371:
          this.clockQuarter();
          break;
        case 14913:
        case 37281:
          this.clockQuarter();
          this.clockHalf();
          break;
        case 37282:
          this.seqCycle = 0;
          break;
      }
    }
  }

  private setFrameIrq(): void {
    if (!this.irqInhibit) this.frameIrqFlag = true;
  }

  /** Quarter-frame clock: envelopes & triangle linear counter (M3). */
  private clockQuarter(): void {}

  /** Half-frame clock: length counters now; sweep units in M3. */
  private clockHalf(): void {
    for (let i = 0; i < 4; i++) {
      if (!this.lengthHalt[i] && this.lengthCounters[i] > 0) {
        this.lengthCounters[i]--;
      }
    }
  }

  // ---- CPU-visible registers ------------------------------------------------

  /** $4015 read: channel length status + IRQ flags. Reading clears the
   *  frame IRQ flag (but NOT the DMC IRQ flag). */
  readStatus(): number {
    const v = this.peekStatus();
    this.frameIrqFlag = false;
    return v;
  }

  /** Side-effect-free $4015 view for tracing/debuggers. */
  peekStatus(): number {
    return (
      (this.dmcIrqFlag ? 0x80 : 0) |
      (this.frameIrqFlag ? 0x40 : 0) |
      (this.lengthCounters[3] > 0 ? 0x08 : 0) |
      (this.lengthCounters[2] > 0 ? 0x04 : 0) |
      (this.lengthCounters[1] > 0 ? 0x02 : 0) |
      (this.lengthCounters[0] > 0 ? 0x01 : 0)
    );
  }

  write(addr: number, value: number): void {
    switch (addr) {
      // Halt flags share a bit with envelope-loop: bit 5 on the pulses
      // and noise, bit 7 on the triangle (its linear-counter control).
      case 0x4000: this.lengthHalt[0] = (value & 0x20) !== 0; break;
      case 0x4004: this.lengthHalt[1] = (value & 0x20) !== 0; break;
      case 0x4008: this.lengthHalt[2] = (value & 0x80) !== 0; break;
      case 0x400c: this.lengthHalt[3] = (value & 0x20) !== 0; break;

      // Length loads (bits 7-3) — ignored while the channel is disabled.
      case 0x4003: this.loadLength(0, value); break;
      case 0x4007: this.loadLength(1, value); break;
      case 0x400b: this.loadLength(2, value); break;
      case 0x400f: this.loadLength(3, value); break;

      case 0x4015:
        for (let i = 0; i < 4; i++) {
          this.channelEnabled[i] = (value & (1 << i)) !== 0;
          // Disabling a channel zeroes its length counter immediately.
          if (!this.channelEnabled[i]) this.lengthCounters[i] = 0;
        }
        // DMC enable bit 4 lands in M3; its IRQ flag clears immediately.
        this.dmcIrqFlag = false;
        break;
      case 0x4017:
        this.pendingMode = value;
        this.irqInhibit = (value & 0x40) !== 0;
        if (this.irqInhibit) this.frameIrqFlag = false;
        // 3 cycles on even ("put") cycles, 4 on odd — the write lands
        // mid-cycle, hardware-internally aligned to the APU's 2-cycle grid.
        this.resetDelay = this.cycleParityOdd ? 4 : 3;
        break;
      default:
        // Remaining $4000-$4013: timers/envelopes/sweeps (M3).
        break;
    }
  }

  private loadLength(ch: number, value: number): void {
    if (this.channelEnabled[ch]) {
      this.lengthCounters[ch] = LENGTH_TABLE[value >> 3];
    }
  }

  /** Level of the 2A03's internal IRQ sources (frame + DMC). */
  irqAsserted(): boolean {
    return this.frameIrqFlag || this.dmcIrqFlag;
  }

  // ---- savestate -------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.i32(this.seqCycle);
    w.bool(this.fiveStep);
    w.bool(this.irqInhibit);
    w.bool(this.frameIrqFlag);
    w.bool(this.dmcIrqFlag);
    w.u8(this.resetDelay);
    w.u8(this.pendingMode);
    w.bool(this.cycleParityOdd);
    this.lengthCounters.forEach((v) => w.i32(v));
    for (let i = 0; i < 4; i++) w.bool(this.lengthHalt[i]);
    for (let i = 0; i < 4; i++) w.bool(this.channelEnabled[i]);
  }

  loadState(r: StateReader): void {
    this.seqCycle = r.i32();
    this.fiveStep = r.bool();
    this.irqInhibit = r.bool();
    this.frameIrqFlag = r.bool();
    this.dmcIrqFlag = r.bool();
    this.resetDelay = r.u8();
    this.pendingMode = r.u8();
    this.cycleParityOdd = r.bool();
    for (let i = 0; i < 4; i++) this.lengthCounters[i] = r.i32();
    for (let i = 0; i < 4; i++) this.lengthHalt[i] = r.bool();
    for (let i = 0; i < 4; i++) this.channelEnabled[i] = r.bool();
  }
}
