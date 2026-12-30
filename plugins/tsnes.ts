/**
 * The plugin API: everything a plugin can work with, as types.
 *
 * A plugin is an ES module whose default export looks like this:
 *
 *   import type { Plugin } from "./tsnes";
 *
 *   export default {
 *     name: "My Tracker",
 *     setup(api) {
 *       const text = api.ui.el("div");
 *       api.ui.panel.append(text);
 *       return {
 *         onFrame() {
 *           text.textContent = `${api.mem.read(0x075a)} lives`;
 *         },
 *       };
 *     },
 *   } satisfies Plugin;
 *
 * `satisfies` checks the object, and also tells TypeScript what `api` is. The
 * import disappears when the plugin is compiled, because it only has types.
 *
 * This file imports nothing, so it also works as a copy in another project.
 * docs/PLUGINS.md explains how to write, compile and load a plugin.
 *
 * The rules of this API:
 *
 * - Reading never changes what the emulation does. `mem.read` uses the bus's
 *   peek, which has no side effects, so a tracker that keeps reading the memory
 *   around $2002 can't clear the vblank flag or clock a mapper.
 * - Writing is limited to RAM and the cartridge's save RAM, which is what
 *   practice tools need. Registers can't be written.
 * - Everything that matters to a TAS goes through the recorder. Input overrides
 *   are applied before the movie records the frame, and state handles carry
 *   their movie frame, so that loading one while recording is a proper
 *   re-record. A bot that plays the game writes a valid .fm2.
 *
 * Plugins run as ordinary page JavaScript and may do anything the page may do,
 * like Lua scripts in desktop emulators. Load only code you trust.
 *
 * プラグイン API。プラグインから使える機能を、すべて型として書いたもの。
 *
 * プラグインは ES モジュールで、default export は上の例のような形にする。
 *
 * `satisfies` を付けると、オブジェクトの形が検査され、`api` の型も TypeScript に
 * 伝わる。import しているのは型だけなので、コンパイルすると消える。
 *
 * このファイルは何も import していないので、別のプロジェクトにコピーしても使え
 * る。プラグインの書き方、コンパイル、読み込みについては docs/PLUGINS.ja.md を
 * 参照。
 *
 * この API の決まり:
 *
 * - 読み取りがエミュレーションに影響することは決してない。`mem.read` はバスの
 *   peek を使い、副作用がない。そのため、トラッカーが $2002 の周辺を読み続けて
 *   も、VBlank フラグが消えたり、マッパーのクロックが進んだりはしない。
 * - 書き込めるのは RAM とカートリッジのセーブ用 RAM だけ。練習用ツールに必要な
 *   のはこの範囲で、レジスタには書き込めない。
 * - TAS に影響するものは、すべて記録の仕組みを通る。入力の上書きは、ムービーが
 *   そのフレームを記録する前に適用される。ステートのハンドルはムービーの
 *   フレーム番号を持っているので、記録中に読み込むと正しく録り直しになる。
 *   ゲームを操作するボットからは、有効な .fm2 ファイルができる。
 *
 * プラグインはページの普通の JavaScript として動き、ページにできることは何でも
 * できる。デスクトップのエミュレーターで動く Lua スクリプトと同じ。信頼できる
 * コードだけを読み込むこと。
 */

/** What a plugin module exports as its default.
 *  プラグインのモジュールが default export するもの。 */
export interface Plugin {
  /** Shown on the plugin's card, and the namespace of `api.storage`.
   *  プラグインのカードに表示される。`api.storage` の名前空間にもなる。 */
  name: string;
  /** A tooltip on the name. / 名前に付くツールチップ。 */
  description?: string;
  /**
   * Runs each time the plugin is switched on. Build the panel here and return
   * the hooks. Keep state in local variables: they are new every time, so
   * nothing is left over from before. There may not be a ROM yet.
   *
   * It may be async. No hook is called before it is done.
   *
   * プラグインが有効になるたびに実行される。ここでパネルを作り、フックを返す。
   * 状態はローカル変数に入れるとよい。毎回新しく作られるので、前の状態が残る
   * ことはない。まだ ROM がない場合もある。
   *
   * async にしてもよい。終わるまで、フックは 1 つも呼ばれない。
   */
  setup(api: PluginApi): PluginHooks | void | Promise<PluginHooks | void>;
}

/** What `setup` returns: functions that the emulator calls. All are optional. If
 *  one throws, the plugin is disabled and its card shows the error.
 *  `setup` が返すもの。エミュレーターが呼び出す関数で、どれも省略できる。例外が
 *  起きると、プラグインは無効になり、カードにエラーが表示される。 */
