/**
 * AX: how most GameCube games make their sound.
 *
 * == Who does what ==
 *
 * The console has a second processor for sound, the DSP. Games send it a
 * program first, and that is nearly always the same one, which came with
 * Nintendo's development kit under the name AX. The game's own code decides
 * which sounds play, and how loud and high; every 5 ms it sends AX a list of
 * things to do, and AX does the arithmetic: 160 samples for each speaker, in
 * which up to 64 sounds are mixed.
 *
 * The DSP isn't emulated. What is here is AX itself, written anew: it reads the
 * same lists and leaves the same numbers in RAM, to the last bit. That's many
 * times faster than following the DSP instruction by instruction, but only
 * works for programs that are known (KNOWN_AX in ../hw/dsp.ts, which is also
 * what receives the lists and calls run() here). How AX works can be read from
 * the program itself, with scripts/disassemble-dsp.ts. The names are mine, in
 * places after the ones that developers used.
 *
 * == Buses ==
 *
 * Voices aren't mixed right into the speakers' samples, but on nine "buses":
 *
 *   main    left  right  surround      what is heard
 *   aux A   left  right  surround      goes to the game's effects, like echo,
 *   aux B   left  right  surround      and comes back to be added to main
 *
 * Each voice has a volume for each bus. The effects aren't AX's business: the
 * game's code calculates them on the main processor, with what AX put in RAM
 * for it, and the result is added 5 ms later.
 *
 * == Voices ==
 *
 * A voice is described by a block of 96 numbers of 16 bits in RAM (V, below),
 * which has the address of the next one. AX reads it, plays the voice for 5 ms,
 * and writes it back with everything that has changed: where in the sound it
 * is, for example, or that it has ended.
 *
 * Within the 5 ms, everything happens in steps of 1 ms: 32 samples. Between
 * them, the game can change any number in the block; it says beforehand which
 * ones, and when. So a sound can start at the right millisecond.
 *
 * A step of a voice, in this order:
 *
 *   ARAM -> unpack (samples.ts) -> change the pitch (filters.ts)
 *        -> envelope -> for each bus: volume, and add
 *
 * == Numbers ==
 *
 * The DSP calculates with whole numbers of 16 bits. A volume is a fraction:
 * 32768 means 1. So a product has to be divided by 32768 afterwards, which is
 * the ">> 15" that is everywhere here. Buses have 32 bits, as the sum of many
 * loud voices doesn't fit into 16. Only the end result is cut down to those.
 *
 * AX: ほとんどのゲームキューブ用ゲームが、音を鳴らすのに使っているプログラム。
 *
 * == 役割分担 ==
 *
 * 本体には、音のための 2 つ目のプロセッサ、DSP がある。ゲームは最初に DSP へ
 * プログラムを送る。それはほとんどの場合同じもので、任天堂の開発キットに AX
 * という名前で入っていた。どの音を、どんな大きさと高さで鳴らすかは、ゲーム自身
 * のコードが決める。ゲームは 5 ms ごとに処理のリストを AX に送り、計算は AX が
 * 担当する。1 回の計算で、最大 64 個の音を混ぜて、スピーカーごとに 160 サンプル
 * を作る。
 *
 * DSP はエミュレートしていない。ここにあるのは、AX そのものを新しく書き直した
 * もの。同じリストを読み、最後の 1 ビットまで同じ数値を RAM に残す。DSP の命令
 * を 1 つずつ追うより何倍も速いが、中身のわかっているプログラムでしか使えない
 * （../hw/dsp.ts の KNOWN_AX。リストを受け取り、ここの run()を呼ぶのも
 * dsp.ts）。AX の仕組みは、scripts/disassemble-dsp.ts を使ってプログラム
 * そのものから読み取れる。名前は筆者が付けたもので、一部は開発者が使っていた
 * 名前にならっている。
 *
 * == バス ==
 *
 * ボイスは、スピーカーのサンプルへ直接混ぜるのではなく、9 本の「バス」の上で
 * 混ぜる。
 *
 *   main    左  右  サラウンド    実際に聞こえる音
 *   aux A   左  右  サラウンド    エコーなど、ゲームのエフェクトに送られ、
 *   aux B   左  右  サラウンド    戻ってきた音が main に足される
 *
 * ボイスはバスごとに音量を持つ。エフェクトは AX の仕事ではない。AX が RAM に置
 * いた音を使って、ゲームのコードがメインプロセッサで計算する。その結果は 5 ms
 * 後に足される。
 *
 * == ボイス ==
 *
 * 1 つのボイスは、RAM にある 16 ビットの数 96 個のブロックで表される（下の V を
 * 参照）。ブロックには、次のボイスのブロックのアドレスも入っている。AX はこれを
 * 読み、ボイスを 5 ms 分再生してから、変わったところをすべて反映して書き戻す。
 * たとえば、音のどこまで進んだかや、再生が終わったことなど。
 *
 * 5 ms の処理は、1 ms（32 サンプル）ずつのステップで進む。ステップとステップの
 * 間に、ゲームはブロックのどの数でも変更できる。どれをいつ変えるかは、前もって
 * 伝えておく。そのため、1 ミリ秒単位の正しいタイミングで音を鳴らし始められる。
 *
 * ボイスの 1 ステップは、次の順に処理する。
 *
 *   ARAM -> 展開（samples.ts） -> ピッチの変更（filters.ts）
 *        -> エンベロープ -> バスごとに、音量を掛けて足す
 *
 * == 数値 ==
 *
 * DSP は 16 ビットの整数で計算する。音量は 1 に対する比で、32768 が 1 を表す。
 * そのため、掛け算の後で 32768 で割る必要がある。「>> 15」があちこちに出てくる
 * のはこのため。大きな音のボイスをたくさん足すと 16 ビットには収まらないので、
 * バスは 32 ビットある。16 ビットに収めるのは最後の結果だけ。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";
import { makeFilters, TAPS } from "./filters";
import { MIXES } from "./mixes";
import { SampleReader } from "./samples";

/** Samples per bus in a list, and in a step.
 *  1 つのリストと 1 つのステップで処理する、バスあたりのサンプル数。 */
