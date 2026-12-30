/**
 * The four voices from the Game Boy.
 *
 *   1  pulse with sweep   "beep", and it can slide up or down by itself
 *   2  pulse              the same without sliding
 *   3  wave               plays 32 or 64 small samples from a memory of its own
 *   4  noise              drums, wind, explosions
 *
 * A GBA can play Game Boy games, so their sound chip had to be in it anyway.
 * GBA games may use it, too, and many do: a voice costs the CPU nothing once it
 * has been started, while sampled music (fifo.ts) takes much of its time.
 *
 * Each has up to three registers of 16 bits. The names of the older ones, NRxx,
 * are still common in documents:
 *
 *   1    2    3    4
 *   060       070        something special: sweep; wave on, and which bank
 *   062  068  072  078   length (lower byte); duty, volume and envelope
 *   064  06C  074  07C   pitch; bit 14 stop when the length is over; bit 15 start!
 *
 * == Asking instead of counting ==
 *
 * In the chip, a voice is a counter that moves the wave on by one step each time
 * it runs out, up to a million times a second. Here nobody counts. What matters is
 * where in its wave a voice is when somebody listens, and that follows from the
 * time: `advance` works it out. That is only right as long as nothing changes in
 * between, so apu.ts calls it before every change as well.
 *
 * ゲームボーイから受け継いだ 4 つのチャンネル。
 *
 *   1  スイープ付きの矩形波  「ピー」という音。音程を自動で上げ下げできる
 *   2  矩形波                同じもので、音程の自動変化がない
 *   3  波形メモリ            専用のメモリにある 32 個か 64 個の小さなサンプルを
 *                            鳴らす
 *   4  ノイズ                打楽器、風、爆発
 *
 * GBA ではゲームボーイのゲームも遊べるので、その音源はどのみち必要だった。GBA の
 * ゲームからも使え、実際に多くが使っている。一度鳴らし始めれば CPU の時間を
 * まったく使わないからだ。サンプリング音声の音楽（fifo.ts）は、CPU の時間をかなり
 * 使う。
 *
 * それぞれに、16 ビットのレジスタが最大で 3 つある。資料では、古い名前の NRxx も
 * よく使われる。
 *
 *   1    2    3    4
 *   060       070        固有の機能。スイープ、波形メモリのオン/オフとバンク
 *   062  068  072  078   下位バイトは長さ。ほかにデューティ比、音量、エンベロープ
 *   064  06C  074  07C   音程。ビット 14 は長さの分だけ鳴ったら止める、
 *                        ビット 15 で開始
 *
 * == 数えずに、尋ねられたら答える ==
 *
 * 実際のチップでは、チャンネルの中のカウンタが 0 になるたびに、波形が 1 つ先へ
 * 進む。多いときは 1 秒に 100 万回になる。ここでは誰も数えない。必要なのは、
 * 聞かれた瞬間に波形のどこにいるかだけで、それは時刻からわかる。計算するのは
 * `advance`。この計算が正しいのは途中で何も変わらない場合だけなので、apu.ts は、
 * 何かを変える前にも必ずこれを呼ぶ。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** Bit 15 of the last register: start. Bit 14: use the length.
 *  最後のレジスタのビット 15: 開始。ビット 14: 長さを使う。 */
const START = 0x8000;
const LENGTH_ON = 0x4000;
const PITCH = 0x7ff;

abstract class Channel {
  /** Playing. SOUNDCNT_X shows this. / 鳴っているか。SOUNDCNT_X に現れる。 */
  on = false;
  /** Counts down to the end of the sound, 256 times a second.
   *  音の終わりまで、1 秒に 256 回ずつ減っていく。 */
  private length = 0;
  /** The last of the registers. / 最後のレジスタ。 */
  protected control = 0;
  /** When the wave moves on to its next step.
   *  波形が次のステップへ進む時刻。 */
  protected due = 0;

  constructor(private readonly longest: number) {}

  /** What comes out: between -15 and 15. / 出力。-15〜15。 */
  abstract get output(): number;
  /** Bring the wave to where it is at this time.
   *  波形を、この時刻の位置まで進める。 */
  abstract advance(time: number): void;
  protected abstract start(time: number): void;

  protected setLength(value: number): void {
    this.length = this.longest - (value & (this.longest - 1));
  }

  /** The sequencer says that 1/256 s has passed.
   *  シーケンサからの合図。1/256 秒たった。 */
  clockLength(): void {
    if (this.control & LENGTH_ON && this.length > 0 && --this.length === 0) this.on = false;
  }

