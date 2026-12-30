/**
 * The plugin API, implemented. plugins/tsnes.ts describes it to plugins, and
 * `createPluginApi` has to return what is described there, or this file doesn't
 * compile.
 *
 * プラグイン API の実装。プラグイン向けの説明は plugins/tsnes.ts にある。
 * `createPluginApi` がそこに書かれたとおりのものを返さなければ、このファイルは
 * コンパイルできない。
 */

import type { ButtonName, Player, PluginApi, PluginUi } from "../../../plugins/tsnes";
import { BYTE_ORDER, type MachineHandle } from "../../cores/machine";
import type { MovieSession } from "../../cores/shared/movie";
import type { PictureArea } from "./overlay";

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
  /** Null if there is no picture. / 画像がなければ null。 */
  picture(): PictureArea | null;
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

export function createPluginApi(
  bridge: PluginHostBridge,
  pluginName: string,
  ui: PluginUi | null,
  cleanups: Array<() => void>,
): PluginApi {
  const machine = () => bridge.getMachine();

  // Several bytes as one number, in the order the console's CPU has them in.
  // 数バイトを 1 つの数にまとめる。順序はそのゲーム機の CPU に合わせる。
  const readNumber = (addr: number, bytes: number): number => {
    const m = machine();
    if (!m) return 0;
    const big = BYTE_ORDER[m.system] === "big";
    let value = 0;
    for (let i = 0; i < bytes; i++) {
      value |= m.peek(addr + i) << (8 * (big ? bytes - 1 - i : i));
    }
    return value >>> 0; // or bit 31 would make it negative / ビット 31 があると負の数になるため
  };

  return {
    version: 2,
    system: () => machine()?.system ?? null,
    frame: () => machine()?.frameCount() ?? 0,
    romName: () => bridge.romName(),
    romHash: () => bridge.romHash(),
    isPaused: () => bridge.isPaused(),

    mem: {
      read(addr) {
        return machine()?.peek(addr) ?? 0;
      },
      read16: (addr) => readNumber(addr, 2),
      read32: (addr) => readNumber(addr, 4),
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
        // plugins/tsnes.ts). Writes to registers and ROM do nothing.
        // 書き込める範囲は、各ゲーム機が安全な RAM の領域に限っている
        // （plugins/tsnes.ts を参照）。レジスタや ROM への書き込みは何も起こさない。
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
        // Each console only has some of these. See BUTTON in plugins/tsnes.ts.
        // 各ゲーム機にあるのは、この一部だけ。plugins/tsnes.ts の BUTTON を参照。
        return (machine()?.buttonTable() ?? {}) as Readonly<Record<ButtonName, number>>;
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
        // The N64 and GameCube do this before their next frame, not right now.
        // N64 とゲームキューブではすぐにではなく、次のフレームの前に読み込まれる。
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
