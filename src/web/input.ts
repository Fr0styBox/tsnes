/**
 * Input: keyboard + Gamepad API → controller words for the active
 * machine. Bit layouts are per system (NES and Game Boy: 8 buttons in a
 * byte; SNES: 12 buttons in the $4218 word); see each core's button table.
 * This module tracks held keys per system, polls gamepads once per display
 * tick, and ORs those with the phone's on-screen buttons; the host samples
 * the result at frame boundaries, which is also exactly what TAS recording
 * needs.
 */

import { GameBoyButton } from "../cores/gameboy/joypad";
import { Button as NesButton } from "../cores/nes/controller";
import { N64Button, packPad, padStickX, padStickY } from "../cores/n64/n64";
import { SnesButton } from "../cores/snes/snes";
import { type Player, PORTS, type SystemId } from "../cores/machine";

export type KeyBindings = Record<string, { player: Player; button: number }>;
export type AllBindings = Record<SystemId, KeyBindings>;

/** The buttons of the consoles that have a D-pad and no stick. */
const BUTTONS = { nes: NesButton, snes: SnesButton, gameboy: GameBoyButton } as const;

/**
 * Keys that stand for the N64's analog stick. The game gets the stick as two
 * numbers (packPad), not as buttons, so these exist only in here; they use
 * the bits above the 16 real buttons.
 */
export const StickKey = {
  Up: 0x10000,
  Down: 0x20000,
  Left: 0x40000,
  Right: 0x80000,
  /** Held with the others: tilt it only a little. */
  Walk: 0x100000,
} as const;

/** How far a real stick goes: about 84 of the 127 that would fit, and 70
 *  each way in the corners, because it moves in an eight-sided hole. Games
 *  are made for that (Mario only runs near the edge). */
const STICK_EDGE = 84;
const STICK_CORNER = 70;
const WALK = 0.45;
/** Sticks don't come back to the exact centre. */
const DEAD_ZONE = 0.1;

/** What a keyboard's keys add up to, as an N64 pad word. */
function n64Keys(held: number): number {
  const key = (bit: number): number => (held & bit ? 1 : 0);
  const x = key(StickKey.Right) - key(StickKey.Left);
  const y = key(StickKey.Up) - key(StickKey.Down);
  const tilt = (x && y ? STICK_CORNER : STICK_EDGE) * (held & StickKey.Walk ? WALK : 1);
  return packPad(held, Math.round(x * tilt), Math.round(y * tilt));
}

/** A stick's position (-1..1, y down, as browsers have it), as part of an N64
 *  pad word. */
function n64Stick(buttons: number, x: number, y: number): number {
  const tilt = Math.hypot(x, y);
  if (tilt < DEAD_ZONE) return packPad(buttons, 0, 0);
  // Start from 0 at the edge of the dead zone, not with a jump.
  const scale = (STICK_EDGE * (Math.min(tilt, 1) - DEAD_ZONE)) / (1 - DEAD_ZONE) / tilt;
  return packPad(buttons, Math.round(x * scale), Math.round(-y * scale));
}

/** Two devices for the same player: buttons from both, and the stick from
 *  the one where it is tilted further. */
function mergeN64(a: number, b: number): number {
  const tilt = (word: number): number => Math.hypot(padStickX(word), padStickY(word));
  const stick = tilt(a) >= tilt(b) ? a : b;
  return (((a | b) & 0xffff) | (stick & ~0xffff)) >>> 0;
}

