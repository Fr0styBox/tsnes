/**
 * What the "Zelda" program (zelda.ts) does in a frame, besides playing voices
 * (zelda-voice.ts): it has buses for them, and makes echoes, a chorus, and two
 * speakers' sound out of all that.
 *
 *   voices --+--> left, right ------------------------------------+
 *            +--> center (left and right) ------------------------+--> volume
 *            +--> chorus: the same, slightly out of tune ---------+    --> RAM
 *            +--> rear left, rear right --> hidden for receivers -+
 *            +--> 4 echoes --> RAM --> come back later -----------+
 *                                           |  and to other echoes
 *                                           +-->
 *
 * A bus is a buffer of 80 samples in the DSP's memory. All that comes out of a
 * bus with a delay of a frame or more is added at the beginning of a frame, before
 * the voices.
 *
 * Unlike AX (ax.ts), this program needs nothing from the console's ROM, so what's
 * here gives the same results as the original to the last bit.
 *
 * == The rear ==
 *
 * The console has only two outputs. But receivers with "Dolby Pro Logic II" find
 * hidden in them what belongs to the speakers behind the listener: it's in both
 * left and right, turned by a quarter of a wave, and stronger on its own side.
 * With normal speakers it simply sounds wide.
 *
 * 「Zelda」プログラム（zelda.ts）が、1 フレームの中で、ボイスを鳴らす
 * （zelda-voice.ts）以外にすること。ボイスのためのバスを持ち、エコーとコーラス
 * を作り、すべてをまとめて 2 つのスピーカーの音にする。
 *
 *   ボイス -+--> 左、右 ------------------------------------------+
 *           +--> 中央（左右） ------------------------------------+--> 音量
 *           +--> コーラス: 同じ音を、わずかにずれたピッチで ------+    --> RAM
 *           +--> 後方左、後方右 --> 対応アンプのために隠す -------+
 *           +--> エコー 4 つ --> RAM --> 後で戻ってくる ----------+
 *                                          |  別のエコーにも送る
 *                                          +-->
 *
 * バスは、DSP のメモリにある 80 サンプルのバッファ。1 フレーム以上遅れてバスか
 * ら出てくるものは、すべてフレームの初めに、ボイスより先に足す。
 *
 * AX（ax.ts）と違って、このプログラムは本体の ROM を必要としない。そのため、
 * 結果は元のプログラムと最後の 1 ビットまで一致する。
 *
 * == 後方の音 ==
 *
 * 本体の出力は 2 つしかない。しかし「ドルビープロロジック II」対応のアンプは、
 * 聴く人の後ろにあるスピーカーの音を、その中から取り出せる。後方の音は左右の
 * 両方に、波の 4 分の 1 だけずらして入れてあり、自分の側のほうが大きい。普通の
 * スピーカーでは、音が広がって聞こえるだけになる。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { GameCubeMemory } from "../memory";
import {
  CENTER, CHORUS, clamp16, ECHOES, FRAME, LEFT, NOISE, OPPOSITE, PAN, PREDICT, REAR_2, REAR_3, REAR_LEFT, REAR_RIGHT, RIGHT,
  round, roundSum, SCRATCH, ZeldaMemory,
} from "./zelda-memory";
import { ZeldaVoice } from "./zelda-voice";

/** Bytes from one voice's block to the next, in RAM.
 *  RAM でのボイスのブロックの間隔（バイト単位）。 */
const VOICE_BYTES = 0x180;
/** Bytes at the start of ARAM that this program clears.
 *  このプログラムが消去する、ARAM の先頭のバイト数。 */
const SILENCE = 512;
/** Words that the game's tables have (zelda-memory.ts).
 *  ゲームが用意する表のワード数（zelda-memory.ts）。 */
const TABLES = PAN + 0x80;

/** What an echo's description has. / エコーの設定の内容。 */
const enum E {
  Flags = 0, //     1: filter what comes back, 2: and again / 1: 戻ってきた音をフィルターに通す、2: もう一度通す
  Length = 1, //    of its ring buffer in RAM, in frames / RAM にあるリングバッファの長さ。フレーム単位
  Address = 2,
  To = 4, //        two buses, and how loud on them / 2 つのバスと、それぞれでの音量
  Volume = 5,
  To2 = 6,
  Volume2 = 7,
  Weights = 8, //   8, for the filter / フィルター用に 8 個
  Size = 16,
}
const ECHO_COUNT = 4;
/** Words from one echo's bus to the next. The first 8 are the end of the last
 *  frame. The filter needs them.
 *  エコーのバスの間隔（ワード単位）。最初の 8 個は前のフレームの末尾で、
 *  フィルターが必要とする。 */