export interface PluginHooks {
  /** A ROM was loaded, or loaded again. Also called right after `setup` if one
   *  is already running.
   *  ROM が読み込まれた（読み込み直しも含む）。すでに動いている ROM があれば、
   *  `setup` の直後にも呼ばれる。 */
  onRomLoad?(): void;

  /** After every emulated frame: about 60 times per second, and several hundred
   *  in fast-forward. The console stands still meanwhile, so keep it short.
   *  1 フレームのエミュレーションが終わるたびに呼ばれる。毎秒約 60 回、早送り中
   *  は数百回になる。その間ゲーム機は止まっているので、処理は短くすること。 */
  onFrame?(): void;

  /** The player loaded a savestate, so memory has changed without a frame. A
   *  tracker that shows memory can update here, and is then right while the game
   *  is paused, too. Not called for the plugin's own `api.state.load`.
   *  プレイヤーがステートセーブを読み込んだ。フレームが進まないまま、メモリの内
   *  容が変わっている。メモリの値を表示するトラッカーがここで更新すれば、一時停
   *  止中も正しい表示になる。プラグイン自身の `api.state.load` では呼ばれない。 */
  onStateLoad?(): void;

  /**
   * Draw over the game's picture: hitboxes, labels, a practice display. Called
   * after `onFrame`, once for each picture that is shown. While the game is
   * paused, also after a click in the panel, and if the picture moves on the
   * page.
   *
   * `g` is an empty canvas each time. Its unit is one pixel of the game, and
   * (0, 0) is the top left corner of the picture, which is `width` by `height`
   * pixels (the NES: 256x240, of which the page may cut off 8 rows at the top
   * and bottom). Behind it are the display's own pixels, so text is sharp.
   *
   * ゲームの画像の上に描く。当たり判定、文字、練習用の表示など。表示される画像
   * 1 枚につき 1 回、`onFrame` の後に呼ばれる。一時停止中は、パネルがクリックさ
   * れたときと、ページ上での画像の位置が変わったときにも呼ばれる。
   *
   * `g` は毎回、空の canvas。単位はゲームの 1 ピクセルで、(0, 0)は画像の左上に
   * あたる。画像の大きさは `width`×`height` ピクセル（NES では 256x240。上下 8 行
   * ずつは、ページの設定で隠れることがある）。実際にはディスプレイのピクセルで
   * 描かれるので、文字もくっきり見える。
   */
  onDraw?(g: CanvasRenderingContext2D, width: number, height: number): void;
}

export type System = "nes" | "snes" | "n64" | "gamecube" | "gameboy" | "gba";

/** Which controller, counted from 0. The N64 and GameCube have four, the NES and
 *  SNES two, the Game Boy and the Game Boy Advance one.
 *  何番目のコントローラーか。0 から数える。N64 とゲームキューブは 4 つ、NES と
 *  SNES は 2 つ、ゲームボーイとゲームボーイアドバンスは 1 つ。 */
export type Player = 0 | 1 | 2 | 3;

/** The names of all buttons, of all consoles. (GameShark is the button on the
 *  N64's cheat cartridge.)
 *  すべてのゲーム機のボタンの名前。（GameShark は、N64 のチート用カートリッジに
 *  あるボタン。） */
export type ButtonName =
  | "A" | "B" | "X" | "Y" | "Z" | "L" | "R" | "Start" | "Select"
  | "Up" | "Down" | "Left" | "Right"
  | "CUp" | "CDown" | "CLeft" | "CRight" | "GameShark";

/** Handle for a savestate. Plugins shouldn't look into it. It remembers the
 *  position in the movie, so that the movie still fits after loading it
 *  (loading during recording = re-record).
 *  ステートセーブのハンドル。プラグインは中身を見ないこと。ムービーの位置も覚え
 *  ているので、読み込んだ後もムービーと食い違わない（記録中に読み込むと録り直し
 *  になる）。 */
export interface StateHandle {
  /** On the N64, which runs on another thread, a promise for it.
   *  別のスレッドで動く N64 では、データの Promise になる。 */
  readonly data: Uint8Array | Promise<Uint8Array>;
  readonly movieFrame: number;
}

export interface Cheat {
  /** The code as it was typed. / 入力したままのコード。 */
  readonly source: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly address: number;
  readonly value: number;
  /** Only patch if the cartridge returns this. Null: always.
   *  カートリッジがこの値を返したときだけ差し替える。null なら常に。 */
  readonly compare: number | null;
}

/** What `ui.el` can set: the element's properties, and its style as CSS text.
 *  `ui.el` で設定できるもの。要素のプロパティと、CSS の文字列で書いたスタイル。 */
export type Attributes<K extends keyof HTMLElementTagNameMap> =
  Partial<Omit<HTMLElementTagNameMap[K], "style">> & { style?: string };

