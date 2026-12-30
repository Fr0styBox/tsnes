/**
 * Loops that only wait.
 *
 * When a game has finished its work for a picture, it has to wait for the next
 * one. The good way is to ask the BIOS, which stops the CPU until an interrupt
 * comes. But many games simply look at a variable, over and over, until their
 * interrupt handler has changed it. This is the one in Pokémon Emerald:
 *
 *   again:  ldrh  r1, [r2, #0x1c]
 *           mov   r0, r3
 *           and   r0, r1
 *           cmp   r0, #0
 *           beq   again
 *
 * More than half of all instructions in that game are these five. On the
 * console they only cost battery. Here, each would be work.
 *
 * But one pass through such a loop is like the other. If a pass ends with
 * everything exactly as it was when it began, then the next will do the same
 * once more, and so on, until something happens from outside. When that will be
 * is known: it is the next alarm (events.ts). So we measure how many cycles one
 * pass takes, see how many passes fit in before the alarm, and move the clock
 * on by that many at once. The last pass, in which the alarm rings, is executed
 * as usual.
 *
 * This isn't an approximation. A pass may only be repeated in this way if
 *
 *   - the CPU is in the same state as one pass before: all registers, the
 *     flags, and the instructions in the pipeline;
 *   - so are the bus and the prefetch buffer, on which the time depends that the
 *     next access takes;
 *   - nothing was written, and nothing read but RAM and ROM. A hardware
 *     register may have another value a moment later, and memory of the
 *     picture chip may have to be waited for;
 *   - no alarm rang meanwhile, and no interrupt or DMA is on its way.
 *
 * So the result is the same as without it, to the cycle. A test compares the
 * two (tests/gba-waiting.spec.ts).
 *
 * 待つだけのループ。
 *
 * 1 画面分の仕事が終わったゲームは、次の画面を待たなければならない。良い方法は
 * BIOS に頼むことで、割り込みが来るまで CPU が止まる。しかし多くのゲームは、
 * 割り込みハンドラが書き換えるまで、ある変数を繰り返し調べるだけで済ませている。
 * 次は「ポケットモンスター エメラルド」のもの。
 *
 *   again:  ldrh  r1, [r2, #0x1c]
 *           mov   r0, r3
 *           and   r0, r1
 *           cmp   r0, #0
 *           beq   again
 *
 * このゲームが実行する命令の半分以上は、この 5 つである。実機なら電池が減るだけ
 * だが、ここでは 1 つずつが手間になる。
 *
 * しかし、このようなループはどの周も同じである。1 周が終わったときに、すべてが
 * 始まったときとまったく同じなら、次の周も同じことをする。それが、外から何かが
 * 起きるまで続く。それがいつかはわかっていて、次の目覚まし時計の時刻である
 * （events.ts）。そこで、1 周に何サイクルかかるかを測り、目覚ましが鳴るまでに
 * 何周できるかを計算して、時計をその分だけ一度に進める。目覚ましが鳴る最後の
 * 1 周は、いつもどおり実行する。
 *
 * これは近似ではない。このように繰り返してよいのは、次の条件をすべて満たす周に
 * 限る。
 *
 * - CPU が 1 周前と同じ状態にある。すべてのレジスタ、フラグ、パイプラインの中の
 *   命令が同じ。
 * - バスとプリフェッチのバッファも同じ状態にある。次のアクセスにかかる時間は、
 *   これらで決まる。
 * - 何も書き込んでいない。また、RAM と ROM のほかは何も読んでいない。ハードウェア
 *   レジスタは少し後には違う値かもしれず、画面用チップのメモリは待たされることが
 *   ある。
 * - その間に目覚ましが鳴っておらず、割り込みも DMA も来る途中にない。
 *
 * したがって、結果はこの仕組みがない場合とサイクル単位で同じになる。両者を
 * 比べるテストがある（tests/gba-waiting.spec.ts）。
 */

