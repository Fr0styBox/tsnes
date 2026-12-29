/**
 * One voice of the "Zelda" program (zelda.ts), for one frame: 80 samples.
 *
 *   samples in ARAM or RAM  -> unpack -> change the pitch --+
 *   or a simple wave  --------------------------------------+-> up to 3 filters
 *        -> for each bus: volume, and add
 *
 * == AFC ==
 *
 * Most sounds are packed in a format of this program's own. It works like the
 * ADPCM of samples.ts: only the difference to a guess from the two samples before
 * is stored. A block has 16 samples in 9 bytes, or in 5 for sounds that needn't be
 * good:
 *
 *   byte 0         1        2             8
 *   | scale  n | s0  s1 | s2  s3 | ... | s14 s15 |
 *
 * The 16 pairs of coefficients are the same for all sounds, and n picks one.
 * Blocks can only be unpacked as a whole. What isn't needed yet is kept in the
 * voice's block until the next frame.
 *
 * == Two ways to be loud ==
 *
 * A voice either has up to six channels, each with an address of a bus and a
 * volume; or a place around the listener, from which this program works out the
 * volumes of eight buses. Volumes never jump, which would click. They go to their
 * goal in 32 steps.
 */

import {
  BLOCK, clamp16, FRAME, INPUT, NOISE, PAN, PREDICT, REAR_2, REAR_3, REAR_LEFT, REAR_RIGHT, LEFT, RIGHT, ECHOES, round, roundSum,
  SCRATCH, TAPS, VOICE, WAVES, type ZeldaMemory,
} from "./zelda-memory";

/** What is where in a voice's block. The DSP reads all of it, and writes back the
 *  first 128 words, which change while it plays. */
const enum V {
  Active = 0x00,
  Done = 0x01, //       set here when the sound is over
  Pitch = 0x02, //      old samples per new one, in 4096ths
  Restart = 0x04, //    begin at the start
  Wrap = 0x05, //       plain samples: the end was reached exactly
  Hold = 0x06, //       don't go on, but repeat the last sample
  Delay = 0x07, //      so many old samples are kept for channels with a delay
  Channels = 0x08, //   six times: bus, goal of the volume, volume, delays
  Pan = 0x28, //        left to right, and front to back, 7 bits each
  Echo = 0x29, //       how much of it also goes to the second four buses
  Volume = 0x2a,
  VolumeGoal = 0x2b,
  Placed = 0x2c, //     has a place instead of channels
  Between = 0x30, //    how far it is between two old samples, in 4096ths
  Left = 0x32, //       unpacked samples that haven't been used
  Last = 0x33,
  Offset = 0x34, //     where it is, from the start of the sound (32 bits)
  UntilWrap = 0x36,
  At = 0x38, //         address in ARAM (32 bits)
  Remaining = 0x3a, //  samples until the end (32 bits)
  History = 0x3c, //    the last four old samples
  FilterHistory = 0x40,
  ShelfHistory = 0x54,
  Unpacked = 0x58, //   the last block, 16 samples
  Before = 0x66, //     ... of which the last two are for the next guess
  Previous = 0x67,
  DelayHistory = 0x68,
  Smooth = 0x78, //     for the third filter: what came out last, and went in

  Format = 0x80,
  Loop = 0x81,
  LoopPrevious = 0x82, // the two samples before the start of the loop
  LoopBefore = 0x83,
  Filters = 0x84, //    bits 0-4: how many weights the first has; 5: the second
  EndsSilent = 0x85, // over when its volume has come down to 0
  LoopStart = 0x88, //  in samples (32 bits)
  End = 0x8a,
  Base = 0x8c, //       address of the sound (32 bits)
  Weights = 0x90,
  Shelf = 0xa4, //      four coefficients
  Smoothing = 0xa8,
  Size = 0xc0,
}
/** Words that are written back. */
const SAVED = 0x80;

