/**
 * How long one PowerPC instruction takes, in nanoseconds. No DOM and no
 * clock of its own, so that the page and node can both use it.
 *
 * This is the processor alone, with the programs in programs.ts: no graphics,
 * no sound, no interrupts. game.ts measures a whole console.
 *
 * PowerPC の 1 命令に何ナノ秒かかるかを測る。DOM は使わず、時計も自分では持た
 * ないので、ページからも node からも使える。
 *
 * 測るのはプロセッサだけで、programs.ts のプログラムを実行する。
 * グラフィックス、音、割り込みは含まない。本体全体は game.ts で測る。
 */

import { Gekko } from "../cpu/gekko";
import { CpuJit } from "../jit/cpu";
import type { Options } from "../jit/cpu-code";
import { GameCubeMemory, LEFT } from "../memory";
import type { Program } from "./programs";

/** Instructions to run between two looks at the clock.
 *  時計を見てから次に見るまでに実行する命令数。 */
const SLICE = 400_000;
/** Milliseconds, at least, that one result is made from. Browsers round
 *  their clocks to 0.1 ms, against programs that spy on others by timing
 *  them, unless a page is specially isolated. A slice alone may take little
 *  more than that.
 *  1 つの結果を出すのにかける最短の時間（ミリ秒）。ブラウザは、特別に隔離された
 *  ページでない限り、時計を 0.1 ms 単位に丸める。処理時間を計ってほかの
 *  プログラムの情報を盗むプログラムへの対策だ。SLICE 1 回分は、その 0.1 ms を
 *  少し超える程度で終わることもある。 */
const STRETCH = 5;

/** A processor with one of the programs in its memory. `options`: what to
 *  change in the compiler (jit/cpu-code.ts).
 *  プログラムを 1 つメモリに入れたプロセッサ。`options` は、コンパイラの設定の
 *  うち変更するもの（jit/cpu-code.ts）。 */
export class Bench {
  readonly cpu: Gekko;
  readonly jit: CpuJit;

  constructor(program: Program, private readonly clock: () => number, options: Partial<Options> = {}) {
    const mem = new GameCubeMemory();
    this.cpu = new Gekko(mem);
    this.jit = new CpuJit(this.cpu, mem);
    this.jit.clock = clock;
    this.jit.options = { ...this.jit.options, ...options };
    program.load(this.cpu);
  }

  /**
   * Run for so many milliseconds. Results in ns per instruction, compiling
   * included: the average, and of all stretches the median and the fastest
   * tenth. If those are far below the average, something else was going on:
   * compiling, or another program on this machine.
   *
   * 指定されたミリ秒の間、実行する。結果は 1 命令あたりのナノ秒（ns）で、
   * コンパイルの時間も含む。返すのは、全体の平均と、短く区切って測った値の中央
   * 値、それに速いほうから 10 分の 1 に当たる値。後の 2 つが平均よりずっと小さ
   * ければ、途中でほかのことに時間を取られている。コンパイルか、このマシンで動
   * いている別のプログラムだ。
   */
  run(ms: number): { ns: number; median: number; best: number; instructions: number } {
    const { clock, jit } = this;
    const { i32 } = this.cpu.mem;
    let instructions = 0;
    const results: number[] = [];
    let since = 0; // instructions since `now` / `now` からの命令数
    const start = clock();
    let now = start;
    while (now - start < ms) {
      jit.flush(); // as at the start of each frame / 各フレームの始めと同じように
      jit.run(SLICE);
      // LEFT counts down by one for each instruction. It may end up below 0:
      // running only stops at certain places.
      // LEFT は 1 命令ごとに 1 ずつ減る。実行が止まれる場所は決まっているので、
      // 0 を下回ることもある。
      const done = SLICE - i32[LEFT >> 2];
      instructions += done;
      since += done;
      const then = clock();
      if (then - now < STRETCH) continue;
      results.push(((then - now) * 1e6) / since);
      now = then;
      since = 0;
    }
    const ns = ((clock() - start) * 1e6) / instructions;
    results.sort((p, q) => p - q);
    const at = (part: number): number => results[Math.floor(results.length * part)];
    return { ns, median: at(0.5), best: at(0.1), instructions };
  }
}
