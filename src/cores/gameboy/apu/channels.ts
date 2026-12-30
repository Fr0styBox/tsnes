/**
 * The four voices.
 *
 *   1  pulse with sweep   "beep", and it can slide up or down by itself
 *   2  pulse              the same without sliding
 *   3  wave               plays 32 samples that the program provides
 *   4  noise              drums, wind, explosions
 *
 * Every voice is a chain of small counters. A timer counts down at a high
 * speed. Each time it reaches 0, it starts over and a second counter moves on
 * to the next piece of the sound. How often that happens is the pitch.
 * Slower counters, driven by the sequencer in apu.ts, take care of volume and
 * of ending the sound.
 *
 * Each has five registers, NRx0 to NRx4, with x for the voice:
 *
 *   NRx0  something special (sweep; wave on or off)
 *   NRx1  bits 6-7 duty; the rest: length
 *   NRx2  bits 4-7 volume, bit 3 getting louder, bits 0-2 how fast
 *   NRx3  pitch, lower 8 bits
 *   NRx4  bit 7 start!; bit 6 stop when the length is over; bits 0-2 pitch
 *
 * What comes out of a voice is a number from 0 to 15. A converter, its DAC,
 * makes a voltage of that. The DAC is off while the upper five bits of NRx2
 * are 0, which also silences the voice.
 *
 * Tests: blargg's dmg_sound and cgb_sound, SameSuite's apu.
 *
 * 4 つのチャンネル。
 *
 *   1  スイープ付きの矩形波  「ピー」という音。音程を自動で上げ下げできる
 *   2  矩形波                同じもので、音程の自動変化がない
 *   3  波形メモリ            プログラムが用意した 32 個のサンプルを鳴らす
 *   4  ノイズ                打楽器、風、爆発
 *
 * どのチャンネルも、小さなカウンタをつなげたもの。タイマーが高速で数を減らし
 * ていき、0 になるたびに最初の値に戻って、2 つ目のカウンタを音の次の部分へ
 * 進める。これが 1 秒に何回起きるかで、音程が決まる。音量の変化と音の終わりは、
 * apu.ts のシーケンサが動かす遅いカウンタが受け持つ。
 *
 * それぞれに NRx0〜NRx4 の 5 つのレジスタがある。x はチャンネルの番号。
 *
 *   NRx0  チャンネル固有の機能（スイープ、波形メモリのオン/オフ）
 *   NRx1  ビット 6〜7 はデューティ比、残りは長さ
 *   NRx2  ビット 4〜7 は音量、ビット 3 は 1 なら大きくなる、ビット 0〜2 は
 *         変化の速さ
 *   NRx3  音程の下位 8 ビット
 *   NRx4  ビット 7 で開始、ビット 6 は長さの分だけ鳴ったら止める、ビット 0〜2
 *         は音程の上位
 *
 * チャンネルの出力は 0〜15 の数。それを変換器（DAC）が電圧に変える。NRx2 の上位
 * 5 ビットが 0 の間、DAC はオフで、チャンネルも無音になる。
 *
 * テスト: blargg の dmg_sound と cgb_sound、SameSuite の apu。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** What voices 1, 2 and 4 have in common, and 3 in part.
 *  チャンネル 1、2、4 に共通の部分。3 にも一部が当てはまる。 */
abstract class Channel {
  /** Playing. The bits in NR52 show this.
   *  鳴っているかどうか。NR52 のビットに現れる。 */
  on = false;
  dac = false;
  /** What goes to the DAC, 0-15. / DAC に渡す値、0〜15。 */
  output = 0;

  // ---- length / 長さ -------------------------------------------------------------
  /** Counts down from 64 (256 for the wave), 256 times a second.
   *  64（波形メモリは 256）から、1 秒に 256 回ずつ減っていく。 */
  length = 0;
  protected lengthOn = false;

  constructor(protected readonly maxLength: number) {}

  /** The sequencer says that 1/256 s has passed.
   *  シーケンサからの合図。1/256 秒たった。 */
  clockLength(): void {
    if (this.lengthOn && this.length > 0 && --this.length === 0) this.stop();
  }