/** Formats that aren't simple waves. The two for AFC are also the size of a
 *  block. */
const AFC_SMALL = 5;
const AFC = 9;
const BYTES = 8;
const WORDS = 16;
const RAM_AS_IS = 32; // from RAM, at the pitch that it has
const RAM_WORDS = 33;

/** The simple waves, by format. */
const enum Wave {
  Square = 0,
  Saw = 1,
  BentSquare = 2, //  its pitch is changed by another voice
  Pulse = 3, //       on for a quarter of the time
  Table = 4, //       from the game's table
  Constant = 6,
  Table2 = 7,
  BentTable = 10,
  Noise = 11,
  Noise2 = 12,
}
/** Where one voice leaves what another one's pitch is changed by. */
const BEND = REAR_RIGHT;

/** Buses for a voice with a place: four, and four for more distance. */
const PLACES = [LEFT, RIGHT, REAR_LEFT, REAR_RIGHT, ECHOES + 0xc0, ECHOES + 0x120, REAR_2, REAR_3];

export class ZeldaVoice {
  /** 80 samples start here. The first filter needs older ones in front, and moves
   *  this. */
  private samples = VOICE;
  /** For PLACES: volumes, and what is still missing to the goals. */
  private readonly volumes = new Int16Array(8);
  private readonly changes = new Int16Array(8);

  constructor(
    private readonly memory: ZeldaMemory,
    private readonly aram: Uint8Array,
  ) {}

  /** Play the voice whose block is at `address`. False: it's silent. */
  play(address: number): boolean {
    const { memory } = this;
    const { d } = memory;
    memory.load(address, BLOCK, V.Size);
    if (!d[BLOCK + V.Active] || d[BLOCK + V.Done]) return false;
    this.samples = VOICE;
    if (d[BLOCK + V.Hold]) d.fill(d[BLOCK + V.Last], VOICE, VOICE + FRAME);
    else this.source();
    this.filters();
    if (d[BLOCK + V.Placed]) this.mixPlaced();
    else this.mixChannels();
    if (!d[BLOCK + V.Hold]) d[BLOCK + V.Restart] = 0;
    memory.save(address, BLOCK, SAVED);
    return true;
  }

  // ---- where samples come from -----------------------------------------------------

  private source(): void {
    const { d } = this.memory;
    const format = d[BLOCK + V.Format];
    if (format === RAM_AS_IS) {
      this.fromRam(FRAME, VOICE);
      return;
    }
    const sampled = format === AFC || format === AFC_SMALL || format === BYTES || format === WORDS || format === RAM_WORDS;
    if (!sampled) {
      d[BLOCK + V.Between] = this.wave(format, d[BLOCK + V.Between] & 0xffff, d[BLOCK + V.Pitch] & 0xffff);
      return;
    }
    /** So many old samples are needed for 80 new ones. */
    const count = ((d[BLOCK + V.Between] & 0xffff) + (d[BLOCK + V.Pitch] & 0xffff) * FRAME) >>> 12;
    if (format === RAM_WORDS) this.fromRam(count, INPUT);
    else if (format === BYTES || format === WORDS) this.plain(count, format === WORDS);
    else this.unpack(count);
    this.changePitch();
  }

