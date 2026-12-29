/**
 * The plugin API: what users' scripts can work with.
 *
 * A plugin is a plain ES module (see manager.ts for loading) whose default
 * export looks like this:
 *
 *   export default {
 *     name: "My Tracker",
 *     onLoad(api)    {...},   // activated (panel exists; ROM may not)
 *     onRomLoad(api) {...},   // a ROM was (re)loaded
 *     onFrame(api)   {...},   // after every emulated frame
 *     onUnload(api)  {...},   // disabled or removed
 *   }
 *
 * Its rules:
 *
 * - Reading never changes what the emulation does. `mem.read` uses the bus's
 *   peek, which has no side effects, so a tracker that keeps reading the memory
 *   around $2002 can't clear the vblank flag or clock a mapper.
 * - Writing is limited to RAM and the cartridge's PRG-RAM, which is what
 *   practice tools need. Registers can't be written.
 * - Everything that matters to a TAS goes through the recorder. Input overrides
 *   are applied before the movie records the frame, and state handles carry
 *   their movie frame, so that loading one while recording is a proper
 *   re-record. A bot that plays the game writes a valid .fm2.
 *
 * Plugins run as ordinary page JavaScript and may do anything the page may do,
 * like Lua scripts in desktop emulators. Load only code you trust.
 *
 * プラグイン API。ユーザーのスクリプトから使える機能をまとめたもの。
 *
 * プラグインは普通の ES モジュール（読み込み方は manager.ts を参照）で、default
 * export は次のような形にする。
 *
 *   export default {
 *     name: "My Tracker",
 *     onLoad(api)    {...},   // 有効化（パネルあり、ROM はまだの場合も）
 *     onRomLoad(api) {...},   // ROM が読み込まれた（読み込み直しも含む）
 *     onFrame(api)   {...},   // 1 フレームのエミュレーションが終わるたび
 *     onUnload(api)  {...},   // 無効にされたか、削除された
 *   }
 *
 * この API の決まり:
 *
 * - 読み取りがエミュレーションに影響することは決してない。`mem.read` はバスの
 *   peek を使い、副作用がない。そのため、トラッカーが $2002 の周辺を読み続けて
 *   も、VBlank フラグが消えたり、マッパーのクロックが進んだりはしない。
 * - 書き込めるのは RAM とカートリッジの PRG-RAM だけ。練習用ツールに必要なのは
 *   この範囲で、レジスタには書き込めない。
 * - TAS に影響するものは、すべて記録の仕組みを通る。入力の上書きは、ムービーが
 *   そのフレームを記録する前に適用される。ステートのハンドルはムービーの
 *   フレーム番号を持っているので、記録中に読み込むと正しく録り直しになる。
 *   ゲームを操作するボットからは、有効な .fm2 ファイルができる。
 *
 * プラグインはページの普通の JavaScript として動き、ページにできることは何でも
 * できる。デスクトップのエミュレーターで動く Lua スクリプトと同じ。信頼できる
 * コードだけを読み込むこと。
 */

import type { Cheat } from "../../cores/shared/cheats";
import type { MovieMode, MovieSession } from "../../cores/shared/movie";
import type { MachineHandle, Player } from "../../cores/machine";

/** What a plugin module's default export must look like.
 *  プラグインのモジュールの default export が満たすべき形。 */
export interface TsnesPlugin {
  name: string;
  description?: string;
  onLoad?(api: PluginApi): void | Promise<void>;
  onRomLoad?(api: PluginApi): void;
  onFrame?(api: PluginApi): void;
  onUnload?(api: PluginApi): void;
}

/**
 * What the API needs from the host. EmuHost implements this; tests use a
 * stand-in around a bare Nes.
 *
 * API がホストに求める機能。EmuHost が実装する。テストでは、Nes だけを包んだ代
 * 用品を使う。
 */
export interface PluginHostBridge {
  getMachine(): MachineHandle | null;
  romName(): string;
  romHash(): string;
  isPaused(): boolean;
  pause(): void;
  resume(): void;
  frameAdvance(): void;
  setSpeed(speed: number): void;
  reset(): void;
  movieSession(): MovieSession;
  tasRecord(): void;
  tasStop(): void;
  tasPlayFm2(text: string): void;
  tasExportFm2(): string;
  overrides: InputOverrides;
}