  /**
   * The part of NRx4 that is about length, for all voices.
   *
   * `lengthNext`: will the sequencer's next step clock the lengths? If not, it
   * has just done so, and a length that is switched on now is clocked once
   * more, right away. It looks like a wiring accident: the switch and the
   * sequencer's signal are joined, and the switch alone can make the edge
   * that counts (blargg: 03-trigger).
   *
   * NRx4 のうち、長さに関する部分。全チャンネルに共通。
   *
   * `lengthNext`: シーケンサの次のステップで、長さカウンタが動くかどうか。動か
   * ないなら、ついさっき動いたところ。その場合、ここで長さをオンにすると、すぐ
   * にもう 1 回数えられる。配線の都合によるものらしい。スイッチとシーケンサの
   * 信号が 1 つにまとめられていて、数えるきっかけになる信号の変化が、スイッチ
   * だけでも起きてしまう（blargg: 03-trigger）。
   */
  protected writeLengthControl(value: number, lengthNext: boolean): void {
    const was = this.lengthOn;
    this.lengthOn = (value & 0x40) !== 0;
    if (!was && this.lengthOn && !lengthNext && this.length > 0 && --this.length === 0 && !(value & 0x80)) {
      this.stop();
    }
    if (value & 0x80 && this.length === 0) {
      this.length = this.maxLength;
      if (this.lengthOn && !lengthNext) this.length--;
    }
  }

  stop(): void {
    this.on = false;
    this.output = 0;
  }

  saveState(w: StateWriter): void {
    w.bool(this.on);
    w.bool(this.dac);
    w.u8(this.output);
    w.u16(this.length);
    w.bool(this.lengthOn);
  }

  loadState(r: StateReader): void {
    this.on = r.bool();
    this.dac = r.bool();
    this.output = r.u8();
    this.length = r.u16();
    this.lengthOn = r.bool();
  }
}

/**
 * A volume that can rise or fall by itself: the "envelope" of a sound.
 *
 * NRx2 says how fast: every 1 to 7 times that the sequencer gets around, or
 * never if it is 0. It takes two stages. A counter reaches 0 in step 6, and the
 * volume changes in step 7.
 *
 * 自動で上がったり下がったりする音量。音の「エンベロープ」（envelope）。
 *
 * 速さは NRx2 で決まる。シーケンサが 1〜7 周するごとに変わり、0 なら変わら
 * ない。処理は 2 段階になっている。ステップ 6 でカウンタが 0 になり、ステップ 7
 * で音量が変わる。
 */
abstract class EnvelopeChannel extends Channel {
  protected nrx2 = 0;
  protected volume = 0;
  private envelopeTimer = 0;
  /** The volume changes with the sequencer's next step.
   *  シーケンサの次のステップで音量が変わる。 */
  private envelopeDue = false;
  /** It stops at 0 or 15 until the next start.
   *  0 か 15 で止まり、次の開始まで動かない。 */
  private envelopeDone = false;

  constructor(
    maxLength: number,
    private readonly color: boolean,
  ) {
    super(maxLength);
  }

  /** Step 6 of the sequencer. / シーケンサのステップ 6。 */
  countEnvelope(): void {
    if (!this.envelopeDue) this.envelopeTimer = (this.envelopeTimer - 1) & 7;
  }

  /** Halfway between two steps. / 2 つのステップのちょうど中間。 */
  prepareEnvelope(): void {
    if (!this.on || this.envelopeTimer > 0) return;
    this.envelopeTimer = this.nrx2 & 7;
    this.envelopeDue = this.envelopeTimer > 0;
  }

  /** Every step. / 毎ステップ。 */
  clockEnvelope(): void {
    if (!this.envelopeDue) return;
    this.envelopeDue = false;
    if (this.envelopeDone) return;
    const next = this.volume + (this.nrx2 & 8 ? 1 : -1);
    if (next < 0 || next > 15) this.envelopeDone = true;
    else {
      this.volume = next;
      this.refresh();
    }
  }

  protected startEnvelope(): void {
    this.volume = this.nrx2 >> 4;
    this.envelopeTimer = this.nrx2 & 7;
    this.envelopeDue = this.envelopeDone = false;
  }

  /** As if the envelope had had enough time to reach 0.
   *  エンベロープが 0 になるまで待ったのと同じ状態にする。 */
  fadeOut(): void {
    this.volume = 0;
    this.envelopeDone = true;
    this.refresh();
  }