const ECHO_WORDS = 0x60;
const TAIL = 8;
/** The descriptions, and where each echo is in its ring buffer.
 *  エコーの設定と、それぞれがリングバッファのどこにいるか。 */
const DESCRIPTIONS = 0x3a8;
const POSITIONS = 0x3a4;

/** Coefficients of the filter that turns waves by a quarter: see turn().
 *  波を 4 分の 1 ずらすフィルターの係数。turn()を参照。 */
const TURN_LEFT = [-0x7dc0, 0x7fff, 0x7dbf, -0x7bc1];
/** How much of the rear goes to its own side and to the other one: 0.87, 0.5.
 *  後方の音を、自分の側と反対側に送る割合。0.87 と 0.5。 */
const REAR_VOLUME = 0x6784; // of all, before that / その前に掛ける、全体の割合
const OWN = 0x7fff;
const OTHER = 0x47e0;

/** The chorus: a ring buffer of two frames, and how far it's read behind where it
 *  is written.
 *  コーラス。2 フレーム分のリングバッファと、書き込む位置からどれだけ遅れて読む
 *  か。 */
const CHORUS_RING = 0xa60;
const RING = 2 * FRAME;
const NEAREST = 16;
const FARTHEST = 48;
/** It is read this much faster or slower than normal: 256 of 32768.
 *  普通よりこれだけ速く、または遅く読む。32768 分の 256。 */
const DETUNE = 0x100;

export class ZeldaMixer implements Serializable {
  voiceCount = 0;
  private readonly memory: ZeldaMemory;
  private readonly voice: ZeldaVoice;

  // From the commands (zelda.ts): / コマンドで受け取ったもの（zelda.ts）:
  private blocks = 0;
  private descriptions = 0;
  private volume = 0;
  private left = 0;
  private right = 0;

  /** What the filter remembers for each of the two rear buses: the last two
   *  samples that went in, and the last two that came out.
   *  後方の 2 つのバスごとに、フィルターが覚えておくもの。最後の 2 つの入力と、
   *  最後の 2 つの出力。 */
  private readonly turned = [new Int16Array(4), new Int16Array(4)];

  // The chorus: / コーラス:
  private written = 0; // the half of the ring that is written next / リングのうち、次に書き込む半分
  private readAt = 0;
  private readBetween = 0; // in 65536ths of a sample / 65536 分の 1 サンプル単位
  private speed = 0;
  private falling = true; // it's read faster, and comes closer to the writing / 速く読んでいて、書き込む位置に近づいている

  constructor(mem: GameCubeMemory, private readonly aram: Uint8Array) {
    this.memory = new ZeldaMemory(mem);
    this.voice = new ZeldaVoice(this.memory, aram);
  }

  /** The program begins. It clears the first bytes of ARAM, so that there is a
   *  place that is always silent.
   *  プログラムが始まる。ARAM の先頭を消去して、いつでも無音の場所を用意する。 */
  start(): void {
    this.aram.fill(0, 0, SILENCE);
  }

  /** Command 1. All are addresses: of the voices' blocks, of the tables, of the
   *  coefficients for unpacking, and of the echoes' descriptions.
   *  コマンド 1。どれもアドレスで、ボイスのブロック、表、展開用の係数、エコーの
   *  設定の場所を示す。 */
  setUp(voices: number, blocks: number, tables: number, coefficients: number, descriptions: number): void {
    const { memory } = this;
    this.voiceCount = voices;
    this.blocks = blocks;
    memory.load(tables, 0, TABLES);
    memory.load(coefficients, PREDICT, 32);
    this.descriptions = descriptions;
    this.falling = true;
    this.written = 0;
    this.readBetween = 0;
    this.readAt = 150;
    this.speed = 2 * (0x8000 - DETUNE);
  }

