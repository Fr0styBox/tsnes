/**
 * The plugin API — the surface user scripts program against.
 *
 * A plugin is a plain ES module (see manager.ts for loading) whose
 * default export looks like:
 *
 *   export default {
 *     name: "My Tracker",
 *     onLoad(api)    {...},   // activated (panel exists; ROM may not)
 *     onRomLoad(api) {...},   // a ROM was (re)loaded
 *     onFrame(api)   {...},   // after EVERY emulated frame
 *     onUnload(api)  {...},   // disabled or removed
 *   }
 *
 * Design rules:
 *
 *  - Reads NEVER perturb emulation. `mem.read` uses the bus's
 *    side-effect-free peek — a tracker polling $2002-adjacent state
 *    cannot clear a vblank flag or clock a mapper.
 *  - Writes are confined to RAM and cartridge PRG-RAM — the practice-
 *    tool surface — never registers.
 *  - Everything TAS-visible goes THROUGH the recorder: input overrides
 *    are applied before the movie records the frame, and state handles
 *    carry their movie frame so loading one mid-recording is a proper
 *    re-record. A bot that plays the game writes a valid .fm2.
 *
 * Trust model: plugins execute as ordinary page JavaScript with full
 * page privileges (exactly like Lua scripts in desktop emulators).
 * Load only code you trust.
 */

import { Button } from "../../core/controller";
import type { Cheat } from "../../core/cheats";
import { parseCheat } from "../../core/cheats";
import type { MovieMode, MovieSession } from "../../core/movie";
import type { Nes } from "../../core/nes";

/** What a plugin module's default export must look like. */
export interface TsnesPlugin {
  name: string;
  description?: string;
  onLoad?(api: PluginApi): void | Promise<void>;
  onRomLoad?(api: PluginApi): void;
  onFrame?(api: PluginApi): void;
  onUnload?(api: PluginApi): void;
}

/**
 * The host capabilities the API wraps. EmuHost implements this; tests
 * fake it around a bare Nes.
 */
export interface PluginHostBridge {
  getNes(): Nes | null;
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
 * One-shot input overrides: a plugin's `input.setNext` lands here and
 * the host consumes it when it assembles the NEXT frame's input —
 * before movie recording, so bots author real movies.
 */
export class InputOverrides {
  private next = new Int16Array([-1, -1]); // -1 = no override

  setNext(player: 0 | 1, buttons: number): void {
    this.next[player] = buttons & 0xff;
  }

  /** Host side: merge an override (if any) over the live input. */
  consume(player: 0 | 1, live: number): number {
    const v = this.next[player];
    this.next[player] = -1;
    return v >= 0 ? v : live;
  }

  clear(): void {
    this.next[0] = this.next[1] = -1;
  }
}

/** Opaque savestate handle — carries the movie position so loads stay
 *  movie-consistent (loading during recording = re-record). */
export interface StateHandle {
  data: Uint8Array;
  movieFrame: number;
}

/** Panel/UI services, provided by the manager (absent in headless tests). */
export interface PluginUi {
  /** The plugin's own DOM container in the plugins column. */
  panel: HTMLElement;
  /** Tiny element builder: ui.el("div", { className: "..." }, "text"). */
  el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs?: Partial<HTMLElementTagNameMap[K]>,
    text?: string,
  ): HTMLElementTagNameMap[K];
  /** Append a line to the plugin's (lazily created) log area. */
  log(message: string): void;
}

export interface PluginApi {
  readonly version: 1;
  /** Frames since power-on of the current console. */
  frame(): number;
  romName(): string;
  romHash(): string;
  isPaused(): boolean;

  mem: {
    /** Side-effect-free CPU-bus read ($0000-$FFFF). 0 before a ROM loads. */
    read(addr: number): number;
    /** Little-endian 16-bit convenience (pointers, scores). */
    read16(addr: number): number;
    readRange(addr: number, length: number): Uint8Array;
    /** Write RAM ($0000-$1FFF) or PRG-RAM ($6000-$7FFF). Registers and
     *  ROM are intentionally not writable — use cheats for patches. */
    write(addr: number, value: number): void;
  };