  /**
   * NRx2. A new volume counts from the next start. But a write while the voice
   * plays does change the current one, in a strange way that comes from how
   * the counter is built. Programs found out and used it to set the volume
   * without starting again; musicians call it "zombie mode". Prehistorik Man
   * plays speech with it.
   *
   * On all consoles but the last revisions of the Color (D and E), the
   * register has a 1 in every bit for a moment while it is written, just as
   * the palettes do. So the strange thing happens twice (blargg and SameSuite
   * test this; SameSuite's channel_1_nrx2_glitch is for the last revisions).
   *
   * NRx2。新しい音量は、次に鳴らし始めたときから効く。ただし、鳴っている間に
   * 書くと、今の音量も変わる。変わり方は奇妙で、カウンタの作りから来ている。
   * これに気づいたプログラムは、鳴らし直さずに音量を変えるのに使った。音楽を
   * 作る人たちは「ゾンビモード」（zombie mode）と呼んでいる。「Prehistorik
   * Man」はこれで声を再生している。
   *
   * カラーの最後のリビジョン（D と E）を除くすべての本体では、書き込みの間、
   * パレットと同じように、レジスタの全ビットが一瞬 1 になる。そのため、この奇妙
   * な変化が 2 回起きる（blargg と SameSuite が調べている。SameSuite の
   * channel_1_nrx2_glitch は最後のリビジョン用）。
   */
  writeVolume(value: number): void {
    if (this.on) {
      if (!this.color) this.disturbVolume(0xff);
      this.disturbVolume(value);
    }
    this.nrx2 = value;
    this.dac = (value & 0xf8) !== 0;
    if (this.dac) this.refresh();
    else this.stop();
  }

  private disturbVolume(value: number): void {
    const old = this.nrx2;
    this.nrx2 = value;
    /** The envelope stands still, but only because its speed is 0.
     *  エンベロープが止まっているが、それは速さが 0 だからというだけ。 */
    const waiting = (old & 7) === 0 && !this.envelopeDone;
    const up = (value & 8) !== 0;
    let step = waiting && ((value & 7) !== 0 || ((old & 8) !== 0 && up));
    if ((old ^ value) & 8) {
      // The direction changes. Counting down is done by turning all bits
      // around and counting up, so the volume gets turned around, too.
      // 向きが変わる。減らすときは、全ビットを反転してから増やすという作り
      // なので、音量も反転する。
      if (up) {
        this.volume = (waiting ? 15 : 14) - this.volume;
        step = false;
      } else this.volume = 16 - this.volume;
    }
    if (step) this.volume += up ? 1 : -1;
    this.volume &= 0xf;

    if (this.envelopeDue) {
      this.envelopeTimer = value & 7;
      if (!step && this.envelopeTimer === 0) this.envelopeDue = false;
    }
  }

  get nr2(): number {
    return this.nrx2;
  }

  /** The volume has changed: work out the output again.
   *  音量が変わったので、出力を計算し直す。 */
  protected abstract refresh(): void;

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.nrx2);
    w.u8(this.volume);
    w.u8(this.envelopeTimer);
    w.bool(this.envelopeDue);
    w.bool(this.envelopeDone);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.nrx2 = r.u8();
    this.volume = r.u8();
    this.envelopeTimer = r.u8();
    this.envelopeDue = r.bool();
    this.envelopeDone = r.bool();
  }
}

/**
 * The four shapes of a pulse, one bit for each eighth of the wave. How long it
 * is high decides how thin or full it sounds:
 * 12.5%, 25%, 50%, and 75%, which sounds the same as 25%.
 *
 * 矩形波の 4 種類の形。波形の 1/8 ごとに 1 ビット。High の時間の長さで、音が細
 * くなったり太くなったりする。12.5%、25%、50%、75%。75% は 25% と同じ音に
 * 聞こえる。
 */
const DUTY = [0b00000001, 0b10000001, 0b10000111, 0b01111110];

/** A voice doesn't begin the moment NRx4 is written. So many steps of four
 *  clocks go by first, fewer or more if it was playing already (SameSuite:
 *  channel_1_delay, channel_1_restart, channel_4_lfsr_restart).
 *  チャンネルは、NRx4 に書いた瞬間に鳴り始めるわけではない。先に、4 クロック
 *  単位でこれだけのステップが過ぎる。すでに鳴っていたかどうかで、その数が変わる
 *  （SameSuite: channel_1_delay、channel_1_restart、
 *  channel_4_lfsr_restart）。 */
