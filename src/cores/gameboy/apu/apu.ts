/**
 * The sound: four voices, a sequencer, and a mixer for two ears.
 *
 * The voices are in channels.ts. This is what holds them together.
 *
 * == The sequencer ==
 *
 * It gives the slow beat for everything that changes during a note, 512 steps
 * per second, in groups of eight:
 *
 *   step      0   1   2   3   4   5   6   7
 *   length    x       x       x       x        256 times a second
 *   sweep             x               x        128
 *   envelope                              x     64
 *
 * It has no timer of its own. Like TIMA, it watches a bit of the counter
 * behind DIV (timer.ts), and moves when that bit falls. So a program that
 * writes to DIV all the time slows down its own music.
 *
 * == The mixer ==
 *
 *   NR50 $FF24  volume, bits 4-6 left, bits 0-2 right (0 is quiet, not silent)
 *   NR51 $FF25  who is heard where: a bit for each voice, bits 4-7 left,
 *               bits 0-3 right. That is all the stereo there is: left, right,
 *               or both. The console's own speaker plays both sides together.
 *   NR52 $FF26  bit 7: sound on; bits 0-3: which voices are playing (read only)
 *
 * After the mixer there is a capacitor on each side. It lets only changes
 * through and slowly takes away anything constant, as loudspeakers don't like
 * that. We hear it as a slight loss of bass.
 *
 * == From two million values to 48,000 ==
 *
 * The voices can change every two clocks, 2,097,152 times a second. A sound
 * card wants about 48,000 values. Each of those is the average over its time,
 * which also removes most of what is too high to be heard and would come back
 * as wrong tones ("aliasing").
 *
 * Tests: blargg's dmg_sound and cgb_sound, SameSuite's apu.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { Noise, Pulse, Wave } from "./channels";

/** Steps of two clocks in a second. */
const STEPS = 4194304 / 2;

/** A step of the sequencer in which nothing happens; the next one is 0. */
const NOTHING = -1;

export class Apu {
  private readonly pulse1: Pulse;
  private readonly pulse2: Pulse;
  private readonly wave: Wave;
  private readonly noise: Noise;

  private on = false;
  private nr50 = 0;
  private nr51 = 0;
  /** What the sequencer does next, 0-7, or NOTHING. */
  private sequence = 0;
  /** The pulses and the noise move only in every second step. */
  private second = false;

  // ---- towards the sound card. Not part of the console's state. -----------------------
  private stepsPerSample = STEPS / 48000;
  private sampleTime = 0;
  private sumLeft = 0;
  private sumRight = 0;
  private summed = 0;
  private capacitorLeft = 0;
  private capacitorRight = 0;
  private capacitorKeeps = 1;
  private readonly samples = new Float32Array(16384);
  private sampleCount = 0;

  constructor(private readonly color: boolean) {
    this.pulse1 = new Pulse(true, color);
    this.pulse2 = new Pulse(false, color);
    this.wave = new Wave(color);
    this.noise = new Noise(color);
    this.setSampleRate(48000);
  }

  setSampleRate(hz: number): void {
    this.stepsPerSample = STEPS / hz;
    // How much of its charge the capacitor keeps in a clock was measured. The
    // Color loses it much faster, so it has less bass.
    this.capacitorKeeps = (this.color ? 0.998943 : 0.999958) ** (4194304 / hz);
  }

  // ==========================================================================
  // Time
  // ==========================================================================

  /** Two clocks. */
  clock(): void {
    if (this.on) {
      this.second = !this.second;
      if (this.second) {
        this.pulse1.clock();
        this.pulse2.clock();
        this.noise.clock();
      }
      this.wave.clock();
    }
    this.mix();
  }

  /** The bit behind DIV has fallen: one step of the sequencer. */
  clockSequencer(): void {
    if (!this.on) return;
    const step = this.sequence;
    this.sequence = (step + 1) & 7;
    this.pulse1.clockEnvelope();
    this.pulse2.clockEnvelope();
    this.noise.clockEnvelope();
    if (!(step & 1)) {
      this.pulse1.clockLength();
      this.pulse2.clockLength();
      this.wave.clockLength();
      this.noise.clockLength();
    }
    if ((step & 3) === 2) this.pulse1.clockSweep();
    if (step === 6) {
      this.pulse1.countEnvelope();
      this.pulse2.countEnvelope();
      this.noise.countEnvelope();
    }
  }

  /** The same bit has risen: halfway to the next step. */
  halfStep(): void {
    if (!this.on) return;
    this.pulse1.prepareEnvelope();
    this.pulse2.prepareEnvelope();
    this.noise.prepareEnvelope();
  }

  // ==========================================================================
  // Mixing
  // ==========================================================================

  private mix(): void {
    const { nr50, nr51 } = this;
    let left = 0;
    let right = 0;
    // A DAC turns 0 into its highest voltage and 15 into its lowest. That it
    // is upside down can't be heard, but a DAC that is switched off gives
    // nothing at all, which is halfway between. So switching one makes a
    // click, on the real console too.
    if (this.pulse1.dac) {
      const v = 7.5 - this.pulse1.output;
      if (nr51 & 0x10) left += v;
      if (nr51 & 0x01) right += v;
    }
    if (this.pulse2.dac) {
      const v = 7.5 - this.pulse2.output;
      if (nr51 & 0x20) left += v;
      if (nr51 & 0x02) right += v;
    }
    if (this.wave.dac) {
      const v = 7.5 - this.wave.output;
      if (nr51 & 0x40) left += v;
      if (nr51 & 0x04) right += v;
    }
    if (this.noise.dac) {
      const v = 7.5 - this.noise.output;
      if (nr51 & 0x80) left += v;
      if (nr51 & 0x08) right += v;
    }
    this.sumLeft += left * (((nr50 >> 4) & 7) + 1);
    this.sumRight += right * ((nr50 & 7) + 1);
    this.summed++;
    if (++this.sampleTime >= this.stepsPerSample) this.finishSample();
  }