/**
 * Input overrides that last for one frame. A plugin's `input.setNext` puts them
 * here, and the host takes them when it puts together the next frame's input.
 * That happens before the movie is recorded, so what a bot presses ends up in
 * the movie.
 *
 * 1 フレームだけ有効な入力の上書き。プラグインが `input.setNext` を呼ぶとここに
 * 入り、ホストが次のフレームの入力を組み立てるときに取り出す。これはムービーに
 * 記録する前なので、ボットの操作もムービーに残る。
 */
export class InputOverrides {
  // Pad words differ in width per system (the N64's fill all 32 bits),
  // so "no override" can't be a number.
  // コントローラーのワードの幅はゲーム機ごとに違う（N64 は 32 ビットすべてを
  // 使う）ので、「上書きなし」を数で表すことはできない。
  private readonly next: (number | null)[] = [null, null, null, null];

  setNext(player: Player, buttons: number): void {
    this.next[player] = buttons >>> 0;
  }

  /** Host side: merge an override (if any) over the live input.
   *  ホスト側: 上書きがあれば、実際の入力の代わりにそれを使う。 */
  consume(player: Player, live: number): number {
    const v = this.next[player];
    this.next[player] = null;
    return v ?? live;
  }

  clear(): void {
    this.next.fill(null);
  }
}

/** Handle for a savestate, which plugins shouldn't look into. It remembers the
 *  position in the movie, so that the movie still fits after loading it
 *  (loading during recording = re-record).
 *  ステートセーブのハンドル。プラグインは中身を見ない。ムービーの位置も覚えて
 *  いるので、読み込んだ後もムービーと食い違わない（記録中に読み込むと録り直しに
 *  なる）。 */
export interface StateHandle {
  /** On the N64, which runs on another thread, a promise for it.
   *  別のスレッドで動く N64 では、データの Promise になる。 */
  data: Uint8Array | Promise<Uint8Array>;
  movieFrame: number;
}

/** Panel/UI services, provided by the manager (absent in headless tests).
 *  パネルと画面表示の機能。マネージャーが用意する（画面のないテストでは存在
 *  しない）。 */
export interface PluginUi {
  /** The plugin's own DOM container in the plugins column.
   *  プラグインの列にある、このプラグイン専用の DOM 要素。 */
  panel: HTMLElement;
  /** Tiny element builder: ui.el("div", { className: "..." }, "text").
   *  要素を作る小さな関数: ui.el("div", { className: "..." }, "text")。 */
  el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs?: Partial<HTMLElementTagNameMap[K]>,
    text?: string,
  ): HTMLElementTagNameMap[K];
  /** True in the phone UI: the panel is a small fixed box (roughly
   *  300x370 px) used by touch. Fit inside it; don't rely on hover.
   *  スマートフォン用の画面では true。パネルは大きさの決まった小さな枠（およそ
   *  300x370 px）で、タッチで操作する。この中に収め、ホバーを前提にしないこと。 */
  readonly compact: boolean;
  /** Append a line to the plugin's (lazily created) log area.
   *  プラグインのログ欄に 1 行追加する（欄は必要になったときに作られる）。 */
  log(message: string): void;
}

export interface PluginApi {
  readonly version: 1;
  /** Frames since power-on of the current console.
   *  今のゲーム機の、電源投入からのフレーム数。 */
  frame(): number;
  romName(): string;
  romHash(): string;
  isPaused(): boolean;

