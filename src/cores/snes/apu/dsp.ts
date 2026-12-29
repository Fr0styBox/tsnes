/**
 * The S-DSP — the SNES's sample-playback synthesizer.
 *
 * Where the NES APU generates waveforms from counters, the S-DSP plays
 * RECORDINGS: 8 voices stream BRR-compressed PCM (9-byte blocks → 16
 * samples, with one of four linear predictors) from the same 64 KiB of
 * RAM the SPC700 executes from. Per voice: a 14-bit pitch (4096 =
 * 32 kHz) stepping a gaussian 4-tap interpolator, an ADSR/GAIN envelope
 * clocked off a shared rate counter, stereo volumes; globally: pitch
 * modulation, a noise LFSR, and the famous echo unit — a delay line in
 * APU RAM run through an 8-tap FIR filter, responsible for half of the
 * console's signature sound.
 *
 * Model: one output sample per 32 SPC cycles (exactly 32 kHz), each
 * sample computed voice-at-a-time (the per-sample model every
 * mainstream emulator uses; the real chip interleaves register reads
 * across the 32 cycles, which only cycle-level DSP tests can tell
 * apart). Tables are the measured ones from blargg's snes_spc.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { COUNTER_OFFSETS, COUNTER_RATES, GAUSS } from "./dsp-tables";

/**
 * Register numbers. Those of a voice repeat every 16 ($0x voice 0, $1x voice
 * 1, ...); the global ones fill the unused columns $xC, $xD and $xF.
 */
const enum R {
  VOLL = 0x00, VOLR = 0x01, PITCHL = 0x02, PITCHH = 0x03,
  SRCN = 0x04, ADSR1 = 0x05, ADSR2 = 0x06, GAIN = 0x07,
  ENVX = 0x08, OUTX = 0x09,
  MVOLL = 0x0c, MVOLR = 0x1c, EVOLL = 0x2c, EVOLR = 0x3c,
  // One bit per voice in KON (start), KOF (release), ENDX (reached its end),
  // PMON (pitch modulation), NON (noise) and EON (feeds the echo).
  KON = 0x4c, KOF = 0x5c, FLG = 0x6c, ENDX = 0x7c,
  EFB = 0x0d, PMON = 0x2d, NON = 0x3d, EON = 0x4d,
  DIR = 0x5d, ESA = 0x6d, EDL = 0x7d,
}

const enum EnvMode { Release, Attack, Decay, Sustain }

/**
 * One of the eight players. Its registers are in SDsp.regs; this is what the
 * chip remembers besides.
 */
class Voice {
  // BRR streaming state.
  brrAddr = 0;
  brrOffset = 1; // byte within the block (1-8; 0 is the header)
  buf = new Int32Array(12); // decoded ring (3 blocks of 4 for taps)
  bufPos = 0;
  interp = 0; // 16-bit fractional sample position
  // Envelope.
  envMode = EnvMode.Release;
  env = 0; // 0-2047
  // Outputs.
  out = 0;
  envxOut = 0;
  konDelay = 0;
}

export class SDsp {
  readonly regs = new Uint8Array(128);
  private voices = [...Array(8)].map(() => new Voice());
  // Counts samples for all envelopes and the noise. It wraps at 30720, a
  // multiple of every period in COUNTER_RATES.
  private counter = 0;
  private noise = 0x4000;
  private echoPos = 0;
  /** FIR history: the last 8 delay-line reads per channel (each already
   *  halved, as the hardware reads them). histPos marks the newest. */
  private echoHistL = new Int32Array(8);
  private echoHistR = new Int32Array(8);
  private echoHistPos = 0;
  /** Stereo 32 kHz output ring, drained by the APU. */
  readonly out = new Float32Array(16384);
  outWrite = 0;

  constructor(private ram: Uint8Array) {
    // Power-up FLG = $E0: soft reset + mute + ECHO WRITES DISABLED.
    // Without this the echo unit (ESA=0, EDL=0 → a 4-byte buffer at
    // $0000!) scribbles over the zero page every sample — which is
    // exactly the bug that ate the IPL's upload pointer during
    // development. Hardware boots safe for the same reason.
    this.regs[0x6c] = 0xe0;
  }

