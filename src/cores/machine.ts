/**
 * The interface to a console that the whole frontend is written against.
 *
 * Everything that uses it (the host loop, savestate slots, the TAS session, the
 * cheats UI, the plugin API, video and audio) is the same for all systems.
 * Everything behind it belongs to one machine. A core promises:
 *
 * - **Determinism**: the same ROM and the same inputs per frame give
 *   bit-identical execution (no time of day, no random numbers). TAS replay and
 *   the determinism specs rely on it.
 * - **Complete savestates**: saveState captures every bit that can change, and
 *   after loadState the machine continues exactly as it would have then.
 * - **Peeks without side effects**: peek() never disturbs the emulation.
 *   Debuggers, tracers and plugins call it whenever they like.
 *
 * フロントエンド全体が使う、ゲーム機の共通インターフェース。
 *
 * これを使う側（ホストのループ、ステートセーブのスロット、TAS のセッション、
 * チートの UI、プラグイン API、映像と音声）は、全機種で共通。これより奥は、
 * それぞれの機種に固有の部分になる。コアは次のことを保証する。
 *
 * - **決定性**: ROM とフレームごとの入力が同じなら、実行結果は 1 ビットも違わ
 *   ない（現在時刻も乱数も使わない）。TAS の再生と決定性のテストは、これを前提
 *   にしている。
 * - **完全なステートセーブ**: saveState は変化するものをすべて記録し、loadState
 *   の後は、保存したときとまったく同じように続きが進む。
 * - **副作用のない peek**: peek()は、エミュレーションにいっさい影響しない
 *   （デバッガ、トレーサ、プラグインが好きなときに呼ぶ）。
 */

import type { GameBoyChoice } from "./gameboy/model";
import type { Shades } from "./gameboy/ppu/palette";
import type { GbaChoice } from "./gba/hardware";
import type { N64Choice } from "./n64/library";
import type { Cheat, CheatEngine } from "./shared/cheats";

export type SystemId = "nes" | "snes" | "n64" | "gamecube" | "gameboy" | "gba";

/** Which controller, counted from 0. / 何番目のコントローラーか。0 から数える。 */
export type Player = 0 | 1 | 2 | 3;
export const PLAYERS: readonly Player[] = [0, 1, 2, 3];
/** Controllers that can be connected. The NES and SNES had adapters for
 *  more, which aren't emulated.
 *  つなげるコントローラーの数。NES（ファミコン）と SNES（スーパーファミコン）に
 *  は、数を増やすアダプタもあったが、エミュレートしていない。 */
export const PORTS: Readonly<Record<SystemId, number>> = {
  nes: 2, snes: 2, n64: 4, gamecube: 4, gameboy: 1, gba: 1,
};

/**
 * What the player can choose for a single game: how its cartridge saves, what
 * is in an N64's controllers, which Game Boy it runs on, or which BIOS a Game
 * Boy Advance has. Each console reads only its own part, and leaves what isn't
 * chosen as the game had it.
 *
 * ゲームごとにプレイヤーが選べるもの。カートリッジのセーブ方法、N64 の
 * コントローラーに挿すもの、ゲームボーイのどちらの本体で動かすか、ゲームボーイ
 * アドバンスの BIOS。それぞれのゲーム機は自分に関係する部分だけを読み、選ばれて
 * いないものは、ゲームが想定するとおりにする。
 */
export interface HardwareChoice extends N64Choice, GameBoyChoice, GbaChoice {}

/** Which byte of a bigger number comes first in memory: the low one ("little")
 *  or the high one ("big"). The 6502, 65816, SM83 and ARM7TDMI are
 *  little-endian, the VR4300 and Gekko big-endian.
 *  複数バイトの数で、メモリの先頭に来るのがどちらのバイトか。下位なら"little"、
 *  上位なら"big"。6502、65816、SM83、ARM7TDMI はリトルエンディアン、VR4300 と
 *  Gekko はビッグエンディアン。 */
export const BYTE_ORDER: Readonly<Record<SystemId, "little" | "big">> = {
  nes: "little", snes: "little", n64: "big", gamecube: "big", gameboy: "little", gba: "little",
};

/** What the page offers, but not every console has (yet): savestates, recording
 *  and playing movies, cheat codes, picture filters, and timing a game's frames
 *  ("Measure speed"). Buttons for what is missing aren't shown, or are grey.
 *  ページにあるが、すべての機種が（まだ）対応しているわけではない機能:
 *  ステートセーブ、ムービーの記録と再生、チートコード、画面フィルタ、ゲームの
 *  フレームにかかる時間の計測（「Measure speed」）。対応していない機能のボタン
 *  は、表示しないか、灰色にする。 */