const LENGTH = 160;
const STEP = 32;
const STEPS = LENGTH / STEP;

/** Buses, in the order of the samples in `buses`.
 *  バス。`buses` の中でサンプルが並ぶ順。 */
const MAIN = 0;
const AUX_A = 3;
const AUX_B = 6;

/** The commands in a list. Each is followed by addresses, in two halves.
 *  リストのコマンド。それぞれの後ろに、2 つに分けたアドレスが続く。 */
const enum Do {
  Start = 0, //        [levels] each bus begins with a level that fades away
             //        [レベル] 各バスを、次第に消えるレベルで始める
  AddScaled = 1, //    [sound, 3 volumes] add something to all buses / [音、音量 3 つ] すべてのバスに音を足す
  Voices = 2, //       [first voice] / [最初のボイス]
  Play = 3, //         play them / ボイスを再生する
  EffectA = 4, //      [to, from] aux A to the game's effects, their result to main
               //      [書き込み先、読み込み元] aux A をエフェクトに送り、結果を main に足す
  EffectB = 5, //      [to, from] / [書き込み先、読み込み元]
  Save = 6, //         [to] the main buses / [書き込み先] main のバス
  Set = 7, //          [from] left and right are both this / [読み込み元] 左も右もこの音にする
  Surround = 8, //     [state, from] left and right from a surround channel
                //     [状態、読み込み元] サラウンドチャンネルから左右を作る
  AddB = 9, //         [from] effects without sending anything
            //         [読み込み元] 何も送らず、エフェクトの結果だけ足す
  More = 13, //        [list, length] go on with another list / [リスト、長さ] 別のリストへ進む
  Output = 14, //      [surround, left and right] to where they are played from
               //      [サラウンド、左右] 再生される場所へ
  End = 15,
  EffectB2 = 16, //    [to, from] effects, with only two buses of aux B
                 //    [書き込み先、読み込み元] aux B のバスを 2 本だけ使うエフェクト
  SetOpposite = 17, // [from] right is this, and left its negative
                    // [読み込み元] 右はこの音、左は符号を反転したもの
}

