/**
 * The sound: six channels, a sequencer, and a mixer for two ears.
 *
 *   1-4   voices from the Game Boy, which make their waves themselves
 *         (channels.ts)
 *   A, B  recordings, delivered by timers and DMA (fifo.ts)
 *
 * == The mixer ==
 *
 *   SOUNDCNT_L  080  voices 1-4 only: bits 0-2 volume right, bits 4-6 left (0 is
 *                    quiet, not silent); bits 8-11 which voices are heard on the
 *                    right, bits 12-15 on the left
 *   SOUNDCNT_H  082  bits 0-1  all four voices: a quarter, half, or full
 *                    bits 2, 3  A, B: half or full
 *                    bits 8-10  A: right, left, timer 0 or 1; bit 11 empty it
 *                    bits 12-15 the same for B
 *   SOUNDCNT_X  084  bit 7 everything on; bits 0-3 which voices are playing
 *   SOUNDBIAS   088  bits 1-9 where the middle is; bits 14-15 see below
 *
 * There is no more stereo than this: left, right, or both. A louder instrument on
 * one side is the work of the program, which mixes A for one ear and B for the
 * other. Nearly all games do that. The console's own loudspeaker plays both
 * together.
 *
 * The sum goes from 0 to 1023, with the middle at 512, and what doesn't fit is cut
 * off. A alone at full volume can already fill it. If a game's music crackles in
 * loud places, it did on the console.
 *
 * == The output ==
 *
 * It doesn't follow the channels all the time. 32,768 times a second it looks at
 * the sum, and holds that value until the next time. What happened in between is
 * lost, and high voices can turn into other, lower tones by this. That is part of
 * how a GBA sounds, so it is imitated exactly. SOUNDBIAS can double the rate, up to
 * three times, and each time it costs one bit of precision, since a pulse half as
 * long can only have half as many lengths (speaker.ts).
 *
 * == The sequencer ==
 *
 * It gives the slow beat for everything that changes during a note, 512 steps per
 * second, in groups of eight:
 *
 *   step      0   1   2   3   4   5   6   7
 *   length    x       x       x       x        256 times a second
 *   sweep             x               x        128
 *   envelope                              x     64
 *
 * == When it is computed ==
 *
 * Nobody in the console can hear anything. So this file does nothing until it has
 * to, and then catches up in one go (`catchUp`): before a register changes, before
 * a timer delivers the next sample, and when the page wants to have the sound.
 *
 * 音声。6 つのチャンネル、シーケンサ、左右 2 系統のミキサーからなる。
 *
 *   1〜4  ゲームボーイから受け継いだもの。波形を自分で作る（channels.ts）
 *   A、B  録音。タイマーと DMA が届ける（fifo.ts）
 *
 * == ミキサー ==
 *
 *   SOUNDCNT_L  080  チャンネル 1〜4 だけに効く。ビット 0〜2 は右の音量、ビット
 *                    4〜6 は左（0 は小さい音で、無音ではない）。ビット 8〜11 は
 *                    右から出すチャンネル、ビット 12〜15 は左から出すチャンネル
 *   SOUNDCNT_H  082  ビット 0〜1    4 つ全部: 4 分の 1、半分、そのまま
 *                    ビット 2、3    A、B: 半分か、そのまま
 *                    ビット 8〜10   A: 右、左、タイマー 0 か 1。ビット 11 は空に
 *                                   する
 *                    ビット 12〜15  B について同じもの
 *   SOUNDCNT_X  084  ビット 7 は全体のオン。ビット 0〜3 は鳴っているチャンネル
 *   SOUNDBIAS   088  ビット 1〜9 は真ん中の位置。ビット 14〜15 は下で説明
 *
 * ステレオの機能はこれだけで、左、右、両方のどれかしか選べない。片側で大きく鳴る
 * 楽器は、プログラムが作っている。片方の耳のために A を、もう片方のために B を混ぜ
 * 合わせる。ほとんどのゲームがそうしている。本体のスピーカーは、左右を合わせて
 * 鳴らす。
 *
 * 合計は 0〜1023 で、真ん中は 512。入りきらない分は切り落とされる。最大音量なら、A
 * だけでも端まで届く。大きな音の場所で音が割れるゲームは、実機でも割れる。
 *
 * == 出力 ==
 *
 * 出力は、チャンネルの動きをずっと追っているわけではない。1 秒に 32,768 回だけ合計
 * を見て、その値を次の回まで保つ。間に起きたことは失われる。そのため、高い音が別の
 * 低い音に化けることがある。これも GBA らしい音の一部なので、正確に再現する。
 * SOUNDBIAS で、この回数を 2 倍ずつ、3 段階まで増やせる。1 段階ごとに精度が 1 ビット
 * 減る。パルスの周期が半分になると、作れる長さの種類も半分になるため（speaker.ts）。
 *
 * == シーケンサ ==
 *
 * 音が鳴っている間に変化するものすべてに、ゆっくりした拍子を与える。1 秒に 512
 * ステップ進み、8 ステップで一巡する。
 *
 *   ステップ      0   1   2   3   4   5   6   7
 *   長さ          x       x       x       x        1 秒に 256 回
 *   スイープ              x               x        128 回
 *   エンベロープ                              x     64 回
 *
 * == いつ計算するか ==
 *
 * 本体の中には、音を聞く者がいない。そのため、このファイルは必要になるまで何もせず、
 * 必要になったら一度に追いつく（`catchUp`）。レジスタが変わる前、タイマーが次の
 * サンプルを届ける前、そしてページが音を受け取るとき。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { Dma } from "../dma";
import type { Timeline } from "../events";
import { Noise, Pulse, Wave } from "./channels";
import { Fifo } from "./fifo";
import { Speaker } from "./speaker";

/** Cycles between two steps of the sequencer: 1/512 s.
 *  シーケンサの 2 つのステップの間のサイクル数。1/512 秒。 */
