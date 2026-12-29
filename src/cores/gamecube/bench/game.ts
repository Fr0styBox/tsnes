/**
 * Measuring a real game: how long does each field (a 60th of a second) take
 * the processor, and what is the time spent on?
 *
 * What counts are the slowest 5% of fields in which there is something to see.
 * Average speed doesn't say much: one late picture in ten is what a player
 * notices.
 *
 * GameBench runs a console field by field and takes the times. It can't look at
 * a clock by itself, as nothing in the core may, so it's given one. The test
 * page uses it in the browser (src/web/gamecube/game-worker.ts), scripts in
 * node.
 *
 * 実際のゲームで速度を測る。1 フィールド（60 分の 1 秒）ごとに、プロセッサの
 * 時間がどれだけかかり、何に使われているのかを調べる。
 *
 * 重要なのは、画面に見るべきものがあるフィールドのうち、遅いほうから 5% の値。
 * 平均速度はあまり参考にならない。10 枚に 1 枚でも画面が遅れれば、プレイヤーは
 * 気づく。
 *
 * GameBench は本体を 1 フィールドずつ動かし、時間を測る。コアの中のコードは時計
 * を見てはいけない決まりなので、時計は外から渡す。ブラウザではテストページが
 * （src/web/gamecube/game-worker.ts）、node ではスクリプトがこれを使う。
 */

import type { GameCube } from "../gamecube";
import type { CpuJit } from "../jit/cpu";
import { GcButton } from "../pad";
import { RAM, SKIPPED } from "../memory";

/** Draw calls per field that make it count as a busy scene. In Melee, menus
 *  have a few hundred and fights a few thousand.
 *  1 フィールドのドローコールがこの数以上なら、描くものの多い場面とみなす。
 *  スマブラ DX（大乱闘スマッシュブラザーズ DX）では、メニューで数百、対戦中は数
 *  千になる。 */
const BUSY = 1000;

/**
 * A player who gets a game to where it's worth measuring. Returns the
 * buttons to press now; `field` counts from the start, and `memory` is a
 * byte of RAM.
 *
 * 測る価値のある場面までゲームを進めるプレイヤー役。いま押すボタンを返す。
 * `field` は開始からのフィールド数、`memory` は RAM の 1 バイトを読む。
 */
type Player = (field: number, memory: (at: number) => number) => number;

/** Pressed for a few fields, from `at` on. How long it takes to get anywhere
 *  depends on the disc drive, so count from something that the game shows.
 *  `at` から数フィールドの間だけ押す。ある場面に着くまでの時間は
 *  ディスクドライブしだいなので、ゲーム側に現れる変化を起点にして数えること。 */
const press = (field: number, at: number): number => (field >= at && field < at + 4 ? GcButton.A : 0);

/** By game and version. All others are left alone, and show what they show
 *  when nobody plays.
 *  ゲームとバージョンごとに用意する。ほかのゲームには何も入力しないので、誰も遊
 *  んでいないときの画面が流れる。 */
const PLAYERS: Readonly<Record<string, () => Player>> = {
  // Melee, USA, 1.02. Say yes to the questions about the missing memory card.
  // Then the title screen, left alone, shows two demo fights and then a
  // movie: the opening, or "How to Play". Skip those, as they are long.
  // スマブラ DX の米国版 1.02。まず、メモリーカードがないことについての確認に
  // 「はい」と答える。あとはタイトル画面を放っておくと、対戦のデモが 2 つ流れ、
  // 続いてムービー（オープニングか"How to Play"）が流れる。ムービーは長いので
  // 飛ばす。
  "GALE01-2": () => {
    let movie = 0; // fields since it began / 始まってからのフィールド数
    return (field, memory) => {
      // The game's own numbers for its scenes: 0x28 is the start; 0x18 is what
      // comes in between title screens, and of that, 0 and 4 are the movies.
      // ゲーム自身が場面に付けている番号。0x28 は最初の場面、0x18 はタイトル
      // 画面の合間に流れるもので、そのうち 0 と 4 がムービー。
      const [scene, part] = [memory(0x479d30), memory(0x479d33)];
      if (scene === 0x28) return press(field % 60, 0);
      movie = scene === 0x18 && (part === 0 || part === 4) ? movie + 1 : 0;
      return press(movie % 70, 66); // again and again: it may still be loading
                                    // 繰り返し押す。まだ読み込み中かもしれない
    };
  },
};

/** Results for a number of fields. Times are in milliseconds.
 *  複数のフィールドをまとめた結果。時間の単位はミリ秒。 */
export interface Summary {
  fields: number;
  median: number;
  /** 19 of 20 fields are faster than this. / 20 フィールド中 19 は、これより速い。 */
  slow: number;
  worst: number;
  /** Of the total time: graphics commands, and compiling.
   *  合計時間に占める割合。グラフィックスコマンドの処理と、コンパイル。 */
  graphics: number;
  compiling: number;
  /** Instructions per field, without waiting loops, and time for each.
   *  1 フィールドあたりの命令数（待ちループを除く）と、1 命令あたりの時間。 */
  instructions: number;
  most: number;
  ns: number;
  /** Share of instructions that were interpreted.
   *  インタプリタで実行された命令の割合。 */
  interpreted: number;
}

