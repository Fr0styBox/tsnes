/**
 * The performance monitor's numbers: how fast the game runs, and where the time
 * goes. The host reports each frame and hands over the console's meters once a
 * second (emu-host.ts); this makes lines of text out of them, and
 * monitor-view.tsx shows those over the game.
 *
 * "Measure speed" (benchmark.ts) answers a different question. It runs a copy of
 * the console as fast as possible, always from the same moment on, so its
 * results can be compared with each other. This one watches the real game being
 * played.
 *
 * What to look for: a frame has to be done in 1000 / 60 = 16.7 ms. The average
 * says whether a device is fast enough at all. Whether the game stutters is up to
 * the slowest frames, which is why there is a graph with a bar for each.
 *
 * パフォーマンスモニターの数値。ゲームがどれだけの速さで動いているか、時間が何に
 * 使われているかを示す。ホストが、フレームごとの時間と、1 秒に 1 回、ゲーム機の
 * 累計（meters）を渡してくる（emu-host.ts）。ここでそれを文字列にし、
 * monitor-view.tsx がゲームの上に表示する。
 *
 * 「Measure speed」（benchmark.ts）とは目的が違う。あちらは、ゲーム機のコピーを
 * 決まった時点から全速力で動かすので、結果どうしを比べられる。こちらは、実際に遊
 * んでいるゲームの様子を見る。
 *
 * 見方: 1 フレームは 1000 / 60 = 16.7 ms 以内に終わらなければならない。平均を見れ
 * ば、そもそもこの端末の速さが足りているかどうかがわかる。ゲームがカクつくか
 * どうかは、最も遅いフレームで決まる。1 フレームに 1 本の棒を描くグラフがあるの
 * は、そのため。
 */

import type { Meters, SystemId } from "../cores/machine";

/** "small" is one line, "full" is everything there is.
 *  "small"は 1 行だけ、"full"はすべてを表示する。 */
export type MonitorMode = "off" | "small" | "full";
export const MONITOR_MODES: readonly MonitorMode[] = ["off", "small", "full"];
export const isMonitorMode = (x: unknown): x is MonitorMode => MONITOR_MODES.includes(x as MonitorMode);

/** Frames in the graph: two seconds. / グラフに出すフレーム数。2 秒分。 */
export const GRAPH_FRAMES = 120;

export interface Line {
  label: string;
  value: string;
  /** Not as it should be. / 望ましくない状態。 */
  bad?: boolean;
}

/** What the host knows after each second. / 1 秒ごとにホストが渡すもの。 */
export interface Reading {
  system: SystemId;
  nominalFps: number;
  fps: number;
  /** How long it really was. / 実際の長さ（秒）。 */
  seconds: number;
  meters: Meters;
  /** Seconds of sound waiting to be played, and how often it broke off since
   *  the game was opened. Null while there is no sound.
   *  再生待ちの音の秒数と、ゲームを開いてから音が途切れた回数。音が出ていない間
   *  は null。 */
  sound: { waiting: number; gaps: number } | null;
}

/** Without a value, there was nothing to calculate it from in this second.
 *  value が null なら、この 1 秒間には計算の元になるものがなかった。 */
type Result = [label: string, value: string | null];

/** How much the meters have moved within a second.
 *  1 秒の間に累計がどれだけ増えたか。 */
class Difference {
  constructor(
    private readonly before: Meters, private readonly after: Meters,
    private readonly frames: number, private readonly seconds: number,
    /** Average milliseconds of a frame. / 1 フレームの平均時間（ミリ秒）。 */
    readonly frame: number,
  ) {}

  has(name: string): boolean {
    return name in this.after;
  }
  /** (A console that was switched off and on again starts from 0.)
   *  （電源を入れ直したゲーム機の累計は、0 から始まる。） */
  of(name: string): number {
    return Math.max(0, (this.after[name] ?? 0) - (this.before[name] ?? 0));
  }
  perFrame(name: string): number {
    return this.of(name) / this.frames;
  }
  perSecond(name: string): number {
    return this.of(name) / this.seconds;
  }
  /** Frames for which there is no `name`. / `name` のなかったフレームの数。 */
  without(name: string): number {
    return Math.max(0, this.frames - this.of(name));
  }
}

const ms = (x: number): string => `${Math.max(0, x).toFixed(1)} ms`;
const compiled = (d: Difference): Result => [
  "compiled",
  d.of("compiled") ? `${d.of("compiled")}x, ${ms(d.of("compiling"))}` : "nothing",
];
/** For consoles that run on the page. Showing the picture comes on top of the
 *  time for a frame; plugins are part of it.
 *  ページのスレッドで動くゲーム機用。画像を表示する時間はフレームの時間に含まれ
 *  ず、プラグインの時間は含まれる。 */
const onPage = (d: Difference): Result[] => [
  ...(d.of("plugins") >= 0.1 ? [["plugins", ms(d.perFrame("plugins"))] as Result] : []),
  ["drawing", ms(d.perFrame("drawing"))],
];

/** The 8 and 16 bit consoles and the Game Boy Advance: few computers are too slow
 *  for them. What is interesting is whether the game itself was, on the real
 *  console.
 *  8 ビットと 16 ビットのゲーム機と、ゲームボーイアドバンス。速さが足りない
 *  コンピューターは少ない。興味深いのは、実機の上でゲーム自身の処理が間に合って
 *  いたかどうか。 */
const oldConsole = (d: Difference): Result[] => [
  ["game", `${Math.round(d.perSecond("updates"))} updates/s`],
  ["lag frames", `${d.without("updates")}`],
  ["console", ms(d.frame - d.perFrame("plugins"))],
  ...onPage(d),
];