/** Where things are in a voice's block. / ボイスのブロックの中で、何がどこにあるか。 */
const enum V {
  Next = 0, //          address of the next voice's block / 次のボイスのブロックのアドレス
  This = 2, //          and of this one / このブロックのアドレス
  Converter = 4, //     how to change the pitch: 0 filter, 1 straight lines, 2 not
                 //     ピッチの変え方: 0 フィルタ、1 直線、2 変えない
  Filter = 5, //        which of the three (filters.ts) / 3 つのうちどのフィルタか（filters.ts）
  Mix = 6, //           which buses it goes to (mixes.ts) / どのバスに送るか（mixes.ts）
  Running = 7,
  Stream = 8, //        the sound is delivered while it plays, as music from the disc is
              //        ディスクの音楽のように、再生しながらデータが届く音
  Volumes = 9, //       for the buses: pairs of volume and change per sample
               //       バスごとに、音量と 1 サンプルあたりの変化量の組
  Delay = 27, //        left and right at different times? (see `delay`)
              //        左右で時間をずらすか（`delay` を参照）
  DelayAt = 28, //      address of the last samples / 最後のサンプルを置くアドレス
  DelayLeft = 30, //    32 is no delay, 0 the longest, of 32 samples
                  //    32 なら遅延なし、0 なら最長の 32 サンプル
  DelayRight = 31,
  DelayLeftGoal = 32,
  DelayRightGoal = 33,
  Changes = 34, //      how many numbers to change before each of the 5 steps
                //      5 つのステップそれぞれの前に変更する数の個数
  ChangesAt = 39, //    address of the list: pairs of place and new value
                  //    そのリストのアドレス。位置と新しい値の組が並ぶ
  Lasts = 41, //        for each bus, the last value that was added / バスごとに、最後に足した値
  Envelope = 50, //     volume of the voice itself / ボイス自体の音量
  EnvelopeChange = 51, // ... and what is added to it with each sample / 1 サンプルごとに、それに足す値
  Loop = 55, //         1: at the end, go on at LoopStart; else the voice ends
             //         1: 末尾まで来たら LoopStart から続ける。それ以外は終わる
  Format = 56, //       what a sample is; all until LoopBefore is for samples.ts
               //       サンプルの形式。ここから LoopBefore までは samples.ts 用
  LoopStart = 57, //    addresses in ARAM / ARAM のアドレス
  End = 59,
  At = 61, //           where it is now / 現在の位置
  Coefficients = 63,
  Gain = 79,
  Header = 80, //       the decoder's state (samples.ts) / デコーダの状態（samples.ts）
  Last = 81,
  Before = 82,
  Speed = 83, //        old samples per new one, in 65536ths
              //        新しい 1 サンプルで進む元のサンプル数（65536 分の 1 単位）
  Between = 85, //      how far it has come between two old ones, as well
                //      元の 2 サンプルの間をどこまで進んだか。単位は同じ
  History = 86, //      the last four old samples / 元のサンプルの最後の 4 つ
  LoopHeader = 90, //   the decoder's state at the start of the loop / ループの先頭でのデコーダの状態
  LoopLast = 91,
  LoopBefore = 92,
  Loops = 93, //        how often a stream has started over / ストリームが先頭に戻った回数
  Size = 96,
}

/**
 * The same sound reaches one ear a bit earlier than the other, and that's
 * how we hear where it comes from. AX can do that, too: with a delay of up
 * to 32 samples, a millisecond, for each side. So a voice's samples are kept
 * behind each other here, after the last 32 from the list before:
 *
 *   |  32 old ones  |  step 0  |  step 1  |  ...  |  step 4  |
 *
 * 同じ音でも、片方の耳にはもう片方よりわずかに早く届く。人はこの差で、音がどこ
 * から来るかを聞き分ける。AX にも同じことができ、左右それぞれに最大 32 サンプル
 * （1 ミリ秒）の遅延をかけられる。そのため、ここではボイスのサンプルをつなげて
 * 並べ、その前に、前回のリストの最後の 32 個を置いている。
 *
 *   |  前回の 32 個  |  ステップ 0  |  ステップ 1  |  ...  |  ステップ 4  |
 */
const HISTORY = STEP;

/** Cycles of the main processor that AX needs for a list, and for a voice in
 *  it. Counted roughly, from the length of its loops.
 *  AX がリスト 1 つにかける時間と、その中のボイス 1 つにかける時間。
 *  メインプロセッサのサイクル数で表す。ループの長さからおおまかに見積もった
 *  もの。 */
const TIME = 50_000;
const TIME_PER_VOICE = 40_000;

const clamp16 = (v: number): number => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);

