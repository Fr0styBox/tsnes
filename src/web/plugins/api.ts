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

import type { Cheat } from "../../cores/shared/cheats";
import type { MovieMode, MovieSession } from "../../cores/shared/movie";
import type { MachineHandle, Player } from "../../cores/machine";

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
 * One-shot input overrides: a plugin's `input.setNext` lands here and
 * the host consumes it when it assembles the NEXT frame's input —
 * before movie recording, so bots author real movies.
 */
export class InputOverrides {
  // Pad words differ in width per system (the N64's fill all 32 bits),
  // so "no override" can't be a number.
  private readonly next: (number | null)[] = [null, null, null, null];

  setNext(player: Player, buttons: number): void {
    this.next[player] = buttons >>> 0;
  }

  /** Host side: merge an override (if any) over the live input. */
  consume(player: Player, live: number): number {
    const v = this.next[player];
    this.next[player] = null;
    return v ?? live;
  }

  clear(): void {
    this.next.fill(null);
  }
}

/** Opaque savestate handle — carries the movie position so loads stay
 *  movie-consistent (loading during recording = re-record). */
export interface StateHandle {
  /** On the N64, which runs on another thread, a promise for it. */
  data: Uint8Array | Promise<Uint8Array>;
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
  /** True in the phone UI: the panel is a small fixed box (roughly
   *  300x370 px) used by touch. Fit inside it; don't rely on hover. */
  readonly compact: boolean;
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
    /** Side-effect-free CPU-bus read (NES: 16-bit address; SNES:
     *  24-bit, e.g. 0x7E0010 = WRAM; Game Boy: 16-bit, with a bank in front
     *  if you like, e.g. 0x3D123). 0 before a ROM loads. */
    read(addr: number): number;
    /** Little-endian 16-bit convenience (pointers, scores). */
    read16(addr: number): number;
    readRange(addr: number, length: number): Uint8Array;
    /** Write the console's RAM or the cartridge's (on the NES $0000-$1FFF
     *  and $6000-$7FFF). Registers and ROM are intentionally not writable;
     *  use cheats for patches. */
    write(addr: number, value: number): void;
  };

  input: {
    /** Live (keyboard|gamepad merged) state of a pad, post-override.
     *  Players count from 0; the N64 has four, the Game Boy one. */
    get(player: Player): number;
    /** Override the NEXT frame's input for a pad (one-shot; re-assert
     *  every onFrame to hold). Recorded into movies when recording. */
    setNext(player: Player, buttons: number): void;
    /** This system's button-name → bit table (NES and Game Boy: A..Right,
     *  with different bits; SNES adds X, Y, L, R). Empty before a ROM loads. */
    readonly BUTTON: Readonly<Record<string, number>>;
  };

  /**
   * Read-only PPU graphics memory — the tiles and palette the game
   * itself decompressed. Lets a tracker draw the game's own art
   * (icons ripped from VRAM) instead of bundling assets. `available`
   * is true only for SNES games; otherwise reads return 0.
   */
  gfx: {
    readonly available: boolean;
    /** SNES VRAM word at a 15-bit word address (two bitplane bytes). */
    vram(wordAddr: number): number;
    /** Palette entry (SNES: CGRAM, 15-bit BGR555). */
    cgram(index: number): number;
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
        // Each machine confines this to its safe RAM regions (see the
        // API contract above); registers/ROM are no-ops by design.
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
