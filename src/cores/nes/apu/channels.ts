/**
 * The 2A03's five sound generators.
 *
 * Hardware mental model: each channel is a little clockwork of counters.
 * A *timer* divides the CPU clock down to an audio-rate tick that steps
 * a sequencer (the waveform shape); an *envelope* (pulses, noise) or
 * fixed volume scales it; a *length counter* auto-silences the channel
 * after a programmed time (that's how a note "ends" without the CPU
 * babysitting it); pulses add a *sweep* unit that bends the period for
 * portamento/siren effects. The frame counter (apu.ts) supplies the
 * slow quarter/half-frame clocks that drive envelopes/sweeps/lengths.
 *
 * Reference: https://www.nesdev.org/wiki/APU
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** $4003-style length index → frames-ish duration. Baked-in ROM table. */
// prettier-ignore
export const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30,
];

/** The four pulse duty cycles (12.5%, 25%, 50%, 75%-ish/negated 25%). */
const DUTY: readonly number[][] = [
  [0, 1, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 0, 0, 0, 0, 0],
  [0, 1, 1, 1, 1, 0, 0, 0],
  [1, 0, 0, 1, 1, 1, 1, 1],
];

/** Triangle's 32-step staircase: 15..0 then 0..15. */
// prettier-ignore
const TRIANGLE_SEQ = [
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

/** Noise periods (NTSC): CPU cycles between two steps of the shift register. */
// prettier-ignore
const NOISE_PERIODS = [
  4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068,
];

/** DMC byte-fetch rates (NTSC), in CPU cycles per output bit. */
// prettier-ignore
const DMC_RATES = [
  428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54,
];

/**
 * Envelope generator (pulses & noise): either a constant volume or a
 * 15→0 decay restarted by the "start" flag, clocked each quarter frame.
 */
class Envelope {
  start = false;
  loop = false;
  constant = false;
  param = 0; // volume when constant, divider period otherwise
  private divider = 0;
  private decay = 0;

  clockQuarter(): void {
    // One decay step takes (param + 1) quarter frames, so a full fade lasts
    // from 1/15 s to about 1 s.
    if (this.start) {
      this.start = false;
      this.decay = 15;
      this.divider = this.param;
      return;
    }
    if (this.divider > 0) {
      this.divider--;
      return;
    }
    this.divider = this.param;
    if (this.decay > 0) this.decay--;
    else if (this.loop) this.decay = 15;
  }

  /**
   * 4 bits: every channel has only 16 levels, which is part of the NES's
   * sound.
   */
  volume(): number {
    return this.constant ? this.param : this.decay;
  }

  save(w: StateWriter): void {
    w.bool(this.start);
    w.bool(this.loop);
    w.bool(this.constant);
    w.u8(this.param);
    w.u8(this.divider);
    w.u8(this.decay);
  }

  load(r: StateReader): void {
    this.start = r.bool();
    this.loop = r.bool();
    this.constant = r.bool();
    this.param = r.u8();
    this.divider = r.u8();
    this.decay = r.u8();
  }
}

/**
 * The two square-wave channels, usually melody and harmony. The wave is a
 * fixed pattern of 8 steps; how fast it is stepped through sets the pitch:
 * CPU clock / (16 * (timer + 1)).
 */
export class Pulse {
  /** Pulse 1 and 2 differ in one gate: sweep negate is one's-complement
   *  on pulse 1 (-change-1) and two's-complement on pulse 2 (-change). */
  constructor(private isPulse1: boolean) {}

  enabled = false;
  lengthCounter = 0;
  private lengthHalt = false;
  private envelope = new Envelope();

  // Which of the four waveforms, and where in its 8 steps we are.
  private duty = 0;
  private seqStep = 0;
  private timer = 0; // 11-bit period
  private timerCount = 0;

  private sweepEnabled = false;
  private sweepPeriod = 0;
  private sweepNegate = false;
  private sweepShift = 0;
  private sweepDivider = 0;
  private sweepReload = false;

  // The channel's four registers: $4000-$4003 for pulse 1, $4004-$4007 for
  // pulse 2. Most are write-only, so games keep their own copies.
  write(reg: number, v: number): void {
    switch (reg) {
      case 0:
        this.duty = v >> 6;
        this.lengthHalt = (v & 0x20) !== 0;
        this.envelope.loop = this.lengthHalt; // shared bit
        this.envelope.constant = (v & 0x10) !== 0;
        this.envelope.param = v & 0x0f;
        break;
      // Sweep: enable, period, direction, and how strongly the pitch bends.
      case 1:
        this.sweepEnabled = (v & 0x80) !== 0;
        this.sweepPeriod = (v >> 4) & 7;
        this.sweepNegate = (v & 0x08) !== 0;
        this.sweepShift = v & 7;
        this.sweepReload = true;
        break;
      case 2:
        this.timer = (this.timer & 0x700) | v;
        break;
      case 3:
        this.timer = (this.timer & 0xff) | ((v & 7) << 8);
        if (this.enabled) this.lengthCounter = LENGTH_TABLE[v >> 3];
        // Writing the high byte restarts the waveform & envelope.
        this.seqStep = 0;
        this.envelope.start = true;
        break;
    }
  }

  // $4015: switching a channel off also clears its length counter, so it
  // stays silent when switched on again.
  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.lengthCounter = 0;
  }

  /** Timers tick every OTHER cpu cycle (APU cycles). */
  clockTimer(): void {
    if (this.timerCount === 0) {
      this.timerCount = this.timer;
      this.seqStep = (this.seqStep + 1) & 7;
    } else {
      this.timerCount--;
    }
  }

  clockQuarter(): void {
    this.envelope.clockQuarter();
  }

  clockHalf(): void {
    // Sweep unit: continuously computes a target period; on its divider
    // hitting zero (and not muted) the period snaps to the target.
    const target = this.sweepTarget();
    if (
      this.sweepDivider === 0 &&
      this.sweepEnabled &&
      this.sweepShift > 0 &&
      !this.sweepMuted(target)
    ) {
      this.timer = target;
    }
    if (this.sweepDivider === 0 || this.sweepReload) {
      this.sweepDivider = this.sweepPeriod;
      this.sweepReload = false;
    } else {
      this.sweepDivider--;
    }

    if (!this.lengthHalt && this.lengthCounter > 0) this.lengthCounter--;
  }

  // The change is a fraction of the current period (period / 2^shift), so the
  // pitch bends by the same musical interval at each step.
  private sweepTarget(): number {
    const change = this.timer >> this.sweepShift;
    if (!this.sweepNegate) return this.timer + change;
    return this.isPulse1 ? this.timer - change - 1 : this.timer - change;
  }

  /** The sweep's mute applies even when the sweep is disabled. */
  private sweepMuted(target: number): boolean {
    return this.timer < 8 || target > 0x7ff;
  }

  // The current level, 0-15. The mixer in apu.ts combines the channels.
  output(): number {
    if (this.lengthCounter === 0) return 0;
    if (this.sweepMuted(this.sweepTarget())) return 0;
    return DUTY[this.duty][this.seqStep] ? this.envelope.volume() : 0;
  }

  save(w: StateWriter): void {
    w.bool(this.enabled);
    w.i32(this.lengthCounter);
    w.bool(this.lengthHalt);
    this.envelope.save(w);
    w.u8(this.duty);
    w.u8(this.seqStep);
    w.u16(this.timer);
    w.u16(this.timerCount);
    w.bool(this.sweepEnabled);
    w.u8(this.sweepPeriod);
    w.bool(this.sweepNegate);
    w.u8(this.sweepShift);
    w.u8(this.sweepDivider);
    w.bool(this.sweepReload);
  }

  load(r: StateReader): void {
    this.enabled = r.bool();
    this.lengthCounter = r.i32();
    this.lengthHalt = r.bool();
    this.envelope.load(r);
    this.duty = r.u8();
    this.seqStep = r.u8();
    this.timer = r.u16();
    this.timerCount = r.u16();
    this.sweepEnabled = r.bool();
    this.sweepPeriod = r.u8();
    this.sweepNegate = r.bool();
    this.sweepShift = r.u8();
    this.sweepDivider = r.u8();
    this.sweepReload = r.bool();
  }
}