  /** Command 2 begins. Where the sound goes, and how loud it is: 4096 is as it
   *  is.
   *  コマンド 2 の始まり。音の送り先と音量を受け取る。4096 がそのままの大きさ。 */
  begin(volume: number, left: number, right: number): void {
    this.volume = volume;
    this.left = left;
    this.right = right;
    this.memory.load(this.descriptions, DESCRIPTIONS, ECHO_COUNT * E.Size);
  }

  /** Before the voices of each frame. / 各フレームで、ボイスの前にすること。 */
  beginFrame(): void {
    const { memory } = this;
    const { d } = memory;
    d.fill(0, LEFT, LEFT + FRAME);
    d.fill(0, RIGHT, RIGHT + FRAME);
    this.hideRear();
    for (const bus of [REAR_RIGHT, REAR_LEFT, OPPOSITE, CHORUS, CENTER]) d.fill(0, bus, bus + FRAME);
    this.echoesBack();
    this.makeNoise();
  }

  /** Play a voice. False: it's silent. / ボイスを鳴らす。無音なら false。 */
  play(voice: number): boolean {
    return this.voice.play(this.blocks + VOICE_BYTES * voice);
  }

  /** After the voices: write the sound to RAM.
   *  ボイスの後にすること。音を RAM に書き込む。 */
  endFrame(): void {
    const { memory } = this;
    this.chorus();
    for (const side of [RIGHT, LEFT]) memory.add(side, CHORUS, FRAME, 0x3fff);
    // Center: both sides get 0.7 of it. Two speakers with half the power each are
    // as loud as one.
    // 中央の音は、左右にそれぞれ 0.7 倍で入れる。半分のパワーのスピーカー 2 つ
    // で、1 つ分と同じ大きさに聞こえる。
    for (const side of [LEFT, RIGHT]) memory.add(side, CENTER, FRAME, 0x5a82);
    memory.add(RIGHT, OPPOSITE, FRAME, -0x8000);
    for (const side of [LEFT, RIGHT]) this.setVolume(side);
    memory.save(this.left, LEFT, FRAME);
    memory.save(this.right, RIGHT, FRAME);
    this.left += 2 * FRAME;
    this.right += 2 * FRAME;
    this.echoesOut();
  }

  private setVolume(bus: number): void {
    const { volume } = this;
    const { d } = this.memory;
    for (let i = bus; i < bus + FRAME; i++) d[i] = clamp16((d[i] * volume) >> 12);
  }

  // ---- echoes ------------------------------------------------------------------------

  /**
   * An echo is a ring buffer in RAM. What voices send to its bus is written there
   * at the end of a frame, over what was read at the beginning of the frame. That
   * was written one time around earlier: a tenth of a second, for example.
   *
   * What was read isn't removed from the bus. So it's written again, together with
   * the voices, and comes back again and again. The filter makes it softer each
   * time, or it would never end.
   *
   * エコーは RAM のリングバッファ。ボイスがエコーのバスに送った音は、フレームの
   * 終わりに、そのフレームの初めに読んだ場所へ書き込む。読んだ音は 1 周前に書い
   * たもので、たとえば 0.1 秒前になる。
   *
   * 読んだ音はバスに残しておく。そのため、ボイスの音と一緒にまた書き込まれ、
   * 何度も戻ってくる。戻るたびにフィルターで弱くなる。そうでなければ、いつまで
   * も終わらない。
   */
  private echoesBack(): void {
    const { memory } = this;
    const { d } = memory;
    for (let k = 0; k < ECHO_COUNT; k++) {
      const echo = DESCRIPTIONS + E.Size * k;
      const bus = ECHOES + ECHO_WORDS * k;
      const flags = d[echo + E.Flags];
      if (!flags) continue;
      d.copyWithin(bus, bus + FRAME, bus + FRAME + TAIL);
      memory.load(this.echoAt(k), bus + TAIL, FRAME);
      if (flags & 1) memory.filter(bus, echo + E.Weights, 8);
      for (const at of [E.To, E.To2]) {
        const to = d[echo + at];
        if (to) memory.add(to, bus, FRAME, d[echo + at + 1]);
      }
      if (flags & 2) memory.filter(bus, echo + E.Weights, 8);
    }
    // Two more rear buses, for what is farther away. They have no speakers of their
    // own, and are hidden in the third and fourth echo's buses like the rear is in
    // left and right, but without the filter. The first half of a frame goes
    // together with the second half of the other bus.
    // 遠くの音のための、もう 1 組の後方用バス。専用のスピーカーはないので、後方
    // の音を左右に隠すのと同じように、3 番目と 4 番目のエコーのバスに隠す。ただ
    // しフィルターは通さない。一方のバスのフレーム前半と、もう一方の後半を組み
    // 合わせる。
    const [third, fourth] = [ECHOES + 2 * ECHO_WORDS, ECHOES + 3 * ECHO_WORDS];
    memory.add(third, REAR_2, FRAME, OWN);
    memory.add(fourth, REAR_2, FRAME, -OTHER);
    memory.add(third, REAR_3 + FRAME / 2, FRAME / 2, -OTHER);
    memory.add(fourth, REAR_3 + FRAME / 2, FRAME / 2, OWN);
    d.fill(0, REAR_2, REAR_2 + FRAME);
    d.fill(0, REAR_3, REAR_3 + FRAME);
  }