  /** Samples in AFC, `count` of them to INPUT. */
  private unpack(count: number): void {
    const { memory } = this;
    const { d } = memory;
    let to = INPUT;
    if (d[BLOCK + V.Restart]) {
      d[BLOCK + V.Left] = d[BLOCK + V.Before] = d[BLOCK + V.Previous] = 0;
      memory.setWide(BLOCK + V.Remaining, memory.wide(BLOCK + V.End));
      memory.setWide(BLOCK + V.At, memory.wide(BLOCK + V.Base));
    }
    if (d[BLOCK + V.Done]) {
      d.fill(0, to, to + count);
      return;
    }
    // (A loop of no length would never end. The real program hangs there.)
    for (let loops = 0; loops < 1000; loops++) {
      // What is left of the last block. All of it is copied, even if fewer are
      // needed: they are only overwritten later.
      const left = d[BLOCK + V.Left];
      for (let i = 0; i < left; i++) d[to + i] = d[BLOCK + V.Unpacked + 16 - left + i];
      if (count <= left) {
        d[BLOCK + V.Left] = left - count;
        return;
      }
      to += left;
      count -= left;

      const remaining = memory.wide(BLOCK + V.Remaining);
      if (remaining >= count) {
        const blocks = (count + 15) >> 4;
        // Of these, some may be left. But a sound can also end in the middle of a
        // block, and what comes after its end doesn't count.
        const after = remaining - 16 * blocks;
        const more = after >= 0 ? 16 * blocks - count : remaining - count;
        d[BLOCK + V.Left] = more;
        memory.setWide(BLOCK + V.Remaining, Math.max(after, 0));
        this.unpackBlocks(blocks, to);
        if (!more) return;
        const last = to + 16 * blocks - 16;
        d.copyWithin(BLOCK + V.Unpacked, last, last + 16);
        // They are counted from the end of the block, so if it isn't full, they
        // have to move there.
        const end = d[BLOCK + V.End + 1];
        if (after <= 0 && end) {
          for (let i = 0, from = BLOCK + V.Unpacked + ((end + 15) & 15); i < more; i++) {
            d[BLOCK + V.Unpacked + 15 - i] = d[from - i];
          }
        }
        return;
      }
      // The sound ends before that.
      if (remaining) {
        this.unpackBlocks((remaining + 15) >> 4, to);
        to += remaining;
        count -= remaining;
      }
      if (!d[BLOCK + V.Loop]) {
        d[BLOCK + V.Done] = 1;
        d.fill(0, to, to + count);
        return;
      }
      // Go on at the start of the loop. That may be in the middle of a block, too.
      const start = memory.wide(BLOCK + V.LoopStart);
      memory.setWide(BLOCK + V.At, (start >> 4) * d[BLOCK + V.Format] + memory.wide(BLOCK + V.Base));
      d[BLOCK + V.Previous] = d[BLOCK + V.LoopPrevious];
      d[BLOCK + V.Before] = d[BLOCK + V.LoopBefore];
      this.unpackBlocks(1, BLOCK + V.Unpacked);
      const use = 16 - (start & 15);
      d[BLOCK + V.Left] = use;
      memory.setWide(BLOCK + V.Remaining, memory.wide(BLOCK + V.End) - start - use);
    }
  }

  /** Unpack whole blocks from where the voice is in ARAM. */
  private unpackBlocks(blocks: number, to: number): void {
    const { memory, aram } = this;
    const { d } = memory;
    const mask = aram.length - 1;
    const size = d[BLOCK + V.Format];
    let at = memory.wide(BLOCK + V.At);
    let previous = d[BLOCK + V.Previous];
    let before = d[BLOCK + V.Before];
    memory.setWide(BLOCK + V.At, at + blocks * size);
    for (let block = 0; block < blocks; block++) {
      const header = aram[at++ & mask];
      const c1 = d[PREDICT + 2 * (header & 15)];
      const c2 = d[PREDICT + 2 * (header & 15) + 1];
      // Coefficients have 11 bits behind the point. So has the sum.
      const unit = 1 << (11 + (header >> 4));
      let bits = 0;
      /** `previous` as it was calculated, without the limits of 16 bits: only its
       *  lower 16 bits. The first product uses this one. It only makes a difference
       *  when a sound is too loud, which it shouldn't be. */
      let raw = previous;
      for (let i = 0; i < 16; i++) {
        // Take the uppermost 4 bits, or 2, with their sign.
        let stored: number;
        if (size === AFC_SMALL) {
          bits = i & 3 ? bits << 2 : aram[at++ & mask] << 24;
          stored = (bits >> 30) << 2;
        } else {
          bits = i & 1 ? bits << 4 : aram[at++ & mask] << 24;
          stored = bits >> 28;
        }
        const sum = stored * unit + c1 * raw + c2 * before;
        before = previous;
        // Shifted by 11, with the limits of 16 bits.
        previous = sum >= 0x4000000 ? 32767 : sum < -0x4000000 ? -32768 : sum >> 11;
        raw = (Math.floor(sum / 2048) << 16) >> 16;
        d[to++] = previous;
      }
    }
    d[BLOCK + V.Previous] = previous;
    d[BLOCK + V.Before] = before;
  }

