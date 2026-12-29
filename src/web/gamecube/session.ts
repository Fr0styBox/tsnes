/**
 * A GameCube with everything a browser adds to it: a compiler, the disc's
 * file, somebody who draws, and what is known from the last time the game ran
 * (remember.ts). For the workers that run a game: the app's
 * (gamecube-server.ts) and the test page's (game-worker.ts).
 *
 * == Waiting without the game noticing ==
 *
 * The core knows nothing about waiting: it's called to run a field, and has
 * done so when it returns. But the file or who draws may not be ready yet, and
 * a worker only hears of them when no function is running. So all waiting
 * happens between two fields, in ready(). Emulated time stands still
 * meanwhile, and the game does the same thing on a fast device and a slow one.
 *
 * Read on in disc-file.ts (the disc), render-worker.ts (what happens to the
 * pictures) and jit/cpu.ts in the core (what "compiling ahead" does).
 *
 * ゲームキューブと、それにブラウザが加えるものすべて。コンパイラ、ディスクの
 * ファイル、描画の担当、そして前回ゲームを動かしたときにわかったこと
 * （remember.ts）が含まれる。ゲームを動かすワーカーが使う。アプリのもの
 * （gamecube-server.ts）と、テストページのもの（game-worker.ts）がある。
 *
 * == ゲームに気づかれずに待つ ==
 *
 * コアは待つということを知らない。1 フィールドを実行するために呼ばれ、戻って
 * きたときには実行が終わっている。しかし、ファイルや描画の準備がまだできてい
 * ないことはあるし、その知らせがワーカーに届くのは、関数を実行していないとき
 * だけ。そこで、待つのは必ずフィールドとフィールドの間、ready()の中にする。
 * その間、エミュレーション内の時間は止まっているので、速い端末でも遅い端末
 * でも、ゲームの動きは同じになる。
 *
 * 続きは、disc-file.ts（ディスク）、render-worker.ts（画像がどうなるか）、コア
 * の jit/cpu.ts（「先にコンパイルする」とは何をすることか）を参照。
 */

import { boot, bootProgram } from "../../cores/gamecube/boot";
import { Disc } from "../../cores/gamecube/disc";
import { GameCube } from "../../cores/gamecube/gamecube";
import { PictureMaker } from "../../cores/gamecube/gx/picture";
import { buffersOf, type Buffers, trimmed } from "../../cores/gamecube/gx/records";
import { CLOCK } from "../../cores/gamecube/hw/machine";
import { CpuJit, type Learned } from "../../cores/gamecube/jit/cpu";
import type { Meters } from "../../cores/machine";
import { DiscFile, type DiscSource } from "./disc-file";
import { recall, remember } from "./remember";
import type { Hello, Load, Save, Saved, Sent } from "./render-worker";

/** Processor cycles in a field. A "field" is what a TV shows in a 60th of a
 *  second; 59.94 is the exact number per second.
 *  1 フィールドあたりのプロセッサのサイクル数。「フィールド」（field）は、
 *  テレビが 60 分の 1 秒で表示するもの。正確には毎秒 59.94 回。 */
const FIELD_CYCLES = CLOCK / 59.94;
/** Pictures that may be on their way or being drawn at the same time. With one,
 *  the two threads would take turns instead of working side by side. With more,
 *  players would see the effect of what they do later.
 *  送信中または描画中の画像の最大数。1 枚だけだと、2 つのスレッドは並行して働け
 *  ず、交代で動くことになる。多すぎると、操作の結果が見えるのが遅れる。 */
const AHEAD = 2;
/** The same, but only for a moment, if drawing is held up: 0.75 seconds' worth.
 *  A picture takes 2.6 MB in Melee's fights, which is a lot for a phone, but
 *  it's soon free again.
 *  描画が滞ったときに、少しの間だけ許す最大数。0.75 秒分にあたる。スマブラ DX
 *  の対戦中は 1 枚が 2.6 MB になるので、スマートフォンには大きいが、すぐにまた
 *  空く。 */
const BURST = 45;
/** The pile counts as shrunk when it has this many fewer pictures. One or two
 *  are chance.
 *  たまった画像がこれだけ減ったら、減ったとみなす。1〜2 枚は偶然のうち。 */
const SHRUNK = 4;
/** If it hasn't shrunk for this many milliseconds, it isn't just a moment.
 *  減らないままこのミリ秒が過ぎたら、一時的なものではないとみなす。 */
