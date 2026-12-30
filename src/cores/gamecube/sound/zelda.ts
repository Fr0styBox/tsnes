/**
 * The sound program of Nintendo's own games, such as The Wind Waker. It is
 * known as the "Zelda" program, though many games use it that have nothing to
 * do with Zelda. This is its conversation with the main processor. What it does
 * to make sound is in zelda-mixer.ts.
 *
 * == Packets ==
 *
 * It takes commands of several words. The first mail says how many words will
 * come, together with an interrupt, and then each word is a mail. They go to a
 * queue, so the main processor needn't wait until a command is done:
 *
 *   0000 0005                                  5 words follow
 *   8100 0040  8xxx xxxx  8xxx xxxx  ...       command 1, with 64 voices, ...
 *
 * If the first mail is 0, it isn't a command, but says that voices are ready
 * (see below). When a command is done, the program answers DCD1 0004, "see my
 * next mail", and then F355 and the upper half of the command's first word.
 *
 * == Playing in turns ==
 *
 * Command 2 says: play for so many FRAMES, of 80 samples each. That's 2.5 ms. The
 * voices are described by blocks in RAM, and the main processor changes them
 * before each frame, which is how a melody plays. So the two take turns:
 *
 *   main processor                           DSP
 *
 *   command 2: play 7 frames  ------------>
 *   voices 0-15 are ready     ------------>  plays them
 *   voices 16-31 are ready    ------------>  plays them, too
 *   ...                                      (all voices are done)
 *                             <------------  F355 FF01: frame 1 is done
 *   voices 0-15 are ready     ------------>
 *   ...
 *                             <------------  F355 FF07: frame 7 is done
 *                             <------------  DCD1 0005: may I go on?
 *   CDD1 0003: go on          ------------>
 *
 * With "voices are ready" comes a mask, a bit for each of the 16, the first one
 * on top. Voices whose bit is 0 are left out.
 *
 * 「風のタクト」など、任天堂自身のゲームで使われているサウンドプログラム。
 * 「Zelda」プログラムと呼ばれているが、ゼルダと関係のない多くのゲームも使ってい
 * る。ここにあるのは、メインプロセッサとのやりとり。音を作る部分は
 * zelda-mixer.ts にある。
 *
 * == パケット ==
 *
 * コマンドは複数のワードからなる。最初のメールで、割り込みと一緒にワード数を伝
 * え、その後は 1 ワードが 1 通のメールになる。届いたワードはキューに入るので、
 * メインプロセッサはコマンドが終わるのを待たなくてよい。
 *
 *   0000 0005                                  この後に 5 ワード続く
 *   8100 0040  8xxx xxxx  8xxx xxxx  ...       コマンド 1、ボイスは 64 個、...
 *
 * 最初のメールが 0 なら、コマンドではなく、ボイスの準備ができたという知らせ
 * （後述）。コマンドが終わると、プログラムは DCD1 0004（次のメールを見てほし
 * い）と答え、続けて F355 とコマンドの最初のワードの上位半分を送る。
 *
 * == 交代で進める ==
 *
 * コマンド 2 は、指定した数のフレームを鳴らすように指示する。1 フレームは 80
 * サンプルで、2.5 ms になる。ボイスは RAM のブロックに書かれていて、
 * メインプロセッサがフレームごとに書き換える。それによってメロディーが進む。そ
 * のため、2 つのプロセッサは交代で動く。
 *
 *   メインプロセッサ                         DSP
 *
 *   コマンド 2: 7 フレーム鳴らす  -------->
 *   ボイス 0-15 の準備ができた    -------->  それを鳴らす
 *   ボイス 16-31 の準備ができた   -------->  それも鳴らす
 *   ...                                      （全ボイスが終わる）
 *                                 <--------  F355 FF01: フレーム 1 が終わった
 *   ボイス 0-15 の準備ができた    -------->
 *   ...
 *                                 <--------  F355 FF07: フレーム 7 が終わった
 *                                 <--------  DCD1 0005: 続けてよいか
 *   CDD1 0003: 続けてよい         -------->
 *
 * 準備ができたという知らせには、16 個のボイスに 1 ビットずつのマスクが付く。
 * 最上位ビットが最初のボイス。ビットが 0 のボイスは飛ばす。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import type { Program, Voice } from "./program";
import type { ZeldaMixer } from "./zelda-mixer";

/** Voices that are said to be ready together.
 *  まとめて準備ができたと知らされるボイスの数。 */