  /** Samples that aren't packed, of 8 or 16 bits. */
  private plain(count: number, wide: boolean): void {
    const { memory } = this;
    const { d } = memory;
    let to = INPUT;
    /** Go to `Offset`. */
    const go = (): void => {
      const offset = memory.wide(BLOCK + V.Offset);
      memory.setWide(BLOCK + V.Remaining, memory.wide(BLOCK + V.End) - offset);
      memory.setWide(BLOCK + V.At, (wide ? 2 * offset : offset) + memory.wide(BLOCK + V.Base));
      d[BLOCK + V.Wrap] = 0;
    };
    if (!d[BLOCK + V.Done]) {
      if (d[BLOCK + V.Restart]) go();
      let over = d[BLOCK + V.Wrap] !== 0;
      for (let loops = 0; loops < 1000; loops++) {
        if (over) {
          d[BLOCK + V.Wrap] = 0;
          if (!d[BLOCK + V.Loop]) break;
          memory.setWide(BLOCK + V.Offset, memory.wide(BLOCK + V.LoopStart));
          go();
        }
        const at = memory.wide(BLOCK + V.At);
        const remaining = memory.wide(BLOCK + V.Remaining);
        over = remaining < count;
        if (over) {
          this.fromAram(at, to, remaining, wide);
          to += remaining;
          count -= remaining;
          continue;
        }
        this.fromAram(at, to, count, wide);
        if (remaining === count) d[BLOCK + V.Wrap] = 1;
        memory.setWide(BLOCK + V.Remaining, remaining - count);
        memory.setWide(BLOCK + V.At, at + (wide ? 2 * count : count));
        return;
      }
    }
    d.fill(0, to, to + count);
    d[BLOCK + V.Done] = 1;
  }
  private fromAram(at: number, to: number, count: number, wide: boolean): void {
    const { aram } = this;
    const { d } = this.memory;
    const mask = aram.length - 1;
    if (wide) {
      at &= ~1;
      for (let i = 0; i < count; i++) d[to + i] = (aram[(at + 2 * i) & mask] << 8) | aram[(at + 2 * i + 1) & mask];
    } else for (let i = 0; i < count; i++) d[to + i] = aram[(at + i) & mask] << 8;
  }

  /** Samples of 16 bits from RAM. The game fills a ring buffer there while it plays,
   *  with music from the disc for example. */
  private fromRam(count: number, to: number): void {
    const { memory } = this;
    const { d } = memory;
    const remaining = memory.wide(BLOCK + V.Remaining);
    if (remaining <= count) {
      // The end. The last sample is repeated.
      this.copyRam(remaining, to);
      d.fill(d[to + remaining - 1], to + remaining, to + count);
      d[BLOCK + V.Done] = 1;
      d[BLOCK + V.Remaining + 1] = 0;
      return;
    }
    memory.setWide(BLOCK + V.Remaining, remaining - count);
    // The buffer's length in samples. Only one word, so without a sign.
    const untilWrap = (d[BLOCK + V.End] & 0xffff) - (d[BLOCK + V.Offset] & 0xffff);
    d[BLOCK + V.UntilWrap] = untilWrap;
    if (untilWrap >= count) {
      this.copyRam(count, to);
      return;
    }
    this.copyRam(untilWrap, to);
    d[BLOCK + V.Offset] = 0;
    memory.setWide(BLOCK + V.Base, memory.wide(BLOCK + V.LoopStart));
    this.copyRam(count - untilWrap, to + untilWrap);
  }
  private copyRam(count: number, to: number): void {
    if (count <= 0) return;
    const { memory } = this;
    const { d } = memory;
    const offset = d[BLOCK + V.Offset] & 0xffff;
    // DMA begins at a multiple of 4 bytes, so perhaps one sample earlier.
    const odd = offset & 1;
    memory.load(memory.wide(BLOCK + V.Base) + 2 * (offset - odd), SCRATCH, count + 2);
    d[BLOCK + V.Offset] = offset + count;
    d.copyWithin(to, SCRATCH + odd, SCRATCH + odd + count);
  }