const PATIENCE = 1200;
/** How long drawing then counts as too slow, in milliseconds.
 *  そのあと、描画が遅すぎるとみなし続ける時間（ミリ秒）。 */
const STRICT = 10_000;
/** Milliseconds between two looks at whether there is something to remember.
 *  記録すべきものがあるかどうかを調べる間隔（ミリ秒）。 */
const REMEMBER = 10_000;

/** Give the browser a turn. While a function runs, however long it takes, a
 *  worker does nothing else, such as receiving messages.
 *  ブラウザに処理の機会を渡す。関数の実行中は、どれだけ長くかかっても、ワーカー
 *  はメッセージの受け取りなど、ほかのことを何もしない。 */
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

/** What can be played: a disc, or a program from a file (.dol).
 *  遊べるもの。ディスクか、ファイルのプログラム（.dol）。 */
export type GameSource = DiscSource | { program: Uint8Array };

/** A save state: all that the console knows (GameCube.saveState), and the images that only
 *  the graphics chip has (Renderer.save).
 *  ステートセーブ。本体が知っていることのすべて（GameCube.saveState）と、グラフィックス
 *  チップだけが持つ画像（Renderer.save）。 */
export interface SavedState {
  core: Uint8Array;
  images: Uint8Array;
}

export class Session {
  /** For the name of lists. Other versions of a game have other code.
   *  一覧の名前に使う。同じゲームでも、バージョンが違えばコードも違う。 */
  readonly name: string;
  /** What was written down last: how many places in the code, and when.
   *  最後に書き出したものの記録。コードの場所の数と、その時刻。 */
  private lists = { places: 0, at: 0 };

  private constructor(
    readonly gc: GameCube, readonly jit: CpuJit, readonly file: DiscFile, readonly drawing: Drawing | null, private readonly start: (gc: GameCube) => void,
  ) {
    this.name = gc.program;
  }

  /** Switch a console on. `pictures` leads to who draws (render-worker.ts);
   *  null: nobody does. `slow` is for tests, see DiscFile.open(). `prepare` is
   *  for what has to be done while it's still off, such as putting in a memory
   *  card.
   *  本体の電源を入れる。`pictures` は描画側（render-worker.ts）につながる。
   *  null なら描画しない。`slow` はテスト用で、DiscFile.open()を参照。`prepare`
   *  は、メモリーカードを挿すなど、電源を入れる前に済ませておくことのための
   *  もの。 */
  static async start(
    source: GameSource, pictures: MessagePort | null, slow = 0, prepare: (gc: GameCube) => Promise<void> = async () => {},
  ): Promise<Session> {
    const program = typeof source === "object" && "program" in source ? source.program : null;
    const file = await DiscFile.open(program ? "" : (source as DiscSource), slow); // (nobody reads from "")
                                                                                   // （"" からは誰も読まない）
    const gc = new GameCube(program ? Disc.none() : new Disc(file.read, file.ahead));
    const start = program ? (gc: GameCube) => bootProgram(gc, program) : boot;
    const jit = new CpuJit(gc.cpu, gc.mem);
    gc.runner = jit;
    jit.clock = () => performance.now(); // only for statistics: the core has no clock
                                         // 統計のためだけに使う。コアに時計はない
    await prepare(gc);
    start(gc);
    return new Session(gc, jit, file, pictures && new Drawing(gc, pictures), start);
  }

  /** The console is copied before this returns, so the game can go on at once. The images
   *  take a moment: the graphics chip has to finish what it was given before.
   *  本体の内容は、この関数が戻る前にコピーされる。だから、ゲームはすぐに続けられる。画像
   *  には少し時間がかかる。グラフィックスチップが、それまでに渡されたものを終えなければ
   *  ならないため。 */
  async save(): Promise<SavedState> {
    const core = this.gc.saveState();
    return { core, images: (await this.drawing?.save()) ?? new Uint8Array(0) };
  }
  load({ core, images }: SavedState): void {
    this.gc.loadState(core);
    this.drawing?.load(images);
  }

