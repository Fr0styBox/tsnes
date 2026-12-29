/**
 * Where the time goes: how long each processor of the N64 keeps the computer
 * busy, for the performance monitor and "Measure speed".
 *
 * The parts run inside of each other. The CPU's loop starts the RSP, and most
 * of the time it's the RSP that sends commands to the RDP. So whoever stops the
 * time for one of them has to leave out what another has counted meanwhile. The
 * CPU has no time of its own here: it is what is left of a frame.
 *
 * There is only a clock if somebody wants to know (Machine.stopwatch). Without
 * one, all times stay as they are, and nothing is slower for it.
 *
 * 時間の使われ方を記録する。N64 の各プロセッサの処理に、コンピューターの時間がど
 * れだけかかっているか。パフォーマンスモニターと「Measure speed」で使う。
 *
 * それぞれの処理は入れ子になっている。CPU のループが RSP を動かし、RDP に
 * コマンドを送るのは、たいてい RSP である。そのため、どれかの時間を計るときは、
 * その間にほかの部分が数えた時間を除かなければならない。CPU の時間はここにはな
 * い。フレーム全体から、ほかを引いた残りがそれにあたる。
 *
 * 時計があるのは、知りたい人がいるときだけ（Machine.stopwatch）。なければ、時間
 * の値は変わらず、遅くなることもない。
 */
export class Times {
  clock: (() => number) | null = null;
  /** Milliseconds, in total. / ミリ秒の累計。 */
  rsp = 0;
  rdp = 0;
  video = 0;
  /** Making WebAssembly out of the game's code, for any of the processors. The
   *  time is part of that processor's as well.
   *  ゲームのコードを WebAssembly に変える処理。3 つのプロセッサのどれのためで
   *  も数える。この時間は、それぞれのプロセッサの時間にも含まれる。 */
  compiled = 0;
  compiling = 0;
  longest = 0;

  now(): number {
    return this.clock ? this.clock() : 0;
  }

  /** A module is ready. `start` is what now() said before.
   *  モジュールが 1 つできた。`start` は、始める前の now()の値。 */
  moduleDone(start: number): void {
    const ms = this.now() - start;
    this.compiled++;
    this.compiling += ms;
    this.longest = Math.max(this.longest, ms);
  }
}