  /**
   * A simple wave, as in much older consoles: 80 samples. `phase` says where in the
   * wave it is, from 0 to 65535. Returns that for the next time.
   */
  private wave(kind: number, phase: number, pitch: number): number {
    const { d } = this.memory;
    switch (kind) {
      case Wave.Square: case Wave.BentSquare: case Wave.Pulse: {
        const bent = kind === Wave.BentSquare;
        /** The upper bits decide: all of them ones is "on". */
        const on = kind === Wave.Pulse ? 0xc000 : 0x8000;
        for (let i = 0; i < FRAME; i++) {
          d[VOICE + i] = (phase & on) === on ? 0x4000 : -0x4000;
          if (bent) {
            // This counts in halves of `phase`, whose lowest bit is lost in the end.
            phase += ((d[BEND + i] + pitch) & 0xffff) / 2;
            d[BEND + i] = 0;
          } else phase += pitch / 2;
          phase %= 65536;
        }
        return Math.floor(phase);
      }
      case Wave.Saw:
        for (let i = 0; i < FRAME; i++, phase += pitch >> 1) d[VOICE + i] = phase;
        return phase & 0xffff;
      case Wave.Constant:
        d.fill(pitch, VOICE, VOICE + FRAME);
        return phase;
      case Wave.Table: return this.table(WAVES + 0x40, phase, pitch, false);
      case Wave.Table2: return this.table(WAVES, phase, pitch, false);
      case Wave.BentTable: return this.table(WAVES, phase, pitch, true);
      case Wave.Noise: return this.table(NOISE, phase, pitch, false);
      case Wave.Noise2: return this.table(NOISE + 0x40, phase, pitch, false);
    }
    return phase; // unknown: what was there before is played again
  }
  /** A wave of 64 samples from a table. */
  private table(from: number, phase: number, pitch: number, bent: boolean): number {
    const { d } = this.memory;
    // Now in 65536ths of a sample.
    let place = phase << 6;
    const signed = (pitch << 16) >> 16;
    for (let i = 0; i < FRAME; i++) {
      d[VOICE + i] = d[from + (place >> 16)];
      if (bent) place += (signed * d[BEND + i]) >> 10;
      place = (place + (pitch << 5)) & 0x3fffff;
    }
    return place >> 6;
  }