  /**
   * The register that starts the sound.
   *
   * `lengthNext`: will the sequencer's next step clock the lengths? If not, it has
   * just done so, and a length that is switched on now is clocked once more, right
   * away. This is a quirk of the Game Boy, whose chip this is. (Test ROM: blargg's
   * dmg_sound for the Game Boy. There is none that runs on a GBA.)
   *
   * 音を鳴らし始めるレジスタ。
   *
   * `lengthNext`: シーケンサの次のステップで、長さカウンタが動くかどうか。動かない
   * なら、ついさっき動いたところ。その場合、ここで長さをオンにすると、すぐにもう
   * 1 回数えられる。同じ音源を持つゲームボーイの癖。（テスト ROM: ゲームボーイ用の
   * blargg の dmg_sound。GBA で動くものはない）
   */
  writeControl(value: number, mask: number, time: number, lengthNext: boolean): void {
    const wasLimited = this.control & LENGTH_ON;
    this.control = (this.control & ~mask) | (value & mask & ~START);
    const starts = (value & mask & START) !== 0;
    const extra = (this.control & LENGTH_ON) !== 0 && !lengthNext;
    if (extra && !wasLimited && this.length > 0 && --this.length === 0 && !starts) this.on = false;
    if (!starts) return;
    if (this.length === 0) this.length = extra ? this.longest - 1 : this.longest;
    this.start(time);
  }

  /** Only one bit of it can be read. / 読めるのは 1 ビットだけ。 */
  readControl(): number {
    return this.control & LENGTH_ON;
  }

  /** How often the wave has moved on, if a step takes `period` cycles. The step
   *  that is under way ends when it was going to: a new pitch counts after that.
   *  波形が何ステップ進んだか。1 ステップは `period` サイクル。すでに始まって
   *  いるステップは、予定どおりの時刻に終わる。新しい音程が効くのはその後。 */
  protected stepsUntil(time: number, period: number): number {
    if (time < this.due) return 0;
    const steps = 1 + Math.floor((time - this.due) / period);
    this.due += steps * period;
    return steps;
  }

  /** The sound was switched off. / 音声がオフにされた。 */
  reset(): void {
    this.on = false;
    this.length = this.control = this.due = 0;
  }

  saveState(w: StateWriter): void {
    w.bool(this.on);
    w.u16(this.length);
    w.u16(this.control);
    w.f64(this.due);
  }

  loadState(r: StateReader): void {
    this.on = r.bool();
    this.length = r.u16();
    this.control = r.u16();
    this.due = r.f64();
  }
}

/**
 * A volume that can rise or fall by itself: the "envelope" of a sound. A piano's
 * tone is loud at first and then dies away, and this does the same without the
 * program's help. For voices 1, 2 and 4, in the upper byte of their second
 * register:
 *
 *   bits 12-15  volume at the start
 *   bit  11     1: getting louder, 0: quieter
 *   bits 8-10   how many 1/64 s until the next change. 0: none
 *
 * 自動で上がったり下がったりする音量。音の「エンベロープ」（envelope）。ピアノの
 * 音は、最初が大きく、だんだん消えていく。それと同じことを、プログラムの手を
 * 借りずに行う。チャンネル 1、2、4 の、2 つ目のレジスタの上位バイトにある。
 *
 *   ビット 12〜15  開始時の音量
 *   ビット 11      1 なら大きく、0 なら小さくなる
 *   ビット 8〜10   次に変わるまでの時間（1/64 秒単位）。0 なら変わらない
 */
abstract class EnvelopeChannel extends Channel {
  protected shape = 0;
  protected volume = 0;
  private wait = 0;

  constructor() {
    super(64);
  }

  writeShape(value: number, mask: number): void {
    if (mask & 0xff) this.setLength(value);
    this.shape = (this.shape & ~mask) | (value & mask);
    // No volume, and none to come: this switches the voice off.
    // 音量が 0 で、大きくもならない。これでチャンネルはオフになる。
    if (!this.audible) this.on = false;
  }

  private get audible(): boolean {
    return (this.shape & 0xf800) !== 0;
  }

  protected start(_time: number): void {
    this.on = this.audible;
    this.volume = this.shape >>> 12;
    this.wait = (this.shape >>> 8) & 7;
  }

  /** 64 times a second. / 1 秒に 64 回。 */
  clockEnvelope(): void {
    const period = (this.shape >>> 8) & 7;
    if (period === 0 || --this.wait > 0) return;
    this.wait = period;
    if (this.shape & 0x0800) this.volume = Math.min(this.volume + 1, 15);
    else this.volume = Math.max(this.volume - 1, 0);
  }