/** Adds up fields, and makes a Summary of them.
 *  フィールドごとの値を足し合わせて、Summary を作る。 */
class Collector {
  private times: number[] = [];
  private graphics = 0;
  private compiling = 0;
  private instructions = 0;
  private most = 0;
  private interpreted = 0;

  add(ms: number, graphics: number, compiling: number, instructions: number, interpreted: number): void {
    this.times.push(ms);
    this.graphics += graphics;
    this.compiling += compiling;
    this.instructions += instructions;
    this.interpreted += interpreted;
    if (instructions > this.most) this.most = instructions;
  }

  get summary(): Summary | null {
    const n = this.times.length;
    if (!n) return null;
    const sorted = Float64Array.from(this.times).sort();
    const total = sorted.reduce((a, b) => a + b);
    return {
      fields: n,
      median: sorted[n >> 1],
      slow: sorted[Math.min(Math.floor(n * 0.95), n - 1)],
      worst: sorted[n - 1],
      graphics: this.graphics / total,
      compiling: this.compiling / total,
      instructions: this.instructions / n,
      most: this.most,
      // What is left is the processor, and the bit that sound takes.
      // 残りはプロセッサの時間。音の処理にかかるわずかな時間も含む。
      ns: ((total - this.graphics - this.compiling) / this.instructions) * 1e6,
      interpreted: this.interpreted / this.instructions,
    };
  }
}

export class GameBench {
  /** Fields so far. / これまでのフィールド数。 */
  field = 0;
  /** Of the last field: milliseconds, and whether it counts.
   *  直前のフィールドにかかったミリ秒と、集計の対象になるかどうか。 */
  ms = 0;
  busy = false;
  /** All busy fields, and those since the last call of lap().
   *  描くものの多いフィールドすべてと、そのうち前回の lap()以降の分。 */
  readonly all = new Collector();
  private recent = new Collector();
  private readonly player: Player | undefined;

  /** `waited` returns the time spent on reading the disc so far, which isn't
   *  counted: a console wouldn't wait for it.
   *  `waited` は、ディスクの読み込みにかかった時間の累計を返す。実機ならそこで
   *  待つことはないので、測定値には含めない。 */
  constructor(
    private readonly gc: GameCube, private readonly jit: CpuJit, private readonly clock: () => number,
    private readonly waited: () => number = () => 0,
  ) {
    jit.clock = clock;
    gc.clock = clock;
    this.player = PLAYERS[`${gc.disc.id}-${gc.disc.version}`]?.();
  }

  /** Run a field. The console has counters that only go up, so each is read
   *  before and after.
   *  1 フィールド実行する。本体のカウンタは増える一方なので、それぞれ実行の前後
   *  で読む。 */
  run(): void {
    const { gc, jit } = this;
    // (Memory is stored word by word in the order of the computer this runs on.
    // That's why a single byte needs the ^ 3: see memory.ts.)
    // （メモリは、これを実行しているコンピュータのバイト順で、ワード単位で格納
    // されている。1 バイトだけ読むときに^ 3 が必要なのはそのため。memory.ts を
    // 参照。）
    gc.si.setPad(0, this.player?.(this.field, (at) => gc.mem.u8[(RAM + at) ^ 3]) ?? 0, 0);
    const skipped = gc.mem.i32[SKIPPED >> 2];
    const [cycles, draws, graphics] = [gc.now, gc.parser.draws, gc.graphicsTime];
    const [compiling, interpreted, waited] = [jit.stats.time, jit.stats.interpreted, this.waited()];
    const start = this.clock();
    gc.runField();
    this.ms = this.clock() - start - (this.waited() - waited);
    this.field++;
    this.busy = gc.parser.draws - draws >= BUSY;
    if (!this.busy) return;
    // Every instruction takes one cycle here (cpu/gekko.ts). Cycles that were
    // skipped, since the game only waited, didn't cost anything.
    // ここでは、どの命令も 1 サイクルかかる（cpu/gekko.ts）。ゲームが待っている
    // だけなので飛ばしたサイクルには、時間がかかっていない。
    const instructions = gc.now - cycles - ((gc.mem.i32[SKIPPED >> 2] - skipped) >>> 0);
    for (const c of [this.all, this.recent]) {
      c.add(this.ms, gc.graphicsTime - graphics, jit.stats.time - compiling, instructions, jit.stats.interpreted - interpreted);
    }
  }

  /** The busy fields since the last call, for a result per minute.
   *  前回の呼び出し以降の、描くものの多いフィールド。1 分ごとの結果を出すのに
   *  使う。 */
  lap(): Summary | null {
    const { summary } = this.recent;
    this.recent = new Collector();
    return summary;
  }
}

/** One line of text. / 1 行の文字列にする。 */
export function describe(s: Summary): string {
  const percent = (x: number): string => `${(100 * x).toFixed(0)}%`;
  return `median ${s.median.toFixed(1)}, slowest 5% from ${s.slow.toFixed(1)}, worst ${s.worst.toFixed(0)} ms; ` +
    `${(s.instructions / 1e6).toFixed(1)} M instructions (most ${(s.most / 1e6).toFixed(1)}) at ${s.ns.toFixed(2)} ns; ` +
    `graphics ${percent(s.graphics)}, compiling ${percent(s.compiling)}, interpreted ${percent(s.interpreted)}`;
}
