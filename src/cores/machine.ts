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

export type SystemId = "nes" | "snes";

export interface Machine {
  readonly system: SystemId;

  /** Output dimensions (fixed per machine; SNES hires doubles width). */
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** ABGR32 pixels, screenWidth*screenHeight, rewritten as frames render. */
  readonly framebuffer: Uint32Array;

  readonly cheats: CheatEngine;

  /** Frames since power-on. */
  frameCount(): number;
  /** Run exactly one video frame (the TAS/determinism atom). */
  runFrame(): void;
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

  saveState(): Uint8Array;
  loadState(data: Uint8Array): void;

  setSampleRate(hz: number): void;
  drainSamples(out: Float32Array): number;

  /** Persistent cartridge RAM (null when the cart has none). */
  batteryRam(): Uint8Array | null;
  /** Parse a cheat code in this system's dialects. Throws on garbage. */
  parseCheatInput(input: string, label?: string): Cheat;
  /** Short status-bar text ("mapper 4", "LoROM + SRAM"...). */
  statusText(): string;
}