export interface PluginUi {
  /** The plugin's own DOM container in the plugins column. It is empty when
   *  `setup` runs, and is thrown away when the plugin is switched off.
   *  プラグインの列にある、このプラグイン専用の DOM 要素。`setup` の時点では空
   *  で、プラグインを無効にすると捨てられる。 */
  readonly panel: HTMLElement;
  /** Make an element, with properties and children:
   *  ui.el("div", { className: "plugin-kv" }, "text", anotherElement)
   *  プロパティと子要素を指定して、要素を作る。 */
  el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attributes?: Attributes<K>,
    ...children: (Node | string)[]
  ): HTMLElementTagNameMap[K];
  /** True in the phone UI: the panel is a small fixed box (roughly
   *  300x370 px) used by touch. Fit inside it; don't rely on hover.
   *  スマートフォン用の画面では true。パネルは大きさの決まった小さな枠（およそ
   *  300x370 px）で、タッチで操作する。この中に収め、ホバーを前提にしないこと。 */
  readonly compact: boolean;
  /** Append a line to the plugin's log area, which is made when it is needed.
   *  プラグインのログ欄に 1 行追加する（欄は必要になったときに作られる）。 */
  log(message: string): void;
}

export interface PluginApi {
  readonly version: 2;
  /** The console that is running, or null before a ROM loads.
   *  動いているゲーム機。ROM が読み込まれる前は null。 */
  system(): System | null;
  /** Frames since power-on of the current console.
   *  今のゲーム機の、電源投入からのフレーム数。 */
  frame(): number;
  romName(): string;
  /** A fingerprint of the game. It stays the same if the file is renamed.
   *  ゲームを見分けるための値。ファイルの名前を変えても変わらない。 */
  romHash(): string;
  isPaused(): boolean;

  mem: {
    /** Read a byte from the CPU's bus, without side effects (NES: 16-bit
     *  address; SNES: 24-bit, e.g. 0x7E0010 = WRAM; N64: 32-bit; Game Boy:
     *  16-bit, with a bank in front if you like, e.g. 0x3D123; Game Boy
     *  Advance: 32-bit, e.g. 0x03000000 = fast RAM). 0 before a ROM loads.
     *  CPU のバスから 1 バイト読む。副作用はない（NES は 16 ビットのアドレス。
     *  SNES は 24 ビットで、たとえば 0x7E0010 は WRAM。N64 は 32 ビット。ゲーム
     *  ボーイは 16 ビットで、0x3D123 のように前にバンク番号を付けてもよい。
     *  ゲームボーイアドバンスは 32 ビットで、たとえば 0x03000000 は速いほうの
     *  RAM）。ROM が読み込まれる前は 0 を返す。 */
    read(addr: number): number;
    /** Two bytes as one number, unsigned, in the byte order of the console's
     *  CPU: the high byte comes first on the N64 and GameCube, and the low byte
     *  on all others.
     *  2 バイトを 1 つの符号なしの数として読む。バイトの順序は、そのゲーム機の
     *  CPU と同じ。N64 とゲームキューブでは上位バイトが先、ほかの機種では下位
     *  バイトが先。 */
    read16(addr: number): number;
    /** The same with four bytes. / 同じことを 4 バイトで行う。 */
    read32(addr: number): number;
    readRange(addr: number, length: number): Uint8Array;
    /** Write a byte to RAM or save RAM (NES: $0000-$1FFF and $6000-$7FFF).
     *  Registers and ROM can't be written, on purpose; use cheats for patches.
     *  RAM かセーブ用 RAM に 1 バイト書き込む（NES では $0000-$1FFF と
     *  $6000-$7FFF）。レジスタと ROM には、意図的に書き込めないようにしてある。
     *  ROM を書き換えたいときはチートを使う。 */
    write(addr: number, value: number): void;
  };

  input: {
    /** The state of a pad right now: keyboard and gamepad together, or what
     *  replaced them.
     *  コントローラーの今の状態。キーボードとゲームパッドを合わせたもの。上書き
     *  されていれば、その値になる。 */
    get(player: Player): number;
    /** Override a pad's input for the next frame. It lasts for that frame only;
     *  to hold a button, call this in every onFrame. Recorded into movies when
     *  recording.
     *  次のフレームの、コントローラーの入力を上書きする。効くのはその 1
     *  フレームだけなので、押し続けるには onFrame で毎回呼ぶ。記録中はムービー
     *  にも記録される。 */
    setNext(player: Player, buttons: number): void;
    /** The bit of each button: `BUTTON.Right | BUTTON.A`. Only those that the
     *  console has are in here. Others are undefined, which counts as 0 when
     *  combined with `|`. Empty before a ROM loads.
     *  各ボタンのビット。`BUTTON.Right | BUTTON.A` のように使う。入っているのは
     *  そのゲーム機にあるボタンだけ。ほかは undefined で、`|` で組み合わせると 0
     *  として扱われる。ROM が読み込まれる前は空。 */
    readonly BUTTON: Readonly<Record<ButtonName, number>>;
  };