  input: {
    /** Live (keyboard|gamepad merged) state of a pad, post-override. */
    get(player: 0 | 1): number;
    /** Override the NEXT frame's input for a pad (one-shot; re-assert
     *  every onFrame to hold). Recorded into movies when recording. */
    setNext(player: 0 | 1, buttons: number): void;
    /** Bit constants: A, B, Select, Start, Up, Down, Left, Right. */
    BUTTON: typeof Button;
  };

  cheats: {
    /** Game Genie code or hex "AAAA:VV" / "AAAA?CC:VV". Returns index. */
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
    /** Start recording from power-on (resets the console). */
    record(): void;
    stop(): void;
    playFm2(text: string): void;
    exportFm2(): string;
  };

  state: {
    /** Instant in-memory snapshot (also bookmarks the movie position). */
    save(): StateHandle;
    /** Restore a snapshot; during recording this truncates the movie
     *  back to the handle's frame (a re-record), keeping it valid. */
    load(handle: StateHandle): void;
  };

  emu: {
    pause(): void;
    resume(): void;
    frameAdvance(): void;
    setSpeed(speed: number): void;
    reset(): void;
  };

  /** Tiny persistent key-value store, namespaced per plugin. */
  storage: {
    get<T>(key: string): T | undefined;
    set(key: string, value: unknown): void;
  };

  /** Panel + helpers. Throws if used in a headless (test) context. */
  ui: PluginUi;

  /** Register cleanup to run on unload/disable (timers, listeners). */
  onCleanup(fn: () => void): void;
}

export function createPluginApi(
  bridge: PluginHostBridge,
  pluginName: string,
  ui: PluginUi | null,
  cleanups: Array<() => void>,
): PluginApi {
  const nes = () => bridge.getNes();

  return {
    version: 1,
    frame: () => nes()?.ppu.frame ?? 0,
    romName: () => bridge.romName(),
    romHash: () => bridge.romHash(),
    isPaused: () => bridge.isPaused(),

    mem: {
      read(addr) {
        return nes()?.bus.peek(addr & 0xffff) ?? 0;
      },
      read16(addr) {
        const n = nes();
        if (!n) return 0;
        return n.bus.peek(addr & 0xffff) | (n.bus.peek((addr + 1) & 0xffff) << 8);
      },
      readRange(addr, length) {
        const out = new Uint8Array(length);
        const n = nes();
        if (n) {
          for (let i = 0; i < length; i++) out[i] = n.bus.peek((addr + i) & 0xffff);
        }
        return out;
      },
      write(addr, value) {
        const n = nes();
        if (!n) return;
        addr &= 0xffff;
        if (addr < 0x2000) {
          n.bus.ram[addr & 0x7ff] = value & 0xff;
        } else if (addr >= 0x6000 && addr < 0x8000) {
          n.mapper.prgRam[addr & 0x1fff] = value & 0xff;
        }
        // Registers/ROM: deliberately a no-op (see API contract above).
      },
    },

    input: {
      get(player) {
        return nes()?.controllers[player].buttons ?? 0;
      },
      setNext(player, buttons) {
        bridge.overrides.setNext(player, buttons);
      },
      BUTTON: Button,
    },

    cheats: {
      add(code, label) {
        const n = nes();
        if (!n) throw new Error("no ROM loaded");
        n.cheats.add(parseCheat(code, label ?? `${pluginName}: ${code}`));
        return n.cheats.cheats.length - 1;
      },
      removeAt(index) {
        nes()?.cheats.remove(index);
      },
      toggle(index, enabled) {
        nes()?.cheats.toggle(index, enabled);
      },
      list() {
        return nes()?.cheats.cheats ?? [];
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
        const n = nes();
        if (!n) throw new Error("no ROM loaded");
        return { data: n.saveState(), movieFrame: bridge.movieSession().frameIndex };
      },
      load(handle) {
        const n = nes();
        if (!n) throw new Error("no ROM loaded");
        n.loadState(handle.data);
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
