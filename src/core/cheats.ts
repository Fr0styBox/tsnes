/**
 * Cheats: Game Genie codes and raw RAM freezes.
 *
 * == How the Game Genie worked ==
 *
 * The original device sat between cartridge and console and *intercepted
 * ROM reads*: when the CPU fetched from a programmed address, the Genie
 * answered with its own byte instead. That's why classic cheats are
 * "patches" on program code — change `DEC lives` to `NOP` and lives
 * never decrease. 8-letter codes add a COMPARE byte so the patch only
 * fires when the ROM's real value matches — essential on bank-switched
 * games where one CPU address shows many different ROM bytes over time.
 *
 * The letter cipher: each of the 16 letters (APZLGITYEOXUKSVN) encodes a
 * nibble, and the nibbles' bits are interleaved across positions — not
 * for security, just a side effect of how the hardware shift registers
 * were wired. Decoding is pure bit transposition (see decode below).
 *
 * == Raw codes ==
 *
 * `addr:value` (with optional `?compare`) entries: addresses in ROM
 * space behave like Genie patches; addresses in RAM act as "freezes" —
 * the value is re-written at the end of every frame, the way Pro Action
 * Replay-style devices held a byte constant.
 */

import type { StateReader, StateWriter } from "./serialize";

const LETTERS = "APZLGITYEOXUKSVN";

export interface DecodedCode {
  address: number;
  value: number;
  /** null = unconditional (6-letter codes). */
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

/** Decode a 6- or 8-letter Game Genie code. Throws on bad input. */
export function decodeGameGenie(codeRaw: string): DecodedCode {
  const code = codeRaw.toUpperCase().trim();
  if (!/^[APZLGITYEOXUKSVN]{6}$|^[APZLGITYEOXUKSVN]{8}$/.test(code)) {
    throw new Error(`not a Game Genie code: "${codeRaw}"`);
  }
  const n = [...code].map((ch) => LETTERS.indexOf(ch));

  // The hardware's bit shuffle, straight from the shift-register wiring.
  const address =
    0x8000 |
    ((n[3] & 7) << 12) |
    ((n[5] & 7) << 8) |
    ((n[4] & 8) << 8) |
    ((n[2] & 7) << 4) |
    ((n[1] & 8) << 4) |
    (n[4] & 7) |
    (n[3] & 8);

  if (n.length === 6) {
    const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[5] & 8);
    return { address, value, compare: null };
  }
  const value = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[7] & 8);
  const compare =
    ((n[7] & 7) << 4) | ((n[6] & 8) << 4) | (n[6] & 7) | (n[5] & 8);
  return { address, value, compare };
}

/** Parse user input: a Game Genie code or "AAAA:VV" / "AAAA?CC:VV" hex. */
export function parseCheat(input: string, label = ""): Cheat {
  const text = input.trim();
  const rawMatch = /^([0-9a-fA-F]{1,4})(?:\?([0-9a-fA-F]{1,2}))?:([0-9a-fA-F]{1,2})$/.exec(
    text,
  );
  if (rawMatch) {
    const address = parseInt(rawMatch[1], 16);
    return {
      source: text,
      label: label || text,
      enabled: true,
      address,
      value: parseInt(rawMatch[3], 16),
      compare: rawMatch[2] !== undefined ? parseInt(rawMatch[2], 16) : null,
      isRamFreeze: address < 0x8000,
    };
  }
  const decoded = decodeGameGenie(text);
  return {
    source: text.toUpperCase(),
    label: label || text.toUpperCase(),
    enabled: true,
    ...decoded,
    isRamFreeze: false,
  };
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