const START_DELAY = 2;
const PULSE_RESTART_DELAY = 1;
const NOISE_RESTART_DELAY = 3;

/** Voices 1 and 2. / チャンネル 1 と 2。 */
export class Pulse extends EnvelopeChannel {
  private nr0 = 0; // sweep, voice 1 only / スイープ。チャンネル 1 だけ
  private duty = 0;
  private frequency = 0;
  /** In steps of four clocks: 2048 - frequency until the next eighth.
   *  4 クロック単位。次の 1/8 まで（2048 - 周波数の値）回。 */
  private timer = 0;
  private position = 0;
  /** Just started. Until the first step, nothing comes out.
   *  鳴らし始めたところ。最初のステップまでは何も出力しない。 */
  private silent = false;

  // ---- sweep / スイープ ------------------------------------------------------------
  private sweepOn = false;
  private sweepTimer = 0;
  /** The pitch it calculates with. / 計算に使っている音程。 */
  private shadow = 0;
  /** Has it calculated downwards since the start?
   *  鳴らし始めてから、下げる向きの計算をしたか。 */
  private subtracted = false;
  /** The next pitch is too high, and the voice stops after so many steps of
   *  four clocks. 0: it isn't.
   *  次の音程が高すぎるので、4 クロック単位でこの数のステップの後に止まる。0
   *  なら止まらない。 */
  private stopIn = 0;
  /** Steps until the sweep takes notice of a start.
   *  スイープが開始に気づくまでのステップ数。 */
  private justStarted = 0;

  constructor(
    private readonly hasSweep: boolean,
    color: boolean,
  ) {
    super(64, color);
  }

  /** Every four clocks. / 4 クロックごと。 */
  clock(): void {
    if (!this.on) return;
    if (this.justStarted > 0) this.justStarted--;
    if (this.stopIn > 0 && --this.stopIn === 0) this.stop();
    // Loading the timer is the first thing in the following step, so a new
    // pitch still counts if it is written just now (SameSuite:
    // channel_1_freq_change_timing).
    // タイマーへの読み込みは、次のステップの最初に行われる。だから、ちょうど今
    // 書かれた新しい音程も間に合う（SameSuite: channel_1_freq_change_timing）。
    if (this.timer === 0) this.timer = 2048 - this.frequency;
    if (--this.timer > 0) return;
    this.position = (this.position + 1) & 7;
    this.silent = false;
    this.refresh();
  }

  protected override refresh(): void {
    const high = this.on && !this.silent && (DUTY[this.duty] >> (7 - this.position)) & 1;
    this.output = high ? this.volume : 0;
  }

  write(register: number, value: number, lengthNext: boolean, soon: boolean): void {
    switch (register) {
      case 0:
        if (this.hasSweep) this.writeSweep(value);
        break;
      case 1:
        this.duty = value >> 6;
        this.length = 64 - (value & 0x3f);
        break;
      case 2: this.writeVolume(value); break;
      case 3: this.frequency = (this.frequency & 0x700) | value; break;
      case 4:
        this.frequency = (this.frequency & 0xff) | ((value & 7) << 8);
        this.writeLengthControl(value, lengthNext);
        if (value & 0x80) this.start(soon);
    }
  }

  /** With the sound off, the first Game Boy still accepts this part of NRx1.
   *  音声がオフでも、初代ゲームボーイは NRx1 のこの部分への書き込みを
   *  受け付ける。 */
  writeLengthOnly(value: number): void {
    this.length = 64 - (value & 0x3f);
  }

  /** Reading gives back only what isn't write-only; the rest is 1.
   *  読めるのは、書き込み専用ではない部分だけ。残りは 1 になる。 */
  read(register: number): number {
    switch (register) {
      case 0: return this.hasSweep ? this.nr0 | 0x80 : 0xff;
      case 1: return (this.duty << 6) | 0x3f;
      case 2: return this.nr2;
      case 4: return this.lengthOn ? 0xff : 0xbf;
      default: return 0xff;
    }
  }