const STEP = 0x8000;
/** Cycles between two values of the output, at the lowest rate.
 *  出力の 2 つの値の間のサイクル数。最も低い周波数の場合。 */
const SLOWEST = 512;

const FIFO_A = 0x040000a0;
const FIFO_B = 0x040000a4;

const ON = 0x80;
const EMPTY_A = 0x0800;
const EMPTY_B = 0x8000;
/** The bits that exist and can be read back.
 *  実在し、読み返せるビット。 */
const VOLUME_BITS = 0xff77;
const MIXER_BITS = 0x770f;
const BIAS_BITS = 0xc3fe;

/** Bits 0-1 of SOUNDCNT_H. 3 is forbidden, and what it does isn't known.
 *  SOUNDCNT_H のビット 0〜1。3 は禁止されていて、何が起きるかはわからない。 */
const VOICE_VOLUME = [1 / 4, 1 / 2, 1, 0];

export class Apu {
  private readonly pulse1 = new Pulse();
  private readonly pulse2 = new Pulse();
  private readonly wave = new Wave();
  private readonly noise = new Noise();
  private readonly voices = [this.pulse1, this.pulse2, this.wave, this.noise] as const;
  private readonly fifoA = new Fifo();
  private readonly fifoB = new Fifo();
  private readonly speaker: Speaker;

  private on = false;
  private volume = 0;
  private mixer = 0;
  private bias = 0;

  /** What the sequencer does next, 0-7, and when.
   *  シーケンサが次に行うステップ（0〜7）と、その時刻。 */
  private step = 0;
  private stepAt = STEP;
  /** When the output looks at the sum the next time, and what it holds until then.
   *  出力が次に合計を見る時刻と、それまで保っている値。 */
  private outputAt = SLOWEST;
  private left = 0;
  private right = 0;

  constructor(private readonly time: Timeline, private readonly dma: Dma, clock: number) {
    this.speaker = new Speaker(clock);
  }

  // ---- time / 時間 -----------------------------------------------------------------

  /** Everything that has happened since the last time, up to now.
   *  前回から今までに起きたことを、すべて行う。 */
  private catchUp(): void {
    const { now } = this.time;
    while (this.stepAt <= now) {
      this.playUntil(this.stepAt);
      this.sequence();
      this.stepAt += STEP;
    }
    this.playUntil(now);
  }

  /** A stretch in which the program and the sequencer change nothing.
   *  プログラムもシーケンサも何も変えない区間。 */
  private playUntil(time: number): void {
    const { voices } = this;
    const period = SLOWEST >> (this.bias >>> 14);
    while (this.outputAt < time) {
      for (const voice of voices) voice.advance(this.outputAt);
      this.mix();
      this.speaker.hold(this.left, this.right, period);
      this.outputAt += period;
    }
    for (const voice of voices) voice.advance(time);
  }