export type Feature = "states" | "movies" | "cheats" | "filters" | "measuring";

/**
 * Read-only views of PPU graphics memory, for plugins that draw the game's own
 * tiles (e.g. an auto-tracker that takes the item icons from VRAM, so that it
 * doesn't have to ship copyrighted art). They have the shape of the SNES PPU's
 * memory; systems without an equivalent return null from gfxView().
 *
 * PPU のグラフィックス用メモリを読み取り専用で見せる。ゲーム自身のタイルを描く
 * プラグインのためのもの（例えば、アイテムのアイコンを VRAM から取り出す
 * オートトラッカー。著作権のある絵を配布せずに済む）。形は SNES の PPU に合わせ
 * てあり、相当するものがない機種では、gfxView()が null を返す。
 */
export interface GfxView {
  /** SNES VRAM: 0x8000 16-bit words (two bitplane bytes per word).
   *  SNES の VRAM: 16 ビットのワードが 0x8000 個（1 ワードにビットプレーン 2 枚
   *  分のバイト）。 */
  readonly vram: Uint16Array;
  /** SNES CGRAM: 256 palette entries in BGR555.
   *  SNES の CGRAM: パレットの 256 色（BGR555）。 */
  readonly cgram: Uint16Array;
}

/**
 * Totals for the performance monitor (src/web/monitor.ts), by name. They only
 * go up, so that whoever wants to know what happened in some second or frame
 * reads them before and after, and subtracts.
 *
 * They describe the emulator at work, not the console. So nothing in a core may
 * depend on them, and they don't belong in savestates.
 *
 * パフォーマンスモニター（src/web/monitor.ts）のための累計。名前で引く。値は増え
 * る一方なので、ある 1 秒間や 1 フレームの間のことを知りたければ、前と後に読ん
 * で引き算をする。
 *
 * これらが表すのはエミュレーターの働きぶりで、ゲーム機の状態ではない。そのため、
 * コアの動作がこの値に左右されてはならず、ステートセーブにも含めない。
 */
export type Meters = Readonly<Record<string, number>>;

/**
 * What the page and plugins can do with a console, whichever thread it runs
 * on. Consoles on the page are Machines (below); the N64 and the GameCube run
 * in a worker, and something on the page stands in for them with just this
 * much (src/web/remote-n64.ts, src/web/gamecube/remote-gamecube.ts).
 *
 * どのスレッドで動いているかに関係なく、ページとプラグインがゲーム機に対して
 * できること。ページのスレッドで動く機種は、下の Machine そのもの。N64 と
 * ゲームキューブはワーカーで動き、ページ側では、これだけを備えた代理の
 * オブジェクトが窓口になる（src/web/remote-n64.ts、
 * src/web/gamecube/remote-gamecube.ts）。
 */
export interface MachineHandle {
  readonly system: SystemId;
  /** Features that are missing. / 対応していない機能。 */
  readonly lacks?: ReadonlySet<Feature>;

  /** Size of the output in pixels. It is constant for NES/SNES, but may change
   *  between frames on systems whose video output can switch modes while
   *  running (the N64's VI switches between framebuffers 320 and 640 pixels
   *  wide). The host therefore checks it again after every frame it has shown.
   *  `framebuffer` always has the current size.
   *  出力画像のピクセル数。NES/SNES では一定。動作中に映像モードを切り替え
   *  られる機種では、フレームの間に変わることがある（N64 の VI は、幅 320 と幅
   *  640 のフレームバッファを切り替える）。そのため、ホストは 1 フレーム表示
   *  するたびに調べ直す。`framebuffer` の大きさは、いつも今の値と一致している。 */
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** Shape of the picture, width / height, if it isn't that of the pixel
   *  grid: the N64 stretches whatever it rendered over a 4:3 screen.
   *  画面の縦横比（幅 / 高さ）。ピクセル数の比と違う場合だけ使う。N64 は、描い
   *  た画像の大きさに関係なく、4:3 の画面いっぱいに引き伸ばす。 */
  readonly displayAspect?: number;
  /** For consoles with an LCD of their own instead of a TV set: the colour
   *  between its dots, as ABGR. Filters draw it (src/web/filters.ts).
   *  テレビではなく自前の液晶画面を持つ機種用: ドットの間の色（ABGR）。画面
   *  フィルタが描く（src/web/filters.ts）。 */
  readonly lcdGap?: number;
  /** ABGR32 pixels, screenWidth*screenHeight, rewritten as frames render.
   *  Null: the console's pictures never come to the page as pixels, but are
   *  drawn by the graphics chip, on a canvas of their own.
   *  ABGR32 のピクセルが screenWidth*screenHeight 個。フレームを描くにつれて
   *  書き換わる。null なら、画像はピクセルとしてページに届かず、
   *  グラフィックスチップが専用の canvas に描く。 */
  readonly framebuffer: Uint32Array | null;

