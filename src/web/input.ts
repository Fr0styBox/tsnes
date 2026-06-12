/**
 * Input: keyboard (and, from M9, gamepads) → NES controller bytes.
 *
 * The emulator core wants one byte per controller per frame (bit 0=A,
 * 1=B, 2=Select, 3=Start, 4=Up, 5=Down, 6=Left, 7=Right — see
 * controller.ts). This module tracks held keys and renders that byte on
 * demand; the host samples it once per frame, which is also exactly
 * what TAS recording needs.
 */

import { Button } from "../core/controller";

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

export class Input {
  bindings: KeyBindings = { ...DEFAULT_BINDINGS };
  private held = [0, 0];

  /** Hotkey hooks the app can attach (pause, savestate, etc.). */
  onHotkey: (code: string, down: boolean) => boolean = () => false;

  attach(target: HTMLElement | Window): void {
    target.addEventListener("keydown", this.onKey as EventListener);
    target.addEventListener("keyup", this.onKey as EventListener);
  }

  private onKey = (e: KeyboardEvent): void => {
    if (e.repeat) return;
    const down = e.type === "keydown";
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

  /** Controller byte for the coming frame. */
  poll(player: 0 | 1): number {
    return this.held[player];
  }

  releaseAll(): void {
    this.held[0] = this.held[1] = 0;
  }
}