  private sequence(): void {
    if (!this.on) return;
    const { step } = this;
    this.step = (step + 1) & 7;
    if ((step & 1) === 0) for (const voice of this.voices) voice.clockLength();
    if ((step & 3) === 2) this.pulse1.clockSweep();
    if (step === 7) {
      this.pulse1.clockEnvelope();
      this.pulse2.clockEnvelope();
      this.noise.clockEnvelope();
    }
  }

  /** One of the timers 0 and 1 has overflowed: the next sample is due.
   *  タイマー 0 か 1 がオーバーフローした。次のサンプルの番。 */
  timerOverflow(timer: number): void {
    if (!this.on) return;
    const forA = ((this.mixer >>> 10) & 1) === timer;
    const forB = ((this.mixer >>> 14) & 1) === timer;
    if (!forA && !forB) return;
    this.catchUp();
    if (forA && this.fifoA.next()) this.dma.signalSound(FIFO_A);
    if (forB && this.fifoB.next()) this.dma.signalSound(FIFO_B);
  }

  // ---- mixing / ミキシング ---------------------------------------------------------

  private mix(): void {
    const { mixer, volume } = this;
    let left = 0;
    let right = 0;
    for (let i = 0; i < 4; i++) {
      const { output } = this.voices[i];
      if (volume & (0x1000 << i)) left += output;
      if (volume & (0x0100 << i)) right += output;
    }
    // Up to 15, times 8, is a quarter of the way from the middle to the end.
    // 最大で 15、その 8 倍で、真ん中から端までのおよそ 4 分の 1 になる。
    const voices = VOICE_VOLUME[mixer & 3];
    left *= (((volume >>> 4) & 7) + 1) * voices;
    right *= ((volume & 7) + 1) * voices;

    const a = this.fifoA.sample * (mixer & 4 ? 4 : 2);
    const b = this.fifoB.sample * (mixer & 8 ? 4 : 2);
    if (mixer & 0x0200) left += a;
    if (mixer & 0x0100) right += a;
    if (mixer & 0x2000) left += b;
    if (mixer & 0x1000) right += b;

    this.left = this.toOutput(left);
    this.right = this.toOutput(right);
  }

  /** Only positive numbers of ten bits can go out, and the lowest bits not even at
   *  the slowest rate. Seen from the middle, as our speaker expects it.
   *  外に出られるのは 10 ビットの正の数だけ。下位のビットは、最も遅い周波数でも
   *  出られない。返すのは、speaker.ts に合わせて、真ん中から測った値。 */
  private toOutput(sum: number): number {
    const level = Math.floor(sum + (this.bias & 0x3ff));
    const lost = (2 << (this.bias >>> 14)) - 1;
    return (Math.max(0, Math.min(level, 1023)) & ~lost) - 512;
  }

  setSampleRate(hz: number): void {
    this.catchUp();
    this.speaker.setSampleRate(hz);
  }

  /** See speaker.ts. / speaker.ts を参照。 */
  clearOutput(): void {
    this.catchUp();
    this.speaker.clear((this.bias & 0x3ff) - 512);
  }

  drainSamples(out: Float32Array): number {
    this.catchUp();
    return this.speaker.drain(out);
  }

  // ---- registers / レジスタ --------------------------------------------------------

  /** -1 for those that can't be read: the FIFOs, and what doesn't exist. (Test ROM:
   *  mGBA's I/O read suite.)
   *  読めないものは -1。FIFO と、存在しないもの。（テスト ROM: mGBA の I/O read
   *  スイート） */
  read(address: number): number {
    if (address >= 0x90) return address < 0xa0 ? this.wave.readMemory(address) : -1;
    switch (address) {
      case 0x60: return this.pulse1.readSweep();
      case 0x62: return this.pulse1.readShape();
      case 0x64: return this.pulse1.readControl();
      case 0x68: return this.pulse2.readShape();
      case 0x6c: return this.pulse2.readControl();
      case 0x70: return this.wave.readMode();
      case 0x72: return this.wave.readShape();
      case 0x74: return this.wave.readControl();
      case 0x78: return this.noise.readShape();
      case 0x7c: return this.noise.readControl();
      case 0x80: return this.volume;
      case 0x82: return this.mixer;
      case 0x84: return this.readStatus();
      case 0x88: return this.bias;
      default: return -1;
    }
  }