/**
 * The bass channel: a stepped triangle wave with no volume control, only on
 * or off. Its extra linear counter times notes more finely than the length
 * counter can.
 */
export class Triangle {
  enabled = false;
  lengthCounter = 0;
  private control = false; // halts length AND linear counter reload mode
  private linearReloadValue = 0;
  private linearCounter = 0;
  private linearReload = false;
  private timer = 0;
  private timerCount = 0;
  private seqStep = 0;

  write(reg: number, v: number): void {
    switch (reg) {
      case 0:
        this.control = (v & 0x80) !== 0;
        this.linearReloadValue = v & 0x7f;
        break;
      case 2:
        this.timer = (this.timer & 0x700) | v;
        break;
      case 3:
        this.timer = (this.timer & 0xff) | ((v & 7) << 8);
        if (this.enabled) this.lengthCounter = LENGTH_TABLE[v >> 3];
        this.linearReload = true;
        break;
    }
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.lengthCounter = 0;
  }

  /** Triangle's timer runs at FULL cpu rate (hence one octave lower
   *  than a pulse with the same period value). */
  clockTimer(): void {
    if (this.timerCount === 0) {
      this.timerCount = this.timer;
      // Gating stops the *sequencer*, not the output: a silenced
      // triangle holds its last level instead of popping to zero.
      if (this.lengthCounter > 0 && this.linearCounter > 0) {
        this.seqStep = (this.seqStep + 1) & 31;
      }
    } else {
      this.timerCount--;
    }
  }

