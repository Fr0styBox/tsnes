/**
 * Input: keyboard + Gamepad API → controller words for the active
 * machine. Bit layouts are per system (NES: 8 buttons in a byte; SNES:
 * 12 buttons in the $4218 word) — see each core's button table. This
 * module tracks held keys per system, polls gamepads once per display
 * tick, and ORs those with the phone's on-screen buttons; the host samples the result at frame
 * boundaries, which is also exactly what TAS recording needs.
 */

import { Button as NesButton } from "../cores/nes/controller";
import { N64Button, packPad } from "../cores/n64/n64";
import { SnesButton } from "../cores/snes/snes";
import type { SystemId } from "../cores/machine";

export type KeyBindings = Record<string, { player: 0 | 1; button: number }>;
export type AllBindings = Record<SystemId, KeyBindings>;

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
  // Keyboard drives the N64's digital controls; the analog stick needs
  // a gamepad (a keyboard-as-full-tilt mode is planned for N6 —
  // docs/N64-PLAN.md).
  n64: {
    ArrowUp: { player: 0, button: N64Button.Up },
    ArrowDown: { player: 0, button: N64Button.Down },
    ArrowLeft: { player: 0, button: N64Button.Left },
    ArrowRight: { player: 0, button: N64Button.Right },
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
  },
};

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
  ],
};

export class Input {
  /** Which system's bindings/layout are live (set by the host on load). */
  system: SystemId = "nes";
  bindings: AllBindings = structuredClone(DEFAULT_BINDINGS);
  private held = [0, 0];
  private padState = [0, 0];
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
  rebind(player: 0 | 1, button: number, code: string): void {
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
  keyFor(player: 0 | 1, button: number): string {
    for (const [code, b] of Object.entries(this.bindings[this.system])) {
      if (b.player === player && b.button === button) return code;
    }
    return "—";
  }

  /**
   * Poll connected gamepads (snapshot API — once per display tick).
   * Pad 0 → player 1, pad 1 → player 2. The "standard" layout maps
   * 1:1 onto a SNES pad (bottom/right/left/top = B/A/Y/X, shoulders =
   * L/R); for NES both right-hand columns act as B/A.
   */
  pollGamepads(): void {
    this.padState[0] = this.padState[1] = 0;
    if (typeof navigator === "undefined" || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    let player = 0;
    for (const pad of pads) {
      if (!pad || player > 1) continue;
      const pressed = (i: number) => pad.buttons[i]?.pressed ?? false;
      let b = 0;
      if (this.system === "nes") {
        if (pressed(0) || pressed(1)) b |= NesButton.A;
        if (pressed(2) || pressed(3)) b |= NesButton.B;
        if (pressed(8)) b |= NesButton.Select;
        if (pressed(9)) b |= NesButton.Start;
        if (pressed(12)) b |= NesButton.Up;
        if (pressed(13)) b |= NesButton.Down;
        if (pressed(14)) b |= NesButton.Left;
        if (pressed(15)) b |= NesButton.Right;
      } else if (this.system === "n64") {
        // N64 layout on a "standard" pad: face bottom = A, face left =
        // B (where B sits on the real controller), triggers = Z,
        // shoulders = L/R, right stick = C buttons, left stick =
        // the analog stick (raw axes, packed into the word — dead-zone
        // and calibration UI come with N6).
        if (pressed(0)) b |= N64Button.A;
        if (pressed(2)) b |= N64Button.B;
        if (pressed(6) || pressed(7)) b |= N64Button.Z;
        if (pressed(4)) b |= N64Button.L;
        if (pressed(5)) b |= N64Button.R;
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
        // Real sticks report ~±84 at the gates, not the encoding's
        // ±127 — games calibrated to that (SM64's run threshold).
        const sx = Math.round((pad.axes[0] ?? 0) * 84);
        const sy = Math.round(-(pad.axes[1] ?? 0) * 84); // N64 Y is up-positive
        this.padState[player] = packPad(b, sx, sy);
        player++;
        continue;
      } else {
        if (pressed(0)) b |= SnesButton.B;
        if (pressed(1)) b |= SnesButton.A;
        if (pressed(2)) b |= SnesButton.Y;
        if (pressed(3)) b |= SnesButton.X;
        if (pressed(4)) b |= SnesButton.L;
        if (pressed(5)) b |= SnesButton.R;
        if (pressed(8)) b |= SnesButton.Select;
        if (pressed(9)) b |= SnesButton.Start;
        if (pressed(12)) b |= SnesButton.Up;
        if (pressed(13)) b |= SnesButton.Down;
        if (pressed(14)) b |= SnesButton.Left;
        if (pressed(15)) b |= SnesButton.Right;
      }
      const x = pad.axes[0] ?? 0;
      const y = pad.axes[1] ?? 0;
      const dir = this.system === "nes" ? NesButton : SnesButton;
      if (x < -0.5) b |= dir.Left;
      if (x > 0.5) b |= dir.Right;
      if (y < -0.5) b |= dir.Up;
      if (y > 0.5) b |= dir.Down;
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
      // Same ±84 full tilt as gamepads; see pollGamepads.
      this.touch = packPad(buttons, Math.round(dx * 84), Math.round(-dy * 84));
      return "";
    }
    const dir = this.system === "nes" ? NesButton : SnesButton;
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
  poll(player: 0 | 1): number {
    const touch = player === 0 ? this.touch : 0;
    return (this.held[player] | this.padState[player] | touch) >>> 0;
  }

  /** Forget held keys, whose "up" event may never arrive. */
  releaseAll(): void {
    this.held[0] = this.held[1] = 0;
    this.touch = 0;
  }
}
