/**
 * The drawing worker: gets pictures from the game's worker (Drawing in
 * session.ts) through a channel of their own, draws them (renderer.ts), and
 * sends the big arrays back for the next one. The page only hears how it goes.
 *
 * == In time ==
 *
 * Some fields take the game's worker longer than others, so pictures arrive
 * unevenly, even if there is enough time for all of them. Shown at once, that
 * would look like stuttering. So the first one is held back for one field,
 * and from then on each has a time at which it's DUE. Pictures say which field
 * they belong to, and a field is a 60th of a second. (Games don't make one in
 * each field: some make 30 per second, and none while they load something.)
 * Only a picture that comes later than that is really late.
 * The price is that everything is seen a 60th of a second later.
 *
 * If there is sound, the game goes by the speaker's clock (sound-out.ts),
 * and says when each field should have started. That moves a little with
 * every field, as sound is played in chunks, so we follow it slowly.
 *
 * Without sound, the game catches up after a short delay. After a long one it
 * doesn't try (game-worker.ts), and then all other pictures would be late by the
 * same amount, though they'd move evenly. So if ten in a row are late, the times
 * are moved, with a field held back again.
 *
 * The screen has a rhythm of its own, and calls us before each refresh
 * (requestAnimationFrame): 60, 90 or 120 times per second. So a picture can
 * only be shown up to one refresh after it's due.
 *
 * The report of the test page (game-page.ts) says how many pictures were late,
 * by more than a quarter of a field and what the screen's rhythm explains. It
 * also says how often the picture stood still, which is closer to what somebody
 * sees. Usually, none is drawn before the graphics chip is done with the last
 * but one, so if the chip is too slow, that shows, too.
 *
 * 描画用のワーカー。ゲームを動かすワーカー（session.ts の Drawing）から専用の
 * チャンネルで画像を受け取り、描画し（renderer.ts）、大きな配列を次の画像のため
 * に送り返す。ページには、描画の様子だけを知らせる。
 *
 * == 時間どおりに出す ==
 *
 * フィールドによって、ゲームを動かすワーカーの処理時間は違う。そのため、全体
 * としては間に合っていても、画像の届く間隔は不ぞろいになる。届いたとたんに表示
 * すると、カクついて見える。そこで、最初の 1 枚を 1 フィールド分だけ待たせ、
 * そのあとは画像ごとに表示予定の時刻を決める。どのフィールドの画像かは、画像と
 * 一緒に送られてくる。1 フィールドは 60 分の 1 秒。（ゲームはフィールドごとに
 * 画像を作るとは限らない。毎秒 30 枚のものもあるし、何かを読み込んでいる間は 1
 * 枚も作らない。）本当に遅れたことになるのは、予定の時刻を過ぎて届いた画像
 * だけ。その代わり、すべてが 60 分の 1 秒遅れて見える。
 *
 * 音声があるとき、ゲームはスピーカーの時計に従い（sound-out.ts）、各フィールド
 * が始まるはずだった時刻を知らせてくる。音声はまとまった単位で再生されるので、
 * この時刻はフィールドごとに少しずつ揺れる。そのため、ゆっくり追いかける。
 *
 * 音声がないとき、短い遅れならゲームが追いつく。長い遅れのあとは追いつこうと
 * しないので（game-worker.ts）、その先の画像は、なめらかに動いてはいても、
 * すべて同じだけ遅れることになる。そこで、10 枚続けて遅れたら予定の時刻をずら
 * し、もう一度 1 フィールド分の余裕を取る。
 *
 * 画面には独自の周期があり、更新の前に毎回このワーカーを呼び出す
 * （requestAnimationFrame）。毎秒 60、90、または 120 回。そのため、画像が表示さ
 * れるのは、予定の時刻から最大で更新 1 回分あとになる。
 *
 * テストページ（game-page.ts）のレポートには、遅れた画像の数が載る。数えるの
 * は、画面の周期で説明できる分に加えて、4 分の 1 フィールドを超えて遅れたもの。
 * 画面が止まった回数も載る。人の目に見えるものには、こちらのほうが近い。普段
 * は、2 つ前の画像をグラフィックスチップが終えるまで次を描かないので、チップが
 * 遅すぎる場合もここに表れる。
 */