  read(reg: number): number {
    return this.regs[reg & 0x7f];
  }

  write(reg: number, v: number): void {
    reg &= 0x7f;
    if (reg === R.ENDX) {
      // Writing ENDX clears it (any value).
      this.regs[R.ENDX] = 0;
      return;
    }
    this.regs[reg] = v;
  }

  // ---- shared rate counter (envelope + noise timing) -------------------------

  private rateTick(rate: number): boolean {
    if (rate === 0) return false;
    return (this.counter + COUNTER_OFFSETS[rate]) % COUNTER_RATES[rate] === 0;
  }

  // ---- BRR decoding ------------------------------------------------------------

  /**
   * Decode the next BRR group: 2 data bytes → 4 samples into the ring.
   * Group size is the pacing contract with sample(): the pitch counter
   * spends 0x1000 per output sample and triggers a decode every 0x4000,
   * so decoding exactly 4 samples per trigger is what makes pitch
   * 0x1000 play the source at 32 kHz. Decoding more per trigger
   * transposes everything sharp (8 samples = a full octave up).
   */
  private decodeBrrGroup(v: Voice, vIdx: number): void {
    // Header byte: shift (4 bits), filter (2), loop, end.
    const header = this.ram[v.brrAddr];
    const shift = header >> 4;
    const filter = (header >> 2) & 3;

    for (let i = 0; i < 2; i++) {
      const byte = this.ram[(v.brrAddr + v.brrOffset) & 0xffff];
      for (let half = 4; half >= 0; half -= 4) { // high nibble first
        const nib = (byte >> half) & 0x0f;
        // BRR stores each 16-bit sample in 4 bits. The nibble is scaled up by
        // the block's shift, and the filter adds a prediction from the two
        // samples before it (p1 the newest). Smooth sounds are predictable,
        // so what is left to store is small. Shifts 13-15 are invalid: the
        // chip then keeps only the nibble's sign and shifts that by 12.
        let s = nib < 8 ? nib : nib - 16;
        s = shift <= 12 ? (s << shift) >> 1 : ((s >> 3) << 12) >> 1;

        const p1 = v.buf[(v.bufPos + 11) % 12];
        const p2 = v.buf[(v.bufPos + 10) % 12];
        switch (filter) {
          // The predictors are 15/16 p1; 61/32 p1 - 15/16 p2; and 115/64 p1 -
          // 13/16 p2, written with the additions and shifts that the chip
          // uses, because the rounding must match too.
          case 1: s += p1 + (-p1 >> 4); break;
          case 2: s += p1 * 2 + (-p1 * 3 >> 5) - p2 + (p2 >> 4); break;
          case 3: s += p1 * 2 + (-p1 * 13 >> 6) - p2 + (p2 * 3 >> 4); break;
        }
        // Clamp to 16-bit then wrap to 15 (the hardware's odd clip).
        s = Math.max(-32768, Math.min(32767, s));
        s = (s << 17) >> 17;
        v.buf[v.bufPos] = s;
        v.bufPos = (v.bufPos + 1) % 12;
      }
      v.brrOffset++;
    }

    if (v.brrOffset >= 9) {
      // Block finished: end/loop handling.
      if (header & 1) {
        this.regs[R.ENDX] |= 1 << vIdx;
        if (header & 2) {
          v.brrAddr = this.sampleEntry(this.regs[(vIdx << 4) | R.SRCN], true);
        } else {
          v.envMode = EnvMode.Release;
          v.env = 0;
          v.brrAddr = (v.brrAddr + 9) & 0xffff;
        }
      } else {
        v.brrAddr = (v.brrAddr + 9) & 0xffff;
      }
      v.brrOffset = 1;
    }
  }

  /**
   * Look a sample up in the directory, a table in APU RAM at DIR * 256. Every
   * entry is two addresses: where the sample starts, and where it continues
   * when it loops.
   */
  private sampleEntry(srcn: number, loop: boolean): number {
    const dir = (this.regs[R.DIR] << 8) + (srcn << 2);
    const off = loop ? 2 : 0;
    return this.ram[(dir + off) & 0xffff] | (this.ram[(dir + off + 1) & 0xffff] << 8);
  }