/** What there is to say about each console. The names of the meters are those of
 *  its core; times are for one frame, except for "compiled" and "disc wait",
 *  which are for the whole second.
 *  機種ごとに表示する内容。累計の名前は、それぞれのコアで決めたもの。時間は 1
 *  フレームあたり。ただし「compiled」と「disc wait」は 1 秒間の合計。 */
const LINES: Readonly<Record<SystemId, (d: Difference) => Result[]>> = {
  nes: oldConsole,
  snes: oldConsole,
  gameboy: oldConsole,
  gba: oldConsole,
  n64: (d) => {
    const [rsp, rdp, video] = [d.perFrame("rsp"), d.perFrame("rdp"), d.perFrame("video")];
    return [
      ["game", `${Math.round(d.perSecond("pictures"))} pictures/s`],
      ...(d.of("leftOut") ? [["left out", `${Math.round(d.perSecond("leftOut"))}/s`] as Result] : []),
      ["CPU", ms(d.frame - rsp - rdp - video - d.perFrame("plugins"))],
      ["RSP", ms(rsp)],
      ["RDP", ms(rdp)],
      ["video", ms(video)],
      compiled(d),
      // It's usually in a worker, but there is "?threads=off".
      // 普段はワーカーで動くが、"?threads=off"の場合もある。
      ...(d.has("plugins") ? onPage(d) : []),
    ];
  },
  gamecube: (d) => {
    // The thread that draws reports about once a second, too, but at another
    // time. So sometimes there is nothing new from it.
    // 描画スレッドもおよそ 1 秒に 1 回報告してくるが、時点がずれている。そのた
    // め、新しい報告がないこともある。
    const drawn = d.of("drawn");
    return [
      ["game", `${Math.round(d.perSecond("pictures"))} pictures/s`],
      ["processor", ms(d.frame - d.perFrame("graphics"))],
      ["graphics", ms(d.perFrame("graphics"))],
      compiled(d),
      ["drawing", drawn ? `${ms(d.of("drawing") / drawn)}/picture` : null],
      ["drawn late", drawn ? `${Math.round((100 * d.of("late")) / drawn)}%` : null],
      ["disc wait", ms(d.of("disc"))],
    ];
  },
};

export class Monitor {
  mode: MonitorMode = "off";
  /** The latest frames, in milliseconds. The next one goes to `count`, modulo the
   *  length.
   *  最近のフレームにかかったミリ秒。次の値は、`count` を長さで割った余りの位置に
   *  入る。 */
  readonly times = new Float32Array(GRAPH_FRAMES);
  count = 0;
  /** Milliseconds that a frame may take. / 1 フレームにかけてよいミリ秒。 */
  budget = 1000 / 60;
  /** Everything in one line; what is at the top; what is below the graph.
   *  1 行にまとめたもの、いちばん上に出すもの、グラフの下に出すもの。 */
  summary = "";
  head: Line[] = [];
  lines: Line[] = [];

  /** Since the last second(). / 前回の second()以降の値。 */
  private frames = 0;
  private sum = 0;
  private worst = 0;
  private before: Meters | null = null;

  /** Another console, or another mode: nothing of what was is of interest.
   *  ゲーム機か表示の仕方が変わった。それまでの値はもう要らない。 */
  restart(): void {
    this.times.fill(0);
    this.count = 0;
    this.summary = "";
    this.head = [];
    this.lines = [];
    this.pause();
  }

  /** The game stands still. The next second starts when it goes on, and what is
   *  shown stays.
   *  ゲームが止まっている。次の 1 秒は再開したときから数える。表示中の内容はその
   *  まま残す。 */
  pause(): void {
    this.frames = this.sum = this.worst = 0;
    this.before = null;
  }

  /** A frame took this many milliseconds. / 1 フレームに、このミリ秒がかかった。 */
  frame(ms: number): void {
    this.times[this.count++ % GRAPH_FRAMES] = ms;
    this.frames++;
    this.sum += ms;
    this.worst = Math.max(this.worst, ms);
  }

  /** A second is over: update the text. / 1 秒たったので、文字列を更新する。 */
  second({ system, nominalFps, fps, seconds, meters, sound }: Reading): void {
    const { before, frames, worst } = this;
    this.budget = 1000 / nominalFps;
    const average = frames ? this.sum / frames : 0;
    const bad = fps < nominalFps - 1.5;
    this.summary = `${fps} fps · ${average.toFixed(1)} ms · max ${worst.toFixed(0)}`;
    this.head = [
      { label: `${fps} fps`, value: `of ${Math.round(nominalFps)}`, bad },
      { label: `${average.toFixed(1)} ms/frame`, value: `worst ${worst.toFixed(1)}`, bad: average > this.budget },
    ];
    // Without a reading from before, the meters say nothing yet. That is so in
    // the first second, and after a pause.
    // 前回の値がなければ、累計からはまだ何もわからない。最初の 1 秒と、一時停止の
    // 後がそうなる。
    const known = new Map(this.lines.map(({ label, value }) => [label, value]));
    if (before && frames) {
      const results = LINES[system](new Difference(before, meters, frames, seconds, average));
      this.lines = results.map(([label, value]) => ({ label, value: value ?? known.get(label) ?? "..." }));
    } else this.lines = this.lines.filter(({ label }) => label !== "sound");
    this.lines.push({
      label: "sound",
      value: sound ? `${Math.round(1000 * sound.waiting)} ms, ${sound.gaps} ${sound.gaps === 1 ? "gap" : "gaps"}` : "off",
    });
    this.pause();
    this.before = meters;
  }
}