import type { Meters } from "../../cores/machine";
import { buffersOf, type Buffers, type Picture } from "../../cores/gamecube/gx/records";
import { recall, remember } from "./remember";
import { type Look, Renderer } from "./renderer";

/** The page's first message. A canvas that was given away ("offscreen") can be
 *  drawn on by a worker, without the page having to do anything.
 *  ページから最初に届くメッセージ。所有権を渡されたキャンバス（"offscreen"）に
 *  は、ページが何もしなくても、ワーカーが描ける。 */
export interface Start {
  canvas: OffscreenCanvas;
  /** The channel to the game's worker. / ゲームを動かすワーカーとのチャンネル。 */
  pictures: MessagePort;
  /** Pixels to draw for each of the console's, in both directions.
   *  本体の 1 ピクセルに対して描くピクセル数。縦横とも同じ。 */
  scale: number;
  look: Look;
}
/** All later ones: the player has chosen something else, or the canvas has another size on
 *  the page.
 *  2 つ目以降のメッセージはすべてこれ。プレイヤーが設定を変えたか、ページ上でのキャンバスの
 *  大きさが変わった。 */
export interface NewLook {
  look: Look;
}
/** What comes from the game's worker. First of all, which game it is. The
 *  answer to that is "ready", when all programs are compiled that it used the
 *  last time.
 *  ゲームを動かすワーカーから届くもの。最初に、どのゲームかが届く。前回使われた
 *  プログラムをすべてコンパイルし終えたら、"ready"と答える。 */
export interface Hello {
  game: string;
}
export interface Sent {
  picture: Picture;
  /** Counts the emulated 60ths of a second.
   *  エミュレートした 60 分の 1 秒を数えたもの。 */
  field: number;
  /** When it should have started, in milliseconds since 1970: workers don't
   *  start counting at the same time. NaN if there is no sound to go by. 0:
   *  nobody cares about a rhythm, as in fast-forward; show it at once.
   *  始まるはずだった時刻を、1970 年からのミリ秒で表したもの。ワーカーごとに
   *  時計の起点が違うため。従うべき音声がなければ NaN。0 は、早送りのときのよう
   *  にリズムを気にしなくてよいという意味で、すぐに表示する。 */
  began: number;
  /** Its arrays are copies: they aren't needed back.
   *  配列がコピーなので、返さなくてよい。 */
  small: boolean;
}
/** Also from the game's worker, for save states: what these images look like (see
 *  Renderer.save()). The answer is Saved.
 *  これもゲーム側のワーカーから、ステートセーブのために届く。これらの画像の内容を尋ねる
 *  もの（Renderer.save()を参照）。返事は Saved。 */
export interface Save {
  save: readonly number[];
}
export interface Saved {
  saved: Uint8Array<ArrayBuffer>;
}
/** A state was loaded. This is what was Saved with it, or nothing after switching the console
 *  on anew, and which numbers the images have now.
 *  ステートが読み込まれた。そのステートと一緒に保存した内容（電源を入れ直した場合は空）と、
 *  画像の今の番号。 */
export interface Load {
  load: Uint8Array;
  images: readonly number[];
}
/** "drawing": how it goes now. "minute": a line for the report. `meters` is for
 *  the performance monitor: pictures drawn so far, the milliseconds that this
 *  thread needed for them, and how many were late.
 *  "drawing": 現在の描画の様子。"minute": レポートに載せる 1 行。`meters` は
 *  パフォーマンスモニター用で、これまでに描いた画像の数、このスレッドがそれに
 *  かけたミリ秒、遅れた画像の数。 */
export type RenderMessage = { type: "drawing" | "minute" | "failed"; text: string; meters?: Meters };

const send = (m: RenderMessage): void => postMessage(m);

/** The value that a fraction `part` of all are below.
 *  全体のうち `part` の割合が、これより小さいという値。 */
const below = (values: number[], part: number): number => {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(Math.floor(sorted.length * part), sorted.length - 1)] ?? NaN;
};
/** Milliseconds of a field. / 1 フィールドのミリ秒数。 */
const FIELD = 1000 / 59.94;
/** The most pictures that the graphics chip is given at a time. With more, they
 *  would be seen later.
 *  グラフィックスチップに同時に任せる画像の最大数。これより多いと、画像が見える
 *  のが遅くなる。 */