  private echoesOut(): void {
    const { memory } = this;
    const { d } = memory;
    const [third, fourth] = [ECHOES + 2 * ECHO_WORDS, ECHOES + 3 * ECHO_WORDS];
    memory.add(third + FRAME / 2, REAR_3, FRAME / 2, -OTHER);
    memory.add(fourth + FRAME / 2, REAR_3, FRAME / 2, OWN);
    for (let k = 0; k < ECHO_COUNT; k++) {
      const echo = DESCRIPTIONS + E.Size * k;
      if (!d[echo + E.Flags]) continue;
      memory.save(this.echoAt(k), ECHOES + ECHO_WORDS * k, FRAME);
      const next = d[POSITIONS + k] + 1;
      d[POSITIONS + k] = next >= d[echo + E.Length] ? 0 : next;
    }
  }

  /** Where an echo is in RAM now. / エコーが今、RAM のどこにいるか。 */
  private echoAt(k: number): number {
    const { memory } = this;
    return memory.wide(DESCRIPTIONS + E.Size * k + E.Address) + memory.d[POSITIONS + k] * 2 * FRAME;
  }

  // ---- the rear ----------------------------------------------------------------------
  // 後方の音

  /** Hide the rear buses of the last frame in left and right.
   *  前のフレームの後方用バスを、左右の音に隠す。 */
  private hideRear(): void {
    const { memory } = this;
    memory.scale(SCRATCH, REAR_LEFT, FRAME, REAR_VOLUME);
    this.turn(SCRATCH, this.turned[0]);
    memory.add(LEFT, SCRATCH, FRAME, OWN);
    memory.add(RIGHT, SCRATCH, FRAME, -OTHER);
    memory.scale(SCRATCH, REAR_RIGHT, FRAME, REAR_VOLUME);
    this.turn(SCRATCH, this.turned[1]);
    memory.add(LEFT, SCRATCH, FRAME, OTHER);
    memory.add(RIGHT, SCRATCH, FRAME, -OWN);
  }

  /** A filter that lets all tones through equally loud, but shifts them in time, by
   *  a part of their wave that depends on how high they are (an "all-pass").
   *  どの高さの音も同じ大きさで通すが、時間をずらすフィルター。ずれる量は波の
   *  何分の 1 かで決まり、音の高さによって変わる（オールパスフィルター）。 */
  private turn(buffer: number, history: Int16Array): void {
    const { d } = this.memory;
    const [c0, c1, c2, c3] = TURN_LEFT;
    let [in1, in2, out1, out2] = history;
    for (let i = buffer; i < buffer + FRAME; i++) {
      const sum = 2 * (2 * c0 * in1 + c1 * in2 + 2 * c2 * out1 + c3 * out2 - c3 * d[i]);
      in2 = in1;
      in1 = d[i];
      out2 = out1;
      d[i] = out1 = roundSum(sum);
    }
    history.set([in1, in2, out1, out2]);
  }

  // ---- chorus ------------------------------------------------------------------------