  private start(soon: boolean): void {
    if (!this.on) this.silent = true;
    this.justStarted = 2;
    this.timer = 2048 - this.frequency + (this.on ? PULSE_RESTART_DELAY : START_DELAY) + (soon ? 1 : 0);
    this.on = this.dac;
    this.startEnvelope();
    if (this.hasSweep) this.startSweep();
    // `position` goes on from where it was. Only switching the whole sound off
    // resets it.
    // `position` は前の場所から続く。0 に戻るのは、音声全体をオフにしたとき
    // だけ。
    this.refresh();
  }

  // ---- sweep ---------------------------------------------------------------------------
  //
  // NR10: bits 4-6 how often (in 1/128 s), bit 3 downwards, bits 0-2 by how
  // much. Each time, the pitch changes by itself divided by 2^n. If it gets
  // higher than the chip can play, the voice stops, and that check also
  // happens one step ahead. (blargg: 04-sweep, 05-sweep details)
  // スイープ。NR10 は、 ビット 4〜6 は間隔（1/128 秒単位）、ビット 3 は 1 なら
  // 下げる、ビット 0〜2 は変化の大きさ。1 回ごとに、音程が、自分自身を 2^n で
  // 割った分だけ変わる。チップが出せる範囲より高くなると、チャンネルは止まる。
  // この判定は 1 段先の値でも行われる（blargg: 04-sweep、05-sweep details）。

  private startSweep(): void {
    this.shadow = this.frequency;
    this.sweepTimer = (this.nr0 >> 4) & 7 || 8;
    this.sweepOn = (this.nr0 & 0x77) !== 0;
    this.subtracted = false;
    this.stopIn = 0;
    if (this.nr0 & 7) this.nextPitch();
  }

  /**
   * The pitch after another step. If it is too high, the voice will stop, but
   * not at once: the chip adds bit by bit, and has to shift first (SameSuite:
   * channel_1_sweep_restart).
   *
   * もう 1 段進んだときの音程。高すぎればチャンネルは止まるが、すぐにではない。
   * チップは 1 ビットずつ足し算をし、その前にシフトも必要だから（SameSuite:
   * channel_1_sweep_restart）。
   */
  private nextPitch(): number {
    const change = this.shadow >> (this.nr0 & 7);
    if (this.nr0 & 8) {
      this.subtracted = true;
      return this.shadow - change;
    }
    const pitch = this.shadow + change;
    if (pitch > 2047) this.stopIn = (this.nr0 & 7) + 2;
    return pitch;
  }

  /** 128 times a second. / 1 秒に 128 回。 */
  clockSweep(): void {
    if (this.justStarted > 0) return; // too early (channel_1_sweep_restart_2)
                                      // 早すぎる（channel_1_sweep_restart_2）
    if (--this.sweepTimer > 0) return;
    const period = (this.nr0 >> 4) & 7;
    this.sweepTimer = period || 8;
    if (!this.sweepOn || period === 0 || !this.on) return;
    const pitch = this.nextPitch();
    if (pitch > 2047 || !(this.nr0 & 7)) return;
    // The sweep is too late for a timer that is due to be loaded.
    // タイマーがちょうど読み込まれるところなら、スイープは間に合わない。
    if (this.timer === 0) this.timer = 2048 - this.frequency;
    this.frequency = this.shadow = pitch;
    this.nextPitch(); // only to see if that would still work / 次も大丈夫かどうかを調べるだけ
  }

  /** Changing from down to up after it has calculated downwards stops the
   *  voice: the chip gets the sign wrong then, which counts as too high.
   *  下げる計算をした後で、向きを上げるほうに変えると、チャンネルが止まる。
   *  チップが符号を間違え、高すぎると判定するため。 */
  private writeSweep(value: number): void {
    this.nr0 = value & 0x7f;
    if (!(value & 7)) this.stopIn = 0; // nothing to add any more / もう足すものがない
    if (this.subtracted && !(value & 8)) this.stop();
  }

