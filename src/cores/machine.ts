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

import type { Cheat, CheatEngine } from "./shared/cheats";

export type SystemId = "nes" | "snes" | "n64";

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
  /** ABGR32 pixels, screenWidth*screenHeight, rewritten as frames render. */
  readonly framebuffer: Uint32Array;

  /** Nominal video frame rate in Hz (NES/SNES ≈60.0988, N64 VI ≈60).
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

  /** Persistent cartridge RAM (null when the cart has none). */
  batteryRam(): Uint8Array | null;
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
  drainSamples(out: Float32Array): number;

  /** Fast mode, for consoles that have one: how many pictures in a row may
   *  be left out to save time. 0, the default, is exact. */
  skipPictures?(max: number): void;
}