/** Default bindings (KeyboardEvent.code values — layout-independent). */
export const DEFAULT_BINDINGS: AllBindings = {
  nes: {
    ArrowUp: { player: 0, button: NesButton.Up },
    ArrowDown: { player: 0, button: NesButton.Down },
    ArrowLeft: { player: 0, button: NesButton.Left },
    ArrowRight: { player: 0, button: NesButton.Right },
    KeyZ: { player: 0, button: NesButton.B },
    KeyX: { player: 0, button: NesButton.A },
    ShiftRight: { player: 0, button: NesButton.Select },
    Enter: { player: 0, button: NesButton.Start },
  },
  snes: {
    ArrowUp: { player: 0, button: SnesButton.Up },
    ArrowDown: { player: 0, button: SnesButton.Down },
    ArrowLeft: { player: 0, button: SnesButton.Left },
    ArrowRight: { player: 0, button: SnesButton.Right },
    KeyZ: { player: 0, button: SnesButton.B },
    KeyX: { player: 0, button: SnesButton.A },
    KeyA: { player: 0, button: SnesButton.Y },
    KeyS: { player: 0, button: SnesButton.X },
    KeyQ: { player: 0, button: SnesButton.L },
    KeyW: { player: 0, button: SnesButton.R },
    ShiftRight: { player: 0, button: SnesButton.Select },
    Enter: { player: 0, button: SnesButton.Start },
  },
  // Nearly every N64 game is played with the stick, so it gets the arrows.
  n64: {
    ArrowUp: { player: 0, button: StickKey.Up },
    ArrowDown: { player: 0, button: StickKey.Down },
    ArrowLeft: { player: 0, button: StickKey.Left },
    ArrowRight: { player: 0, button: StickKey.Right },
    ShiftLeft: { player: 0, button: StickKey.Walk },
    KeyT: { player: 0, button: N64Button.Up },
    KeyG: { player: 0, button: N64Button.Down },
    KeyF: { player: 0, button: N64Button.Left },
    KeyH: { player: 0, button: N64Button.Right },
    KeyX: { player: 0, button: N64Button.A },
    KeyZ: { player: 0, button: N64Button.B },
    KeyC: { player: 0, button: N64Button.Z },
    KeyQ: { player: 0, button: N64Button.L },
    KeyW: { player: 0, button: N64Button.R },
    KeyI: { player: 0, button: N64Button.CUp },
    KeyK: { player: 0, button: N64Button.CDown },
    KeyJ: { player: 0, button: N64Button.CLeft },
    KeyL: { player: 0, button: N64Button.CRight },
    Enter: { player: 0, button: N64Button.Start },
    KeyB: { player: 0, button: N64Button.GameShark },
  },
  // The same eight buttons as on the NES, so the same keys.
  gameboy: {
    ArrowUp: { player: 0, button: GameBoyButton.Up },
    ArrowDown: { player: 0, button: GameBoyButton.Down },
    ArrowLeft: { player: 0, button: GameBoyButton.Left },
    ArrowRight: { player: 0, button: GameBoyButton.Right },
    KeyZ: { player: 0, button: GameBoyButton.B },
    KeyX: { player: 0, button: GameBoyButton.A },
    ShiftRight: { player: 0, button: GameBoyButton.Select },
    Enter: { player: 0, button: GameBoyButton.Start },
  },
};

/**
 * Key settings from an earlier visit. Before keys could move the N64's stick,
 * the arrows were its D-pad. Everything is stored as soon as any setting is
 * changed, so those who never chose that have it stored, too.
 */
export function restoreBindings(stored: Partial<AllBindings>): AllBindings {
  const bindings = { ...structuredClone(DEFAULT_BINDINGS), ...stored };
  const { n64 } = bindings;
  if (Object.values(n64).some(({ button }) => button > 0xffff)) return bindings;
  const { Up, Down, Left, Right } = N64Button;
  for (const [code, binding] of Object.entries(DEFAULT_BINDINGS.n64)) {
    const now = n64[code];
    if (!now || (code.startsWith("Arrow") && [Up, Down, Left, Right].some((b) => b === now.button))) {
      n64[code] = { ...binding };
    }
  }
  return bindings;
}

/** Button display order for remap UIs. */
export const BUTTON_ORDER: Record<SystemId, { name: string; button: number }[]> = {
  nes: [
    { name: "Up", button: NesButton.Up },
    { name: "Down", button: NesButton.Down },
    { name: "Left", button: NesButton.Left },
    { name: "Right", button: NesButton.Right },
    { name: "B", button: NesButton.B },
    { name: "A", button: NesButton.A },
    { name: "Select", button: NesButton.Select },
    { name: "Start", button: NesButton.Start },
  ],
  snes: [
    { name: "Up", button: SnesButton.Up },
    { name: "Down", button: SnesButton.Down },
    { name: "Left", button: SnesButton.Left },
    { name: "Right", button: SnesButton.Right },
    { name: "B", button: SnesButton.B },
    { name: "A", button: SnesButton.A },
    { name: "Y", button: SnesButton.Y },
    { name: "X", button: SnesButton.X },
    { name: "L", button: SnesButton.L },
    { name: "R", button: SnesButton.R },
    { name: "Select", button: SnesButton.Select },
    { name: "Start", button: SnesButton.Start },
  ],
  n64: [
    { name: "Stick up", button: StickKey.Up },
    { name: "Stick down", button: StickKey.Down },
    { name: "Stick left", button: StickKey.Left },
    { name: "Stick right", button: StickKey.Right },
    { name: "Walk", button: StickKey.Walk },
    { name: "D-Up", button: N64Button.Up },
    { name: "D-Down", button: N64Button.Down },
    { name: "D-Left", button: N64Button.Left },
    { name: "D-Right", button: N64Button.Right },
    { name: "A", button: N64Button.A },
    { name: "B", button: N64Button.B },
    { name: "Z", button: N64Button.Z },
    { name: "L", button: N64Button.L },
    { name: "R", button: N64Button.R },
    { name: "C-Up", button: N64Button.CUp },
    { name: "C-Down", button: N64Button.CDown },
    { name: "C-Left", button: N64Button.CLeft },
    { name: "C-Right", button: N64Button.CRight },
    { name: "Start", button: N64Button.Start },
    { name: "GameShark", button: N64Button.GameShark },
  ],
  gameboy: [
    { name: "Up", button: GameBoyButton.Up },
    { name: "Down", button: GameBoyButton.Down },
    { name: "Left", button: GameBoyButton.Left },
    { name: "Right", button: GameBoyButton.Right },
    { name: "B", button: GameBoyButton.B },
    { name: "A", button: GameBoyButton.A },
    { name: "Select", button: GameBoyButton.Select },
    { name: "Start", button: GameBoyButton.Start },
  ],
};