  /** Off and on again. It's done by loading a state: that of a second console, which has just
   *  been switched on. So the compiler and whoever draws can stay as they are. Cheats stay,
   *  too. `prepare` is the same as for start().
   *  電源を入れ直す。そのために、電源を入れたばかりの 2 台目の本体のステートを読み込む。
   *  こうすれば、コンパイラも描画側もそのまま使える。チートもそのまま残る。`prepare` は
   *  start()と同じ。 */
  powerOn(prepare: (gc: GameCube) => void): void {
    const fresh = new GameCube(this.gc.disc);
    if (this.drawing) fresh.parser.drawing = new PictureMaker(fresh.mem, fresh.parser);
    prepare(fresh);
    this.start(fresh);
    fresh.cheats.cheats = this.gc.cheats.cheats;
    this.load({ core: fresh.saveState(), images: new Uint8Array(0) });
  }

  /**
   * Compile the code that was hot the last time. That code relies on formats
   * for numbers which the game sets up when it starts, so the game runs up to
   * there: `run` has to run a field. Returns how many KB it was, and the time
   * in seconds, or null if nothing is known yet.
   *
   * Without this, all of it would be compiled while the game is running, each
   * piece at the moment when it's needed most.
   *
   * 前回よく実行されたコードをコンパイルする。このコードは、ゲームが起動時に
   * 設定する数値の形式に依存する。そのため、設定が終わるところまでゲームを
   * 動かす。`run` は 1 フィールドを実行する関数。コードの量（KB）とかかった時間
   * （秒）を返す。まだ何もわかっていなければ null。
   *
   * これをしないと、すべてがゲームの実行中に、それも最も必要になった瞬間に
   * コンパイルされることになる。
   */
  async compileAhead(run: () => void, progress: (text: string) => void): Promise<{ kb: number; seconds: number } | null> {
    const { jit } = this;
    const learned = await recall<Learned>(`${this.name}/code`);
    if (!learned) return null;
    const start = performance.now();
    // Two seconds are enough for a game to set itself up. If a format changes
    // later (one does in Melee, at field 327), jit/cpu.ts has a version of the
    // code for that one as well.
    // ゲームが設定を終えるには 2 秒あれば足りる。あとで形式が変わった場合
    // （スマブラ DX ではフィールド 327 で 1 つ変わる）は、jit/cpu.ts がその形式
    // 用のコードも別に持つ。
    for (let i = 0; !jit.hasFormats(learned) && i < 120; i++) run();
    for (const done of jit.compileAhead(learned)) {
      progress(`getting ready: the game's code, ${Math.floor(100 * done)}%`);
      await pause();
    }
    // An instruction has 4 bytes, so 256 of them are a KB.
    // 1 命令は 4 バイトなので、256 個で 1 KB になる。
    return { kb: jit.stats.instructions / 256, seconds: (performance.now() - start) / 1000 };
  }

  /** Call this before each field: waits until there is what it needs.
   *  各フィールドの前に呼ぶ。必要なものがそろうまで待つ。 */
  async ready(): Promise<void> {
    // Pictures can't be left out if drawing doesn't keep up: the next ones may
    // use a texture that was drawn in them. So the game has to wait.
    // 描画が追いつかなくても、画像を飛ばすことはできない。そこで描いた
    // テクスチャを、次の画像が使うかもしれないため。だからゲームのほうが待つ。
    if (this.drawing) await this.drawing.keepsUp();
    // Will the drive be done in this field? With a little more, as fields
    // don't end at the exact cycle.
    // このフィールドの間にドライブの読み込みが終わるか。フィールドはちょうどの
    // サイクルで終わるとは限らないので、少し長めに見る。
    if (this.gc.di.due < this.gc.now + 1.1 * FIELD_CYCLES) await this.file.ready();
  }

  /** Whether to time the graphics commands, for meters().
   *  グラフィックスコマンドの処理時間を計るかどうか。meters()のためのもの。 */
  set timed(on: boolean) {
    this.gc.clock = on ? this.jit.clock : null;
  }

  /** For the performance monitor. Times are in milliseconds.
   *  パフォーマンスモニター用。時間の単位はミリ秒。 */
  meters(): Meters {
    const { stats } = this.jit;
    return {
      pictures: this.drawing?.pictures ?? 0,
      graphics: this.gc.graphicsTime,
      compiled: stats.modules,
      compiling: stats.time,
      disc: this.file.waited,
    };
  }

  /** Call this now and then: writes down what was compiled.
   *  ときどき呼ぶ。コンパイルしたものを書き出す。 */
  remember(now: number): void {
    if (now - this.lists.at < REMEMBER) return;
    const { learned } = this.jit;
    if (learned.places.length > this.lists.places) void remember(`${this.name}/code`, learned);
    this.lists = { places: learned.places.length, at: now };
  }
}

