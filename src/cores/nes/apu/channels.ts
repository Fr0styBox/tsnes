/**
 * The 2A03's five sound generators.
 *
 * Each channel is built from counters. A *timer* divides the CPU clock down to
 * an audio-rate tick, which steps a sequencer (the shape of the waveform). An
 * *envelope* (pulses, noise) or a fixed volume scales the result. A *length
 * counter* silences the channel after a programmed time, so that a note ends
 * without the CPU having to do anything. The pulses also have a *sweep* unit,
 * which changes the period over time for slides between notes and siren
 * effects. The frame counter (apu.ts) supplies the slow quarter-frame and
 * half-frame clocks that drive the envelopes, sweeps and length counters.
 *
 * Reference: https://www.nesdev.org/wiki/APU
 *
 * 2A03 の 5 つの音源。
 *
 * どのチャンネルも、カウンタの組み合わせでできている。タイマー（timer）が CPU
 * クロックを可聴域の速さまで分周し、そのたびにシーケンサ（波形の形）が 1 つ
 * 進む。その音量を決めるのが、エンベロープ（envelope。矩形波とノイズにある）か
 * 固定音量。長さカウンタ（length counter）は、設定された時間がたつとチャンネル
 * を無音にするので、CPU が何もしなくても音が終わる。矩形波にはさらにスイープ
 * （sweep）があり、周期を少しずつ変えて、ポルタメントやサイレンのような効果を
 * 出す。エンベロープ、スイープ、長さカウンタを動かす 1/4 フレームと 1/2
 * フレームの遅いクロックは、フレームカウンタ（apu.ts）が作る。
 *
 * 参考: https://www.nesdev.org/wiki/APU
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** Length index, as written to $4003 and its counterparts → how long the note
 *  lasts, in half-frame clocks. The table is built into the chip.
 *  $4003 などに書く長さの番号 → 音の長さ（1/2 フレームのクロック数）。この表は
 *  チップに組み込まれている。 */
// prettier-ignore
export const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30,
];

/** The four duty cycles of the pulses: 12.5%, 25%, 50%, and 25% inverted, which
 *  is 75%.
 *  矩形波の 4 種類のデューティ比: 12.5%、25%、50% と、25% を反転したもの
 *  （75%）。 */
const DUTY: readonly number[][] = [
  [0, 1, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 0, 0, 0, 0, 0],
  [0, 1, 1, 1, 1, 0, 0, 0],
  [1, 0, 0, 1, 1, 1, 1, 1],
];

/** Triangle's 32-step staircase: 15..0 then 0..15.
 *  三角波の 32 ステップの階段波形: 15 から 0、続いて 0 から 15。 */