  /**
   * The PPU's graphics memory, read-only: the tiles and palette that the game
   * has decompressed. With it, a tracker can draw the game's own art, such as
   * icons from VRAM, and doesn't have to bring any along. `available` is true
   * only while a SNES game is loaded; otherwise, reads return 0.
   *
   * PPU のグラフィックメモリ（読み取り専用）。ゲームが展開したタイルとパレット
   * が入っている。これを使えば、トラッカーは絵を同梱しなくても、VRAM にある
   * アイコンなど、ゲーム自身の絵を描ける。`available` が true になるのは、SNES
   * のゲームが読み込まれている間だけ。それ以外では、読むと 0 が返る。
   */
  gfx: {
    readonly available: boolean;
    /** SNES VRAM word at a 15-bit word address (two bitplane bytes).
     *  SNES の VRAM を、15 ビットのワードアドレスで 1 ワード読む
     *  （ビットプレーン 2 枚分のバイト）。 */
    vram(wordAddr: number): number;
    /** Palette entry (SNES: CGRAM, 15-bit BGR555).
     *  パレットの 1 色（SNES: CGRAM、15 ビットの BGR555）。 */
    cgram(index: number): number;
  };

  cheats: {
    /** Game Genie code or hex "AAAA:VV" / "AAAA?CC:VV"; on the N64, GameShark
     *  codes; on the Game Boy, all of these; on the Game Boy Advance, codes for
     *  CodeBreaker, GameShark or Action Replay, or "AAAAAAAA:VV"; on the
     *  GameCube, all lines of a Gecko or Action Replay code. Returns its index.
     *  Throws if it can't be read.
     *  Game Genie のコード、または 16 進数の"AAAA:VV"か"AAAA?CC:VV"。N64 では
     *  GameShark のコード。ゲームボーイでは、そのどれでもよい。ゲームボーイ
     *  アドバンスでは CodeBreaker、GameShark、Action Replay のコードか
     *  "AAAAAAAA:VV"。ゲームキューブでは Gecko コードか Action Replay のコードの
     *  すべての行。番号を返す。読み取れなければ例外を投げる。 */
    add(code: string, label?: string): number;
    removeAt(index: number): void;
    toggle(index: number, enabled: boolean): void;
    list(): readonly Cheat[];
  };

  tas: {
    mode(): "idle" | "recording" | "playing";
    movieFrame(): number;
    movieLength(): number;
    rerecords(): number;
    /** Start recording from power-on (resets the console).
     *  電源投入から記録を始める（ゲーム機はリセットされる）。 */
    record(): void;
    stop(): void;
    playFm2(text: string): void;
    exportFm2(): string;
  };

  state: {
    /** Instant in-memory snapshot (also bookmarks the movie position).
     *  メモリ上にスナップショットを即座に取る（ムービーの位置も覚える）。 */
    save(): StateHandle;
    /** Restore a snapshot; during recording this truncates the movie
     *  back to the handle's frame (a re-record), keeping it valid.
     *  スナップショットを復元する。記録中の場合は、ムービーをハンドルのフレーム
     *  まで切り詰める（録り直し）ので、ムービーは有効なまま保たれる。 */
    load(handle: StateHandle): void;
  };

  emu: {
    pause(): void;
    resume(): void;
    frameAdvance(): void;
    /** 1 is normal speed. / 1 が普通の速さ。 */
    setSpeed(speed: number): void;
    reset(): void;
  };

  /** A small store that survives closing the page. Values are kept as JSON, and
   *  each plugin has its own. TypeScript can't know what is in there:
   *  storage.get<number[]>("list") is a claim, not a check.
   *  ページを閉じても残る、小さな保存領域。値は JSON として保存され、プラグイン
   *  ごとに分かれている。中身の型は TypeScript にはわからない。
   *  storage.get<number[]>("list")と書いても、検査されるわけではない。 */
  storage: {
    get<T>(key: string): T | undefined;
    set(key: string, value: unknown): void;
  };

  ui: PluginUi;

  /** Have something undone when the plugin is switched off or removed, or fails:
   *  timers, listeners on the window. The panel goes away by itself.
   *  プラグインが無効になるとき、取り除かれるとき、エラーで止まるときに実行する
   *  後片付けを登録する。タイマーや、window に付けたイベントリスナーなど。パネル
   *  はひとりでに消える。 */
  onCleanup(fn: () => void): void;
}