  // ---- envelopes ------------------------------------------------------------------

  /**
   * The envelope is the voice's volume over time, 0-2047. ADSR shapes it like
   * an instrument: quick rise (attack), fall to a level (decay), slow fading
   * while held (sustain), and silence after the key is released. GAIN lets
   * the driver set or slide the volume itself.
   */
  private stepEnvelope(v: Voice, idx: number): void {
    const adsr1 = this.regs[(idx << 4) | R.ADSR1];
    if (v.envMode === EnvMode.Release) {
      // Release: -8 every sample.
      v.env = Math.max(0, v.env - 8);
      return;
    }
    if (adsr1 & 0x80) {
      // ADSR mode.
      const adsr2 = this.regs[(idx << 4) | R.ADSR2];
      switch (v.envMode) {
        case EnvMode.Attack: {
          // Attack climbs in a straight line, in steps of 32.
          const rate = ((adsr1 & 0x0f) << 1) | 1;
          if (rate === 0x1f) v.env += 1024; // fastest attack: +1024
          else if (this.rateTick(rate)) v.env += 32;
          if (v.env >= 0x7e0) v.envMode = EnvMode.Decay;
          break;
        }
        case EnvMode.Decay: {
          // Decay subtracts about 1/256 of the current level each step, so it
          // falls fast at first and then ever slower, as a plucked string
          // does. It ends at the sustain level, one of eight.
          const rate = (((adsr1 >> 4) & 7) << 1) | 0x10;
          if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1;
          if (v.env <= ((adsr2 >> 5) + 1) * 0x100) v.envMode = EnvMode.Sustain;
          break;
        }
        case EnvMode.Sustain: {
          const rate = adsr2 & 0x1f;
          if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1;
          break;
        }
      }
    } else {
      // GAIN mode.
      const gain = this.regs[(idx << 4) | R.GAIN];
      if ((gain & 0x80) === 0) {
        v.env = (gain & 0x7f) << 4; // direct
      } else {
        const rate = gain & 0x1f;
        switch ((gain >> 5) & 3) {
          case 0: if (this.rateTick(rate)) v.env -= 32; break; // linear dec
          case 1: if (this.rateTick(rate)) v.env -= ((v.env - 1) >> 8) + 1; break; // exp dec
          case 2: if (this.rateTick(rate)) v.env += 32; break; // linear inc
          case 3: // bent increase
            if (this.rateTick(rate)) v.env += v.env < 0x600 ? 32 : 8;
            break;
        }
      }
    }
    v.env = Math.max(0, Math.min(0x7ff, v.env));
  }

  // ---- one 32 kHz sample --------------------------------------------------------------