const AT_ONCE = 2;
/** The same when many are waiting: then, this is the way to get through them.
 *  たくさんの画像が待っているときの最大数。こうすれば早く片付く。 */
const HURRY = 4;
/** Draws in a picture that make it count for the report. Melee's fights have
 *  500 or more, title and loading screens a few dozen.
 *  レポートの対象にする画像の描画回数の下限。スマブラ DX の対戦中は 500 回
 *  以上、タイトルやロード画面は数十回。 */
const BUSY = 200;

/** The picture stood still if a new one took this long to come. One field is
 *  normal, and fields for which the game made no picture don't count.
 *  次の画像が来るまでにこれだけかかったら、画面が止まったとみなす。1 フィールド
 *  が普通で、ゲームが画像を作らなかったフィールドは数えない。 */
const STILL = 3.2 * FIELD;
/** This many late ones in a row mean that the delay is there to stay.
 *  続けてこれだけ遅れたら、その遅れはもう戻らないとみなす。 */
const LATES = 10;
/** With sound, a picture is due this long after its field should have started.
 *  Making it takes less than one field, if all is well.
 *  音声があるとき、フィールドが始まるはずの時刻からこれだけあとを、画像の表示
 *  予定時刻とする。順調なら、画像を作るのに 1 フィールドもかからない。 */
const LATER = 1.8 * FIELD;
/** How fast to follow the sound's clock, and from where on to jump.
 *  音声の時計を追いかける速さと、ずれがどれだけ大きければ一気に合わせるか。 */
const FOLLOW = 0.05;
const JUMP = 50;

/** The screen's rhythm explains a delay of one refresh, and a bit more is
 *  tolerated.
 *  更新 1 回分までの遅れは、画面の周期で説明できる。そこから少しは許容する。 */
const isLate = (delay: number, refresh: number): boolean => delay > refresh + FIELD / 4;

/** Numbers for the report, about some time: the last second, the last minute, or
 *  all of it.
 *  ある期間についての、レポート用の数値。期間は直前の 1 秒、直前の 1 分、または
 *  全体。 */
class Pace {
  still = 0; //   times it stood still, / 止まった回数
  stood = 0; //   for how long altogether, / 止まっていた時間の合計
  longest = 0; // and at most / そのうち最も長いもの
  readonly work: number[] = []; //  time for drawing, per picture / 画像ごとの描画時間
  readonly delays: number[] = []; // how long after it was due it was drawn / 表示予定の時刻から描画までの遅れ
  private readonly start = performance.now();
  get age(): number {
    return performance.now() - this.start;
  }
  /** Time from one picture to the next, without the fields for which the game
   *  made none.
   *  前の画像から次の画像までの時間。ゲームが画像を作らなかったフィールドの分は
   *  除く。 */
  gap(ms: number): void {
    if (!(ms >= STILL)) return; // or NaN: the first one / NaN の場合もある。最初の画像のとき
    this.still++;
    this.stood += ms;
    this.longest = Math.max(this.longest, ms);
  }
  get gaps(): string {
    return `stood still ${this.still} times, ${(this.stood / 1000).toFixed(1)} s` + (this.still ? `, at most ${this.longest.toFixed(0)} ms` : "");
  }
  /** `refresh`: time from one refresh of the screen to the next.
   *  `refresh`: 画面の更新の間隔。 */
  text(refresh: number): string {
    const { work, delays } = this;
    const late = delays.filter((x) => isLate(x, refresh)).length / delays.length;
    if (!work.length) return "none in busy scenes";
    return `${(100 * late).toFixed(1)}% of ${work.length} late, the worst by ` +
      `${Math.max(...delays).toFixed(0)} ms; drawing ${below(work, 0.5).toFixed(1)} ms, slowest 5% from ${below(work, 0.95).toFixed(1)}`;
  }
}

/** Everything begins with the page's message.
 *  すべてはページからのメッセージで始まる。 */