  clockQuarter(): void {
    if (this.linearReload) {
      this.linearCounter = this.linearReloadValue;
    } else if (this.linearCounter > 0) {
      this.linearCounter--;
    }
    if (!this.control) this.linearReload = false;
  }

  clockHalf(): void {
    if (!this.control && this.lengthCounter > 0) this.lengthCounter--;
  }

  output(): number {
    return TRIANGLE_SEQ[this.seqStep];
  }

  save(w: StateWriter): void {
    w.bool(this.enabled);
    w.i32(this.lengthCounter);
    w.bool(this.control);
    w.u8(this.linearReloadValue);
    w.u8(this.linearCounter);
    w.bool(this.linearReload);
    w.u16(this.timer);
    w.u16(this.timerCount);
    w.u8(this.seqStep);
  }

  load(r: StateReader): void {
    this.enabled = r.bool();
    this.lengthCounter = r.i32();
    this.control = r.bool();
    this.linearReloadValue = r.u8();
    this.linearCounter = r.u8();
    this.linearReload = r.bool();
    this.timer = r.u16();
    this.timerCount = r.u16();
    this.seqStep = r.u8();
  }
}

/**
 * Percussion: a shift register that produces a sequence of bits that sounds
 * random.
 */
export class Noise {
  enabled = false;
  lengthCounter = 0;
  private lengthHalt = false;
  private envelope = new Envelope();
  private mode = false; // "tone" mode: feedback taps bit 6 instead of 1
  private timer = NOISE_PERIODS[0]; // in CPU cycles, unlike the pulses' timer
  private timerCount = 0;
  /** 15-bit LFSR, seeded to 1 at power (all-zero would lock up). */
  private lfsr = 1;

  write(reg: number, v: number): void {
    switch (reg) {
      case 0:
        this.lengthHalt = (v & 0x20) !== 0;
        this.envelope.loop = this.lengthHalt;
        this.envelope.constant = (v & 0x10) !== 0;
        this.envelope.param = v & 0x0f;
        break;
      case 2:
        this.mode = (v & 0x80) !== 0;
        this.timer = NOISE_PERIODS[v & 0x0f];
        break;
      case 3:
        if (this.enabled) this.lengthCounter = LENGTH_TABLE[v >> 3];
        this.envelope.start = true;
        break;
    }
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.lengthCounter = 0;
  }