  /**
   * The bus is written to a ring buffer, and read from there a little faster than it
   * was written, so its pitch is higher. When reading has nearly caught up, it's
   * read slower instead, until it's far enough behind again. Together with other
   * sounds that aren't changed, that is like many players who are never quite in
   * tune.
   *
   * バスの音をリングバッファに書き込み、書くより少し速く読む。するとピッチが上
   * がる。読む位置が書く位置に追いつきそうになると、今度は遅く読み、十分に離れ
   * るまで続ける。変化していない音と重ねると、わずかに音程のずれた大勢の奏者の
   * ように聞こえる。
   */
  private chorus(): void {
    const { d } = this.memory;
    d.copyWithin(CHORUS_RING + this.written, CHORUS, CHORUS + FRAME);
    this.written = this.written ? 0 : FRAME;

    let behind = RING - this.readAt;
    if (behind >= FRAME) behind -= FRAME;
    if (this.falling ? behind >= FARTHEST : behind <= NEAREST) {
      this.speed = 2 * (0x8000 + (this.falling ? DETUNE : -DETUNE));
      this.falling = !this.falling;
    }
    let at = this.readAt;
    let between = this.readBetween;
    for (let i = 0; i < FRAME; i++) {
      d[CHORUS + i] = d[CHORUS_RING + at];
      between += this.speed;
      at += between >> 16;
      if (at >= RING) at -= RING;
      between &= 0xffff;
    }
    // Reading starts almost a sample earlier in the next frame, if it's slower. The
    // original means to subtract only the ring's address, but in the lower half of
    // that register, the speed is still there. It makes the pitch lower than it
    // should be, and has to be the same here.
    // 遅く読んでいるときは、次のフレームの読み始めが 1 サンプル近く早くなる。元
    // のプログラムは、リングのアドレスだけを引くつもりでいるが、そのレジスタの
    // 下位半分に速さが残っている。このためピッチは本来より低くなる。ここでも同
    // じにする必要がある。
    const next = at * 65536 + between - (this.speed & 0xffff);
    this.readAt = next >> 16;
    this.readBetween = next & 0xffff;
  }

  // ---- noise -------------------------------------------------------------------------

  /**
   * Two waves of the table are different in each frame, made from what they were in
   * the last one. In the first, all samples are multiplied with their neighbors
   * and added to them, and what doesn't fit is cut off. What remains is as good as
   * random: noise. The second goes up or down in steps whose size changes in the
   * same way, and so is a tone that never stays the same.
   *
   * 表の波形のうち 2 つは、前のフレームの内容から計算されて、毎フレーム変わる。
   * 1 つ目は、隣り合うサンプルを掛けて足し、収まらない分を切り捨てる。残るのは
   * 乱数と変わらないもので、ノイズになる。2 つ目は一定の幅で上がり下がりし、そ
   * の幅が同じ方法で変わっていく。いつまでも同じにならない音になる。
   */
  private makeNoise(): void {
    const { d } = this.memory;
    let from = NOISE;
    let factor = d[NOISE + 63];
    let product = d[NOISE + 62] * factor;
    let even = d[from++];
    let odd = even;
    /** What the last sample was before it was cut.
     *  切り捨てる前の、最後のサンプルの値。 */
    let uncut = 0;
    for (let to = NOISE; to < NOISE + 64; ) {
      const a = (product - even * 0x10000) >> 16;
      product = odd * factor;
      factor = d[from++];
      d[to++] = a;
      uncut = 2 * (factor * 0x10000 + product);
      product = d[to - 1] * factor;
      factor = d[from++];
      d[to++] = odd = ((uncut | 0) >> 16);
      even = factor;
    }
    const steps = NOISE + 64;
    const last = d[steps + 63];
    let step = ((round(last * d[steps + 62]) + d[steps + 62]) & 0x1ff) | 0x2000;
    if (uncut >= 0) step = -step;
    let v = last + step;
    for (let i = 0; i < 64; i++, v += step) d[steps + i] = v;
  }

  saveState(w: StateWriter): void {
    w.array(this.memory.d);
    for (const history of this.turned) w.array(history);
    for (const v of [this.voiceCount, this.blocks, this.descriptions, this.volume, this.left, this.right]) w.f64(v);
    for (const v of [this.written, this.readAt, this.readBetween, this.speed]) w.f64(v);
    w.bool(this.falling);
  }
  loadState(r: StateReader): void {
    r.array(this.memory.d);
    for (const history of this.turned) r.array(history);
    this.voiceCount = r.f64();
    this.blocks = r.f64();
    this.descriptions = r.f64();
    this.volume = r.f64();
    this.left = r.f64();
    this.right = r.f64();
    this.written = r.f64();
    this.readAt = r.f64();
    this.readBetween = r.f64();
    this.speed = r.f64();
    this.falling = r.bool();
  }
}