export class Ax implements Serializable {
  /** What is on the buses, one after the other.
   *  各バスの内容。1 本ずつ順に並んでいる。 */
  private readonly buses = new Int32Array(9 * LENGTH);
  private readonly voice = new Uint16Array(V.Size);
  /** The same numbers with a sign. (Both arrays are the same memory. Writing to
   *  either cuts off what doesn't fit in 16 bits, as storing does on the DSP.)
   *  同じ数を符号付きで見たもの。（2 つの配列は同じメモリを使う。どちらに書き込
   *  んでも、16 ビットに収まらない部分は切り捨てられる。DSP のストアと同じ
   *  動作。） */
  private readonly signed = new Int16Array(this.voice.buffer);
  /** The voice's samples at the new pitch: see HISTORY.
   *  新しいピッチにしたボイスのサンプル。HISTORY を参照。 */
  private readonly samples = new Int16Array(HISTORY + LENGTH);
  /** Old samples for a step: the last four, and at most 4 per new one.
   *  1 ステップに使う元のサンプル。前回の最後の 4 つと、新しい 1 サンプルにつき
   *  最大 4 つ。 */
  private readonly old = new Int16Array(4 + 4 * STEP);
  private readonly reader: SampleReader;
  /** Where in `samples` the last step was that a voice played. AX doesn't set
   *  this back for the next voice. So one with a delay that is silent for the
   *  whole list saves what is where the voice before it ended.
   *  ボイスが最後に再生したステップの、`samples` の中での位置。AX は次のボイス
   *  に移っても、これを元に戻さない。そのため、遅延のあるボイスがリストの間
   *  ずっと鳴らなければ、前のボイスが終わった位置にあるものが保存される。 */
  private lastStep = HISTORY;
  private firstVoice = 0;

  /** Voices that played in the last list. / 直前のリストで再生したボイスの数。 */
  playing = 0;
  /** Told once about each thing in a list that isn't built.
   *  リストに未実装のものがあれば、それぞれ 1 回だけ知らせる。 */
  onUnknown: (what: string) => void = () => {};
  private readonly told = new Set<number>();

  constructor(
    private readonly mem: GameCubeMemory,
    aram: Uint8Array,
    private readonly filters = makeFilters(),
  ) {
    this.reader = new SampleReader(aram);
    this.reader.onEnd = () => this.ended();
  }

  // ---- RAM -----------------------------------------------------------------------
  // It has its words in our order, so halves of a word are swapped (memory.ts).
  // RAM のワードは、このコンピュータのバイト順で入っている。そのため、ワードの
  // 前半と後半が入れ替わっている（memory.ts）。

  private half(at: number): number {
    return this.mem.u16[((RAM + (at & RAM_MASK)) >> 1) ^ 1];
  }
  private setHalf(at: number, v: number): void {
    this.mem.u16[((RAM + (at & RAM_MASK)) >> 1) ^ 1] = v;
  }
  /** An address, or any number of 32 bits. It may begin in the middle of a
   *  word, so it's read in halves.
   *  アドレスなどの 32 ビットの数。ワードの途中から始まることもあるので、半分
   *  ずつ読む。 */
  private address(at: number): number {
    return ((this.half(at) << 16) | this.half(at + 2)) >>> 0;
  }
  /** Where a list of 32-bit numbers starts in `mem.i32`.
   *  32 ビットの数の並びが、`mem.i32` のどこから始まるか。 */
  private words(at: number): number {
    return (RAM + (at & RAM_MASK)) >> 2;
  }

  // ---- lists / リスト ------------------------------------------------------------