  mem: {
    /** Side-effect-free CPU-bus read (NES: 16-bit address; SNES:
     *  24-bit, e.g. 0x7E0010 = WRAM; Game Boy: 16-bit, with a bank in front
     *  if you like, e.g. 0x3D123). 0 before a ROM loads.
     *  CPU バスの読み取り。副作用はない（NES は 16 ビットのアドレス、SNES は 24
     *  ビットで、たとえば 0x7E0010 は WRAM。ゲームボーイは 16 ビットで、0x3D123
     *  のように前にバンク番号を付けてもよい）。ROM が読み込まれる前は 0 を
     *  返す。 */
    read(addr: number): number;
    /** Little-endian 16-bit convenience (pointers, scores).
     *  リトルエンディアンの 16 ビット値を読む補助関数（ポインタやスコアなどに
     *  使う）。 */
    read16(addr: number): number;
    readRange(addr: number, length: number): Uint8Array;
    /** Write the console's RAM or the cartridge's (on the NES $0000-$1FFF and
     *  $6000-$7FFF). Registers and ROM can't be written, on purpose; use cheats
     *  for patches.
     *  本体かカートリッジの RAM に書き込む（NES では $0000-$1FFF と
     *  $6000-$7FFF）。レジスタと ROM には、意図的に書き込めないようにしてある。
     *  ROM を書き換えたいときはチートを使う。 */
    write(addr: number, value: number): void;
  };

  input: {
    /** Live (keyboard|gamepad merged) state of a pad, post-override.
     *  Players count from 0; the N64 and GameCube have four, the Game Boy has
     *  one, the others two.
     *  コントローラーの今の状態（キーボードとゲームパッドを合わせ、上書きも反映
     *  したもの）。プレイヤーは 0 から数える。N64 とゲームキューブは 4 人、
     *  ゲームボーイは 1 人、ほかは 2 人まで。 */
    get(player: Player): number;
    /** Override a pad's input for the next frame. It lasts for that frame only;
     *  to hold a button, call this in every onFrame. Recorded into movies when
     *  recording.
     *  次のフレームの、コントローラーの入力を上書きする。効くのはその 1
     *  フレームだけなので、押し続けるには onFrame で毎回呼ぶ。記録中はムービー
     *  にも記録される。 */
    setNext(player: Player, buttons: number): void;
    /** This system's button-name → bit table (NES and Game Boy: A..Right, with
     *  different bits; SNES adds X, Y, L, R). Empty before a ROM loads.
     *  今のゲーム機の、ボタン名とビットの対応表（NES とゲームボーイは A から
     *  Right まで。ビットの割り当ては違う。SNES では X、Y、L、R が加わる）。ROM が
     *  読み込まれる前は空。 */
    readonly BUTTON: Readonly<Record<string, number>>;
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
    /** Game Genie code or hex "AAAA:VV" / "AAAA?CC:VV". Returns index.
     *  Game Genie のコード、または 16 進数の"AAAA:VV"か"AAAA?CC:VV"。番号を
     *  返す。 */
    add(code: string, label?: string): number;
    removeAt(index: number): void;
    toggle(index: number, enabled: boolean): void;
    list(): readonly Cheat[];
  };

  tas: {
    mode(): MovieMode;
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
    setSpeed(speed: number): void;
    reset(): void;
  };

  /** Tiny persistent key-value store, namespaced per plugin.
   *  小さなキーと値の保存領域。ページを閉じても残り、プラグインごとに分かれて
   *  いる。 */
  storage: {
    get<T>(key: string): T | undefined;
    set(key: string, value: unknown): void;
  };

  /** Panel + helpers. Throws if used in a headless (test) context.
   *  パネルと補助関数。画面のない環境（テスト）で使うと例外を投げる。 */
  ui: PluginUi;

  /** Register cleanup to run on unload/disable (timers, listeners).
   *  アンロード時や無効化時に実行する後片付けを登録する（タイマー、
   *  イベントリスナーなど）。 */
  onCleanup(fn: () => void): void;
}