  clockTimer(): void {
    if (this.timerCount === 0) {
      // We are called every other CPU cycle, and counting n down to zero
      // takes n + 1 calls.
      this.timerCount = (this.timer >> 1) - 1;
      // XOR of two bits is fed back in at the top. With taps 0 and 1 the
      // sequence repeats after 32767 steps and sounds like hiss; with taps 0
      // and 6 it repeats after 93 (or 31), short enough to be heard as a
      // metallic tone.
      const tap = this.mode ? (this.lfsr >> 6) & 1 : (this.lfsr >> 1) & 1;
      const feedback = (this.lfsr & 1) ^ tap;
      this.lfsr = (this.lfsr >> 1) | (feedback << 14);
    } else {
      this.timerCount--;
    }
  }

  clockQuarter(): void {
    this.envelope.clockQuarter();
  }

  clockHalf(): void {
    if (!this.lengthHalt && this.lengthCounter > 0) this.lengthCounter--;
  }

  output(): number {
    if (this.lengthCounter === 0) return 0;
    return (this.lfsr & 1) === 0 ? this.envelope.volume() : 0;
  }

  save(w: StateWriter): void {
    w.bool(this.enabled);
    w.i32(this.lengthCounter);
    w.bool(this.lengthHalt);
    this.envelope.save(w);
    w.bool(this.mode);
    w.u16(this.timer);
    w.u16(this.timerCount);
    w.u16(this.lfsr);
  }

  load(r: StateReader): void {
    this.enabled = r.bool();
    this.lengthCounter = r.i32();
    this.lengthHalt = r.bool();
    this.envelope.load(r);
    this.mode = r.bool();
    this.timer = r.u16() || NOISE_PERIODS[0]; // older states could hold 0
    this.timerCount = r.u16();
    this.lfsr = r.u16();
  }
}

/**
 * The delta modulation channel: plays 1-bit delta-encoded samples
 * fetched from CPU memory by a tiny DMA engine that *stalls the CPU*
 * for each byte — the source of famous controller-misread glitches.
 * The fetch itself is performed by the Bus (which owns timing); the
 * channel just raises `wantsFetch`.
 */
export class Dmc {
  irqEnabled = false;
  irqFlag = false;
  loop = false;
  /** Timer period in APU (2-CPU-cycle) units — the DMC timer runs on
   *  the APU's get/put grid, which is what pins every DMC DMA's halt
   *  cycle to a "put" and makes AccuracyCoin's 432-cycle DMASync grid
   *  reproducible. */
  private rate = DMC_RATES[0] >> 1;
  private timerCount = 0;
  /** The timer reloaded during the CPU cycle in progress. */
  private reloaded = false;

  /** 7-bit DAC level — also directly writable via $4011. */
  private outputLevel = 0;

  private sampleAddress = 0xc000;
  private sampleLength = 1;
  private currentAddress = 0xc000;
  bytesRemaining = 0;

  private sampleBuffer = -1; // -1 = empty
  private shiftReg = 0;
  private bitsRemaining = 8;
  private silence = true;

  // ---- DMA scheduling (driven by the Bus's stall engine) ----
  /** A sample fetch is scheduled (halt attempts begin when the delay
   *  runs out; the Bus re-checks at the top of every read cycle). */
  dmaPending = false;
  /** CPU cycles until the first halt attempt. The Bus engages when it
   *  sees <=1 here, then its tickPre decrements to 0 during that cycle. */
  dmaDelay = 0;
  /** The fetch's reason evaporated ($4015 disable) after scheduling:
   *  halt for one cycle, then bail — unless a write cycle blocked the
   *  halt attempt first, in which case the DMA never happens. */
  private dmaAbort = false;
  /** Enable latency: a $4015 enable only permits DMAs from the first
   *  get cycle >= write+4. A reload falling due inside this window
   *  waits it out (AccuracyCoin DMC codes L/M/N time all three cases). */
  private enableGate = 0;
  /** The pending DMA is a load (the first fetch after a $4015 enable), not a
   *  reload (the shifter ran empty). Both halt the CPU on any read cycle once
   *  due; they differ in when they fall due and in how they end when the
   *  sample runs out at the same time. */
  dmaIsLoad = false;