  /** Do what a list says. Returns how long that takes the DSP, in cycles of
   *  the main processor.
   *  リストの内容を実行する。DSP がそれにかける時間を、メインプロセッサの
   *  サイクル数で返す。 */
  run(list: number): number {
    const { buses, mem } = this;
    let at = list;
    /** The next address in the list. / リストにある次のアドレス。 */
    const next = (): number => {
      at += 4;
      return this.address(at - 4);
    };
    this.playing = 0;
    // (A broken list must not keep us here for ever.)
    // （壊れたリストのせいで、ここから永久に抜けられなくなるのを防ぐ。）
    for (let commands = 0; commands < 256; commands++) {
      const command = this.half(at);
      at += 2;
      switch (command) {
        case Do.Start: this.start(next()); break;
        case Do.AddScaled: {
          const from = next();
          for (const group of [MAIN, AUX_A, AUX_B]) {
            this.addScaled(group, from, this.half(at));
            at += 2;
          }
          break;
        }
        case Do.Voices: this.firstVoice = next(); break;
        case Do.Play: this.play(); break;
        case Do.EffectA: this.save(AUX_A, 3, next()); this.effect(AUX_A, next()); break;
        case Do.EffectB: this.save(AUX_B, 3, next()); this.effect(AUX_B, next()); break;
        case Do.AddB: this.effect(AUX_B, next()); break;
        case Do.Save: this.save(MAIN, 3, next()); break;
        case Do.Set:
        case Do.SetOpposite: {
          const from = this.words(next());
          const sign = command === Do.Set ? 1 : -1;
          for (let i = 0; i < LENGTH; i++) {
            const v = mem.i32[from + i];
            buses[i] = sign * v;
            buses[LENGTH + i] = v;
          }
          buses.fill(0, 2 * LENGTH, 3 * LENGTH);
          break;
        }
        case Do.Surround: {
          // The surround speakers' sound, hidden in left and right for old
          // "Dolby Surround" receivers: added to one, subtracted from the
          // other. First, AX sends it through a filter that turns all waves
          // by a quarter. That isn't built: it only matters for such a
          // receiver, which there is none of.
          // サラウンドスピーカーの音を、昔の「ドルビーサラウンド」対応アンプの
          // ために、左右の音の中に隠す方法。片方には足し、もう片方からは引く。
          // AX はその前に、すべての波を 4 分の 1 周期ずらすフィルタに通す。この
          // フィルタは実装していない。意味があるのはそうしたアンプを使う場合
          // だけで、ここにはつながっていない。
          next();
          const from = this.words(next());
          for (let i = 0; i < LENGTH; i++) {
            const v = (mem.i32[from + i] << 16) >> 16;
            buses[i] = v;
            buses[LENGTH + i] = -v;
          }
          buses.fill(0, 2 * LENGTH, 3 * LENGTH);
          break;
        }
        // Here the third bus of aux B isn't used. Of what comes back, the
        // first is added to the left, the second subtracted from the right.
        // ここでは aux B の 3 本目のバスを使わない。戻ってきた音のうち、1 本目
        // は左に足し、2 本目は右から引く。
        case Do.EffectB2: {
          this.save(AUX_B, 2, next());
          const from = this.words(next());
          for (let i = 0; i < 2 * LENGTH; i++) buses[AUX_B * LENGTH + i] = mem.i32[from + i];
          for (let i = 0; i < LENGTH; i++) {
            buses[i] += buses[AUX_B * LENGTH + i];
            buses[LENGTH + i] -= buses[(AUX_B + 1) * LENGTH + i];
          }
          break;
        }
        case Do.More: at = next(); break;
        case Do.Output: this.save(2, 1, next()); this.output(next()); break;
        case 10: case 11: case 12: break; // nothing, in this version / このバージョンでは何もしない
        case Do.End: return TIME + this.playing * TIME_PER_VOICE;
        default:
          this.unknown(command);
          return TIME;
      }
    }
    return TIME;
  }

  /** Say once that this command isn't known. The rest of the list is lost, too,
   *  as there is no telling how long the command is.
   *  未知のコマンドがあることを 1 回だけ知らせる。コマンドの長さがわからない
   *  ので、リストの残りも処理できない。 */
  private unknown(command: number): void {
    if (this.told.has(command)) return;
    this.told.add(command);
    this.onUnknown(`sound command ${command}`);
  }

  /**
   * Each bus begins with a level that changes evenly, mostly 0. If a voice is
   * cut off in the middle of a wave, the sudden jump to 0 is heard as a
   * click. So the game adds up the last values of voices that it stopped
   * (V.Lasts), and lets their sum fade away here.
   *
   * 各バスは、一定の割合で変化するレベルから始まる。レベルはたいてい 0。波の
   * 途中でボイスを打ち切ると、急に 0 になるので、プツッという音が聞こえる。
   * そこでゲームは、止めたボイスの最後の値（V.Lasts）を合計し、その分をここで
   * 徐々に消していく。
   */
  private start(from: number): void {
    for (let bus = 0; bus < 9; bus++) {
      const at = from + 6 * bus;
      let level = this.address(at) | 0;
      const change = level ? (this.half(at + 4) << 16) >> 16 : 0;
      const to = LENGTH * bus;
      for (let i = 0; i < LENGTH; i++) {
        this.buses[to + i] = level;
        level += change;
      }
    }
  }

  /** Add the sound for three buses at `from`, at some volume (32768: 1).
   *  `from` にあるバス 3 本分の音を、指定の音量で足す（32768 が 1）。 */
  private addScaled(bus: number, from: number, volume: number): void {
    const { buses, mem } = this;
    const at = this.words(from);
    const to = LENGTH * bus;
    // The product can have 48 bits. That's more than integer operations can
    // do here, but numbers in JavaScript are exact up to 53.
    // 積は 48 ビットになることがある。ここの整数演算では扱えない大きさだが、
    // JavaScript の数値は 53 ビットまで正確に表せる。
    for (let i = 0; i < 3 * LENGTH; i++) buses[to + i] += Math.floor((mem.i32[at + i] * volume) / 32768);
  }