/**
 * How many pictures may wait to be drawn?
 *
 * If drawing is always too slow, few: they'd only be seen later and later. But
 * some browsers can't compile a shader without everything else in that thread
 * waiting for it, half a second on a phone. The game isn't to blame for that,
 * and if it had to wait as well, the sound would break off. So then it may go
 * on, and drawing catches up afterwards.
 *
 * The difference: after being held up, drawing is faster than the game, and the
 * pile shrinks. When it's too slow, the pile only grows. How long there has been
 * a pile says nothing: catching up can take longer than the shader did.
 *
 * 描画を待つ画像を何枚まで許すか。
 *
 * 描画がいつも遅すぎるなら、少なくする。多くしても、見えるのがどんどん遅れる
 * だけ。しかしブラウザによっては、シェーダーのコンパイル中、そのスレッドのほか
 * の処理がすべて止まる。スマートフォンでは 0.5 秒かかることもある。これはゲーム
 * のせいではなく、ゲームまで待たせると音声が途切れてしまう。そこで、この場合は
 * ゲームを先に進め、描画はあとで追いつくようにする。
 *
 * 2 つの見分け方は次のとおり。一時的に止まっただけなら、そのあとの描画はゲーム
 * より速く、たまった画像は減っていく。描画が遅すぎるなら、増える一方になる。
 * 画像がたまっている時間の長さではわからない。追いつくのに、シェーダーの
 * コンパイルより長くかかることもあるため。
 */
export class Backlog {
  /** Pictures that were sent and aren't drawn yet. Drawing counts it up and
   *  down.
   *  送ったがまだ描かれていない画像の数。Drawing が増減させる。 */
  waiting = 0;
  /** When the pile last shrank, or began.
   *  たまった画像が最後に減った時刻、またはたまり始めた時刻。 */
  private since = NaN;
  /** The most pictures waiting since then. / それ以降の、待っている画像の最大数。 */
  private most = 0;
  /** The game waits until half of a full pile is drawn.
   *  上限までたまると、半分が描かれるまでゲームを待たせる。 */
  private full = false;
  /** How often this pile was full. / 今回たまり始めてから、上限に達した回数。 */
  private fills = 0;
  private strictUntil = -Infinity;

  /** May the game make another picture? Asked before each field, and again
   *  after each picture that was drawn while it waits. `now` is in
   *  milliseconds, on any clock.
   *  ゲームが次の画像を作ってよいか。各フィールドの前に調べ、待っている間は 1
   *  枚描かれるたびにもう一度調べる。`now` はミリ秒で、どの時計のものでもよい。 */
  hasRoom(now: number): boolean {
    if (this.waiting <= AHEAD) {
      this.since = NaN;
      this.full = false;
      this.fills = 0;
      return true;
    }
    if (this.full) {
      // It shrinks now because the game waits. That doesn't count.
      // いま減っているのは、ゲームが待っているから。減ったことには数えない。
      if (this.waiting > BURST / 2) return false;
      this.full = false;
      this.since = NaN;
    }
    if (Number.isNaN(this.since) || this.waiting <= this.most - SHRUNK) {
      this.since = now;
      this.most = this.waiting;
    }
    this.most = Math.max(this.most, this.waiting);
    if (this.waiting > BURST) {
      this.full = true;
      // Again, without having caught up in between: too slow.
      // 一度も追いつかないまま、また上限に達した。描画が遅すぎる。
      if (++this.fills > 1) this.strictUntil = now + STRICT;
    } else if (now - this.since > PATIENCE) this.strictUntil = now + STRICT;
    return !this.full && now >= this.strictUntil;
  }
}

/**
 * The game's end of the channel to who draws (render-worker.ts):
 *
 *   ->  Hello              which game it is, first of all
 *   <-  "ready"            its shaders are compiled
 *   ->  Sent               a picture
 *   <-  Buffers, "drawn"   it's drawn; with its arrays, if they weren't copies
 *   ->  Save               a save state needs some images
 *   <-  Saved              here they are
 *   ->  Load               a state was loaded: go on with these images
 *
 * 描画側（render-worker.ts）とのチャンネルの、ゲーム側の端。
 *
 *   ->  Hello              最初に送る。どのゲームか
 *   <-  "ready"            そのゲームのシェーダーのコンパイルが終わった
 *   ->  Sent               画像 1 枚
 *   <-  Buffers、"drawn"   描き終わった。配列がコピーでなければ、それも返す
 *   ->  Save               ステートセーブのために、画像の内容が必要になった
 *   <-  Saved              その内容
 *   ->  Load               ステートを読み込んだ。この画像を使って続ける
 */
