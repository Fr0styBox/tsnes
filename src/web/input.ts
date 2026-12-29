/**
 * Input: keyboard + Gamepad API → controller words for the active
 * machine. Bit layouts are per system (NES: 8 buttons in a byte; SNES:
 * 12 buttons in the $4218 word) — see each core's button table. This
 * module tracks held keys per system, polls gamepads once per display
 * tick, and ORs those with the phone's on-screen buttons; the host samples the result at frame
 * boundaries, which is also exactly what TAS recording needs.
 */

import { Button as NesButton } from "../cores/nes/controller";
import * as Gc from "../cores/gamecube/pad";
import { N64Button, packPad, padStickX, padStickY } from "../cores/n64/n64";
import { SnesButton } from "../cores/snes/snes";
import { type Player, PORTS, type SystemId } from "../cores/machine";

export type KeyBindings = Record<string, { player: Player; button: number }>;
export type AllBindings = Record<SystemId, KeyBindings>;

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

/** Where four keys push a stick, as x and y (up is positive). */
function keysTilt(up: number, down: number, left: number, right: number, edge: number, corner: number): [number, number] {
  const x = Math.sign(right) - Math.sign(left);
  const y = Math.sign(up) - Math.sign(down);
  const tilt = x && y ? corner : edge;
  return [Math.round(x * tilt), Math.round(y * tilt)];
}

/** What a keyboard's keys add up to, as an N64 pad word. */
function n64Keys(held: number): number {
  const part = held & StickKey.Walk ? WALK : 1;
  const [x, y] = keysTilt(
    held & StickKey.Up, held & StickKey.Down, held & StickKey.Left, held & StickKey.Right, STICK_EDGE * part, STICK_CORNER * part,
  );
  return packPad(held, x, y);
}

/** From a stick's position as browsers have it (-1..1, y down) to a console's
 *  (y up), where it goes as far as `edge`. */
function stickTilt(x: number, y: number, edge: number): [number, number] {
  const tilt = Math.hypot(x, y);
  if (tilt < DEAD_ZONE) return [0, 0];
  // Start from 0 at the edge of the dead zone, not with a jump.
  const scale = (edge * (Math.min(tilt, 1) - DEAD_ZONE)) / (1 - DEAD_ZONE) / tilt;
  return [Math.round(x * scale), Math.round(-y * scale)];
}

/** Two devices for the same player: buttons from both, and the stick from
 *  the one where it is tilted further. */
function mergeN64(a: number, b: number): number {
  const tilt = (word: number): number => Math.hypot(padStickX(word), padStickY(word));
  const stick = tilt(a) >= tilt(b) ? a : b;
  return (((a | b) & 0xffff) | (stick & ~0xffff)) >>> 0;
}

/**
 * The same for the GameCube's two sticks. Its buttons are in the upper half
 * of a pad's first number (cores/gamecube/pad.ts), so here the lower half is
 * free.
 */
export const GcKey = {
  Up: 0x01, Down: 0x02, Left: 0x04, Right: 0x08,
  CUp: 0x10, CDown: 0x20, CLeft: 0x40, CRight: 0x80,
  Walk: 0x100,
} as const;

/** Its sticks go about this far, also in an eight-sided hole. */
const GC_EDGE = 100;
const GC_CORNER = 72;
/** Shoulder buttons that are pressed further than this click. */
const CLICK = 0.9;

/** What a GameCube controller says, in two numbers. */
type GcPad = readonly [pad: number, more: number];
const GC_NOTHING: GcPad = [0, 0];

/** Put those two together. Sticks are x and y, up to about GC_EDGE; `left` and
 *  `right` are how far the shoulder buttons are pressed, 0 to 1. */
function gcPad(buttons: number, [x, y]: [number, number], [cx, cy]: [number, number], left = 0, right = 0): GcPad {
  // Whoever clicks with a key or a finger has pressed all the way.
  const l = buttons & Gc.GcButton.L ? 255 : Math.round(255 * left);
  const r = buttons & Gc.GcButton.R ? 255 : Math.round(255 * right);
  return [Gc.packPad(buttons, x, y), Gc.packMore(cx, cy, l, r)];
}