export class Input {
  /** Which system's bindings/layout are live (set by the host on load). */
  system: SystemId = "nes";
  bindings: AllBindings = structuredClone(DEFAULT_BINDINGS);
  private held = [0, 0, 0, 0];
  private padState = [0, 0, 0, 0];
  /** Each player's gamepad, as of the last poll. */
  readonly gamepads: (Gamepad | null)[] = [null, null, null, null];
  private touch = 0;

  /** Hotkey hooks the app can attach (pause, savestate, etc.). */
  onHotkey: (code: string, down: boolean) => boolean = () => false;
  /** When set, the next keydown is delivered here instead (remap UI). */
  captureNext: ((code: string) => void) | null = null;

  /**
   * Keyboard events set and clear bits; the emulator reads the result once
   * per frame.
   */
  attach(target: HTMLElement | Window): void {
    target.addEventListener("keydown", this.onKey as EventListener);
    target.addEventListener("keyup", this.onKey as EventListener);
  }

  /**
   * Switching consoles changes what the bits mean, so nothing may stay
   * pressed.
   */
  setSystem(system: SystemId): void {
    if (this.system !== system) {
      this.system = system;
      this.releaseAll();
    }
  }

  private onKey = (e: KeyboardEvent): void => {
    // Holding a key makes the browser send it again and again.
    if (e.repeat) return;
    const down = e.type === "keydown";
    if (this.captureNext && down) {
      e.preventDefault();
      const cb = this.captureNext;
      this.captureNext = null;
      cb(e.code);
      return;
    }
    // Hotkeys come first, then game buttons. preventDefault stops the page
    // from scrolling on arrow keys, for example.
    if (this.onHotkey(e.code, down)) {
      e.preventDefault();
      return;
    }
    const bind = this.bindings[this.system][e.code];
    if (!bind) return;
    e.preventDefault();
    if (down) this.held[bind.player] |= bind.button;
    else this.held[bind.player] &= ~bind.button;
  };

  /** Rebind a button to a key (clearing the key's old use). */
  rebind(player: Player, button: number, code: string): void {
    const map = this.bindings[this.system];
    for (const k of Object.keys(map)) {
      const b = map[k];
      if (b.player === player && b.button === button) delete map[k];
      else if (k === code) delete map[k];
    }
    map[code] = { player, button };
    this.releaseAll();
  }

  /** UI helper: which key currently drives a button? */
  keyFor(player: Player, button: number): string {
    for (const [code, b] of Object.entries(this.bindings[this.system])) {
      if (b.player === player && b.button === button) return code;
    }
    return "—";
  }