  write(reg: number, v: number): void {
    switch (reg) {
      case 0:
        this.irqEnabled = (v & 0x80) !== 0;
        if (!this.irqEnabled) this.irqFlag = false;
        this.loop = (v & 0x40) !== 0;
        this.rate = DMC_RATES[v & 0x0f] >> 1;
        // The write is on the bus for the whole cycle, so a timer reloading
        // in that same cycle already takes the new rate.
        if (this.reloaded) this.timerCount = this.rate - 1;
        break;
      case 1:
        this.outputLevel = v & 0x7f;
        break;
      case 2:
        this.sampleAddress = 0xc000 | ((v & 0xff) << 6);
        break;
      case 3:
        this.sampleLength = ((v & 0xff) << 4) | 1;
        break;
    }
  }

  /**
   * $4015 bit 4. Enabling with an exhausted sample restarts it and —
   * if the 1-byte buffer is empty — schedules a "load" DMA whose halt
   * lands on the next get cycle at least 3 cycles out (the 3-or-4 CPU
   * cycle enable latency AccuracyCoin's DMC codes L/M/N measure).
   */
  setEnabled(on: boolean, cycleParityOdd: boolean): void {
    if (!on) {
      this.bytesRemaining = 0;
      // A scheduled DMA whose halt attempt is still >= 2 cycles away
      // aborts (one halt cycle, then nothing). Any closer and it is
      // committed: it runs to completion despite the disable —
      // AccuracyCoin's Explicit DMA Abort sweeps all 16 alignments.
      if (this.dmaPending && this.dmaDelay >= 2) this.dmaAbort = true;
    } else if (this.bytesRemaining === 0) {
      this.restart();
      // A reload already ticking when the enable lands may not run
      // before this window closes (the enable latency of codes L-N).
      this.enableGate = cycleParityOdd ? 5 : 4;
      if (this.sampleBuffer < 0 && !this.dmaPending) {
        // Fresh load: halts on the SECOND get cycle after the write.
        this.dmaPending = true;
        this.dmaDelay = cycleParityOdd ? 3 : 4;
        this.dmaAbort = false;
        this.dmaIsLoad = true;
      }
    }
    this.irqFlag = false;
  }

  private restart(): void {
    this.currentAddress = this.sampleAddress;
    this.bytesRemaining = this.sampleLength;
  }

  /** Bus tickPre: count the scheduled halt attempt down, one per cycle. */
  tickDma(): void {
    this.reloaded = false;
    if (this.dmaDelay > 0) this.dmaDelay--;
    if (this.enableGate > 0) this.enableGate--;
  }

  /** Checked by the Bus at the top of each CPU read cycle. */
  dmaEngages(): boolean {
    return this.dmaPending && this.dmaDelay <= 1;
  }

  /** After the halt cycle: is this DMA a 1-cycle abort? */
  dmaAborts(): boolean {
    return this.dmaAbort;
  }

  dmaFinished(): void {
    if (this.rearmAbort) {
      // The dying load hands off to the doomed reload (see completeFetch).
      this.rearmAbort = false;
      this.dmaPending = true;
      this.dmaAbort = true;
      this.dmaDelay = 3; // halt attempts from one cycle past the exhaust
      this.dmaIsLoad = false;
      return;
    }
    this.dmaPending = false;
    this.dmaAbort = false;
    this.dmaDelay = 0;
  }

  /** A write cycle blocked the halt attempt. Ordinary DMAs just wait;
   *  an already-aborted ("1-cycle") DMA silently never happens. */
  dmaBlockedByWrite(): void {
    if (this.dmaEngages() && this.dmaAborts()) this.dmaFinished();
  }

  fetchAddress(): number {
    return this.currentAddress;
  }

  /** A finishing load must leave a 1-cycle aborted reload behind. */
  private rearmAbort = false;

  /** Bus delivers the DMA'd byte (after stalling the CPU). */
  completeFetch(value: number): void {
    this.sampleBuffer = value;
    this.currentAddress = this.currentAddress === 0xffff ? 0x8000 : this.currentAddress + 1;
    if (this.bytesRemaining > 0 && --this.bytesRemaining === 0) {
      if (this.loop) this.restart();
      else {
        if (this.irqEnabled) this.irqFlag = true;
        // Playback stopping right after a reload was pre-armed is the
        // "implicit abort": same >=2-cycles-out rule as the explicit one.
        if (this.dmaPending && this.dmaDelay >= 2 && !this.dmaIsLoad) {
          this.dmaAbort = true;
        }
        // A load completing exactly when the output unit was about to
        // pre-arm its reload (one tick before the shifter empties)
        // still arms it — with the reason instantly gone: the 1-cycle
        // implicit-abort DMA (Implicit DMA Abort key1's two 01s).
        if (this.dmaIsLoad && this.timerCount === 0 && this.bitsRemaining === 1) {
          this.rearmAbort = true;
        }
      }
    }
  }