const BANK = 16;

/** Cycles of the main processor that things take on the DSP. Counted roughly,
 *  from the length of its loops.
 *  DSP での処理にかかる時間を、メインプロセッサのサイクル数で表したもの。ループ
 *  の長さから大まかに数えた。 */
const TIME_FOR_COMMAND = 3_000;
const TIME_FOR_FRAME = 40_000;
const TIME_FOR_VOICE = 15_000;

/** What it's doing. / 今、何をしているか。 */
const enum Doing {
  Nothing,
  Command, //  one that takes a moment / 少し時間のかかるコマンド
  Playing, //  plays a frame, or waits for voices / フレームを鳴らしているか、ボイスを待っている
  Finishing, // all voices of a frame are done / フレームのボイスがすべて終わった
  Asking, //   whether to go on, after the last frame / 最後のフレームの後、続けてよいかを尋ねている
}

export class Zelda implements Program {
  /** Commands that haven't been looked at yet. / まだ見ていないコマンド。 */
  private readonly packets: number[][] = [];
  /** The one that is arriving, and how many of its words are missing.
   *  届いている途中のコマンドと、残りのワード数。 */
  private packet: number[] = [];
  private missing = 0;
  /** The next mail says which voices are ready.
   *  次のメールは、どのボイスの準備ができたかを示す。 */
  private readyNext = false;

  private doing = Doing.Nothing;
  /** The upper half of the current command's first word.
   *  今のコマンドの、最初のワードの上位半分。 */
  private command = 0;
  /** Frames that were asked for, the current one, and the next voice in it.
   *  頼まれたフレームの数、今のフレーム、その中で次に鳴らすボイス。 */
  private frames = 0;
  private frame = 0;
  private next = 0;
  /** So many voices are ready. / 準備のできたボイスの数。 */
  private ready = 0;
  /** Bits for voices to play, by bank. / 鳴らすボイスのビット。バンクごと。 */
  private readonly masks = new Uint16Array(16);
  /** Commands to play so far. / これまでに届いた、鳴らすコマンドの数。 */
  lists = 0;

  /** Told about commands that aren't built. / 未対応のコマンドを知らせる先。 */
  onUnknown: (what: string) => void = () => {};

  constructor(private readonly voice: Voice, private readonly mixer: ZeldaMixer) {}

  start(): void {
    this.mixer.start();
    this.voice.say(0xdcd10000, true);
    this.voice.say(0xf3551111);
  }

  hear(mail: number): void {
    if (this.missing) {
      this.packet.push(mail);
      if (--this.missing) return;
      this.packets.push(this.packet);
      this.packet = [];
      this.work();
    } else if (this.readyNext) {
      this.readyNext = false;
      const bank = (mail >>> 16) & 15;
      this.masks[bank] = mail;
      this.ready = (bank + 1) * BANK;
      if (this.doing === Doing.Playing) this.play();
    } else if (this.doing === Doing.Asking && mail >>> 16 === 0xcdd1) {
      this.doing = Doing.Nothing;
      this.work();
    } else if (mail & 0xffff) this.missing = mail & 0xffff;
    else this.readyNext = true;
  }

  /** Says that a mail is coming, which can be seen from the mail itself.
   *  メールが来ることを知らせるもの。メール自体を見ればわかるので、何もしない。 */
  nudge(): void {}