  /** The sound was switched off. / 音声がオフにされた。 */
  reset(keepLength: boolean): void {
    const { length } = this;
    this.stop();
    this.dac = this.lengthOn = this.sweepOn = this.subtracted = false;
    this.nr0 = this.nrx2 = this.duty = this.frequency = this.volume = 0;
    this.position = this.timer = this.shadow = this.stopIn = 0;
    this.length = keepLength ? length : 0;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.nr0);
    w.u8(this.duty);
    w.u16(this.frequency);
    w.i32(this.timer);
    w.u8(this.position);
    w.bool(this.sweepOn);
    w.u8(this.sweepTimer);
    w.u16(this.shadow);
    w.bool(this.subtracted);
    w.bool(this.silent);
    w.u8(this.stopIn);
    w.u8(this.justStarted);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.nr0 = r.u8();
    this.duty = r.u8();
    this.frequency = r.u16();
    this.timer = r.i32();
    this.position = r.u8();
    this.sweepOn = r.bool();
    this.sweepTimer = r.u8();
    this.shadow = r.u16();
    this.subtracted = r.bool();
    this.silent = r.bool();
    this.stopIn = r.u8();
    this.justStarted = r.u8();
  }
}

/**
 * Voice 3: 32 samples of four bits, in 16 bytes at $FF30, played in a circle.
 *
 * NR30 bit 7 switches its DAC, and NR32 has just four volumes, made by
 * shifting: silent, full, half, a quarter.
 *
 * Some games use it to play real recordings, by filling in new samples all the
 * time. Pikachu's voice in Pokémon Yellow is the best known.
 *
 * チャンネル 3。$FF30 からの 16 バイトに入っている 4 ビットのサンプル 32 個を、
 * 繰り返し鳴らす。
 *
 * NR30 のビット 7 で DAC を切り替える。NR32 の音量は、シフトで作る 4 段階だけ。
 * 無音、そのまま、半分、4 分の 1。
 *
 * 新しいサンプルを次々に入れて、録音した音を再生するゲームもある。
 * 「ポケットモンスター ピカチュウ」のピカチュウの声が最も有名。
 */
export class Wave extends Channel {
  readonly ram = new Uint8Array(16);
  private volumeCode = 0;
  private frequency = 0;
  /** In steps of two clocks: 2048 - frequency until the next sample.
   *  2 クロック単位。次のサンプルまで（2048 - 周波数の値）回。 */
  private timer = 0;
  private position = 0;
  /** The byte with the current two samples. The chip keeps a copy.
   *  今の 2 つのサンプルが入ったバイト。チップがコピーを持っている。 */
  private buffer = 0;
  /** Steps since it last read the RAM, up to a few. The first Game Boy lets
   *  the CPU at the RAM only in the moment when the voice itself reads.
   *  最後に RAM を読んでからのステップ数。数回分まで数える。初代ゲームボーイ
   *  では、チャンネル自身が読むその瞬間にしか、CPU は RAM に触れられない。 */
  private sinceRead = 0;

  constructor(private readonly color: boolean) {
    super(256);
  }

  /** Every two clocks. / 2 クロックごと。 */
  clock(): void {
    if (!this.on) return;
    if (this.sinceRead < 7) this.sinceRead++;
    if (--this.timer > 0) return;
    this.timer = 2048 - this.frequency;
    this.position = (this.position + 1) & 31;
    this.buffer = this.ram[this.position >> 1];
    this.sinceRead = 0;
    this.refresh();
  }

  private refresh(): void {
    const sample = this.position & 1 ? this.buffer & 0xf : this.buffer >> 4;
    this.output = this.on && this.volumeCode ? sample >> (this.volumeCode - 1) : 0;
  }

  write(register: number, value: number, lengthNext: boolean): void {
    switch (register) {
      case 0:
        this.dac = (value & 0x80) !== 0;
        if (!this.dac) this.stop();
        break;
      case 1: this.length = 256 - value; break;
      case 2:
        this.volumeCode = (value >> 5) & 3;
        this.refresh();
        break;
      case 3: this.frequency = (this.frequency & 0x700) | value; break;
      case 4:
        this.frequency = (this.frequency & 0xff) | ((value & 7) << 8);
        this.writeLengthControl(value, lengthNext);
        if (value & 0x80) this.start();
    }
  }

  writeLengthOnly(value: number): void {
    this.length = 256 - value;
  }

  read(register: number): number {
    switch (register) {
      case 0: return this.dac ? 0xff : 0x7f;
      case 2: return (this.volumeCode << 5) | 0x9f;
      case 4: return this.lengthOn ? 0xff : 0xbf;
      default: return 0xff;
    }
  }

