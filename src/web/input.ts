/**
 * Input: keyboard + Gamepad API → NES controller bytes.
 *
 * The emulator core wants one byte per controller per frame (bit 0=A,
 * 1=B, 2=Select, 3=Start, 4=Up, 5=Down, 6=Left, 7=Right — see
 * controller.ts). This module tracks held keys, polls gamepads once a
 * frame, and ORs the two sources; the host samples the result at frame
 * boundaries, which is also exactly what TAS recording needs.
 */

import { Button } from "../cores/nes/controller";

export type KeyBindings = Record<string, { player: 0 | 1; button: Button }>;

/** Default bindings (KeyboardEvent.code values — layout-independent). */
export const DEFAULT_BINDINGS: KeyBindings = {
  ArrowUp: { player: 0, button: Button.Up },
  ArrowDown: { player: 0, button: Button.Down },
  ArrowLeft: { player: 0, button: Button.Left },
  ArrowRight: { player: 0, button: Button.Right },
  KeyZ: { player: 0, button: Button.B },
  KeyX: { player: 0, button: Button.A },
  ShiftRight: { player: 0, button: Button.Select },
  Enter: { player: 0, button: Button.Start },
};

/** Order used by remapping UIs. */
export const BUTTON_ORDER: { name: string; button: Button }[] = [
  { name: "Up", button: Button.Up },
  { name: "Down", button: Button.Down },
  { name: "Left", button: Button.Left },
  { name: "Right", button: Button.Right },
  { name: "B", button: Button.B },
  { name: "A", button: Button.A },
  { name: "Select", button: Button.Select },
  { name: "Start", button: Button.Start },
];

export class Input {
  bindings: KeyBindings = { ...DEFAULT_BINDINGS };
  private held = [0, 0];
  private padState = [0, 0];

  /** Hotkey hooks the app can attach (pause, savestate, etc.). */
  onHotkey: (code: string, down: boolean) => boolean = () => false;
  /** When set, the next keydown is delivered here instead (remap UI). */
  captureNext: ((code: string) => void) | null = null;

  attach(target: HTMLElement | Window): void {
    target.addEventListener("keydown", this.onKey as EventListener);
    target.addEventListener("keyup", this.onKey as EventListener);
  }

  private onKey = (e: KeyboardEvent): void => {
    if (e.repeat) return;
    const down = e.type === "keydown";
    if (this.captureNext && down) {
      e.preventDefault();
      const cb = this.captureNext;
      this.captureNext = null;
      cb(e.code);
      return;
    }
    if (this.onHotkey(e.code, down)) {
      e.preventDefault();
      return;
    }
    const bind = this.bindings[e.code];
    if (!bind) return;
    e.preventDefault();
    if (down) this.held[bind.player] |= bind.button;
    else this.held[bind.player] &= ~bind.button;
  };

  /** Rebind a NES button to a key (clearing the key's old use). */
  rebind(player: 0 | 1, button: Button, code: string): void {
    for (const k of Object.keys(this.bindings)) {
      const b = this.bindings[k];
      if (b.player === player && b.button === button) delete this.bindings[k];
      else if (k === code) delete this.bindings[k];
    }
    this.bindings[code] = { player, button };
    this.releaseAll();
  }

  /** UI helper: which key currently drives a button? */
  keyFor(player: 0 | 1, button: Button): string {
    for (const [code, b] of Object.entries(this.bindings)) {
      if (b.player === player && b.button === button) return code;
    }
    return "—";
  }

  /**
   * Poll connected gamepads (call once per frame — the Gamepad API is
   * snapshot-based, not event-based). Pad 0 → player 1, pad 1 → player
   * 2, "standard" layout: both right-hand button columns work (bottom/
   * left = B-ish A-ish), dpad on 12-15, stick as fallback dpad.
   */
  pollGamepads(): void {
    this.padState[0] = this.padState[1] = 0;
    if (typeof navigator === "undefined" || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    let player = 0;
    for (const pad of pads) {
      if (!pad || player > 1) continue;
      let b = 0;
      const pressed = (i: number) => pad.buttons[i]?.pressed ?? false;
      if (pressed(0)) b |= Button.A; // bottom face
      if (pressed(1)) b |= Button.A; // right face
      if (pressed(2)) b |= Button.B; // left face
      if (pressed(3)) b |= Button.B; // top face
      if (pressed(8)) b |= Button.Select;
      if (pressed(9)) b |= Button.Start;
      if (pressed(12)) b |= Button.Up;
      if (pressed(13)) b |= Button.Down;
      if (pressed(14)) b |= Button.Left;
      if (pressed(15)) b |= Button.Right;
      const x = pad.axes[0] ?? 0;
      const y = pad.axes[1] ?? 0;
      if (x < -0.5) b |= Button.Left;
      if (x > 0.5) b |= Button.Right;
      if (y < -0.5) b |= Button.Up;
      if (y > 0.5) b |= Button.Down;
      this.padState[player] = b;
      player++;
    }
  }

  /** Controller byte for the coming frame (keyboard OR gamepad). */
  poll(player: 0 | 1): number {
    return this.held[player] | this.padState[player];
  }

  releaseAll(): void {
    this.held[0] = this.held[1] = 0;
  }
}