  /** Take the next command, if it isn't busy.
   *  手が空いていれば、次のコマンドを取り出す。 */
  private work(): void {
    if (this.doing !== Doing.Nothing) return;
    const packet = this.packets.shift();
    if (!packet) return;
    this.command = packet[0] >>> 16;
    const low = packet[0] & 0xffff;
    switch ((this.command >> 8) & 0x3f) {
      case 1:
        this.mixer.setUp(low, packet[1], packet[2], packet[3], packet[4]);
        break;
      case 2:
        this.lists++;
        this.frames = this.command & 0xff;
        this.frame = 0;
        this.next = 0;
        this.mixer.begin(low, packet[1], packet[2]);
        this.mixer.beginFrame();
        this.doing = Doing.Playing;
        this.play();
        return;
      case 13: break; // memory for the delay of a surround sound filter, which it doesn't have / サラウンド用フィルターの遅延に使うメモリ。このプログラムにはそのフィルターがない
      default: this.onUnknown(`command ${packet.map((v) => (v >>> 0).toString(16)).join(" ")}`);
    }
    this.doing = Doing.Command;
    this.voice.later(TIME_FOR_COMMAND);
  }

  /** Play the voices that are ready, and the frame is done after the last.
   *  準備のできたボイスを鳴らす。最後のボイスが終わると、フレームも終わる。 */
  private play(): void {
    const { mixer } = this;
    const count = mixer.voiceCount;
    let played = 0;
    for (; this.next < Math.min(this.ready, count); this.next++) {
      const wanted = (this.masks[this.next >> 4] >> (15 - (this.next & 15))) & 1;
      if (wanted && mixer.play(this.next)) played++;
    }
    this.time += played * TIME_FOR_VOICE;
    if (this.next < count) return;
    this.doing = Doing.Finishing;
    this.voice.later(TIME_FOR_FRAME + this.time);
    this.time = 0;
  }
  /** For the voices of this frame. / このフレームのボイスのためのもの。 */
  private time = 0;

  due(): void {
    const { voice } = this;
    voice.say(0xdcd10004, true);
    if (this.doing === Doing.Command) {
      voice.say((0xf3550000 | this.command) >>> 0);
      this.doing = Doing.Nothing;
      this.work();
      return;
    }
    // A frame is done. First of all forget which voices are ready, as the main
    // processor will soon say so for the next one.
    // フレームが終わった。まず、準備のできたボイスの記録を消す。次のフレームに
    // ついての知らせが、すぐに届くため。
    this.ready = 0;
    this.next = 0;
    this.frame++;
    voice.say((0xf355ff00 | this.frame) >>> 0);
    this.mixer.endFrame();
    if (this.frame < this.frames) {
      this.doing = Doing.Playing;
      this.mixer.beginFrame();
    } else {
      this.doing = Doing.Asking;
      voice.say(0xdcd10005, true);
    }
  }

  saveState(w: StateWriter): void {
    w.u32(this.packets.length);
    for (const packet of [...this.packets, this.packet]) {
      w.u32(packet.length);
      for (const word of packet) w.u32(word);
    }
    for (const v of [this.missing, this.doing, this.command, this.frames, this.frame, this.next, this.ready, this.time]) w.u32(v);
    w.bool(this.readyNext);
    w.array(this.masks);
    this.mixer.saveState(w);
  }
  loadState(r: StateReader): void {
    const packet = (): number[] => Array.from({ length: r.u32() }, () => r.u32());
    this.packets.length = 0;
    for (let n = r.u32(); n > 0; n--) this.packets.push(packet());
    this.packet = packet();
    this.missing = r.u32();
    this.doing = r.u32();
    this.command = r.u32();
    this.frames = r.u32();
    this.frame = r.u32();
    this.next = r.u32();
    this.ready = r.u32();
    this.time = r.u32();
    this.readyNext = r.bool();
    r.array(this.masks);
    this.mixer.loadState(r);
  }
}