  override reset(): void {
    super.reset();
    this.shape = this.volume = this.wait = 0;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u16(this.shape);
    w.u8(this.volume);
    w.u8(this.wait);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.shape = r.u16();
    this.volume = r.u8();
    this.wait = r.u8();
  }
}

/**
 * The wave of a pulse has eight steps, and is high during so many of them. The
 * less, the thinner it sounds: 12.5%, 25%, 50%, and 75%, which sounds the same as
 * 25%.
 *
 * 矩形波の波形は 8 ステップで、そのうちこの数だけ High になる。少ないほど細い音に
 * なる。12.5%、25%、50%、75%。75% は 25% と同じ音に聞こえる。
 */
const HIGH_STEPS = [1, 2, 4, 6];

/** Voices 1 and 2. / チャンネル 1 と 2。 */
export class Pulse extends EnvelopeChannel {
  private position = 0;

  // ---- sweep, voice 1 only / スイープ。チャンネル 1 だけ --------------------------------
  private sweep = 0;
  private sweepOn = false;
  private sweepWait = 0;
  /** The pitch it calculates with. / 計算に使っている音程。 */
  private sweepPitch = 0;
  /** Has it calculated downwards since the start?
   *  鳴らし始めてから、下げる向きの計算をしたか。 */
  private wentDown = false;

  get output(): number {
    if (!this.on) return 0;
    return this.position < HIGH_STEPS[(this.shape >>> 6) & 3] ? this.volume : -this.volume;
  }

  /** The register holds 2048 minus the length of a step, in units of 16 cycles.
   *  So the wave repeats 131072 / (2048 - n) times a second.
   *  レジスタの値は、1 ステップの長さ（16 サイクル単位）を 2048 から引いたもの。
   *  波形は 1 秒に 131072 / (2048 - n) 回繰り返す。 */
  private get period(): number {
    return 16 * (2048 - (this.control & PITCH));
  }

  advance(time: number): void {
    if (this.on) this.position = (this.position + this.stepsUntil(time, this.period)) & 7;
  }

  readShape(): number {
    return this.shape & 0xffc0; // the length can only be written / 長さは書き込み専用
  }

  protected override start(time: number): void {
    super.start(time);
    // The wave goes on from where it was; only the counter starts anew.
    // 波形は前の位置から続く。やり直すのはカウンタだけ。
    this.due = time + this.period;
    this.sweepPitch = this.control & PITCH;
    this.sweepWait = ((this.sweep >>> 4) & 7) || 8;
    this.sweepOn = (this.sweep & 0x77) !== 0;
    this.wentDown = false;
    if (this.sweep & 7) this.nextPitch();
  }

  // ---- sweep / スイープ ---------------------------------------------------------------
  //
  // SOUND1CNT_L: bits 4-6 how often (in 1/128 s), bit 3 downwards, bits 0-2 by how
  // much. Each time, the pitch changes by itself divided by 2^n. If it gets higher
  // than the chip can play, the voice stops, and that is also checked one step ahead.
  // Lasers and jumps are made with this.
  //
  // スイープ。SOUND1CNT_L のビット 4〜6 は間隔（1/128 秒単位）、ビット 3 は 1 なら
  // 下げる、ビット 0〜2 は変化の大きさ。1 回ごとに、音程が、自分自身を 2^n で
  // 割った分だけ変わる。チップが出せる範囲より高くなると、チャンネルは止まる。
  // この判定は 1 段先の値でも行われる。レーザーやジャンプの音はこれで作る。

  readSweep(): number {
    return this.sweep;
  }

  writeSweep(value: number, mask: number): void {
    this.sweep = ((this.sweep & ~mask) | (value & mask)) & 0x7f;
    // The chip gets the sign wrong if it has to turn around, which counts as too
    // high. (Also a quirk of the Game Boy: blargg's dmg_sound.)
    // 向きが下から上に変わると、チップは符号を間違え、高すぎると判定する。
    // （これもゲームボーイの癖: blargg の dmg_sound）
    if (this.wentDown && !(this.sweep & 8)) this.on = false;
  }

  private nextPitch(): number {
    const change = this.sweepPitch >>> (this.sweep & 7);
    if (this.sweep & 8) {
      this.wentDown = true;
      return this.sweepPitch - change;
    }
    const pitch = this.sweepPitch + change;
    if (pitch > PITCH) this.on = false;
    return pitch;
  }