  private start(): void {
    if (this.on && !this.color && this.timer === 1) this.corrupt();
    this.on = this.dac;
    // It takes a moment until the first sample. Until then the old one stays.
    // 最初のサンプルが出るまでには少し時間がかかる。それまでは前のものが残る。
    this.timer = 2048 - this.frequency + 3;
    this.position = 0;
    this.sinceRead = 7;
    this.refresh();
  }

  /**
   * On the first Game Boy, starting the voice again just when it reads its
   * RAM damages the first bytes: they are overwritten with those it was
   * reading (blargg: 10-wave trigger while on).
   *
   * 初代ゲームボーイでは、チャンネルが RAM を読むちょうどそのときに鳴らし直す
   * と、先頭の数バイトが壊れる。読んでいたバイトで上書きされてしまう（blargg:
   * 10-wave trigger while on）。
   */
  private corrupt(): void {
    const at = ((this.position + 1) >> 1) & 15;
    if (at < 4) this.ram[0] = this.ram[at];
    else this.ram.copyWithin(0, at & ~3, (at & ~3) + 4);
  }

  /**
   * The CPU looks at the RAM. While the voice plays, it gets the byte that is
   * being played, whatever the address. On the first Game Boy even that works
   * only in the right moment.
   *
   * CPU が RAM を見る。チャンネルが鳴っている間は、どのアドレスを読んでも、今
   * 鳴っているバイトが返る。初代ゲームボーイでは、それもちょうどよい瞬間にしか
   * できない。
   */
  private cpuAddress(addr: number): number {
    if (!this.on) return addr;
    return this.color || this.sinceRead === 0 ? this.position >> 1 : -1;
  }

  readRam(addr: number): number {
    const at = this.cpuAddress(addr);
    return at < 0 ? 0xff : this.ram[at];
  }

  writeRam(addr: number, value: number): void {
    const at = this.cpuAddress(addr);
    if (at >= 0) this.ram[at] = value;
  }

  reset(keepLength: boolean): void {
    const { length } = this;
    this.stop();
    this.dac = this.lengthOn = false;
    this.volumeCode = this.frequency = this.position = this.timer = this.buffer = 0;
    this.length = keepLength ? length : 0;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.bytes(this.ram);
    w.u8(this.volumeCode);
    w.u16(this.frequency);
    w.i32(this.timer);
    w.u8(this.position);
    w.u8(this.buffer);
    w.u8(this.sinceRead);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    r.bytes(this.ram);
    this.volumeCode = r.u8();
    this.frequency = r.u16();
    this.timer = r.i32();
    this.position = r.u8();
    this.buffer = r.u8();
    this.sinceRead = r.u8();
  }
}

/**
 * Voice 4: noise, from a shift register with feedback.
 *
 * 15 bits move to the right. The lowest one is what we hear. Into the free
 * place on the left goes "equal?" of the two lowest. It is no random generator:
 * after 32,767 steps it repeats. But nobody hears that. With only 7 bits it
 * repeats after 127, and that sounds like a rattling machine.
 *
 * How fast it moves is decided in two stages. A divider counts to 1 to 7, and
 * each time that is done, a counter of 14 bits goes up by 1. The register
 * moves when a certain bit of the counter goes from 0 to 1, so each higher bit
 * halves the speed.
 *
 *   NR43  bits 4-7: which bit of the counter; bit 3: only 7 bits;
 *         bits 0-2: divider
 *
 * (SameSuite: channel_4_delay, channel_4_equivalent_frequencies)
 *
 * チャンネル 4。帰還のあるシフトレジスタで作るノイズ。
 *
 * 15 個のビットが右へ動いていく。聞こえるのは、いちばん下のビット。左の空いた
 * 場所には、下の 2 ビットが「等しいか」を入れる。乱数を作っているわけではなく、
 * 32,767 ステップで同じ並びを繰り返すが、聞いてもわからない。7 ビットだけに
 * すると 127 ステップで繰り返し、ガタガタと動く機械のような音になる。
 *
 * 動く速さは 2 段階で決まる。まず分周器が 1〜7 まで数える。数え終わるたびに、14
 * ビットのカウンタが 1 増える。シフトレジスタが動くのは、そのカウンタの決まった
 * ビットが 0 から 1 になったとき。だから、1 つ上のビットを使うごとに、速さが
 * 半分になる。
 *
 *   NR43  ビット 4〜7: カウンタのどのビットか、ビット 3: 7 ビットだけ使う、
 *         ビット 0〜2: 分周器
 *
 * （SameSuite: channel_4_delay、channel_4_equivalent_frequencies）
 */