/** What a keyboard's keys add up to, as a GameCube pad. */
function gcKeys(held: number): GcPad {
  if (!held) return GC_NOTHING;
  const part = held & GcKey.Walk ? WALK : 1;
  return gcPad(
    held,
    keysTilt(held & GcKey.Up, held & GcKey.Down, held & GcKey.Left, held & GcKey.Right, GC_EDGE * part, GC_CORNER * part),
    keysTilt(held & GcKey.CUp, held & GcKey.CDown, held & GcKey.CLeft, held & GcKey.CRight, GC_EDGE, GC_CORNER),
  );
}

/** As mergeN64, and for each stick by itself. */
function mergeGc(a: GcPad, b: GcPad): GcPad {
  if (!b[0] && !b[1]) return a;
  const main = Math.hypot(Gc.stickX(a[0]), Gc.stickY(a[0])) >= Math.hypot(Gc.stickX(b[0]), Gc.stickY(b[0])) ? a : b;
  const c = Math.hypot(Gc.cStickX(a[1]), Gc.cStickY(a[1])) >= Math.hypot(Gc.cStickX(b[1]), Gc.cStickY(b[1])) ? a : b;
  const shoulder = (shift: number): number => Math.max((a[1] >> shift) & 0xff, (b[1] >> shift) & 0xff);
  return [
    Gc.packPad(a[0] | b[0], Gc.stickX(main[0]), Gc.stickY(main[0])),
    Gc.packMore(Gc.cStickX(c[1]), Gc.cStickY(c[1]), shoulder(8), shoulder(0)),
  ];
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
  // Like the N64, as far as it goes. The four buttons are where they are on
  // the controller, around A: B to the left, X to the right, Y above.
  gamecube: {
    ArrowUp: { player: 0, button: GcKey.Up },
    ArrowDown: { player: 0, button: GcKey.Down },
    ArrowLeft: { player: 0, button: GcKey.Left },
    ArrowRight: { player: 0, button: GcKey.Right },
    ShiftLeft: { player: 0, button: GcKey.Walk },
    KeyT: { player: 0, button: Gc.GcButton.Up },
    KeyG: { player: 0, button: Gc.GcButton.Down },
    KeyF: { player: 0, button: Gc.GcButton.Left },
    KeyH: { player: 0, button: Gc.GcButton.Right },
    KeyX: { player: 0, button: Gc.GcButton.A },
    KeyZ: { player: 0, button: Gc.GcButton.B },
    KeyC: { player: 0, button: Gc.GcButton.X },
    KeyS: { player: 0, button: Gc.GcButton.Y },
    KeyD: { player: 0, button: Gc.GcButton.Z },
    KeyQ: { player: 0, button: Gc.GcButton.L },
    KeyW: { player: 0, button: Gc.GcButton.R },
    KeyI: { player: 0, button: GcKey.CUp },
    KeyK: { player: 0, button: GcKey.CDown },
    KeyJ: { player: 0, button: GcKey.CLeft },
    KeyL: { player: 0, button: GcKey.CRight },
    Enter: { player: 0, button: Gc.GcButton.Start },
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
  gamecube: [
    { name: "Stick up", button: GcKey.Up },
    { name: "Stick down", button: GcKey.Down },
    { name: "Stick left", button: GcKey.Left },
    { name: "Stick right", button: GcKey.Right },
    { name: "Walk", button: GcKey.Walk },
    { name: "D-Up", button: Gc.GcButton.Up },
    { name: "D-Down", button: Gc.GcButton.Down },
    { name: "D-Left", button: Gc.GcButton.Left },
    { name: "D-Right", button: Gc.GcButton.Right },
    { name: "A", button: Gc.GcButton.A },
    { name: "B", button: Gc.GcButton.B },
    { name: "X", button: Gc.GcButton.X },
    { name: "Y", button: Gc.GcButton.Y },
    { name: "Z", button: Gc.GcButton.Z },
    { name: "L", button: Gc.GcButton.L },
    { name: "R", button: Gc.GcButton.R },
    { name: "C-Up", button: GcKey.CUp },
    { name: "C-Down", button: GcKey.CDown },
    { name: "C-Left", button: GcKey.CLeft },
    { name: "C-Right", button: GcKey.CRight },
    { name: "Start", button: Gc.GcButton.Start },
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
  /** GameCube: gamepads and touch, with everything they have to say. */
  private readonly gcPads: GcPad[] = [GC_NOTHING, GC_NOTHING, GC_NOTHING, GC_NOTHING];
  private gcTouch = GC_NOTHING;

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
   * L/R); for NES both right-hand columns act as B/A.
   */
  pollGamepads(): void {
    this.padState.fill(0);
    this.gcPads.fill(GC_NOTHING);
    this.gamepads.fill(null);
    if (typeof navigator === "undefined" || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    let player = 0;
    for (const pad of pads) {
      if (!pad || player >= PORTS[this.system]) continue;
      this.gamepads[player] = pad;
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
        this.padState[player] = packPad(b, ...stickTilt(pad.axes[0] ?? 0, pad.axes[1] ?? 0, STICK_EDGE));
        player++;
        continue;
      } else if (this.system === "gamecube") {
        // Buttons by where they are, not by what is written on them: A at
        // the bottom, B left of it, X right, Y on top. The triggers are L and
        // R, which feel how far they are pressed. Z is a shoulder button.
        const { GcButton } = Gc;
        const far = (i: number): number => pad.buttons[i]?.value ?? (pressed(i) ? 1 : 0);
        if (pressed(0)) b |= GcButton.A;
        if (pressed(1)) b |= GcButton.X;
        if (pressed(2)) b |= GcButton.B;
        if (pressed(3)) b |= GcButton.Y;
        if (pressed(4) || pressed(5)) b |= GcButton.Z;
        if (far(6) > CLICK) b |= GcButton.L;
        if (far(7) > CLICK) b |= GcButton.R;
        if (pressed(9)) b |= GcButton.Start;
        if (pressed(12)) b |= GcButton.Up;
        if (pressed(13)) b |= GcButton.Down;
        if (pressed(14)) b |= GcButton.Left;
        if (pressed(15)) b |= GcButton.Right;
        const [x = 0, y = 0, cx = 0, cy = 0] = pad.axes;
        this.gcPads[player] = gcPad(b, stickTilt(x, y, GC_EDGE), stickTilt(cx, cy, GC_EDGE), far(6), far(7));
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
   * N64 and the GameCube get that as their analog stick, the others as 8-way
   * directions. `cx` and `cy`: the GameCube's second stick.
   * Returns the directions held ("U", "DR", ...) for display.
   */
  setTouch(buttons: number, dx: number, dy: number, cx = 0, cy = 0): string {
    if (this.system === "gamecube") {
      const at = (x: number, y: number): [number, number] => [Math.round(x * GC_EDGE), Math.round(-y * GC_EDGE)];
      this.gcTouch = gcPad(buttons, at(dx, dy), at(cx, cy));
      return "";
    }
    if (this.system === "n64") {
      this.touch = packPad(buttons, Math.round(dx * STICK_EDGE), Math.round(-dy * STICK_EDGE));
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
  poll(player: Player): number {
    if (this.system === "gamecube") return this.pollGc(player)[0];
    const touch = player === 0 ? this.touch : 0;
    if (this.system === "n64") {
      return mergeN64(mergeN64(n64Keys(this.held[player]), this.padState[player]), touch);
    }
    return (this.held[player] | this.padState[player] | touch) >>> 0;
  }

  /** What doesn't fit into that number: 0, except on the GameCube. */
  pollMore(player: Player): number {
    return this.system === "gamecube" ? this.pollGc(player)[1] : 0;
  }

  /** Keyboard, gamepad and touch together, or that nothing is plugged in. */
  private pollGc(player: Player): GcPad {
    // Games look at which controllers are plugged in. Without a gamepad, that
    // is player 1's, and those of whom has chosen some keys.
    if (player && !this.gamepads[player] && !Object.values(this.bindings.gamecube).some((b) => b.player === player)) {
      return [Gc.UNPLUGGED, 0];
    }
    const pad = mergeGc(gcKeys(this.held[player]), this.gcPads[player]);
    return player === 0 ? mergeGc(pad, this.gcTouch) : pad;
  }

  /** Forget held keys, whose "up" event may never arrive. */
  releaseAll(): void {
    this.held.fill(0);
    this.touch = 0;
    this.gcTouch = GC_NOTHING;
  }
}