export class Drawing {
  readonly maker: PictureMaker;
  /** For the next picture: which field it's from, and when that should have
   *  started (see Sent).
   *  次の画像のための値。どのフィールドのものかと、そのフィールドが始まるはず
   *  だった時刻（Sent を参照）。 */
  field = 0;
  began = NaN;
  /** How many the game has made so far. / ゲームがこれまでに作った画像の数。 */
  pictures = 0;
  /** Shaders from the last time are compiled.
   *  前回使われたシェーダーのコンパイルが終わると完了する。 */
  readonly prepared: Promise<void>;
  private readonly backlog = new Backlog();
  /** Lets keepsUp() go on, if it's waiting. / keepsUp()が待っていれば、先へ進ませる。 */
  private wake = (): void => {};
  /** Who is waiting for Saved, in the order in which they asked.
   *  Saved を待っている者。頼んだ順。 */
  private readonly saving: Array<(images: Uint8Array) => void> = [];

  constructor(gc: GameCube, private readonly port: MessagePort) {
    this.maker = new PictureMaker(gc.mem, gc.parser);
    this.maker.onPicture = (picture) => {
      this.pictures++;
      // Not copied, but handed over ("transferred"): afterwards, we don't have
      // the arrays any more. They come back when the picture is drawn, and are
      // used again, as making new ones for each picture would keep the browser
      // busy with cleaning up. They have room for big pictures, though, so when
      // many are waiting, better copy what's in them.
      // 配列はコピーせず、所有権ごと渡す（"transferred"）。渡したあと、こちらに
      // は残らない。画像を描き終わると戻ってくるので、また使う。画像ごとに新
      // しく作ると、ブラウザは後片付けに追われてしまう。ただし、配列は大きな
      // 画像も入る大きさなので、待っている画像が多いときは、中身だけをコピー
      // するほうがよい。
      const small = this.backlog.waiting++ > AHEAD;
      const { vertices, extras, indices, matrices, colours, blocks, records } = picture;
      if (small) this.maker.spare.push({ vertices, extras, indices, matrices, colours, blocks, records });
      const message: Sent = { picture: small ? trimmed(picture) : picture, field: this.field, began: this.began, small };
      // The second list says what is handed over. All else is copied.
      // 2 番目の引数は、所有権を渡すものの一覧。ほかはすべてコピーされる。
      port.postMessage(message, [...buffersOf(message.picture), ...picture.textures.map((t) => t.bytes.buffer)]);
    };
    this.prepared = new Promise((prepared) => {
      port.onmessage = (e: MessageEvent<Buffers | "drawn" | "ready" | Saved>) => {
        if (e.data === "ready") return prepared();
        if (e.data !== "drawn" && "saved" in e.data) {
          this.saving.shift()?.(e.data.saved);
          return;
        }
        this.backlog.waiting--;
        if (e.data !== "drawn") this.maker.spare.push(e.data);
        this.wake();
      };
    });
    gc.parser.drawing = this.maker;
    const hello: Hello = { game: gc.program };
    port.postMessage(hello);
  }

  /** Wait until there is room for another picture.
   *  次の画像を送れるようになるまで待つ。 */
  async keepsUp(): Promise<void> {
    while (!this.backlog.hasRoom(performance.now())) await new Promise<void>((resolve) => (this.wake = resolve));
  }

  /** For Session.save() and load(). Messages arrive in the order in which they were sent, so
   *  this comes after all pictures up to now, and before the next one.
   *  Session.save()と load()のためのもの。メッセージは送った順に届くので、これまでの画像
   *  の後、次の画像の前に処理される。 */
  save(): Promise<Uint8Array> {
    const message: Save = { save: this.maker.images };
    this.port.postMessage(message);
    return new Promise((resolve) => this.saving.push(resolve));
  }
  load(images: Uint8Array): void {
    const own = images.slice(); // may be a part of a bigger buffer, and that can't be handed over
                                // 大きなバッファの一部かもしれず、そのままでは渡せない
    const message: Load = { load: own, images: this.maker.images };
    this.port.postMessage(message, [own.buffer]);
  }
}
