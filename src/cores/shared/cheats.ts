/**
 * The system-agnostic cheat engine.
 *
 * A cheat is one of two mechanisms, modeled after the real devices:
 *
 *  - **ROM patch** (Game Genie): intercept reads of an address and
 *    answer with a substitute byte, optionally gated on the byte the
 *    cartridge actually returned (the "compare" byte — essential on
 *    bank-switched games where one address shows many ROM bytes).
 *  - **RAM freeze** (Pro Action Replay): re-write a value at every
 *    frame boundary so the game can't change it.
 *
 * How codes are SPELLED is per-system (NES and SNES Game Genies use
 * different ciphers and address widths) — see each core's cheats.ts.
 * Addresses here are plain numbers, so 24-bit SNES addresses fit fine.
 */

import type { StateReader, StateWriter } from "./serialize";

export interface DecodedCode {
  address: number;
  value: number;
  /** null = unconditional. */
  compare: number | null;
}

export interface Cheat extends DecodedCode {
  /** The code as the user typed it. */
  source: string;
  label: string;
  enabled: boolean;
  /** RAM freezes poke every frame; ROM patches filter reads. */
  isRamFreeze: boolean;
}

export class CheatEngine {
  cheats: Cheat[] = [];
  /** Fast path flag the bus checks before scanning. */
  private anyRomPatch = false;

  add(cheat: Cheat): void {
    this.cheats.push(cheat);
    this.refresh();
  }

  remove(index: number): void {
    this.cheats.splice(index, 1);
    this.refresh();
  }

  toggle(index: number, enabled: boolean): void {
    if (this.cheats[index]) {
      this.cheats[index].enabled = enabled;
      this.refresh();
    }
  }

  refresh(): void {
    this.anyRomPatch = this.cheats.some(
      (c) => c.enabled && !c.isRamFreeze,
    );
  }

  /**
   * The Game Genie intercept, called from the bus on every cartridge
   * read. Single boolean check when no cheats are active.
   */
  filterRead(addr: number, value: number): number {
    if (!this.anyRomPatch) return value;
    for (const c of this.cheats) {
      if (!c.enabled || c.isRamFreeze || c.address !== addr) continue;
      if (c.compare === null || c.compare === value) return c.value;
    }
    return value;
  }

  /** RAM freezes: applied by the console at every frame boundary. */
  applyRamFreezes(write: (addr: number, value: number) => void): void {
    for (const c of this.cheats) {
      if (c.enabled && c.isRamFreeze) write(c.address, c.value);
    }
  }

  // Cheats are part of execution, so they belong in savestates (a state
  // saved with infinite lives should replay with infinite lives).
  saveState(w: StateWriter): void {
    const encoded = new TextEncoder().encode(JSON.stringify(this.cheats));
    w.u32(encoded.length);
    w.bytes(encoded);
  }

  loadState(r: StateReader): void {
    const len = r.u32();
    const buf = new Uint8Array(len);
    r.bytes(buf);
    this.cheats = JSON.parse(new TextDecoder().decode(buf)) as Cheat[];
    this.refresh();
  }
}
