/**
 * Time, and what happens when.
 *
 * Everything in the GBA is driven by one clock of 16.78 MHz (2^24 Hz
 * exactly), and all the chips do something in every one of its cycles. Asking
 * each of them 16 million times a second whether it has anything to do would
 * be far too slow. But most of what they do can be foreseen: a timer that
 * counts to 65,536 and is at 65,000 overflows 536 cycles from now, unless the
 * program changes it, and then we are there to notice.
 *
 * So each piece of hardware has an alarm clock here, for the next moment at
 * which it does something others can see. Whoever uses up time, which is
 * nearly always the bus, calls `advance`, and that normally costs one
 * addition and one comparison.
 *
 * What nobody can see until they look isn't an event. Timers don't count one
 * by one, but work out their value when it is read (timers.ts).
 *
 * 時間と、いつ何が起きるか。
 *
 * GBA のすべては 16.78 MHz（正確には 2^24 Hz）の 1 つのクロックで動いていて、
 * どのチップも毎サイクル何かをしている。しかし、することがあるかどうかを 1 秒に
 * 1600 万回ずつ全部のチップに尋ねていては、遅すぎる。さいわい、起きることの
 * 大半は前もってわかる。65,536 まで数えるタイマーが今 65,000 なら、
 * オーバーフローは 536 サイクル後になる。プログラムがタイマーを変更すれば
 * 別だが、変更はこちらで気づける。
 *
 * そこで、ハードウェアの部品ごとに目覚まし時計を置き、外から見える動きが次に
 * 起きる時刻を入れておく。時間を使う側（ほとんどの場合はバス）は `advance` を
 * 呼ぶ。普段かかるのは、足し算 1 回と比較 1 回だけ。
 *
 * 見に行くまで誰にもわからないことは、イベントにしない。タイマーは 1 つずつ
 * 数えずに、読まれたときに値を計算する（timers.ts）。
 */

import type { StateReader, StateWriter } from "../shared/serialize";

/** All alarm clocks. If several ring in the same cycle, the first in this
 *  list is served first.
 *  すべての目覚まし時計。同じサイクルに複数が鳴ったら、この一覧で
 *  先にあるものから処理する。 */
export const enum Event {
  /** A line of the picture begins, or its visible part ends. (ppu/ppu.ts)
   *  走査線が始まる、またはその表示部分が終わる。（ppu/ppu.ts） */
  Line,
  /** The interrupts that belong to this, a little later.
   *  それに伴う割り込み。少し遅れて起きる。 */
  VBlankInterrupt,
  HBlankInterrupt,
  LineInterrupt,
  /** (timers.ts) These come before the writes: a timer that overflows in the
   *  very cycle in which a new start value arrives still uses the old one.
   *  (Test ROM: hw-test's timer/reload.)
   *  （timers.ts）書き込みより先に処理する。新しい初期値が届くのと同じ
   *  サイクルにオーバーフローしたタイマーは、まだ古い値を使うため。（テスト
   *  ROM: hw-test の timer/reload） */
  TimerOverflow0,
  TimerOverflow1,
  TimerOverflow2,
  TimerOverflow3,
  /** What was written to timer 0, or 1, 2, 3, takes effect.
   *  タイマー 0（または 1、2、3）への書き込みが効き始める。 */
  TimerWrite0,
  TimerWrite1,
  TimerWrite2,
  TimerWrite3,
  /** A DMA channel is ready to take over the bus. (dma.ts)
   *  DMA チャンネルがバスを受け取る準備ができた。（dma.ts） */
  DmaStart0,
  DmaStart1,
  DmaStart2,
  DmaStart3,
  /** The last bit has been sent. (serial.ts)
   *  最後のビットを送り終えた。（serial.ts） */
  SerialDone,
  Count,
}

export class Timeline {
  /** Cycles since power-on. / 電源投入からのサイクル数。 */
  now = 0;
  /** How long the latest access took. (irq.ts)
   *  直前のアクセスにかかった時間。（irq.ts） */
  latest = 1;
  /** When the next event is due, or earlier. If this is the same as before, no
   *  event has happened in between. (waiting.ts)
   *  次のイベントの時刻。それより早いこともある。前と同じ値なら、その間に
   *  イベントは起きていない。（waiting.ts） */
  next = Infinity;
  /** For each event, when it is due. Infinity: not at all.
   *  イベントごとの時刻。Infinity は予定なし。 */
  private readonly due = new Float64Array(Event.Count).fill(Infinity);
  private readonly handlers: (() => void)[] = new Array(Event.Count).fill(() => {});

  /** Say what is to be done at an event. Once, while the console is built.
   *  イベントが起きたときの処理を登録する。本体を組み立てるときに 1 回だけ
   *  呼ぶ。 */
  on(event: Event, handler: () => void): void {
    this.handlers[event] = handler;
  }

  /** Set the alarm. If it was set already, the new time counts.
   *  目覚ましをかける。すでにかかっていれば、新しい時刻で置き換える。 */
  schedule(event: Event, time: number): void {
    this.due[event] = time;
    if (time < this.next) this.next = time;
  }

  cancel(event: Event): void {
    // `next` may now be too early. That does no harm: `ring` will find
    // nothing to do, and work it out again.
    // これで `next` が早すぎる値になることがあるが、害はない。`ring` は、
    // することがないとわかれば計算し直す。
    this.due[event] = Infinity;
  }

  /** Let some cycles go by. / 何サイクルか時間を進める。 */
  advance(cycles: number): void {
    this.latest = cycles;
    this.now += cycles;
    if (this.now >= this.next) this.ring();
  }

  /** Go straight to the next event. For a CPU that has been put to sleep.
   *  次のイベントまで一気に進む。CPU が眠っているときに使う。 */
  skip(): void {
    this.next = this.due[this.first()]; // it might have been too early / 早すぎる値かもしれない
    if (this.next > this.now) this.now = this.next;
    this.ring();
  }

  /**
   * Everything that is due, in order. While an event is handled, `now` is the
   * moment at which it happens, even if the access that got us here takes
   * longer. Handlers may set alarms, but must not use up time.
   *
   * 時刻が来たものを、順にすべて処理する。処理中の `now` は、そのイベントが
   * 起きる時刻になっている。ここに来るきっかけになったアクセスが、もっと後まで
   * 続く場合も同じ。処理の中で目覚ましをかけてもよいが、時間を
   * 使ってはいけない。
   */
  private ring(): void {
    const { due } = this;
    const target = this.now;
    for (;;) {
      const first = this.first();
      this.next = due[first];
      if (this.next > target) break;
      this.now = due[first];
      due[first] = Infinity;
      this.handlers[first]();
    }
    this.now = target;
  }

  /** Which event is due first? / 最初に時刻が来るイベントはどれか。 */
  private first(): Event {
    const { due } = this;
    let first = 0;
    for (let i = 1; i < Event.Count; i++) if (due[i] < due[first]) first = i;
    return first;
  }

  saveState(w: StateWriter): void {
    w.f64(this.now);
    w.u32(this.latest);
    for (let i = 0; i < Event.Count; i++) w.f64(this.due[i]);
  }

  loadState(r: StateReader): void {
    this.now = r.f64();
    this.latest = r.u32();
    for (let i = 0; i < Event.Count; i++) this.due[i] = r.f64();
    this.next = this.now; // look for the next one at once / すぐに次を探す
  }
}