export function createPluginApi(
  bridge: PluginHostBridge,
  pluginName: string,
  ui: PluginUi | null,
  cleanups: Array<() => void>,
): PluginApi {
  const machine = () => bridge.getMachine();

  return {
    version: 1,
    frame: () => machine()?.frameCount() ?? 0,
    romName: () => bridge.romName(),
    romHash: () => bridge.romHash(),
    isPaused: () => bridge.isPaused(),

    mem: {
      read(addr) {
        return machine()?.peek(addr) ?? 0;
      },
      read16(addr) {
        const m = machine();
        if (!m) return 0;
        return m.peek(addr) | (m.peek(addr + 1) << 8);
      },
      readRange(addr, length) {
        const out = new Uint8Array(length);
        const m = machine();
        if (m) {
          for (let i = 0; i < length; i++) out[i] = m.peek(addr + i);
        }
        return out;
      },
      write(addr, value) {
        // Each machine limits this to those parts of RAM where it is safe (see
        // the API above). Writes to registers and ROM do nothing.
        // 書き込める範囲は、各ゲーム機が安全な RAM の領域に限っている（上の API
        // の説明を参照）。レジスタや ROM への書き込みは何も起こさない。
        machine()?.pokeRam(addr, value);
      },
    },

    input: {
      get(player) {
        return machine()?.getButtons(player) ?? 0;
      },
      setNext(player, buttons) {
        bridge.overrides.setNext(player, buttons);
      },
      get BUTTON() {
        return machine()?.buttonTable() ?? {};
      },
    },

    gfx: {
      get available() {
        return machine()?.gfxView() != null;
      },
      vram(wordAddr) {
        const g = machine()?.gfxView();
        return g ? g.vram[wordAddr & 0x7fff] : 0;
      },
      cgram(index) {
        const g = machine()?.gfxView();
        return g ? g.cgram[index & 0xff] : 0;
      },
    },

    cheats: {
      add(code, label) {
        const m = machine();
        if (!m) throw new Error("no ROM loaded");
        m.cheats.add(m.parseCheatInput(code, label ?? `${pluginName}: ${code}`));
        return m.cheats.cheats.length - 1;
      },
      removeAt(index) {
        machine()?.cheats.remove(index);
      },
      toggle(index, enabled) {
        machine()?.cheats.toggle(index, enabled);
      },
      list() {
        return machine()?.cheats.cheats ?? [];
      },
    },

    tas: {
      mode: () => bridge.movieSession().mode,
      movieFrame: () => bridge.movieSession().frameIndex,
      movieLength: () => bridge.movieSession().movie.length,
      rerecords: () => bridge.movieSession().movie.meta.rerecordCount,
      record: () => bridge.tasRecord(),
      stop: () => bridge.tasStop(),
      playFm2: (text) => bridge.tasPlayFm2(text),
      exportFm2: () => bridge.tasExportFm2(),
    },

    state: {
      save() {
        const m = machine();
        if (!m) throw new Error("no ROM loaded");
        return { data: m.saveState(), movieFrame: bridge.movieSession().frameIndex };
      },
      load(handle) {
        const m = machine();
        if (!m) throw new Error("no ROM loaded");
        // The N64 does this before its next frame, not right now.
        // N64 ではすぐにではなく、次のフレームの前に読み込まれる。
        const done = m.loadState(handle.data);
        done?.catch((e) => console.error(`plugin "${pluginName}": state.load:`, e));
        const session = bridge.movieSession();
        if (session.mode !== "idle") session.rewindTo(handle.movieFrame);
      },
    },

    emu: {
      pause: () => bridge.pause(),
      resume: () => bridge.resume(),
      frameAdvance: () => bridge.frameAdvance(),
      setSpeed: (s) => bridge.setSpeed(s),
      reset: () => bridge.reset(),
    },

    storage: {
      get(key) {
        try {
          const raw = globalThis.localStorage?.getItem(
            `tsnes-plugin:${pluginName}:${key}`,
          );
          return raw == null ? undefined : JSON.parse(raw);
        } catch {
          return undefined;
        }
      },
      set(key, value) {
        try {
          globalThis.localStorage?.setItem(
            `tsnes-plugin:${pluginName}:${key}`,
            JSON.stringify(value),
          );
        } catch {
          // storage full/unavailable: plugins must tolerate this
          // 保存領域がいっぱいか、使えない。プラグインはこれに対応できなければ
          // ならない
        }
      },
    },

    get ui() {
      if (!ui) throw new Error("ui is unavailable in this context");
      return ui;
    },

    onCleanup(fn) {
      cleanups.push(fn);
    },
  };
}