  /** 128 times a second. / 1 秒に 128 回。 */
  clockSweep(): void {
    if (--this.sweepWait > 0) return;
    const period = (this.sweep >>> 4) & 7;
    this.sweepWait = period || 8;
    if (!this.on || !this.sweepOn || period === 0) return;
    const pitch = this.nextPitch();
    if (pitch > PITCH || !(this.sweep & 7)) return;
    this.sweepPitch = pitch;
    this.control = (this.control & ~PITCH) | pitch;
    this.nextPitch(); // only to see if that would still work / 次も大丈夫かどうかを調べるだけ
  }

  override reset(): void {
    super.reset();
    this.position = this.sweep = this.sweepWait = this.sweepPitch = 0;
    this.sweepOn = this.wentDown = false;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.position);
    w.u8(this.sweep);
    w.bool(this.sweepOn);
    w.u8(this.sweepWait);
    w.u16(this.sweepPitch);
    w.bool(this.wentDown);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.position = r.u8();
    this.sweep = r.u8();
    this.sweepOn = r.bool();
    this.sweepWait = r.u8();
    this.sweepPitch = r.u16();
    this.wentDown = r.bool();
  }
}

/** SOUND3CNT_L: play, which of the two banks, and both one after the other.
 *  SOUND3CNT_L: 再生、2 つのバンクのどちらか、両方を続けて使うか。 */
const PLAY = 0x80;
const SECOND_BANK = 0x40;
const BOTH_BANKS = 0x20;

/** Bits 13-14 of SOUND3CNT_H: silent, full, half, a quarter. Bit 15: three
 *  quarters, whatever the others say.
 *  SOUND3CNT_H のビット 13〜14: 無音、そのまま、半分、4 分の 1。ビット 15 が 1
 *  なら、ほかのビットに関係なく 4 分の 3。 */
const WAVE_VOLUME = [0, 1, 1 / 2, 1 / 4];

/**
 * Voice 3. The program draws the wave itself: 32 samples of four bits. What is a
 * flute and what an organ is only a matter of the shape.
 *
 * On the GBA there are two such memories ("banks"). One is played, and the program
 * sees the other one at 090-09F, so it can prepare the next sound without
 * disturbing this one. Both together make one wave of 64 samples.
 *
 * (GBATEK says that the memory is a shift register, which turns as it is played, so
 * that a program could find its samples in other places afterwards. That isn't
 * imitated here.)
 *
 * チャンネル 3。波形はプログラムが自分で描く。4 ビットのサンプルが 32 個。フルート
 * になるかオルガンになるかは、形しだい。
 *
 * GBA には、このメモリが 2 つある（「バンク」）。片方が再生され、プログラムからは
 * もう片方が 090〜09F に見える。だから、鳴っている音を乱さずに次の音を用意できる。
 * 2 つを合わせて、64 サンプルの 1 つの波形にすることもできる。
 *
 * （GBATEK によると、このメモリは再生に合わせて回るシフトレジスタで、後で見ると
 * サンプルが別の場所に移っていることがあるという。ここでは再現していない）
 */
export class Wave extends Channel {
  /** Both banks, the first one at 0. / 2 つのバンク。最初のものが 0 から。 */
  private readonly memory = new Uint8Array(32);
  private mode = 0;
  private loudness = 0;
  /** Which sample, from 0 to 63. / 何番目のサンプルか。0〜63。 */
  private position = 0;

  constructor() {
    super(256);
  }

  get output(): number {
    if (!this.on) return 0;
    const byte = this.memory[this.position >>> 1];
    // The upper half of a byte comes first. / バイトの上位半分が先。
    const sample = this.position & 1 ? byte & 15 : byte >>> 4;
    const volume = this.loudness & 0x8000 ? 3 / 4 : WAVE_VOLUME[(this.loudness >>> 13) & 3];
    return (2 * sample - 15) * volume;
  }

  /** 2097152 / (2048 - n) samples a second. / 1 秒に 2097152 / (2048 - n) サンプル。 */
  private get period(): number {
    return 8 * (2048 - (this.control & PITCH));
  }

  advance(time: number): void {
    if (!this.on) return;
    const steps = this.stepsUntil(time, this.period);
    // Within a bank, or through both of them.
    // 1 つのバンクの中か、両方を通して。
    const last = this.mode & BOTH_BANKS ? 63 : 31;
    this.position = (this.position & ~last) | ((this.position + steps) & last);
  }

  readMode(): number {
    return this.mode;
  }