export class Noise extends EnvelopeChannel {
  private nr43 = 0;
  private register = 0;
  /** In steps of four clocks. / 4 クロック単位。 */
  private timer = 0;
  private counter = 0;
  /** The divider works in steps of eight clocks. This is the half we are in,
   *  counted from when the sound was switched on.
   *  分周器は 8 クロック単位で動く。これは今その前半か後半か。音声をオンにした
   *  ときから数える。 */
  private beat = false;

  constructor(color: boolean) {
    super(64, color);
  }

  /** Steps of four clocks until the counter moves. 0 stands for a half.
   *  カウンタが進むまでのステップ数（4 クロック単位）。0 は 0.5 の意味。 */
  private period(): number {
    return (this.nr43 & 7) * 2 || 1;
  }

  /** Every four clocks. / 4 クロックごと。 */
  clock(): void {
    this.beat = !this.beat;
    if (!this.on || --this.timer > 0) return;
    this.timer = this.period();
    const before = this.counter;
    this.counter = (before + 1) & 0x3fff;
    // Bits 14 and 15 don't exist, so with those the register stands still.
    // ビット 14 と 15 は存在しないので、それを選ぶとシフトレジスタは動かない。
    if ((this.counter & ~before) & (1 << (this.nr43 >> 4))) this.moveRegister();
  }

  private moveRegister(): void {
    const { register } = this;
    const bit = ~(register ^ (register >> 1)) & 1;
    let next = (register >> 1) | (bit << 14);
    if (this.nr43 & 8) next = (next & ~0x40) | (bit << 6);
    this.register = next;
    this.refresh();
  }

  protected override refresh(): void {
    this.output = this.on && this.register & 1 ? this.volume : 0;
  }

  write(register: number, value: number, lengthNext: boolean, soon: boolean): void {
    switch (register) {
      case 1: this.length = 64 - (value & 0x3f); break;
      case 2: this.writeVolume(value); break;
      case 3: this.nr43 = value; break;
      case 4:
        this.writeLengthControl(value, lengthNext);
        if (value & 0x80) this.start(soon);
    }
  }

  writeLengthOnly(value: number): void {
    this.length = 64 - (value & 0x3f);
  }

  read(register: number): number {
    switch (register) {
      case 2: return this.nr2;
      case 3: return this.nr43;
      case 4: return this.lengthOn ? 0xff : 0xbf;
      default: return 0xff;
    }
  }

  private start(soon: boolean): void {
    const divider = this.nr43 & 7;
    this.timer = this.period() + (this.on ? NOISE_RESTART_DELAY : START_DELAY) + (soon ? 1 : 0);
    // The divider starts with its next beat. If that comes after four clocks
    // already, it is done sooner, but with 1 it misses that beat (SameSuite:
    // channel_4_frequency_alignment).
    // 分周器は、次の拍から数え始める。それが 4 クロック後に来るなら、その分早く
    // 数え終わる。ただし値が 1 のときは、その拍に間に合わない（SameSuite:
    // channel_4_frequency_alignment）。
    if (divider && !this.beat) this.timer += divider === 1 ? 1 : -1;
    this.on = this.dac;
    this.register = this.counter = 0;
    this.startEnvelope();
    this.refresh();
  }

  reset(keepLength: boolean): void {
    const { length } = this;
    this.stop();
    this.dac = this.lengthOn = false;
    this.nrx2 = this.nr43 = this.register = this.volume = this.timer = this.counter = 0;
    this.beat = false;
    this.length = keepLength ? length : 0;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.nr43);
    w.u16(this.register);
    w.i32(this.timer);
    w.u16(this.counter);
    w.bool(this.beat);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.nr43 = r.u8();
    this.register = r.u16();
    this.timer = r.i32();
    this.counter = r.u16();
    this.beat = r.bool();
  }
}