  sample(): void {
    const flg = this.regs[R.FLG];
    const kon = this.regs[R.KON];
    const kof = this.regs[R.KOF];

    // Noise LFSR.
    if (this.rateTick(flg & 0x1f)) {
      this.noise = ((this.noise << 14) ^ (this.noise << 13)) & 0x4000 | (this.noise >> 1);
    }

    let mainL = 0;
    let mainR = 0;
    let echoL = 0;
    let echoR = 0;
    let prevOut = 0;

    for (let i = 0; i < 8; i++) {
      const v = this.voices[i];
      const base = i << 4;

      // Key on/off. KON has a short hardware delay; 1 sample here.
      // Starting a voice restarts everything: sample address, position,
      // envelope.
      if (kof & (1 << i)) {
        if (v.envMode !== EnvMode.Release) v.envMode = EnvMode.Release;
      } else if (kon & (1 << i) && v.konDelay === 0) {
        v.konDelay = 2;
        v.envMode = EnvMode.Attack;
        v.env = 0;
        v.brrAddr = this.sampleEntry(this.regs[base | R.SRCN], false);
        v.brrOffset = 1;
        v.interp = 0;
        v.buf.fill(0);
        this.regs[R.ENDX] &= ~(1 << i);
      }
      if (v.konDelay > 0) v.konDelay--;
      if (v.konDelay === 1) this.regs[R.KON] &= ~(1 << i);

      // Pitch with optional modulation by the previous voice's output.
      let pitch = this.regs[base | R.PITCHL] | ((this.regs[base | R.PITCHH] & 0x3f) << 8);
      if (i > 0 && this.regs[R.PMON] & (1 << i)) {
        pitch = (pitch * (prevOut + 32768)) >> 15;
        pitch = Math.max(0, Math.min(0x3fff, pitch));
      }

      // Interpolate (or substitute noise).
      // Position within the sample: `interp` counts in 1/4096ths. Its integer
      // part picks the four neighbours and the next 8 bits the weights (see
      // GAUSS).
      let smp: number;
      if (this.regs[R.NON] & (1 << i)) {
        smp = ((this.noise << 17) >> 17) * 2;
      } else {
        const g = (v.interp >> 4) & 0xff;
        const pos = v.bufPos + (v.interp >> 12); // oldest + integer offset
        const buf = v.buf;
        smp =
          ((GAUSS[255 - g] * buf[pos % 12]) >> 11) +
          ((GAUSS[511 - g] * buf[(pos + 1) % 12]) >> 11) +
          ((GAUSS[256 + g] * buf[(pos + 2) % 12]) >> 11) +
          ((GAUSS[g] * buf[(pos + 3) % 12]) >> 11);
        smp = (Math.max(-32768, Math.min(32767, smp)) << 17) >> 17;
      }

      this.stepEnvelope(v, i);
      const out = (smp * v.env) >> 11;
      v.out = out;
      prevOut = out;
      this.regs[base | R.ENVX] = v.env >> 4;
      this.regs[base | R.OUTX] = (out >> 8) & 0xff;

      // Volumes are signed. A negative one inverts the wave, which some games
      // use for a fake surround effect.
      const volL = (this.regs[base | R.VOLL] << 24) >> 24;
      const volR = (this.regs[base | R.VOLR] << 24) >> 24;
      mainL += (out * volL) >> 7;
      mainR += (out * volR) >> 7;
      if (this.regs[R.EON] & (1 << i)) {
        echoL += (out * volL) >> 7;
        echoR += (out * volR) >> 7;
      }

      // Advance the sample position; decode blocks as we cross them.
      v.interp += pitch;
      while (v.interp >= 0x4000) {
        // Consumed 4 samples' worth: decode the next BRR group of 4.
        v.interp -= 0x4000;
        this.decodeBrrGroup(v, i);
      }
    }

    // ---- echo unit ----
    // The delay line is a ring in ordinary APU RAM at ESA * 256: EDL * 2 KiB,
    // or 16 ms for each step, up to 240 ms. Every sample reads what was
    // written one turn ago, filters it, and writes back the new sound plus
    // some of the old (EFB), so each repeat is quieter and duller than the
    // last.
    const esa = this.regs[R.ESA] << 8;
    const edl = this.regs[R.EDL] & 0x0f;
    const echoBytes = edl === 0 ? 4 : edl * 2048;
    const addr = (esa + this.echoPos) & 0xffff;

    const oldL = (((this.ram[addr] | (this.ram[(addr + 1) & 0xffff] << 8)) << 16) >> 16) >> 1;
    const oldR = (((this.ram[(addr + 2) & 0xffff] | (this.ram[(addr + 3) & 0xffff] << 8)) << 16) >> 16) >> 1;

    // 8-tap FIR over the delay-line reads. Coefficients live at $0F,
    // $1F, ..., $7F (signed); FIR7 weights the NEWEST sample, FIR0 the
    // one from 7 ticks ago. With inputs pre-halved, Σ(sample×coef) >> 6
    // is the hardware's /128 — an identity program (FIR7=$7F) passes
    // 127/128 of the signal. Games ship low-pass sets whose energy is
    // spread across ALL taps (ALTTP's first tap is ~9%), which is why
    // this can't be approximated by tap 0: the echo all but vanishes.
    // (Hardware wraps the running sum to 16 bits between taps and
    // clamps after the last; we only clamp — audible solely under
    // deliberately overdriven FIR programs.)
    this.echoHistPos = (this.echoHistPos + 1) & 7;
    this.echoHistL[this.echoHistPos] = oldL;
    this.echoHistR[this.echoHistPos] = oldR;
    let firL = 0;
    let firR = 0;
    for (let t = 0; t < 8; t++) {
      const coef = (this.regs[(t << 4) | 0x0f] << 24) >> 24;
      const idx = (this.echoHistPos + 1 + t) & 7; // t=0 → oldest
      firL += this.echoHistL[idx] * coef;
      firR += this.echoHistR[idx] * coef;
    }
    firL = Math.max(-32768, Math.min(32767, firL >> 6));
    firR = Math.max(-32768, Math.min(32767, firR >> 6));

    const evolL = (this.regs[R.EVOLL] << 24) >> 24;
    const evolR = (this.regs[R.EVOLR] << 24) >> 24;
    const efb = (this.regs[R.EFB] << 24) >> 24;

    if ((flg & 0x20) === 0) {
      // Echo write enabled: feed the delay line.
      const inL = Math.max(-32768, Math.min(32767, echoL + ((firL * efb) >> 7)));
      const inR = Math.max(-32768, Math.min(32767, echoR + ((firR * efb) >> 7)));
      this.ram[addr] = inL & 0xff;
      this.ram[(addr + 1) & 0xffff] = (inL >> 8) & 0xff;
      this.ram[(addr + 2) & 0xffff] = inR & 0xff;
      this.ram[(addr + 3) & 0xffff] = (inR >> 8) & 0xff;
    }
    this.echoPos = (this.echoPos + 4) % echoBytes;

    const mvolL = (this.regs[R.MVOLL] << 24) >> 24;
    const mvolR = (this.regs[R.MVOLR] << 24) >> 24;
    // Final mix: dry signal and echo, each with its own master volume.
    let l = ((mainL * mvolL) >> 7) + ((firL * evolL) >> 7);
    let r = ((mainR * mvolR) >> 7) + ((firR * evolR) >> 7);
    if (flg & 0x40) l = r = 0; // mute

    l = Math.max(-32768, Math.min(32767, l));
    r = Math.max(-32768, Math.min(32767, r));

    if (this.outWrite < this.out.length - 1) {
      this.out[this.outWrite++] = l / 32768;
      this.out[this.outWrite++] = r / 32768;
    }
    this.counter = (this.counter + 1) % 30720;
  }