  /** Copy buses to RAM. / バスの内容を RAM にコピーする。 */
  private save(bus: number, count: number, to: number): void {
    const at = this.words(to);
    const { i32 } = this.mem;
    const from = LENGTH * bus;
    for (let i = 0; i < count * LENGTH; i++) i32[at + i] = this.buses[from + i];
  }

  /** What the game made of an aux bus is added to main.
   *  ゲームが aux バスの音から作ったものを、main に足す。 */
  private effect(bus: number, from: number): void {
    const { buses } = this;
    const at = this.words(from);
    const { i32 } = this.mem;
    const aux = LENGTH * bus;
    for (let i = 0; i < 3 * LENGTH; i++) {
      const v = i32[at + i];
      buses[aux + i] = v; // the bus is used to bring it here / ここまで運ぶのに、このバスを使う
      buses[i] += v;
    }
  }

  /** To RAM for the speakers: right and left in turn, 16 bits each. What is
   *  louder than that becomes as loud as possible.
   *  スピーカー用に RAM へ書き出す。右と左が交互に並び、それぞれ 16 ビット。
   *  それを超える大きさの音は、出せる最大の大きさにする。 */
  private output(to: number): void {
    const { buses } = this;
    const { i32 } = this.mem;
    const at = this.words(to);
    for (let i = 0; i < LENGTH; i++) {
      // Only 24 bits are looked at. More than that is never reached.
      // 見るのは 24 ビットだけ。それを超えることはない。
      const left = clamp16((buses[i] << 8) >> 8);
      const right = clamp16((buses[LENGTH + i] << 8) >> 8);
      i32[at + i] = (right << 16) | (left & 0xffff);
    }
  }

  // ---- voices / ボイス -----------------------------------------------------------

  /** All voices of the chain, one after the other.
   *  つながっているボイスを、順にすべて再生する。 */
  private play(): void {
    const { voice, mem } = this;
    // The chain ends with 0. (And if a broken one doesn't, here.)
    // つながりは 0 で終わる。（壊れていて終わらなければ、ここで打ち切る。）
    let at = this.firstVoice;
    for (let n = 0; at && n < 256; n++) {
      const from = (RAM + (at & RAM_MASK)) >> 1;
      for (let i = 0; i < V.Size; i++) voice[i] = mem.u16[(from + i) ^ 1];
      this.playVoice();
      const to = (RAM + (((voice[V.This] << 16) | voice[V.This + 1]) & RAM_MASK)) >> 1;
      for (let i = 0; i < V.Size; i++) mem.u16[(to + i) ^ 1] = voice[i];
      at = ((voice[V.Next] << 16) | voice[V.Next + 1]) >>> 0;
    }
  }

  /** Two numbers of the voice as one.
   *  ボイスのブロックの数 2 つを、1 つの数として読む。 */
  private wide(i: number): number {
    return ((this.voice[i] << 16) | this.voice[i + 1]) >>> 0;
  }

  /** The voice in `voice`, for 5 ms. / `voice` にあるボイスを、5 ms 分再生する。 */
  private playVoice(): void {
    const { voice, signed, samples } = this;
    const mix = MIXES[voice[V.Mix] & 31];
    const converter = voice[V.Converter];
    const delay = voice[V.Delay] !== 0;
    const delayAt = this.wide(V.DelayAt);
    if (delay) for (let i = 0; i < HISTORY; i++) samples[i] = this.half(delayAt + 2 * i);

    let changes = this.wide(V.ChangesAt);
    // Where the next step goes in `samples`, and where each side's samples
    // begin: a delay means to begin further left, in what came before.
    // `samples` の中で、次のステップを書く位置と、左右それぞれのサンプルが
    // 始まる位置。遅延があれば、その分だけ手前、つまり以前のサンプルから
    // 始める。
    let to = HISTORY;
    let left = delay ? signed[V.DelayLeft] : HISTORY;
    let right = delay ? signed[V.DelayRight] : HISTORY;
    let played = false;
    for (let step = 0; step < STEPS; step++) {
      // What the game wants changed before this step.
      // このステップの前に、ゲームが指定した変更をする。
      for (let n = voice[V.Changes + step]; n > 0; n--) {
        voice[this.half(changes) % V.Size] = this.half(changes + 2);
        changes += 4;
      }
      if (voice[V.Running] !== 1) continue;
      played = true;
      this.lastStep = to;
      this.convert(converter, to);
      this.applyEnvelope(to);
      const { buses } = this;
      for (let i = 0; i < mix.length; i++) {
        const m = mix[i];
        this.mixTo(buses, LENGTH * m.bus + STEP * step, m.from === 0 ? left : m.from === 1 ? right : to, V.Volumes + m.volume, V.Lasts + m.last, m.ramp);
      }
      to += STEP;
      if (delay) {
        // The delays move towards their goals, one sample per step.
        // 遅延は、1 ステップに 1 サンプルずつ目標に近づく。
        voice[V.DelayLeft] = signed[V.DelayLeft] + Math.sign(signed[V.DelayLeftGoal] - signed[V.DelayLeft]);
        voice[V.DelayRight] = signed[V.DelayRight] + Math.sign(signed[V.DelayRightGoal] - signed[V.DelayRight]);
        left = to - HISTORY + signed[V.DelayLeft];
        right = to - HISTORY + signed[V.DelayRight];
      } else left = right = to;
    }
    if (played) this.playing++;
    if (delay) for (let i = 0; i < HISTORY; i++) this.setHalf(delayAt + 2 * i, samples[this.lastStep + i]);
  }

