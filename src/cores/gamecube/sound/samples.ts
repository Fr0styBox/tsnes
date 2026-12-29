/**
 * Reading samples: the DSP's "accelerator", a small machine of its own that
 * fetches a voice's samples from ARAM and unpacks them. The DSP's program only
 * tells it where a sound is, and then reads one sample after the other.
 *
 * == ADPCM ==
 *
 * Nearly all sounds are stored in 4 bits per sample. Neighbouring samples of
 * a sound are much alike, so it's enough to store how far each one is from a
 * guess that's made from the two before it:
 *
 *   sample = nibble * scale + (c1 * last + c2 * the one before) / 2048
 *
 * No single c1, c2 and scale fit a whole sound. So it's cut into frames of 8
 * bytes: a header with the number of one of 8 pairs of coefficients, which
 * come with the sound, and the scale, as a power of 2; and then 14 samples.
 *
 *   byte 0      1        2             7
 *   | n  scale | s0  s1 | s2  s3 |...| s12 s13 |
 *
 * Addresses count nibbles, so a frame has 16, and its first two aren't
 * samples: a sound that starts with a frame starts at address ...2.
 *
 * Sounds can also be stored as plain numbers of 8 or 16 bits. Then addresses
 * count those.
 *
 * == The end ==
 *
 * After the sample at the end address comes the one at the start address:
 * a loop. The DSP is interrupted each time. Its program then either lets it
 * go on, setting back `last` and `the one before` to what they were at the
 * start, or ends the voice. Until it has decided, there are only zeros.
 */

/** Bits of the format. AX uses three: 00 is ADPCM, 0A 16 bits, 19 8 bits. */
const PCM = 0x08; //  not ADPCM
const WIDE = 0x02; // 16 bits instead of 8
/** By bits 4 and 5: the gain counts in 2048ths, ones, or 65536ths. AX uses
 *  the first for 16 bits, and the second for 8, with a gain of 256. */
const SHIFTS = [11, 0, 16, 11];

export class SampleReader {
  format = 0;
  /** Addresses, in units of the format. */
  start = 0;
  end = 0;
  at = 0;
  /** ADPCM: 8 pairs of coefficients, and the current frame's header. */
  readonly coefficients = new Int16Array(16);
  header = 0;
  /** The last sample, and the one before it. */
  last = 0;
  before = 0;
  /** For the formats without compression: a factor. */
  gain = 0;

  /** After the last sample: go on? */
  onEnd: () => boolean = () => false;

  constructor(private readonly aram: Uint8Array) {}

  /** The next n samples. */
  read(out: Int16Array, from: number, n: number): void {
    const to = from + n;
    const { aram, coefficients, end } = this;
    const mask = aram.length - 1; // its length is a power of two
    // A voice has a few dozen samples per millisecond, and there are dozens
    // of voices. So all that changes is kept in local variables, which
    // compiled code can have in registers.
    let { at, last, before } = this;
    if (!(this.format & PCM)) {
      let { header } = this;
      let scale = 1 << (header & 15);
      let c1 = coefficients[(header >> 3) & 14];
      let c2 = coefficients[((header >> 3) & 14) + 1];
      while (from < to) {
        const byte = aram[(at >>> 1) & mask];
        // Shifted to the top and back, bit 3 becomes the sign.
        const nibble = at & 1 ? (byte << 28) >> 28 : (byte << 24) >> 28;
        // 1024: half of 2048, for rounding.
        let v = nibble * scale + ((c1 * last + c2 * before + 1024) >> 11);
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        out[from++] = v;
        before = last;
        last = v;
        const done = at++ === end;
        if ((at & 15) === 0) { // this frame is over
          if (at === (end & ~1)) {
            // The end is in a header, where no sample can be. The chip goes
            // back to the start then, but doesn't tell the program, so it
            // has the wrong header and `last` there. And for some reason it
            // leaves out one sample if the end is a multiple of 16.
            at = this.start + (end & 1 ? 0 : 1);
            continue;
          }
          // The next frame. Its header is read right away, even if no more
          // samples are needed for now, or if the sound is over.
          header = aram[(at >>> 1) & mask];
          at += 2;
        } else if (!done) continue;
        if (done) {
          this.last = last;
          this.before = before;
          this.header = header;
          if (!this.wrap()) {
            out.fill(0, from, to);
            return;
          }
          ({ at, last, before, header } = this);
        }
        scale = 1 << (header & 15);
        c1 = coefficients[(header >> 3) & 14];
        c2 = coefficients[((header >> 3) & 14) + 1];
      }
      this.header = header;
    } else {
      const { gain } = this;
      const wide = (this.format & WIDE) !== 0;
      const shift = SHIFTS[(this.format >> 4) & 3];
      const c1 = coefficients[(this.header >> 3) & 14];
      const c2 = coefficients[((this.header >> 3) & 14) + 1];
      while (from < to) {
        const raw = wide
          ? ((aram[(2 * at) & mask] << 24) >> 16) | aram[(2 * at + 1) & mask]
          : aram[at & mask]; // (its sign is lost, unless the gain is 256)
        // What doesn't fit in 16 bits isn't limited here, but cut off. The
        // guess from the samples before works here as well, but AX leaves
        // its coefficients at 0.
        const v = ((((raw * gain) >> shift) + ((c1 * last) >> shift) + ((c2 * before) >> shift)) << 16) >> 16;
        out[from++] = v;
        before = last;
        last = v;
        if (at++ === end) {
          this.last = last;
          this.before = before;
          if (!this.wrap()) {
            out.fill(0, from, to);
            return;
          }
          ({ at, last, before } = this);
        }
      }
    }
    this.at = at;
    this.last = last;
    this.before = before;
  }

  /** Past the end: back to the start, and ask what to do. */
  private wrap(): boolean {
    this.at = this.start;
    return this.onEnd();
  }
}