// prettier-ignore
const TRIANGLE_SEQ = [
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

/** Noise periods (NTSC): CPU cycles between two steps of the shift register.
 *  ノイズの周期（NTSC）: シフトレジスタが 1 回進むごとの CPU サイクル数。 */
// prettier-ignore
const NOISE_PERIODS = [
  4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068,
];

/** DMC rates (NTSC), in CPU cycles per output bit.
 *  DMC の速さ（NTSC）。出力 1 ビットあたりの CPU サイクル数。 */
// prettier-ignore
const DMC_RATES = [
  428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54,
];

/**
 * Envelope generator (pulses and noise): either a constant volume, or a decay
 * from 15 to 0 that the "start" flag restarts. It is clocked every quarter
 * frame.
 *
 * エンベロープ発生器（矩形波とノイズ）。一定の音量か、15 から 0 への減衰の
 * どちらかを出す。減衰は「start」フラグで最初からやり直す。1/4 フレームごとに
 * 動く。
 */
class Envelope {
  start = false;
  loop = false;
  constant = false;
  param = 0; // volume when constant, divider period otherwise / 一定音量ならその値、減衰なら分周器の周期
  private divider = 0;
  private decay = 0;

  clockQuarter(): void {
    // One decay step takes (param + 1) quarter frames, so a full fade lasts
    // from 1/15 s to about 1 s.
    // 1 段減衰するのに 1/4 フレームが（param + 1）回かかるので、完全に消える
    // までの時間は 1/15 秒から約 1 秒。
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
   * 4 bits: an envelope has only 16 levels, which is part of the NES's sound.
   *
   * 4 ビット。エンベロープは 16 段階しかなく、それも NES らしい音の一部になって
   * いる。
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
 *
 * 2 つの矩形波チャンネル。たいていメロディとハーモニーに使われる。波形は 8
 * ステップの固定パターンで、それを進める速さで音程が決まる。周波数は次の
 * とおり。
 *
 *   CPU クロック / (16 * (timer + 1))
 */
export class Pulse {
  /** Pulse 1 and 2 differ in one gate: sweep negate is one's-complement
   *  on pulse 1 (-change-1) and two's-complement on pulse 2 (-change).
   *  矩形波 1 と 2 は、ゲート 1 個だけが違う。スイープで周期を減らすとき、矩形
   *  波 1 は 1 の補数（-change-1）、矩形波 2 は 2 の補数（-change）を足す。 */
  constructor(private isPulse1: boolean) {}

  enabled = false;
  lengthCounter = 0;
  private lengthHalt = false;
  private envelope = new Envelope();

  // Which of the four waveforms, and where in its 8 steps we are.
  // 4 種類の波形のどれを使うかと、その 8 ステップのどこにいるか。
  private duty = 0;
  private seqStep = 0;
  private timer = 0; // 11-bit period / 11 ビットの周期
  private timerCount = 0;

  private sweepEnabled = false;
  private sweepPeriod = 0;
  private sweepNegate = false;
  private sweepShift = 0;
  private sweepDivider = 0;
  private sweepReload = false;

  // The channel's four registers: $4000-$4003 for pulse 1, $4004-$4007 for
  // pulse 2. Most are write-only, so games keep their own copies.
  // チャンネルの 4 つのレジスタ。矩形波 1 は $4000〜$4003、矩形波 2 は $4004〜
  // $4007。ほとんどが書き込み専用なので、ゲームは値の控えを自分で持っている。
  write(reg: number, v: number): void {
    switch (reg) {
      case 0:
        this.duty = v >> 6;
        this.lengthHalt = (v & 0x20) !== 0;
        this.envelope.loop = this.lengthHalt; // shared bit / 同じビットを共用
        this.envelope.constant = (v & 0x10) !== 0;
        this.envelope.param = v & 0x0f;
        break;
      // Sweep: enable, period, direction, and how strongly the pitch bends.
      // スイープ: 有効/無効、周期、向き、音程の変化の大きさ。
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
        // 上位バイトに書くと、波形とエンベロープが最初から始まる。
        this.seqStep = 0;
        this.envelope.start = true;
        break;
    }
  }

  // $4015: switching a channel off also clears its length counter, so it
  // stays silent when switched on again.
  // $4015: チャンネルをオフにすると長さカウンタも 0 になるので、再びオンにして
  // も無音のまま。
  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.lengthCounter = 0;
  }

  /** Timers tick every other CPU cycle (once per APU cycle).
   *  タイマーは CPU の 2 サイクルに 1 回（APU サイクルごとに）動く。 */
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
    // Sweep unit: it computes a target period all the time. When its divider
    // reaches zero (and the channel isn't muted), the period is set to the
    // target.
    // スイープ: 目標の周期を常に計算している。分周器が 0 になると（消音中
    // でなければ）、周期がその目標値になる。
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
  // 変化量は今の周期に比例する（周期 / 2^shift）ので、音程は毎回同じ幅だけ
  // 変わる。
  private sweepTarget(): number {
    const change = this.timer >> this.sweepShift;
    if (!this.sweepNegate) return this.timer + change;
    return this.isPulse1 ? this.timer - change - 1 : this.timer - change;
  }

  /** The sweep's mute applies even when the sweep is disabled.
   *  スイープによる消音は、スイープが無効でも働く。 */
  private sweepMuted(target: number): boolean {
    return this.timer < 8 || target > 0x7ff;
  }

  // The current level, 0-15. The mixer in apu.ts combines the channels.
  // 今のレベル（0〜15）。チャンネルを混ぜるのは apu.ts のミキサー。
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
 *
 * ベース用のチャンネル。階段状の三角波で、音量は変えられず、オンかオフしか
 * ない。追加の線形カウンタ（linear counter）を使うと、長さカウンタより細かく音
 * の長さを決められる。
 */
export class Triangle {
  enabled = false;
  lengthCounter = 0;
  private control = false; // halts the length counter, and keeps reloading the linear counter
                           // 長さカウンタを止め、線形カウンタを再読み込みし続ける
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

  /** The triangle's timer runs at the full CPU rate. The tone is one octave
   *  lower than that of a pulse with the same period value.
   *  三角波のタイマーは CPU と同じ速さで動く。音は、周期の値が同じ矩形波より 1
   *  オクターブ低い。 */
  clockTimer(): void {
    if (this.timerCount === 0) {
      this.timerCount = this.timer;
      // Gating stops the *sequencer*, not the output: a silenced
      // triangle holds its last level instead of popping to zero.
      // 止めるのはシーケンサで、出力ではない。無音になった三角波は最後のレベル
      // を保つので、急に 0 に落ちて「プツッ」と鳴ることがない。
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
 *
 * 打楽器用のチャンネル。シフトレジスタが、ランダムに聞こえるビット列を作る。
 */
export class Noise {
  enabled = false;
  lengthCounter = 0;
  private lengthHalt = false;
  private envelope = new Envelope();
  private mode = false; // "tone" mode: feedback taps bit 6 instead of 1
                        // 「音程」モード: ビット 1 の代わりにビット 6 を帰還に使う
  private timer = NOISE_PERIODS[0]; // in CPU cycles, unlike the pulses' timer
                                    // CPU サイクル単位。矩形波の timer とは違う
  private timerCount = 0;
  /** 15-bit LFSR, seeded to 1 at power (all-zero would lock up).
   *  15 ビットの LFSR（線形帰還シフトレジスタ）。電源投入時の値は 1（全ビットが
   *  0 だと、0 のまま動かなくなる）。 */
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
      // ここは CPU の 2 サイクルに 1 回呼ばれる。また、n から 0 まで数えるに
      // は、n + 1 回の呼び出しが必要。
      this.timerCount = (this.timer >> 1) - 1;
      // XOR of two bits is fed back in at the top. With taps 0 and 1 the
      // sequence repeats after 32767 steps and sounds like hiss; with taps 0
      // and 6 it repeats after 93 (or 31), short enough to be heard as a
      // metallic tone.
      // 2 つのビットの XOR を最上位に戻す。ビット 0 と 1 を使うと、32767
      // ステップで一巡し、「サー」という雑音に聞こえる。ビット 0 と 6 を使う
      // と、93（または 31）ステップで一巡する。短いので、金属的な響きの、音程の
      // ある音に聞こえる。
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
    this.timer = r.u16() || NOISE_PERIODS[0]; // older states could hold 0 / 古いステートでは 0 のことがある
    this.timerCount = r.u16();
    this.lfsr = r.u16();
  }
}

/**
 * The delta modulation channel plays samples stored as 1-bit deltas. A small
 * DMA unit fetches them from CPU memory and stalls the CPU for each byte, which
 * can make games misread the controller. The fetch itself is done by the Bus,
 * which is in charge of timing; the channel only asks for it through
 * `dmaPending`.
 *
 * デルタ変調チャンネル（DMC）。1 ビットの差分で記録されたサンプルを再生する。
 * サンプルは小さな DMA 回路が CPU のメモリから読み込み、1 バイトごとに CPU を待
 * たせる。ゲームがコントローラーを読み間違える原因にもなる。読み込みそのもの
 * は、タイミングを管理する Bus の仕事で、チャンネルは `dmaPending` で要求を出す
 * だけ。
 */
export class Dmc {
  irqEnabled = false;
  irqFlag = false;
  loop = false;
  /** Timer period in APU cycles (2 CPU cycles each). The DMC timer runs on the
   *  APU's grid of get and put cycles. Because of this, a reload always asks
   *  for the CPU to halt on a "put", and the 432-cycle grid of AccuracyCoin's
   *  DMASync can be reproduced.
   *  タイマーの周期。APU サイクル（CPU の 2 サイクル分）単位。DMC のタイマー
   *  は、APU の get サイクルと put サイクルの区切りに合わせて動く。そのため、
   *  リロードが CPU を止めようとするサイクルは必ず「put」になり、AccuracyCoin
   *  の DMASync が使う 432 サイクルの周期も再現できる。 */
  private rate = DMC_RATES[0] >> 1;
  private timerCount = 0;
  /** The timer reloaded during the CPU cycle in progress.
   *  今の CPU サイクルの中で、タイマーが再読み込みされた。 */
  private reloaded = false;

  /** 7-bit DAC level. $4011 can also write it directly.
   *  7 ビットの DAC のレベル。$4011 から直接書くこともできる。 */
  private outputLevel = 0;

  private sampleAddress = 0xc000;
  private sampleLength = 1;
  private currentAddress = 0xc000;
  bytesRemaining = 0;

  private sampleBuffer = -1; // -1 = empty / -1 なら空
  private shiftReg = 0;
  private bitsRemaining = 8;
  private silence = true;

  // ---- DMA scheduling (driven by the Bus's stall engine) / DMA の予定（Bus の DMA 処理が進める） ---
  /** A sample fetch is scheduled (halt attempts begin when the delay
   *  runs out; the Bus re-checks at the top of every read cycle).
   *  サンプルの読み込みが予定されている（遅れの分が過ぎると、CPU を止めようとし
   *  始める。Bus は、読み込みサイクルのたびに、その最初で調べ直す）。 */
  dmaPending = false;
  /** CPU cycles until the first halt attempt. The Bus starts the DMA when it
   *  sees <=1 here; its tickPre then counts down to 0 during that cycle.
   *  CPU を最初に止めようとするまでの CPU サイクル数。Bus は、ここが 1 以下なら
   *  DMA を始める。そのサイクルの中で、Bus の tickPre がこれを 0 にする。 */
  dmaDelay = 0;
  /** After the fetch was scheduled, the reason for it went away (the channel
   *  was disabled through $4015). The DMA halts the CPU for one cycle and then
   *  gives up. If a write cycle blocks the halt attempt first, the DMA never
   *  happens.
   *  予定した後で、読み込む理由がなくなった（$4015 でチャンネルが無効にされ
   *  た）。DMA は CPU を 1 サイクルだけ止めて、そこで終わる。ただし、止めようと
   *  したときに書き込みサイクルに阻まれると、DMA はまったく起きない。 */
  private dmaAbort = false;
  /** Delay after enabling: when $4015 enables the channel, DMAs are only
   *  permitted from the first get cycle >= write+4. A reload that falls due
   *  before then has to wait (AccuracyCoin's DMC codes L/M/N time all three
   *  cases).
   *  有効にした後の遅れ: $4015 でチャンネルを有効にしても、DMA が許可されるの
   *  は、書き込みから 4 サイクル以上後の最初の get サイクルから。それより前に
   *  時期が来たリロードは、そこまで待つ（AccuracyCoin の DMC のコード L/M/N
   *  が、3 つの場合すべての時間を測る）。 */
  private enableGate = 0;
  /** The pending DMA is a load (the first fetch after a $4015 enable), not a
   *  reload (the shifter ran empty). Both halt the CPU on any read cycle once
   *  due; they differ in when they fall due and in how they end when the
   *  sample runs out at the same time.
   *  予定されている DMA は「ロード」（load。$4015 で有効にした後の最初の
   *  読み込み）で、「リロード」（reload。シフトレジスタが空になったときの
   *  読み込み）ではない。時期が来れば、どちらも読み込みサイクルならいつでも CPU
   *  を止める。違うのは、その時期がいつ来るかと、同時にサンプルが終わったときの
   *  終わり方。 */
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
        // 書き込む値はサイクルの間ずっとバスに出ているので、同じサイクルで再
        // 読み込みされるタイマーは、もう新しい周期を使う。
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
   * $4015 bit 4. Enabling the channel when its sample has run out restarts the
   * sample. If the 1-byte buffer is empty, it also schedules a "load" DMA,
   * which halts the CPU on the next get cycle at least 3 cycles away. (This is
   * the delay of 3 or 4 CPU cycles that AccuracyCoin's DMC codes L/M/N
   * measure.)
   *
   * $4015 のビット 4。サンプルが終わった状態でチャンネルを有効にすると、
   * サンプルが最初から始まる。1 バイトのバッファが空なら、「ロード」DMA も予定
   * する。CPU を止めるのは、3 サイクル以上後の最初の get サイクル。
   * （AccuracyCoin の DMC のコード L/M/N が測る、CPU の 3 または 4 サイクルの
   * 遅れがこれ。）
   */
  setEnabled(on: boolean, cycleParityOdd: boolean): void {
    if (!on) {
      this.bytesRemaining = 0;
      // If the halt attempt of a scheduled DMA is still >= 2 cycles away, the
      // DMA is aborted: one halt cycle, then nothing. If it is any closer, the
      // DMA runs to completion although the channel is disabled. AccuracyCoin's
      // Explicit DMA Abort goes through all 16 alignments.
      // 予定された DMA が CPU を止めようとするまで、まだ 2 サイクル以上あれば、
      // DMA は中止される（1 サイクル止めるだけで、何もしない）。それより近けれ
      // ば、チャンネルが無効になっても最後まで実行される。AccuracyCoin の
      // Explicit DMA Abort は、16 通りのタイミングをすべて試す。
      if (this.dmaPending && this.dmaDelay >= 2) this.dmaAbort = true;
    } else if (this.bytesRemaining === 0) {
      this.restart();
      // A reload that is already counting down when the channel is enabled may
      // not run before this window closes (the delay that codes L-N measure).
      // 有効にした時点ですでに待っているリロードも、この期間が終わるまでは実行
      // できない（コード L〜N が測る遅れ）。
      this.enableGate = cycleParityOdd ? 5 : 4;
      if (this.sampleBuffer < 0 && !this.dmaPending) {
        // A new load: it halts the CPU on the second get cycle after the write.
        // 新しいロード: 書き込みの後、2 回目の get サイクルで CPU を止める。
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

  /** Called in the Bus's tickPre: counts down to the scheduled halt attempt,
   *  one per cycle.
   *  Bus の tickPre の中で呼ばれる。CPU を止めようとするまでのサイクルを、1 つ
   *  ずつ減らす。 */
  tickDma(): void {
    this.reloaded = false;
    if (this.dmaDelay > 0) this.dmaDelay--;
    if (this.enableGate > 0) this.enableGate--;
  }

  /** Checked by the Bus at the top of each CPU read cycle.
   *  CPU の読み込みサイクルの最初に、Bus が毎回調べる。 */
  dmaEngages(): boolean {
    return this.dmaPending && this.dmaDelay <= 1;
  }

  /** After the halt cycle: is this DMA a 1-cycle abort?
   *  停止サイクルの後で調べる: この DMA は 1 サイクルで中止されるものか。 */
  dmaAborts(): boolean {
    return this.dmaAbort;
  }

  dmaFinished(): void {
    if (this.rearmAbort) {
      // The load is over. It leaves behind a reload that will be aborted (see
      // completeFetch).
      // ロードは終わったが、中止されることが決まっているリロードを後に残す
      // （completeFetch を参照）。
      this.rearmAbort = false;
      this.dmaPending = true;
      this.dmaAbort = true;
      this.dmaDelay = 3; // halt attempts start one cycle after the shifter runs empty
                         // シフトレジスタが空になった次のサイクルから、CPU を止めようとする
      this.dmaIsLoad = false;
      return;
    }
    this.dmaPending = false;
    this.dmaAbort = false;
    this.dmaDelay = 0;
  }

  /** A write cycle blocked the halt attempt. A normal DMA waits, but one that
   *  is already aborted (a "1-cycle" DMA) never happens.
   *  CPU を止めようとしたが、書き込みサイクルに阻まれた。普通の DMA は待つだけ
   *  だが、すでに中止が決まっている DMA（「1 サイクル」DMA）は、まったく起き
   *  ない。 */
  dmaBlockedByWrite(): void {
    if (this.dmaEngages() && this.dmaAborts()) this.dmaFinished();
  }

  fetchAddress(): number {
    return this.currentAddress;
  }

  /** A finishing load must leave a 1-cycle aborted reload behind.
   *  ロードが終わった後に、1 サイクルで中止されるリロードを残す。 */
  private rearmAbort = false;

  /** The Bus delivers the byte it fetched (after stalling the CPU).
   *  Bus が（CPU を待たせて）読み込んだバイトを受け取る。 */
  completeFetch(value: number): void {
    this.sampleBuffer = value;
    this.currentAddress = this.currentAddress === 0xffff ? 0x8000 : this.currentAddress + 1;
    if (this.bytesRemaining > 0 && --this.bytesRemaining === 0) {
      if (this.loop) this.restart();
      else {
        if (this.irqEnabled) this.irqFlag = true;
        // If playback ends right after a reload was scheduled ahead of time,
        // that is the "implicit abort". The rule is the same as for the
        // explicit one: the halt attempt must be >= 2 cycles away.
        // リロードを前もって予定した直後に再生が終わるのが、「暗黙の中止」
        // （implicit abort）。条件は明示的な中止と同じで、CPU を止めようとする
        // まで 2 サイクル以上あること。
        if (this.dmaPending && this.dmaDelay >= 2 && !this.dmaIsLoad) {
          this.dmaAbort = true;
        }
        // A load may finish just when the output unit is about to schedule its
        // reload (one tick before the shifter runs empty). The reload is still
        // scheduled, although the reason for it is already gone. The result is
        // the 1-cycle DMA of an implicit abort (the two 01s in key1 of Implicit
        // DMA Abort).
        // 出力部がちょうどリロードを予定しようとするとき（シフトレジスタが空に
        // なる 1 つ前）に、ロードが終わることがある。読み込む理由はもうないが、
        // リロードは予定される。その結果が、暗黙の中止による 1 サイクルの DMA
        // （Implicit DMA Abort の key1 にある 2 つの 01）。
        if (this.dmaIsLoad && this.timerCount === 0 && this.bitsRemaining === 1) {
          this.rearmAbort = true;
        }
      }
    }
  }

  /** Runs on the APU grid: once per even ("get") CPU cycle.
   *  APU の区切りに合わせて動く: CPU の偶数（「get」）サイクルごとに 1 回。 */
  clockTimer(): void {
    if (this.timerCount > 0) {
      this.timerCount--;
      // The DMA unit schedules the reload one APU tick before the shifter runs
      // empty. Explicit and implicit aborts happen within this early window.
      // The halt attempts still begin one cycle after the byte is really used
      // up below: delay 3 = 2 cycles of lead + 1.
      // DMA 回路は、シフトレジスタが空になる 1 つ前の APU サイクルで、リロード
      // を前もって予定する。明示的な中止も暗黙の中止も、この早めの期間に
      // 起きる。CPU を止めようとし始めるのは、下で実際にバイトを使った次の
      // サイクルのまま: 遅れ 3 = 先行する 2 サイクル + 1。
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
    // 出力部: 差分を 1 ビット取り出し、DAC を ±2 動かす。1 ビットが表すのは「2
    // 上げる」か「2 下げる」だけなので、サンプルの大きさは 8 ビット音声の 8 分
    // の 1 で済むが、速い変化には追いつけない。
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
        // When the buffer empties in the middle of a sample, a "reload" DMA is
        // scheduled. Its first halt attempt comes on the very next (put) cycle,
        // unless the delay after a recent $4015 enable is still running.
        // サンプルの途中でバッファが空になると、「リロード」DMA を予定する。
        // すぐ次の（put）サイクルから CPU を止めようとするが、$4015 で有効に
        // した直後の遅れがまだ残っていれば、それが終わるまで待つ。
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