  /** Runs on the APU grid: once per even ("get") CPU cycle. */
  clockTimer(): void {
    if (this.timerCount > 0) {
      this.timerCount--;
      // One APU tick before the shifter will empty, the DMA engine
      // pre-arms the reload — this early window is where explicit and
      // implicit aborts live (halt attempts still begin one cycle
      // after the actual byte consumption below: delay 3 = 2 cycles of
      // lead + 1).
      if (
        this.timerCount === 0 &&
        this.bitsRemaining === 1 &&
        this.bytesRemaining > 0 &&
        !this.dmaPending
      ) {
        this.dmaPending = true;
        this.dmaDelay = Math.max(3, this.enableGate);
        this.dmaAbort = false;
        this.dmaIsLoad = this.enableGate > 3;
      }
      return;
    }
    this.timerCount = this.rate - 1;
    this.reloaded = true;

    // Output unit: shift one delta bit, nudging the DAC +-2.
    // Each bit says only "up" or "down" by 2, so a sample takes an eighth of
    // the space of 8-bit audio but can't follow fast changes.
    if (!this.silence) {
      if ((this.shiftReg & 1) !== 0) {
        if (this.outputLevel <= 125) this.outputLevel += 2;
      } else if (this.outputLevel >= 2) {
        this.outputLevel -= 2;
      }
    }
    this.shiftReg >>= 1;

    if (--this.bitsRemaining === 0) {
      this.bitsRemaining = 8;
      if (this.sampleBuffer < 0) {
        this.silence = true;
      } else {
        this.silence = false;
        this.shiftReg = this.sampleBuffer;
        this.sampleBuffer = -1;
        // Emptying the buffer mid-sample schedules a "reload" DMA whose
        // halt attempt lands on the very next (put) cycle — unless a
        // fresh $4015 enable's latency window is still open.
        if (this.bytesRemaining > 0 && !this.dmaPending) {
          this.dmaPending = true;
          this.dmaDelay = Math.max(1, this.enableGate);
          this.dmaAbort = false;
          this.dmaIsLoad = this.enableGate > 1;
        }
      }
    }
  }

  output(): number {
    return this.outputLevel;
  }

  save(w: StateWriter): void {
    w.bool(this.irqEnabled);
    w.bool(this.irqFlag);
    w.bool(this.loop);
    w.u16(this.rate);
    w.u16(this.timerCount);
    w.u8(this.outputLevel);
    w.u16(this.sampleAddress);
    w.u16(this.sampleLength);
    w.u16(this.currentAddress);
    w.i32(this.bytesRemaining);
    w.i32(this.sampleBuffer);
    w.u8(this.shiftReg);
    w.u8(this.bitsRemaining);
    w.bool(this.silence);
    w.bool(this.dmaPending);
    w.u8(this.dmaDelay);
    w.bool(this.dmaAbort);
    w.u8(this.enableGate);
    w.bool(this.dmaIsLoad);
    w.bool(this.rearmAbort);
  }

  load(r: StateReader): void {
    this.irqEnabled = r.bool();
    this.irqFlag = r.bool();
    this.loop = r.bool();
    this.rate = r.u16();
    this.timerCount = r.u16();
    this.outputLevel = r.u8();
    this.sampleAddress = r.u16();
    this.sampleLength = r.u16();
    this.currentAddress = r.u16();
    this.bytesRemaining = r.i32();
    this.sampleBuffer = r.i32();
    this.shiftReg = r.u8();
    this.bitsRemaining = r.u8();
    this.silence = r.bool();
    this.dmaPending = r.bool();
    this.dmaDelay = r.u8();
    this.dmaAbort = r.bool();
    this.enableGate = r.u8();
    this.dmaIsLoad = r.bool();
    this.rearmAbort = r.bool();
  }
}