onmessage = (e: MessageEvent<Start>) => {
  const { canvas, pictures, scale, look } = e.data;
  let renderer: Renderer;
  try {
    renderer = new Renderer(canvas, scale);
    renderer.setLook(look);
  } catch (error) {
    send({ type: "failed", text: error instanceof Error ? error.message : String(error) });
    return;
  }
  onmessage = (m: MessageEvent<NewLook>) => renderer.setLook(m.data.look);
  let [second, minute] = [new Pace(), new Pace()];
  const all = new Pace();
  const totals = { drawn: 0, drawing: 0, late: 0 };
  /** Pictures that aren't drawn yet, oldest first. / まだ描いていない画像。古い順。 */
  const waiting: Sent[] = [];
  /** When field 0 would have been due. From that follows when each other is.
   *  フィールド 0 の表示予定だった時刻。ほかのフィールドの予定は、ここから
   *  決まる。 */
  let zero = NaN;
  /** Late pictures in a row, and the least that one of them was late.
   *  続けて遅れた画像の数と、そのうち最も小さかった遅れ。 */
  let [lates, least] = [0, Infinity];
  /** Times between the screen's refreshes, their usual length (the median of a
   *  hundred), and when the last one was.
   *  画面の更新の間隔、その普段の長さ（100 回分の中央値）、最後の更新の時刻。 */
  let refreshes: number[] = [];
  let [refresh, before] = [FIELD, 0];
  /** The last picture, and when it was drawn. / 最後に描いた画像と、その時刻。 */
  let last = { at: NaN, field: 0 };

  // Programs from the last time, and for the next time (remember.ts).
  // 前回使われたプログラムを用意し、次回のために一覧を残す（remember.ts）。
  let list = "";
  let kept = 0; //   how many programs were in the list when it was written,
                //   一覧を書いた時点でのプログラムの数
  let keptAt = 0; // and when that was / 一覧を書いた時刻
  const compileAhead = async ({ game }: Hello): Promise<void> => {
    list = `${game}/shaders`;
    const goOn = renderer.compileAhead((await recall<string[]>(list)) ?? []);
    for (let done = 0; (done = goOn()) < 1;) {
      send({ type: "drawing", text: `getting ready: shaders, ${Math.floor(100 * done)}%` });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    kept = renderer.programCount;
    pictures.postMessage("ready");
  };
  /** Write the list down if there are new ones, but at most every ten seconds.
   *  新しいものがあれば一覧を書き出す。ただし、10 秒に 1 回まで。 */
  const keep = (): void => {
    const now = performance.now();
    if (renderer.programCount === kept || now - keptAt < 10_000) return;
    [kept, keptAt] = [renderer.programCount, now];
    void remember(list, renderer.learned);
  };

  /** Draw one, give its arrays back, and count. `delay`: how late it is.
   *  1 枚を描き、配列を返し、記録する。`delay` は遅れた時間。 */
  const draw = (p: Picture, delay: number, small: boolean): void => {
    const start = performance.now();
    try {
      renderer.draw(p);
      renderer.mark();
    } catch (error) {
      renderer.problems.add(error instanceof Error ? error.message : String(error));
    }
    // The game's worker counts how many are waiting, so it has to know in any case.
    // ゲームを動かすワーカーは待っている画像を数えているので、失敗しても必ず
    // 知らせる。
    if (small) pictures.postMessage("drawn");
    else {
      const back: Buffers = { vertices: p.vertices, extras: p.extras, indices: p.indices, matrices: p.matrices, colours: p.colours, blocks: p.blocks, records: p.records };
      pictures.postMessage(back, buffersOf(back));
    }
    const work = performance.now() - start;
    totals.drawn++;
    totals.drawing += work;
    if (isLate(delay, refresh)) totals.late++;
    const { stats, problems } = renderer;
    for (const pace of [second, minute, all]) {
      if (pace !== second && stats.draws < BUSY) continue;
      pace.work.push(work);
      pace.delays.push(delay);
    }
    if (second.age >= 1000) {
      send({
        type: "drawing",
        meters: { ...totals },
        text: `${((1000 * second.work.length) / second.age).toFixed(1)} pictures per second, ${second.text(refresh)}; ${stats.draws} draws, ${stats.textures} textures; ${renderer.programCount} programs, ${stats.fresh} of them new` +
          `${renderer.parallel ? "" : " (this browser can't compile in the background)"}, the slowest ready after ${stats.slowest.toFixed(0)} ms, ` +
          `everything waited ${stats.blocked.toFixed(0)} ms for them, ${stats.left} draws left out` +
          (problems.size ? `; PROBLEMS: ${[...problems].slice(0, 3).join(" / ").slice(0, 1500)}` : ""),
      });
      second = new Pace();
      keep();
    }
    if (minute.age >= 60_000) {
      send({ type: "minute", text: `${minute.text(refresh)}; ${minute.gaps}; screen ${(1000 / refresh).toFixed(0)} per second; all so far: ${all.text(refresh)}; ${all.gaps}` });
      minute = new Pace();
    }
    stats.draws = 0;
  };

  /** Called before each refresh of the screen: draw what is due.
   *  画面の更新の前に毎回呼ばれる。表示予定の時刻になった画像を描く。 */
  const tick = (now: number): void => {
    requestAnimationFrame(tick);
    refreshes.push(now - before);
    before = now;
    if (refreshes.length === 100) {
      refresh = Math.min(below(refreshes, 0.5), FIELD);
      refreshes = [];
    }
    // Sometimes two are due, after a delay, or many (see Backlog in
    // session.ts), or in fast-forward. All have to be drawn, as each may use
    // textures from the one before, but only the last is seen.
    // 遅れのあとは、2 枚が同時に予定の時刻を迎えることがある。もっと多いことも
    // あり（session.ts の Backlog を参照）、早送りのときも同じ。前の画像の
    // テクスチャを使う画像もあるので全部描く必要があるが、目に見えるのは最後の
    // 1 枚だけ。
    const most = waiting.length > HURRY || waiting[0]?.began === 0 ? HURRY : AT_ONCE;
    while (waiting.length && renderer.keepsUp(most)) {
      const { picture, field, began, small } = waiting[0];
      const delay = now - (zero + field * FIELD);
      if (delay < -0.5) break; // not yet / まだ早い
      waiting.shift();
      for (const pace of [minute, all]) pace.gap(now - last.at - (field - last.field - 1) * FIELD);
      last = { at: now, field };
      draw(picture, delay, small);
      if (isLate(delay, refresh)) {
        lates++;
        least = Math.min(least, delay);
      } else [lates, least] = [0, Infinity];
      if (lates === LATES && Number.isNaN(began)) {
        zero += least + FIELD;
        [lates, least] = [0, Infinity];
      }
    }
  };
  requestAnimationFrame(tick);
  /** Draw everything at once: a save state begins or ends here. This doesn't wait for a
   *  refresh of the screen, as there are none while the page is hidden.
   *  待っている画像をすべて、すぐに描く。ステートのセーブやロードは、ここが区切りに
   *  なる。画面の更新は待たない。ページが隠れている間は、更新がないため。 */
  const catchUp = (): void => {
    for (const { picture, small } of waiting.splice(0)) draw(picture, 0, small);
  };
  pictures.onmessage = (m: MessageEvent<Hello | Sent | Save | Load>) => {
    if ("game" in m.data) {
      void compileAhead(m.data);
      return;
    }
    if ("save" in m.data) {
      catchUp();
      const answer: Saved = { saved: renderer.save(m.data.save) };
      pictures.postMessage(answer, [answer.saved.buffer]);
      return;
    }
    if ("load" in m.data) {
      catchUp();
      renderer.load(m.data.load, m.data.images);
      // The next picture is from another time. / 次の画像は、別の時点のもの。
      zero = NaN;
      last = { at: NaN, field: 0 };
      return;
    }
    // A picture. Find out when it's due, by moving `zero`.
    // 画像が届いた。`zero` を動かして、表示予定の時刻を決める。
    const { field, began } = m.data;
    if (began === 0) zero = performance.now() - field * FIELD;
    else if (!Number.isNaN(began)) {
      // From "since 1970" to this worker's own clock.
      // 1970 年からの時刻を、このワーカーの時計に直す。
      const target = began - performance.timeOrigin + LATER - field * FIELD;
      if (Math.abs(target - zero) < JUMP) zero += FOLLOW * (target - zero);
      else zero = target; // the first one, or after a delay / 最初の画像か、遅れのあと
    } else if (Number.isNaN(zero)) zero = performance.now() + (1 - field) * FIELD; // the first one / 最初
    waiting.push(m.data);
  };
};