  /** The reader has come to the end of the sound. True: go on at the start of
   *  the loop, with the decoder's state that belongs there.
   *  読み込みが音の末尾まで来た。true なら、ループの先頭から続ける。デコーダ
   *  も、その位置での状態に戻す。 */
  private ended(): boolean {
    const { voice, signed, reader } = this;
    if (voice[V.Loop] !== 1) {
      voice[V.Running] = 0;
      return false;
    }
    reader.header = voice[V.LoopHeader];
    // A stream's samples follow each other even across the end: its memory
    // is a ring, that the game keeps filling.
    // ストリームのサンプルは、末尾を越えてもつながっている。メモリを
    // リングバッファとして使い、ゲームが中身を補充し続けるからだ。
    if (voice[V.Stream] === 1) voice[V.Loops]++;
    else {
      reader.last = signed[V.LoopLast];
      reader.before = signed[V.LoopBefore];
    }
    return true;
  }

  /** The next 32 samples of the voice, at the right pitch.
   *  ボイスの次の 32 サンプルを、正しいピッチで作る。 */
  private convert(converter: number, to: number): void {
    const { voice, signed, reader, old, samples } = this;
    reader.format = voice[V.Format];
    reader.start = this.wide(V.LoopStart);
    reader.end = this.wide(V.End);
    reader.at = this.wide(V.At);
    for (let i = 0; i < 16; i++) reader.coefficients[i] = voice[V.Coefficients + i];
    reader.gain = signed[V.Gain];
    reader.header = voice[V.Header];
    reader.last = signed[V.Last];
    reader.before = signed[V.Before];

    if (converter === 2) { // as it is: 32 old samples are 32 new ones
                           // そのまま。元の 32 サンプルが新しい 32 サンプルになる
      reader.read(samples, to, STEP);
      for (let i = 0; i < 4; i++) voice[V.History + i] = samples[to + STEP - 4 + i];
      voice[V.Between] = 0;
    } else {
      // How many old samples are passed on the way: 32 steps of `speed`, and
      // what was left over from the last time. Both are in 65536ths.
      // この 1 ステップで通り過ぎる元のサンプルの数。`speed` の 32 ステップ分
      // と、前回の余りの合計から求める。どちらも 65536 分の 1 単位。
      const speed = this.wide(V.Speed);
      const between = voice[V.Between];
      const count = Math.min(Math.floor((speed * STEP + between) / 65536), 4 * STEP);
      for (let i = 0; i < 4; i++) old[i] = voice[V.History + i];
      reader.read(old, 4, count);
      if (converter === 1) this.straight(to, speed, between);
      else this.filter(to, speed, between, TAPS * 128 * Math.min(voice[V.Filter], 2));
      for (let i = 0; i < 4; i++) voice[V.History + i] = old[count + i];
      voice[V.Between] = speed * STEP + between;
    }
    voice[V.At] = reader.at >>> 16;
    voice[V.At + 1] = reader.at;
    voice[V.Header] = reader.header;
    voice[V.Last] = reader.last;
    voice[V.Before] = reader.before;
  }