  private finishSample(): void {
    this.sampleTime -= this.stepsPerSample;
    // Four voices of ±7.5, times 8, are ±240. Leave some room: full volume in
    // all four at once doesn't happen, and would hurt.
    const scale = 1 / (this.summed * 320);
    const left = this.sumLeft * scale;
    const right = this.sumRight * scale;
    this.sumLeft = this.sumRight = this.summed = 0;

    // The capacitor charges towards the input, and we get what is left.
    const outLeft = left - this.capacitorLeft;
    const outRight = right - this.capacitorRight;
    this.capacitorLeft = left - outLeft * this.capacitorKeeps;
    this.capacitorRight = right - outRight * this.capacitorKeeps;
    if (this.sampleCount + 2 > this.samples.length) return; // nobody is listening
    this.samples[this.sampleCount++] = outLeft;
    this.samples[this.sampleCount++] = outRight;
  }

  /** Left and right take turns. Returns how many values there are. */
  drainSamples(out: Float32Array): number {
    const n = Math.min(this.sampleCount, out.length);
    out.set(this.samples.subarray(0, n));
    this.sampleCount = 0;
    return n;
  }

  // ==========================================================================
  // What the CPU sees: $FF10-$FF3F
  // ==========================================================================

  read(addr: number): number {
    if (addr >= 0xff30) return this.wave.readRam(addr & 15);
    if (addr < 0xff15) return this.pulse1.read(addr - 0xff10);
    if (addr < 0xff1a) return this.pulse2.read(addr - 0xff15);
    if (addr < 0xff1f) return this.wave.read(addr - 0xff1a);
    if (addr < 0xff24) return this.noise.read(addr - 0xff1f);
    switch (addr) {
      case 0xff24: return this.nr50;
      case 0xff25: return this.nr51;
      case 0xff26:
        return (
          (this.on ? 0xf0 : 0x70) |
          (this.pulse1.on ? 1 : 0) |
          (this.pulse2.on ? 2 : 0) |
          (this.wave.on ? 4 : 0) |
          (this.noise.on ? 8 : 0)
        );
      default: return 0xff;
    }
  }

  /** Skip the end of the boot ROM's "ba-ding". */
  fadeOut(): void {
    this.pulse1.fadeOut();
  }

  /** PCM12 and PCM34, on the Color: what two voices give to their DACs right
   *  now. Nintendo never documented them; they are a gift to test ROMs. */
  outputs(pair: number): number {
    return pair === 0
      ? this.pulse1.output | (this.pulse2.output << 4)
      : this.wave.output | (this.noise.output << 4);
  }

  write(addr: number, value: number): void {
    if (addr >= 0xff30) {
      this.wave.writeRam(addr & 15, value);
      return;
    }
    if (!this.on) {
      // Switched off, nothing can be written, except that the first Game Boy's
      // length counters live on (blargg: 08-len ctr during power).
      if (this.color) return;
      if (addr === 0xff11) this.pulse1.writeLengthOnly(value);
      else if (addr === 0xff16) this.pulse2.writeLengthOnly(value);
      else if (addr === 0xff1b) this.wave.writeLengthOnly(value);
      else if (addr === 0xff20) this.noise.writeLengthOnly(value);
      return;
    }
    const lengthNext = (this.sequence & 1) === 0;
    if (addr < 0xff15) this.pulse1.write(addr - 0xff10, value, lengthNext, !this.second);
    else if (addr < 0xff1a) this.pulse2.write(addr - 0xff15, value, lengthNext, !this.second);
    else if (addr < 0xff1f) this.wave.write(addr - 0xff1a, value, lengthNext);
    else if (addr < 0xff24) this.noise.write(addr - 0xff1f, value, lengthNext, !this.second);
    else if (addr === 0xff24) this.nr50 = value;
    else if (addr === 0xff25) this.nr51 = value;
  }

  /**
   * NR52 bit 7. Off means: all registers are cleared, which saves some of the
   * battery. The wave's samples stay.
   *
   * `divHigh`: is the bit that drives the sequencer 1 right now? Then the
   * first time it falls doesn't count (SameSuite: div_write_trigger_10).
   */
  switch(on: boolean, divHigh: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (on) {
      this.sequence = divHigh ? NOTHING : 0;
      this.second = true; // so the pulses take their first step in four clocks
      return;
    }
    this.nr50 = this.nr51 = 0;
    for (const channel of [this.pulse1, this.pulse2, this.wave, this.noise]) channel.reset(!this.color);
  }

  // ---- savestate -----------------------------------------------------------------------

  /** Without the sample being collected and the capacitor's charge: how the
   *  sound gets to the player's speakers isn't the console's business. */
  saveState(w: StateWriter): void {
    for (const channel of [this.pulse1, this.pulse2, this.wave, this.noise]) channel.saveState(w);
    w.bool(this.on);
    w.u8(this.nr50);
    w.u8(this.nr51);
    w.i32(this.sequence);
    w.bool(this.second);
  }

  loadState(r: StateReader): void {
    for (const channel of [this.pulse1, this.pulse2, this.wave, this.noise]) channel.loadState(r);
    this.on = r.bool();
    this.nr50 = r.u8();
    this.nr51 = r.u8();
    this.sequence = r.i32();
    this.second = r.bool();
    this.sampleCount = 0;
    this.sumLeft = this.sumRight = this.summed = this.sampleTime = 0;
  }
}
