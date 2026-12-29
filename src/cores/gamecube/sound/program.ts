/**
 * Programs for the DSP, as the main processor sees them: what they answer when
 * they are spoken to, and when.
 *
 * The two processors talk in MAILS, numbers of 32 bits. There's a mailbox for
 * each direction, and it holds a single one. ../hw/dsp.ts has the mailboxes,
 * and picks the program that a game has loaded: AxProgram below, or the one in
 * zelda.ts. All their mails to the main processor follow the same pattern,
 * which is that of the operating system on that side:
 *
 *   DCD1 0000   I'm running                 DCD1 0002   finished, or let me go
 *   DCD1 0001   I'm running again           DCD1 0004   see my next mail
 *                                           DCD1 0005   a piece of work is done
 *
 * These come with an interrupt. The main processor answers some of them with
 * CDD1 0001 (make room for another program) or CDD1 0003 (go on).
 *
 * メインプロセッサから見た、DSP のプログラム。話しかけられたときに、いつ、何と
 * 答えるか。
 *
 * 2 つのプロセッサは、メール（32 ビットの数）でやりとりする。メールボックスは向
 * きごとに 1 つあり、1 通しか入らない。メールボックスは ../hw/dsp.ts にあり、
 * ゲームが読み込んだプログラムもそこで選ぶ。下の AxProgram か、zelda.ts のも
 * の。メインプロセッサに送るメールは、どちらも同じ形式で、これは受け取る側の OS
 * が決めている。
 *
 *   DCD1 0000   動き始めた                 DCD1 0002   終わった。または、交代したい
 *   DCD1 0001   また動き始めた             DCD1 0004   次のメールを見てほしい
 *                                          DCD1 0005   仕事が 1 つ終わった
 *
 * これらは割り込みと一緒に届く。その一部に対して、メインプロセッサは CDD1 0001
 * （別のプログラムに場所を空ける）か CDD1 0003（続けてよい）と答える。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { Ax } from "./ax";

export interface Program extends Serializable {
  /** It was loaded, and starts at its beginning.
   *  読み込まれて、最初から動き始める。 */
  start(): void;
  /** A mail from the main processor. / メインプロセッサからのメール。 */
  hear(mail: number): void;
  /** The main processor interrupts the DSP.
   *  メインプロセッサが DSP に割り込む。 */
  nudge(): void;
  /** The time asked for with Voice.later() has come.
   *  Voice.later()で頼んでおいた時刻になった。 */
  due(): void;
  /** Only of a program that is run as it is (../dsp/running.ts). It wants to see all
   *  mail, also about other programs; says whether there is one that it hasn't
   *  read; and is told when its own was taken.
   *  本物のプログラムを実行している場合（../dsp/running.ts）だけのもの。ほかのプログ
   *  ラムについてのメールも含め、すべてのメールを受け取る。まだ読んでいないメールがあ
   *  るかを示し、自分のメールが読まれたことを知らせてもらう。 */
  readonly takesAllMail?: boolean;
  readonly unread?: boolean;
  taken?(): void;
}

/** What a program can do to be noticed. / プログラムの側から働きかける手段。 */
export interface Voice {
  /** Put a mail into the mailbox as soon as it's free, with an interrupt or
   *  without.
   *  メールボックスが空きしだい、メールを入れる。割り込みを起こす場合と、起こさ
   *  ない場合がある。 */
  say(mail: number, interrupt?: boolean): void;
  /** Call due() in so many cycles of the main processor.
   *  メインプロセッサのサイクル数で、これだけ後に due()を呼ぶ。 */
  later(cycles: number): void;
  /** Interrupt the main processor, without a mail.
   *  メールなしで、メインプロセッサに割り込む。 */
  interrupt(): void;
  /** Whether it hasn't read the last mail yet.
   *  メインプロセッサが、前のメールをまだ読んでいないか。 */
  readonly unread: boolean;
}

/**
 * AX's conversation. Every 5 ms it gets a mail BABExxxx, and then the address of
 * a list of things to do. When it's finished, it says DCD10002.
 * `ax` does what is in the lists.
 *
 * AX とのやりとり。5 ms ごとに BABExxxx というメールが届き、その次が処理の
 * リストのアドレスになる。終わると DCD10002 と答える。
 * リストの処理は `ax` が行う。
 */
export class AxProgram implements Program {
  /** The next mail is the address of a list. / 次のメールは、リストのアドレス。 */
  private listNext = false;
  /** Lists so far. / これまでに届いたリストの数。 */
  lists = 0;

  constructor(private readonly voice: Voice, private readonly ax: Ax) {}

  start(): void {
    this.voice.say(0xdcd10000, true);
  }
  hear(mail: number): void {
    if (this.listNext) {
      this.listNext = false;
      this.lists++;
      // All is done right now, though the game only hears of it later, when
      // the DSP would be finished. It doesn't look before that.
      // 処理はすべてここで済ませるが、ゲームに知らせるのは、実際の DSP なら終わ
      // る頃になってから。ゲームはそれまで結果を見ない。
      this.voice.later(this.ax.run(mail));
    } else if (mail >>> 16 === 0xbabe) this.listNext = true;
  }
  nudge(): void {}
  due(): void {
    this.voice.say(0xdcd10002, true);
  }

  saveState(w: StateWriter): void {
    w.bool(this.listNext);
    this.ax.saveState(w);
  }
  loadState(r: StateReader): void {
    this.listNext = r.bool();
    this.ax.loadState(r);
  }
}