  /** New samples from four old ones each: see filters.ts. `at` is where the new
   *  one is: its upper half says at which old sample, and the 7 bits after that
   *  which of the 128 sets of weights to take.
   *  新しいサンプルを、それぞれ元の 4 サンプルから作る。filters.ts を参照。`at`
   *  は新しいサンプルの位置。上位半分が元のサンプルの番号で、その次の 7 ビット
   *  が、128 組の重みのうちどれを使うかを示す。 */
  private filter(to: number, speed: number, between: number, table: number): void {
    const { old, samples, filters } = this;
    let at = between;
    for (let i = 0; i < STEP; i++) {
      at += speed;
      const from = at >>> 16;
      const w = table + ((at >>> 7) & 0x1fc);
      const v = old[from] * filters[w] + old[from + 1] * filters[w + 1] + old[from + 2] * filters[w + 2] + old[from + 3] * filters[w + 3];
      // What is too loud for 16 bits is limited, before >> 15 could go wrong.
      // 16 ビットに収まらない大きさの音は、>> 15 でおかしな値になる前に制限
      // する。
      samples[to + i] = v >= 0x40000000 ? 32767 : v < -0x40000000 ? -32768 : v >> 15;
    }
  }

  /** New samples from a straight line between two old ones.
   *  新しいサンプルを、元の 2 サンプルを結ぶ直線から求める。 */
  private straight(to: number, speed: number, between: number): void {
    const { old, samples } = this;
    let at = between;
    for (let i = 0; i < STEP; i++) {
      at += speed;
      // (One sample later than with the filters, which look further back.)
      // （フィルタの場合より 1 サンプル後ろになる。フィルタはもっと前のサンプル
      // まで見る。）
      const a = old[(at >>> 16) + 2];
      const b = old[(at >>> 16) + 3];
      const product = clamp16(b - a) * (at & 0xffff);
      // Rounded to the nearest, and halves to the even one: bit 16, the
      // lowest of the result, says if it's odd.
      // 最も近い整数に丸め、ちょうど半分なら偶数のほうにする。奇数かどうかは、
      // 結果の最下位ビットに当たるビット 16 でわかる。
      const rounded = product & 0x10000 ? product + 0x8000 : product + 0x7fff;
      samples[to + i] = clamp16(a + (rounded >> 16));
    }
  }

  /** The voice's own volume, which can rise or fall with every sample.
   *  ボイス自体の音量。サンプルごとに上げたり下げたりできる。 */
  private applyEnvelope(to: number): void {
    const { signed, samples } = this;
    let volume = signed[V.Envelope];
    const change = signed[V.EnvelopeChange];
    for (let i = 0; i < STEP; i++) {
      samples[to + i] = clamp16((samples[to + i] * volume) >> 15);
      volume = ((volume + change) << 16) >> 16;
    }
    signed[V.Envelope] = volume;
  }

  /** Add 32 samples to a bus. `volumeAt` and `lastAt` are places in the voice's
   *  block: its volume for this bus, and the last value that was added, which
   *  the game needs if it stops the voice (see start()). With `ramp`, the volume
   *  changes with every sample. Sudden jumps would crackle.
   *  32 サンプルをバスに足す。`volumeAt` と `lastAt` は、ボイスのブロックの中で
   *  の位置。前者はこのバスでの音量、後者は最後に足した値で、ゲームがボイスを
   *  止めるときに必要になる（start()を参照）。`ramp` が true なら、音量は
   *  サンプルごとに変わる。急に変えると、プツプツしたノイズが出る。 */
  private mixTo(buses: Int32Array, to: number, from: number, volumeAt: number, lastAt: number, ramp: boolean): void {
    const { voice, samples } = this;
    let volume = voice[volumeAt];
    let v = 0;
    if (ramp) {
      const change = voice[volumeAt + 1];
      for (let i = 0; i < STEP; i++) {
        v = (samples[from + i] * volume) >> 15;
        buses[to + i] += v;
        volume = (volume + change) & 0xffff;
      }
      voice[volumeAt] = volume;
    } else if (volume) {
      for (let i = 0; i < STEP; i++) {
        v = (samples[from + i] * volume) >> 15;
        buses[to + i] += v;
      }
    }
    voice[lastAt] = clamp16(v);
  }

  /** Voices are in RAM. Here is only what a list may still find from the one before.
   *  ボイスは RAM にある。ここで保存するのは、前のリストから次のリストに残るものだけ。 */
  saveState(w: StateWriter): void {
    w.array(this.buses);
    w.array(this.samples);
    w.u32(this.lastStep);
    w.u32(this.firstVoice);
  }
  loadState(r: StateReader): void {
    r.array(this.buses);
    r.array(this.samples);
    this.lastStep = r.u32();
    this.firstVoice = r.u32();
  }
}