  /** Nominal video frame rate in Hz (NES/SNES ≈60.0988, N64 ≈60 or 50). The
   *  host uses it in its fallback loop, which is paced by time. The main loop
   *  is paced by the audio and never needs it.
   *  映像の公称フレームレート（Hz）。NES/SNES は約 60.0988、N64 は約 60 または
   *  50。ホストが、時計に合わせて進む予備のループで使う。普段のループは音声に
   *  合わせて進むので、この値を使わない。 */
  nominalFps(): number;

  readonly cheats: CheatEngine;

  /** Frames since power-on. / 電源投入からのフレーム数。 */
  frameCount(): number;
  /** Soft reset (console button). / ソフトリセット（本体のボタン）。 */
  reset(): void;

  /** Set a pad's buttons for the coming frames. What each bit means depends on
   *  the system (see buttonTable). Values wider than 8 bits are fine. `more`:
   *  what doesn't fit into the first number, on the GameCube.
   *  これからのフレームで使う、パッドのボタンを設定する。各ビットの意味は機種
   *  によって違う（buttonTable を参照）。8 ビットより大きい値でもよい。`more`
   *  は、ゲームキューブで最初の数値に入りきらない分。 */
  setButtons(player: number, buttons: number, more?: number): void;
  getButtons(player: number): number;
  /** Human name → bit value for this system's pad (plugin/UI use).
   *  ボタンの名前 → この機種のパッドでのビット値（プラグインと UI 用）。 */
  buttonTable(): Readonly<Record<string, number>>;

  /** Side-effect-free read of the CPU-visible address space.
   *  CPU から見えるアドレス空間を、副作用なしで読む。 */
  peek(addr: number): number;
  /** Plugin-facing write, restricted to "safe" RAM regions per system.
   *  プラグイン用の書き込み。機種ごとに、書いても「安全な」RAM の範囲に限る。 */
  pokeRam(addr: number, value: number): void;

  /** Read-only PPU graphics memory for plugins, or null when the system doesn't
   *  expose it (NES). These are the arrays the PPU itself uses, so only read
   *  them.
   *  プラグイン用の、PPU のグラフィックスメモリ（読み取り専用）。対応していない
   *  機種（NES）では null。PPU が実際に使っている配列そのものなので、読むだけ
   *  にして、書き込まないこと。 */
  gfxView(): GfxView | null;

  /** From another thread the state takes a moment to arrive. Give it back to
   *  loadState as it is: no need to wait for it first.
   *  別のスレッドからだと、ステートが届くまで少し時間がかかる。届くのを待たず
   *  に、そのまま loadState に渡してよい。 */
  saveState(): Uint8Array | Promise<Uint8Array>;
  loadState(data: Uint8Array | Promise<Uint8Array>): void | Promise<void>;

  /** Persistent cartridge RAM (null when the cart has none). On the N64
   *  also what is on the Controller Paks, once a game has used one.
   *  カートリッジの、電源を切っても消えない RAM（なければ null）。N64 では、
   *  ゲームがコントローラパックを一度でも使っていれば、その内容も含む。 */
  batteryRam(): Uint8Array | null;
  /** What this console is made of, if that isn't the same for every game; and
   *  what the emulator would choose for this one.
   *  このゲーム機の構成。どのゲームでも同じとは限らない機種にだけある。soldWith
   *  は、エミュレーターがこのゲームに選ぶ構成。 */
  readonly hardware?: HardwareChoice;
  readonly soldWith?: HardwareChoice;
  /** `hardware` as a line of text, for movies: the same input only does the
   *  same thing on the same console. parseHardware() in factory.ts reads it.
   *  `hardware` を 1 行の文字列にしたもの。ムービーに書き込む。同じ入力が同じ
   *  結果になるのは、同じ構成のゲーム機だけだから。factory.ts の
   *  parseHardware()が読む。 */
  readonly hardwareText?: string;
  /** Which controllers are shaking, a bit for each player. A motor in a Game
   *  Boy cartridge counts as player 1's.
   *  振動しているコントローラー。プレイヤーごとに 1 ビット。ゲームボーイの
   *  カートリッジに入っているモーターは、プレイヤー 1 のものとして扱う。 */
  readonly rumble?: number;
  /** Parse a cheat code in one of this system's formats. Throws if it isn't
   *  one.
   *  この機種の書き方のチートコードを解釈する。そうでなければ例外を投げる。 */
  parseCheatInput(input: string, label?: string): Cheat;
  /** Short status-bar text ("mapper 4", "LoROM + SRAM"...).
   *  ステータスバーに出す短い文字列（"mapper 4"、"LoROM + SRAM"など）。 */
  statusText(): string;