  private readStatus(): number {
    this.catchUp(); // one may have come to its end / どれかが終わったかもしれない
    let status = this.on ? ON : 0;
    for (let i = 0; i < 4; i++) if (this.voices[i].on) status |= 1 << i;
    return status;
  }

  write(address: number, value: number, mask: number): void {
    this.catchUp();
    // These work even while the sound is off. / 音声がオフの間も使えるもの。
    switch (address) {
      case 0x82:
        this.mixer = ((this.mixer & ~mask) | (value & mask)) & MIXER_BITS;
        if (value & mask & EMPTY_A) this.fifoA.clear();
        if (value & mask & EMPTY_B) this.fifoB.clear();
        return;
      case 0x84:
        if (mask & ON) this.switch((value & ON) !== 0);
        return;
      case 0x88:
        this.bias = ((this.bias & ~mask) | (value & mask)) & BIAS_BITS;
        this.alignOutput();
        return;
    }
    if (address >= 0x90 && address < 0xa0) {
      this.wave.writeMemory(address, value, mask);
      return;
    }
    if (!this.on) return;

    const { now } = this.time;
    const lengthNext = (this.step & 1) === 0;
    switch (address) {
      case 0x60: this.pulse1.writeSweep(value, mask); break;
      case 0x62: this.pulse1.writeShape(value, mask); break;
      case 0x64: this.pulse1.writeControl(value, mask, now, lengthNext); break;
      case 0x68: this.pulse2.writeShape(value, mask); break;
      case 0x6c: this.pulse2.writeControl(value, mask, now, lengthNext); break;
      case 0x70: this.wave.writeMode(value, mask); break;
      case 0x72: this.wave.writeShape(value, mask); break;
      case 0x74: this.wave.writeControl(value, mask, now, lengthNext); break;
      case 0x78: this.noise.writeShape(value, mask); break;
      case 0x7c: this.noise.writeControl(value, mask, now, lengthNext); break;
      case 0x80: this.volume = ((this.volume & ~mask) | (value & mask)) & VOLUME_BITS; break;
      case 0xa0:
      case 0xa2: this.fifoA.write((address & 2) !== 0, value, mask); break;
      case 0xa4:
      case 0xa6: this.fifoB.write((address & 2) !== 0, value, mask); break;
    }
  }

  /**
   * SOUNDCNT_X bit 7. Off saves some of the battery. It empties the FIFOs and all
   * registers of the voices; the mixer's own register and the wave's samples stay.
   * (Source: GBATEK. No test ROM looks at this.)
   *
   * SOUNDCNT_X のビット 7。オフにすると電池が少し長持ちする。FIFO は空になり、4 つの
   * チャンネルのレジスタはすべて 0 になる。ミキサー自身のレジスタと、波形メモリの
   * 内容は残る。（出典: GBATEK。これを調べるテスト ROM はない）
   */
  private switch(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.step = 0;
    if (on) return;
    this.volume = 0;
    for (const voice of this.voices) voice.reset();
    this.fifoA.clear();
    this.fifoB.clear();
  }

  /** The output's rate comes from a divider that runs from power-on, so the times
   *  are multiples of the period. (An assumption.)
   *  出力の周期は、電源投入から動き続ける分周器で決まる。そのため、時刻は周期の
   *  倍数になる。（推定） */
  private alignOutput(): void {
    const period = SLOWEST >> (this.bias >>> 14);
    this.outputAt = Math.ceil(this.time.now / period) * period;
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    this.catchUp();
    for (const voice of this.voices) voice.saveState(w);
    this.fifoA.saveState(w);
    this.fifoB.saveState(w);
    w.bool(this.on);
    w.u16(this.volume);
    w.u16(this.mixer);
    w.u16(this.bias);
    w.u8(this.step);
    w.f64(this.stepAt);
    w.f64(this.outputAt);
  }

  loadState(r: StateReader): void {
    for (const voice of this.voices) voice.loadState(r);
    this.fifoA.loadState(r);
    this.fifoB.loadState(r);
    this.on = r.bool();
    this.volume = r.u16();
    this.mixer = r.u16();
    this.bias = r.u16();
    this.step = r.u8();
    this.stepAt = r.f64();
    this.outputAt = r.f64();
    this.speaker.clear((this.bias & 0x3ff) - 512);
  }
}