  /**
   * From INPUT to VOICE at another pitch. A new sample falls between old ones, and
   * is a weighted sum of the four around it (filters.ts explains that). Here, the
   * table of weights comes from the game.
   */
  private changePitch(): void {
    const { d } = this.memory;
    const pitch = d[BLOCK + V.Pitch] & 0xffff;
    /** The four samples from the last time are in front. */
    const from = INPUT - 4;
    for (let k = 0; k < 4; k++) d[from + k] = d[BLOCK + V.History + k];
    let place = d[BLOCK + V.Between] & 0xffff; // in 4096ths of an old sample
    let raw = 0;
    if (pitch < 0x4000) {
      for (let i = 0; i < FRAME; i++, place += pitch) {
        const at = from + (place >> 12);
        const w = TAPS + ((place >> 4) & 0xfc); // one of 64 places in between
        const sum = 2 * (d[at] * d[w] + d[at + 1] * d[w + 1] + d[at + 2] * d[w + 2] + d[at + 3] * d[w + 3]);
        d[VOICE + i] = roundSum(sum);
        raw = sum;
      }
      raw = round(raw | 0); // the last one is remembered without a limit
    } else {
      // More than two octaves up: just leave some out.
      for (let i = 0; i < FRAME; i++, place += pitch) d[VOICE + i] = raw = d[from + (place >> 12)];
    }
    d[BLOCK + V.Last] = raw;
    d[BLOCK + V.Between] = place & 0xfff;
    for (let k = 0; k < 4; k++) d[BLOCK + V.History + k] = d[from + (place >> 12) + k];
  }

  // ---- filters ---------------------------------------------------------------------

  private filters(): void {
    const { memory } = this;
    const { d } = memory;
    const smoothing = d[BLOCK + V.Smoothing];
    if (smoothing) this.smooth(smoothing);
    const taps = d[BLOCK + V.Filters] & 31;
    if (taps) {
      // It looks at samples after the current one, so everything comes a bit
      // later: put the last ones from the frame before in front.
      this.samples -= taps;
      for (let k = 0; k < taps; k++) d[this.samples + k] = d[BLOCK + V.FilterHistory + k];
      memory.filter(this.samples, BLOCK + V.Weights, taps);
      for (let k = 0; k < taps; k++) d[BLOCK + V.FilterHistory + k] = d[this.samples + FRAME + k];
    }
    const shelf = BLOCK + V.Shelf;
    if (d[BLOCK + V.Filters] & 32 && (d[shelf] !== 0x7fff || d[shelf + 1] || d[shelf + 2] || d[shelf + 3])) this.shelf(shelf);
  }

  /** Follow only the changes of the sound, times a factor. */
  private smooth(factor: number): void {
    const { d } = this.memory;
    if (d[BLOCK + V.Restart]) d[BLOCK + V.Smooth] = d[BLOCK + V.Smooth + 1] = 0;
    let out = d[BLOCK + V.Smooth];
    let before = d[BLOCK + V.Smooth + 1];
    for (let i = VOICE; i < VOICE + FRAME; i++) {
      const change = ((d[i] - before) << 16) >> 16;
      before = d[i];
      out = clamp16(out + ((change * factor) >> 7));
      d[i] = out;
    }
    d[BLOCK + V.Smooth] = out;
    d[BLOCK + V.Smooth + 1] = before;
  }

  /** A filter that also uses what came out before. (An "infinite impulse response"
   *  filter: with four numbers it does what the other kind needs dozens for.) */
  private shelf(c: number): void {
    const { d } = this.memory;
    const history = BLOCK + V.ShelfHistory;
    let [in1, in2, out1, out2] = [d[history], d[history + 1], d[history + 2], d[history + 3]];
    const [c0, c1, c2, c3] = [d[c], d[c + 1], d[c + 2], d[c + 3]];
    for (let i = this.samples; i < this.samples + FRAME; i++) {
      const sum = 2 * (c0 * in1 + c1 * in2 + c2 * out1 + c3 * out2);
      in2 = in1;
      in1 = d[i];
      out2 = out1;
      out1 = sum >= 0x7fffffff ? 32767 : sum < -0x80000000 ? -32768 : sum >> 16;
      d[i] = out1;
    }
    d[history] = in1;
    d[history + 1] = in2;
    d[history + 2] = out1;
    d[history + 3] = out2;
  }

  // ---- to the buses ----------------------------------------------------------------