  /** What there is to say about the work so far. Which names there are is up
   *  to the console: see each core.
   *  これまでの処理についての累計。どんな名前があるかは機種によって違うので、
   *  それぞれのコアを参照。 */
  meters(): Meters;
}

/** The console itself. / ゲーム機そのもの。 */
export interface Machine extends MachineHandle {
  readonly framebuffer: Uint32Array;
  /** Run exactly one video frame, the unit in which TAS movies and determinism
   *  are defined.
   *  映像の 1 フレーム分だけ実行する。TAS ムービーも決定性も、このフレーム単位
   *  で考える。 */
  runFrame(): void;

  saveState(): Uint8Array;
  loadState(data: Uint8Array): void;

  setSampleRate(hz: number): void;
  /** Take the sound made since the last call. Returns how many values that
   *  is: in stereo, left and right take turns.
   *  前回の呼び出しの後に作られた音を受け取る。戻り値は値の個数。ステレオでは、
   *  左と右が交互に並ぶ。 */
  drainSamples(out: Float32Array): number;
  readonly stereo?: boolean;

  /** Restore what batteryRam() was in an earlier session. Ignored if it
   *  isn't from the same kind of cartridge.
   *  以前のセッションで batteryRam()が返した内容を元に戻す。同じ種類の
   *  カートリッジのものでなければ無視する。 */
  loadBattery(saved: Uint8Array): void;

  /** For a cartridge with a clock in it: what time it really is, in seconds
   *  since 1970. The clock then catches up with that. A core never asks for
   *  the time by itself, and nobody tells it during a movie, so that those play
   *  back exactly.
   *
   *  `now` is the same everywhere in the world. `ahead`: how many seconds the
   *  clocks on the walls here are ahead of it, which depends on the time zone.
   *  A Game Boy cartridge only counts how much time has passed, so it needs no
   *  more than `now`. The one of the Game Boy Advance shows date and time.
   *
   *  時計のあるカートリッジ用。実際の時刻を、1970 年からの秒数で渡す。時計は
   *  そこまで追いつく。コアが自分から時刻を尋ねることはない。ムービーの間は誰も
   *  伝えないので、正確に再生できる。
   *
   *  `now` は世界中どこでも同じ値。`ahead` は、この土地の壁の時計がそれより何秒
   *  進んでいるかで、時間帯によって決まる。ゲームボーイのカートリッジは、経過し
   *  た時間を数えるだけなので、`now` だけで足りる。ゲームボーイアドバンスのもの
   *  は、日付と時刻を示す。 */
  setWallClock?(now: number, ahead: number): void;

  /** The first Game Boy only: how its four shades look. The game can't tell.
   *  初代ゲームボーイだけ。4 段階の濃さをどんな色で表示するか。ゲームからはわ
   *  からない。 */
  setShades?(shades: Shades): void;

  /** For consoles whose meters() include times, in milliseconds. A core must
   *  not look at a clock, so whoever wants times has to give it one. It is only
   *  used for measuring. null, the default: the times stand still.
   *  meters()に時間（ミリ秒）が含まれる機種用。コアは時計を見てはならないので、
   *  時間を知りたい側が時計を渡す。使うのは計測だけ。標準の null なら、時間の値
   *  は変わらない。 */
  stopwatch?: (() => number) | null;

  /** Fast mode, for consoles that have one: how many pictures in a row may
   *  be left out to save time. 0, the default, is exact.
   *  高速モードのある機種用: 時間を節約するために、続けて何枚まで画像を省いて
   *  よいか。標準の 0 なら正確に動く。 */
  skipPictures?(max: number): void;
}