import type { Bus } from "./bus";
import type { Arm7tdmi } from "./cpu/arm7tdmi";
import type { Timeline } from "./events";
import type { Interrupts } from "./irq";

/** Passes before we look at a loop at all: most end sooner, and looking costs
 *  about as much as a few passes.
 *  ループを調べ始めるまでの周の数。ほとんどのループはそれより早く終わる。調べる
 *  のには、数周分の手間がかかる。 */
const PATIENCE = 16;
/** If a pass did something, the loop may be copying, and we look again later: after
 *  1 pass, then 2, 4, and so on up to this many. Or it was only the pass in which
 *  the waiting was over, and the loop already waits for the next thing.
 *  1 周の間に何かをしていたら、コピーなどのループかもしれないので、間を空けてから
 *  また調べる。間隔は 1 周、2 周、4 周と、この数まで延ばす。待っていたものがちょうど
 *  来た周だっただけで、もう次を待っていることもある。 */
const LONGEST_PAUSE = 64;

export class WaitingLoops {
  /** Where the loop begins that the CPU is in.
   *  CPU が今いるループの先頭。 */
  private start = -1;
  /** Passes until we look. / 調べるまでの周の数。 */
  private patience = 0;
  private pause = 1;
  /** What everything was like at the start of the latest pass that we looked at,
   *  when that was, and which alarm was next. Without one, `length` is 0.
   *  最後に調べた周の始まりの、全体の状態、その時刻、次の目覚ましの時刻。まだ
   *  なければ `length` は 0。 */
  private before = new Float64Array(96);
  private length = 0;
  private began = 0;
  private alarm = 0;
  private now = new Float64Array(96);

  constructor(
    private readonly cpu: Arm7tdmi,
    private readonly bus: Bus,
    private readonly time: Timeline,
    private readonly irq: Interrupts,
  ) {}

  /** The CPU is somewhere else entirely: a savestate has been loaded.
   *  ステートセーブを読み込んだので、CPU はまったく別のところにいる。 */
  forget(): void {
    this.start = -1;
    this.length = 0;
  }

  /** The CPU has just jumped backwards, which ends a pass of a loop.
   *  CPU が後ろへジャンプした。ループが 1 周したことになる。 */
  jumpedBack(): void {
    const start = this.cpu.r[15];
    if (start !== this.start) {
      this.start = start;
      this.patience = PATIENCE;
      this.pause = 1;
      this.length = 0;
      return;
    }
    if (--this.patience > 0) return;

    const { time, bus } = this;
    if (this.length > 0 && time.next === this.alarm) {
      if (bus.disturbed || !this.isSame()) {
        this.patience = this.pause;
        this.pause = Math.min(2 * this.pause, LONGEST_PAUSE);
        this.length = 0;
        return;
      }
      this.pause = 1;
      const pass = time.now - this.began;
      // The clock has to stay before the alarm. / 目覚ましより手前で止める。
      const passes = Math.floor((time.next - time.now - 1) / pass);
      if (passes > 0) bus.repeat(passes * pass);
      return;
    }
    // The first look, or an alarm rang during this pass.
    // 初めて調べるとき、または、この周の間に目覚ましが鳴ったとき。
    this.length = this.irq.active ? 0 : this.look(this.before);
    this.began = time.now;
    this.alarm = time.next;
    bus.disturbed = false;
  }

  private isSame(): boolean {
    if (this.irq.active) return false;
    const { before, now } = this;
    const length = this.look(now);
    for (let i = 0; i < length; i++) if (now[i] !== before[i]) return false;
    return true;
  }

  /** Write down everything on which the next pass depends. Returns how many
   *  numbers that is.
   *  次の 1 周を決めるものを、すべて書き出す。戻り値は数の個数。 */
  private look(into: Float64Array): number {
    return this.bus.describe(into, this.cpu.describe(into, 0));
  }
}
