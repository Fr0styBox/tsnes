/**
 * The console abstraction the whole frontend programs against.
 *
 * Everything above this interface — the host loop, savestate slots,
 * TAS session, cheats UI, plugin API, video/audio plumbing — is
 * system-agnostic. Everything below it is one machine's truth. A core
 * promises:
 *
 *  - **Determinism**: same ROM + same per-frame inputs ⇒ bit-identical
 *    execution (no wall-clock, no randomness). TAS replay and the
 *    determinism specs rely on it.
 *  - **Total serialization**: saveState captures every mutable bit;
 *    loadState reproduces the exact future.
 *  - **Side-effect-free peeks**: peek() never perturbs emulation
 *    (debuggers, tracers and plugins poll it freely).
 */

import type { GameBoyChoice } from "./gameboy/model";
import type { Shades } from "./gameboy/ppu/palette";
import type { N64Choice } from "./n64/library";
import type { Cheat, CheatEngine } from "./shared/cheats";

export type SystemId = "nes" | "snes" | "n64" | "gameboy";

/** Which controller, counted from 0. */
export type Player = 0 | 1 | 2 | 3;
export const PLAYERS: readonly Player[] = [0, 1, 2, 3];
/** Controllers that can be connected. The NES and SNES had adapters for
 *  more, which aren't emulated. */
export const PORTS: Readonly<Record<SystemId, number>> = { nes: 2, snes: 2, n64: 4, gameboy: 1 };

/**
 * What the player can choose for a single game: how an N64 cartridge saves and
 * what is in the controllers, or which Game Boy a game runs on. Each console
 * reads only its own part, and leaves what isn't chosen as the game had it.
 */
export interface HardwareChoice extends N64Choice, GameBoyChoice {}

/**
 * Read-only views into PPU graphics memory, for plugins that render the
 * game's OWN tiles (e.g. an auto-tracker that rips item icons straight
 * out of VRAM instead of shipping copyrighted art). The shape is the
 * SNES PPU's; systems without an equivalent return null from gfxView().
 */
export interface GfxView {
  /** SNES VRAM — 0x8000 16-bit words (two bitplane bytes per word). */
  readonly vram: Uint16Array;
  /** SNES CGRAM — 256 BGR555 palette entries. */
  readonly cgram: Uint16Array;
}

/**
 * What the page and plugins can do with a console, whichever thread it runs
 * on. Consoles on the page are Machines (below); the N64 usually runs in a
 * worker, and src/web/remote-n64.ts stands in for it with just this much.
 */
export interface MachineHandle {
  readonly system: SystemId;

  /** Output dimensions. Constant for NES/SNES, but systems whose video
   *  scanout can change modes at runtime (the N64 VI switches between
   *  320- and 640-wide framebuffers) may change them between frames —
   *  the host re-checks after every presented frame. `framebuffer`
   *  always matches the CURRENT dimensions. */
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** Shape of the picture, width / height, if it isn't that of the pixel
   *  grid: the N64 stretches whatever it rendered over a 4:3 screen. */
  readonly displayAspect?: number;
  /** For consoles with an LCD of their own instead of a TV set: the colour
   *  between its dots, as ABGR. Filters draw it (src/web/filters.ts). */
  readonly lcdGap?: number;
  /** ABGR32 pixels, screenWidth*screenHeight, rewritten as frames render. */
  readonly framebuffer: Uint32Array;

  /** Nominal video frame rate in Hz (NES/SNES ≈60.0988, N64 ≈60 or 50).
   *  Drives the host's time-paced fallback loop; the audio-paced main
   *  loop never needs it. */
  nominalFps(): number;

  readonly cheats: CheatEngine;

  /** Frames since power-on. */
  frameCount(): number;
  /** Soft reset (console button). */
  reset(): void;

  /** Latch a pad's buttons for upcoming frames (bit layout per system —
   *  see buttonTable). Values wider than 8 bits are fine. */
  setButtons(player: number, buttons: number): void;
  getButtons(player: number): number;
  /** Human name → bit value for this system's pad (plugin/UI use). */
  buttonTable(): Readonly<Record<string, number>>;

  /** Side-effect-free read of the CPU-visible address space. */
  peek(addr: number): number;
  /** Plugin-facing write, restricted to "safe" RAM regions per system. */
  pokeRam(addr: number, value: number): void;

  /** Read-only PPU graphics memory for plugins, or null when the system
   *  doesn't expose it (NES). The arrays are live — read, never write. */
  gfxView(): GfxView | null;

  /** From another thread the state takes a moment to arrive. Give it back to
   *  loadState as it is: no need to wait for it first. */
  saveState(): Uint8Array | Promise<Uint8Array>;
  loadState(data: Uint8Array | Promise<Uint8Array>): void | Promise<void>;

  /** Persistent cartridge RAM (null when the cart has none). On the N64
   *  also what is on the Controller Paks, once a game has used one. */
  batteryRam(): Uint8Array | null;
  /** What this console is made of, if that isn't the same for every game; and
   *  what the emulator would choose for this one. */
  readonly hardware?: HardwareChoice;
  readonly soldWith?: HardwareChoice;
  /** `hardware` as a line of text, for movies: the same input only does the
   *  same thing on the same console. parseHardware() in factory.ts reads it. */
  readonly hardwareText?: string;
  /** Which controllers are shaking, a bit for each player. A motor in a Game
   *  Boy cartridge counts as player 1's. */
  readonly rumble?: number;
  /** Parse a cheat code in this system's dialects. Throws on garbage. */
  parseCheatInput(input: string, label?: string): Cheat;
  /** Short status-bar text ("mapper 4", "LoROM + SRAM"...). */
  statusText(): string;
}

/** The console itself. */
export interface Machine extends MachineHandle {
  /** Run exactly one video frame (the TAS/determinism atom). */
  runFrame(): void;

  saveState(): Uint8Array;
  loadState(data: Uint8Array): void;

  setSampleRate(hz: number): void;
  /** Take the sound made since the last call. Returns how many values that
   *  is: in stereo, left and right take turns. */
  drainSamples(out: Float32Array): number;
  readonly stereo?: boolean;

  /** Restore what batteryRam() was in an earlier session. Ignored if it
   *  isn't from the same kind of cartridge. */
  loadBattery(saved: Uint8Array): void;

  /** For a cartridge with a clock in it: what time it really is, in seconds
   *  since 1970. The clock then catches up with that. A core never asks for
   *  the time by itself, and nobody tells it during a movie, so that those play
   *  back exactly. */
  setWallClock?(now: number): void;

  /** The first Game Boy only: how its four shades look. The game can't tell. */
  setShades?(shades: Shades): void;

  /** Fast mode, for consoles that have one: how many pictures in a row may
   *  be left out to save time. 0, the default, is exact. */
  skipPictures?(max: number): void;
}