  /**
   * Add the voice to a bus. The volume goes up or down by `step` (in 65536ths) 32
   * times, after every second sample. Returns the volume at the end.
   */
  private mix(to: number, from: number, volume: number, step: number): number {
    if (!volume && !step) return 0;
    const { d } = this.memory;
    d[to] = clamp16(d[to] + ((d[from] * volume) >> 16));
    let exact = volume << 16;
    let i = 1;
    for (; i <= 64; i += 2, exact += step) {
      const v = exact >> 16;
      d[to + i] = clamp16(d[to + i] + ((d[from + i] * v) >> 16));
      d[to + i + 1] = clamp16(d[to + i + 1] + ((d[from + i + 1] * v) >> 16));
    }
    const v = exact >> 16;
    for (; i < FRAME; i++) d[to + i] = clamp16(d[to + i] + ((d[from + i] * v) >> 16));
    return v;
  }

  /** Six channels, each with a bus of its own. */
  private mixChannels(): void {
    const { samples } = this;
    const { d } = this.memory;
    // Old samples in front, the newest last, for channels that come a bit later.
    // (A sound that reaches one ear before the other seems to come from there.)
    const kept = d[BLOCK + V.Delay];
    for (let i = 1; i <= kept; i++) d[samples - i] = d[BLOCK + V.DelayHistory + 16 - i];

    if (d[BLOCK + V.EndsSilent]) {
      // The sound was let go. In each frame, the volumes go down by half.
      let all = 0;
      for (let c = 0; c < 6; c++) {
        const channel = BLOCK + V.Channels + 4 * c;
        const half = (d[channel + 2] & 0xffff) >> 1;
        d[channel + 1] = half;
        all += half;
      }
      if (!all) d[BLOCK + V.Done] = 1;
    }
    for (let c = 0; c < 6; c++) {
      const channel = BLOCK + V.Channels + 4 * c;
      const bus = d[channel];
      const volume = d[channel + 2];
      const delays = d[channel + 3];
      // The delay is in the lower byte. It goes to the one in the upper byte, a
      // sample per frame.
      const delay = delays & 0xff;
      const goal = (delays >> 8) & 0xffff;
      if (goal !== delay) d[channel + 3] = delays + (goal > delay ? 1 : -1);
      if (bus) d[channel + 2] = this.mix(bus, samples - delay, volume, (d[channel + 1] - volume) << 11);
    }
    for (let i = 1; i <= kept; i++) d[BLOCK + V.DelayHistory + 16 - i] = d[samples + FRAME - i];
  }

  /** A place around the listener. */
  private mixPlaced(): void {
    const { volumes, changes } = this;
    const { d } = this.memory;
    if (d[BLOCK + V.EndsSilent]) {
      const half = (d[BLOCK + V.Volume] & 0xffff) >> 1;
      d[BLOCK + V.VolumeGoal] = half;
      if (!half) d[BLOCK + V.Done] = 1;
    }
    // The table has a volume for each place between two sides. Read from its other
    // end, it's the volume for the other side.
    const pan = d[BLOCK + V.Pan];
    const across = pan >> 8;
    const along = pan & 0x7f;
    const right = d[PAN + across];
    const left = d[PAN + (across ^ 0x7f)];
    const rear = d[PAN + along];
    const front = d[PAN + (along ^ 0x7f)];
    const volume = d[BLOCK + V.Volume];
    const goal = d[BLOCK + V.VolumeGoal];
    const echo = d[BLOCK + V.Echo];
    const change = clamp16(goal - volume);
    const more = (2 * echo * volume) >> 16;
    [left * front, right * front, left * rear, right * rear].forEach((product, i) => {
      const part = product >> 16;
      volumes[i] = (part * volume) >> 16;
      volumes[i + 4] = (volumes[i] * more) >> 16;
      changes[i] = ((part & 0xffff) * change) >> 16;
      changes[i + 4] = (changes[i] * echo) >> 16;
    });
    d[BLOCK + V.Volume] = goal;
    for (let i = 0; i < 8; i++) this.mix(PLACES[i], this.samples, volumes[i], changes[i] << 11);
  }
}