  writeMode(value: number, mask: number): void {
    this.mode = ((this.mode & ~mask) | (value & mask)) & (PLAY | SECOND_BANK | BOTH_BANKS);
    if (!(this.mode & PLAY)) this.on = false;
    // A single bank can be exchanged for the other one while it plays.
    // バンクが 1 つだけのときは、鳴っている間に、もう片方と入れ替えられる。
    if (!(this.mode & BOTH_BANKS)) this.position = (this.position & 31) | this.firstSample;
  }

  private get firstSample(): number {
    return this.mode & SECOND_BANK ? 32 : 0;
  }

  readShape(): number {
    return this.loudness & 0xe000;
  }

  writeShape(value: number, mask: number): void {
    if (mask & 0xff) this.setLength(value);
    this.loudness = (this.loudness & ~mask) | (value & mask);
  }

  protected start(time: number): void {
    this.on = (this.mode & PLAY) !== 0;
    this.position = this.firstSample;
    this.due = time + this.period;
  }

  /** The bank that isn't selected. / 選ばれていないほうのバンク。 */
  readMemory(offset: number): number {
    const at = (offset & 15) | (this.mode & SECOND_BANK ? 0 : 16);
    return this.memory[at] | (this.memory[at + 1] << 8);
  }

  writeMemory(offset: number, value: number, mask: number): void {
    const at = (offset & 15) | (this.mode & SECOND_BANK ? 0 : 16);
    if (mask & 0xff) this.memory[at] = value;
    if (mask & 0xff00) this.memory[at + 1] = value >>> 8;
  }

  /** The samples stay. / サンプルは残る。 */
  override reset(): void {
    super.reset();
    this.mode = this.loudness = this.position = 0;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.bytes(this.memory);
    w.u8(this.mode);
    w.u16(this.loudness);
    w.u8(this.position);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    r.bytes(this.memory);
    this.mode = r.u8();
    this.loudness = r.u16();
    this.position = r.u8();
  }
}

/**
 * Voice 4: noise, from a shift register. In every step all its bits move one place
 * to the right. The one that drops out is what we hear, and if it is a 1, two
 * places further up are flipped. Out comes a sequence that seems random, although
 * it repeats after 32,767 steps. (That is why games look the same every time, too:
 * nothing in there throws dice.)
 *
 * With only seven bits, it repeats after 127 steps, fast enough to be heard as a
 * tone: metallic, like a robot.
 *
 *   SOUND4CNT_H  bits 0-2 and 4-7  how fast; bit 3  seven bits instead of 15
 *
 * チャンネル 4: ノイズ。シフトレジスタで作る。1 ステップごとに、すべてのビットが
 * 右へ 1 つずれる。押し出されたビットが聞こえる音で、それが 1 なら、上のほうの 2 つ
 * のビットが反転する。こうして、でたらめに見える列ができる。実際には、32,767
 * ステップで元に戻る。（どこにもサイコロはないので、何度やっても同じ列になる）
 *
 * 7 ビットだけを使うと、127 ステップで元に戻る。これだけ速く繰り返すと、音の高さが
 * 感じられる。ロボットのような、金属的な音になる。
 *
 *   SOUND4CNT_H  ビット 0〜2 と 4〜7 は速さ、ビット 3 は 15 ビットの代わりに
 *                7 ビットを使う
 */
export class Noise extends EnvelopeChannel {
  private register = 0;
  private high = false;

  get output(): number {
    if (!this.on) return 0;
    return this.high ? this.volume : -this.volume;
  }

  private get period(): number {
    // 64 cycles times r times 2^s, and half of that for r = 0.
    // 64 サイクル × r × 2^s。r が 0 なら、r = 1 の半分。
    const r = this.control & 7;
    return (r === 0 ? 32 : 64 * r) * 2 ** ((this.control >>> 4) & 15);
  }

  advance(time: number): void {
    if (!this.on) return;
    const flipped = this.control & 8 ? 0x60 : 0x6000;
    for (let steps = this.stepsUntil(time, this.period); steps > 0; steps--) {
      this.high = (this.register & 1) !== 0;
      this.register >>>= 1;
      if (this.high) this.register ^= flipped;
    }
  }

  readShape(): number {
    return this.shape & 0xff00;
  }

  override readControl(): number {
    return this.control & (LENGTH_ON | 0xff);
  }

  protected override start(time: number): void {
    super.start(time);
    this.register = this.control & 8 ? 0x40 : 0x4000;
    this.high = false;
    this.due = time + this.period;
  }

  override reset(): void {
    super.reset();
    this.register = 0;
    this.high = false;
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u16(this.register);
    w.bool(this.high);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.register = r.u16();
    this.high = r.bool();
  }
}