  /**
   * Poll connected gamepads (snapshot API — once per display tick).
   * Pad 0 → player 1, pad 1 → player 2, and so on. The "standard" layout maps
   * 1:1 onto a SNES pad (bottom/right/left/top = B/A/Y/X, shoulders =
   * L/R); for NES and Game Boy both right-hand columns act as B/A.
   */
  pollGamepads(): void {
    this.padState.fill(0);
    this.gamepads.fill(null);
    if (typeof navigator === "undefined" || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    let player = 0;
    for (const pad of pads) {
      if (!pad || player >= PORTS[this.system]) continue;
      this.gamepads[player] = pad;
      const pressed = (i: number) => pad.buttons[i]?.pressed ?? false;
      let b = 0;
      if (this.system === "n64") {
        // N64 layout on a "standard" pad: face bottom = A, face left =
        // B (where B sits on the real controller), triggers = Z,
        // shoulders = L/R, right stick = C buttons, left stick =
        // the analog stick, and Select, which the N64 doesn't have, is
        // the button on the GameShark.
        if (pressed(0)) b |= N64Button.A;
        if (pressed(2)) b |= N64Button.B;
        if (pressed(6) || pressed(7)) b |= N64Button.Z;
        if (pressed(4)) b |= N64Button.L;
        if (pressed(5)) b |= N64Button.R;
        if (pressed(8)) b |= N64Button.GameShark;
        if (pressed(9)) b |= N64Button.Start;
        if (pressed(12)) b |= N64Button.Up;
        if (pressed(13)) b |= N64Button.Down;
        if (pressed(14)) b |= N64Button.Left;
        if (pressed(15)) b |= N64Button.Right;
        const cx = pad.axes[2] ?? 0;
        const cy = pad.axes[3] ?? 0;
        if (cy < -0.5 || pressed(3)) b |= N64Button.CUp;
        if (cy > 0.5 || pressed(1)) b |= N64Button.CDown;
        if (cx < -0.5) b |= N64Button.CLeft;
        if (cx > 0.5) b |= N64Button.CRight;
        this.padState[player] = n64Stick(b, pad.axes[0] ?? 0, pad.axes[1] ?? 0);
        player++;
        continue;
      }
      if (this.system === "snes") {
        if (pressed(0)) b |= SnesButton.B;
        if (pressed(1)) b |= SnesButton.A;
        if (pressed(2)) b |= SnesButton.Y;
        if (pressed(3)) b |= SnesButton.X;
        if (pressed(4)) b |= SnesButton.L;
        if (pressed(5)) b |= SnesButton.R;
      } else {
        const { A, B } = BUTTONS[this.system];
        if (pressed(0) || pressed(1)) b |= A;
        if (pressed(2) || pressed(3)) b |= B;
      }
      // The rest is the same everywhere, only the bits differ. The stick
      // works as a second D-pad.
      const buttons = BUTTONS[this.system];
      const x = pad.axes[0] ?? 0;
      const y = pad.axes[1] ?? 0;
      if (pressed(8)) b |= buttons.Select;
      if (pressed(9)) b |= buttons.Start;
      if (pressed(12) || y < -0.5) b |= buttons.Up;
      if (pressed(13) || y > 0.5) b |= buttons.Down;
      if (pressed(14) || x < -0.5) b |= buttons.Left;
      if (pressed(15) || x > 0.5) b |= buttons.Right;
      this.padState[player] = b;
      player++;
    }
  }

  /**
   * On-screen controls (touch.tsx), for player 1: the buttons held, plus
   * how far the thumb is from the stick's centre (-1..1, y down). The
   * N64 gets that as its analog stick, the others as 8-way directions.
   * Returns the directions held ("U", "DR", ...) for display.
   */
  setTouch(buttons: number, dx: number, dy: number): string {
    if (this.system === "n64") {
      this.touch = packPad(buttons, Math.round(dx * STICK_EDGE), Math.round(-dy * STICK_EDGE));
      return "";
    }
    const dir = BUTTONS[this.system];
    let dirs = "";
    if (Math.hypot(dx, dy) > 0.2) {
      // Eight equal slices of 45 degrees: an axis counts unless the
      // thumb is within 22.5 degrees of the other one. This can't press
      // left and right together, which real D-pads rule out too.
      const slice = Math.tan(Math.PI / 8);
      if (Math.abs(dy) > Math.abs(dx) * slice) dirs += dy < 0 ? "U" : "D";
      if (Math.abs(dx) > Math.abs(dy) * slice) dirs += dx < 0 ? "L" : "R";
    }
    if (dirs.includes("U")) buttons |= dir.Up;
    if (dirs.includes("D")) buttons |= dir.Down;
    if (dirs.includes("L")) buttons |= dir.Left;
    if (dirs.includes("R")) buttons |= dir.Right;
    this.touch = buttons;
    return dirs;
  }

  /** Controller word for the coming frame (keyboard OR gamepad OR touch).
   *  Unsigned: N64 words use bit 31 (stick Y sign — see packPad). */
  poll(player: Player): number {
    const touch = player === 0 ? this.touch : 0;
    if (this.system === "n64") {
      return mergeN64(mergeN64(n64Keys(this.held[player]), this.padState[player]), touch);
    }
    return (this.held[player] | this.padState[player] | touch) >>> 0;
  }

  /** Forget held keys, whose "up" event may never arrive. */
  releaseAll(): void {
    this.held.fill(0);
    this.touch = 0;
  }
}