  saveState(w: StateWriter): void {
    w.bytes(this.regs);
    for (const v of this.voices) {
      w.u32(v.brrAddr);
      w.u8(v.brrOffset);
      for (let i = 0; i < 12; i++) w.i32(v.buf[i]);
      w.u8(v.bufPos);
      w.u32(v.interp);
      w.u8(v.envMode);
      w.u16(v.env);
      w.i32(v.out);
      w.u8(v.konDelay);
    }
    w.u32(this.counter);
    w.u16(this.noise);
    w.u32(this.echoPos);
    for (let i = 0; i < 8; i++) w.i32(this.echoHistL[i]);
    for (let i = 0; i < 8; i++) w.i32(this.echoHistR[i]);
    w.u8(this.echoHistPos);
  }

  loadState(r: StateReader): void {
    r.bytes(this.regs);
    for (const v of this.voices) {
      v.brrAddr = r.u32();
      v.brrOffset = r.u8();
      for (let i = 0; i < 12; i++) v.buf[i] = r.i32();
      v.bufPos = r.u8();
      v.interp = r.u32();
      v.envMode = r.u8();
      v.env = r.u16();
      v.out = r.i32();
      v.konDelay = r.u8();
    }
    this.counter = r.u32();
    this.noise = r.u16();
    this.echoPos = r.u32();
    for (let i = 0; i < 8; i++) this.echoHistL[i] = r.i32();
    for (let i = 0; i < 8; i++) this.echoHistR[i] = r.i32();
    this.echoHistPos = r.u8();
    this.outWrite = 0;
  }
}
