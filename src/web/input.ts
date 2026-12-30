/**
 * Input: turns the keyboard and the Gamepad API into controller words for the
 * active machine. The bit layout depends on the system (NES and Game Boy: 8
 * buttons in a byte; SNES: 12 buttons in the $4218 word; Game Boy Advance: 10
 * buttons as in its KEYINPUT register); see each core's button table. This
 * module tracks held keys, polls gamepads once per display tick, and ORs those
 * with the phone's on-screen buttons. The host samples the result once per
 * frame, right before it, which is also what TAS recording needs.
 *
 * 入力。キーボードと Gamepad API の状態を、動いているゲーム機のコントローラーの
 * 値（ワード）に変換する。ビットの並びはゲーム機ごとに違う（NES とゲームボーイは
 * 1 バイトに 8 個のボタン、SNES は $4218 のワードに 12 個のボタン、ゲームボーイ
 * アドバンスは KEYINPUT レジスタと同じ並びの 10 個のボタン）。各コアのボタンの表
 * を参照。このモジュールは、押されているキーを記録し、画面の更新ごとに 1 回ゲーム
 * パッドを調べ、スマートフォンの画面上のボタンと OR でまとめる。ホストはその結果
 * をフレームごとに、フレームの直前に 1 回読み取る。TAS の記録に必要なのも、この
 * 読み方。
 */

import { GameBoyButton } from "../cores/gameboy/joypad";
import { GbaButton } from "../cores/gba/keypad";
import { Button as NesButton } from "../cores/nes/controller";
import * as Gc from "../cores/gamecube/pad";
import { N64Button, packPad, padStickX, padStickY } from "../cores/n64/n64";
import { SnesButton } from "../cores/snes/snes";
import { type Player, PORTS, type SystemId } from "../cores/machine";

export type KeyBindings = Record<string, { player: Player; button: number }>;
export type AllBindings = Record<SystemId, KeyBindings>;

/** The buttons of the consoles that have a D-pad and no stick.
 *  十字ボタンがあり、スティックのないゲーム機のボタン。 */
const BUTTONS = { nes: NesButton, snes: SnesButton, gameboy: GameBoyButton, gba: GbaButton } as const;

/**
 * Keys that stand for the N64's analog stick. The game gets the stick as two
 * numbers (packPad), not as buttons, so these exist only in here; they use
 * the bits above the 16 real buttons.
 *
 * N64 のスティックの代わりに使うキー。ゲームはスティックをボタンではなく 2 つの
 * 数として受け取る（packPad）ので、この値はここでしか使わない。本物のボタン 16
 * 個より上のビットを使っている。
 */
export const StickKey = {
  Up: 0x10000,
  Down: 0x20000,
  Left: 0x40000,
  Right: 0x80000,
  /** Held with the others: tilt it only a little.
   *  ほかのキーと一緒に押す。スティックを少しだけ倒す。 */
  Walk: 0x100000,
} as const;

/** How far a real stick goes: about 84 of the 127 that would fit, and 70
 *  each way in the corners, because it moves in an eight-sided hole. Games
 *  are made for that (Mario only runs near the edge).
 *  実物のスティックが動く範囲。値としては 127 まで入るが、実際には約 84 まで。
 *  スティックは八角形の穴の中で動くので、斜めでは縦横それぞれ約 70 までになる。
 *  ゲームはこの範囲を前提に作られている（マリオが走るのは、端の近くまで倒した
 *  ときだけ）。 */
export const STICK_EDGE = 84;
const STICK_CORNER = 70;
const WALK = 0.45;
/** Sticks don't come back to the exact centre.
 *  スティックは、手を離しても中心に正確には戻らない。 */
const DEAD_ZONE = 0.1;

/** Where four keys push a stick, as x and y (up is positive).
 *  4 つのキーでスティックがどちらに倒れるか。x と y で返す（上が正）。 */
function keysTilt(up: number, down: number, left: number, right: number, edge: number, corner: number): [number, number] {
  const x = Math.sign(right) - Math.sign(left);
  const y = Math.sign(up) - Math.sign(down);
  const tilt = x && y ? corner : edge;
  return [Math.round(x * tilt), Math.round(y * tilt)];
}

/** What a keyboard's keys add up to, as an N64 pad word.
 *  キーボードのキーを合わせて、N64 のコントローラーのワードにする。 */
function n64Keys(held: number): number {
  const part = held & StickKey.Walk ? WALK : 1;
  const [x, y] = keysTilt(
    held & StickKey.Up, held & StickKey.Down, held & StickKey.Left, held & StickKey.Right, STICK_EDGE * part, STICK_CORNER * part,
  );
  return packPad(held, x, y);
}

/** From a stick's position as browsers have it (-1..1, y down) to a console's
 *  (y up), where it goes as far as `edge`.
 *  ブラウザが返すスティックの位置（-1〜1、y は下向き）を、ゲーム機の値（y は
 *  上向き、最大で `edge`）に変換する。 */
function stickTilt(x: number, y: number, edge: number): [number, number] {
  const tilt = Math.hypot(x, y);
  if (tilt < DEAD_ZONE) return [0, 0];
  // Start from 0 at the edge of the dead zone, not with a jump.
  // デッドゾーン（遊びの範囲）を出たところで、いきなり大きな値になるのではなく
  // 0 から始まるようにする。
  const scale = (edge * (Math.min(tilt, 1) - DEAD_ZONE)) / (1 - DEAD_ZONE) / tilt;
  return [Math.round(x * scale), Math.round(-y * scale)];
}

/** Two devices for the same player: buttons from both, and the stick from
 *  the one where it is tilted further.
 *  同じプレイヤーが 2 つの機器を使っている場合。ボタンは両方を合わせ、
 *  スティックは大きく倒されているほうを使う。 */
function mergeN64(a: number, b: number): number {
  const tilt = (word: number): number => Math.hypot(padStickX(word), padStickY(word));
  const stick = tilt(a) >= tilt(b) ? a : b;
  return (((a | b) & 0xffff) | (stick & ~0xffff)) >>> 0;
}

/**
 * The same for the GameCube's two sticks. Its buttons are in the upper half
 * of a pad's first number (cores/gamecube/pad.ts), so here the lower half is
 * free.
 *
 * ゲームキューブの 2 本のスティックについて同じことをする。ゲームキューブの
 * ボタンは、コントローラーの値の 1 つ目の数の上位半分にある
 * （cores/gamecube/pad.ts）ので、ここでは下位半分が空いている。
 */
export const GcKey = {
  Up: 0x01, Down: 0x02, Left: 0x04, Right: 0x08,
  CUp: 0x10, CDown: 0x20, CLeft: 0x40, CRight: 0x80,
  Walk: 0x100,
} as const;

/** Its sticks go about this far, also in an eight-sided hole.
 *  スティックが動くのはおよそこの範囲まで。これも八角形の穴の中で動く。 */
export const GC_EDGE = 100;
const GC_CORNER = 72;
/** Shoulder buttons that are pressed further than this click.
 *  L・R ボタンは、これより深く押すとカチッと鳴る。 */
const CLICK = 0.9;

/** What a GameCube controller says, in two numbers.
 *  ゲームキューブのコントローラーの状態を、2 つの数で表したもの。 */
type GcPad = readonly [pad: number, more: number];
const GC_NOTHING: GcPad = [0, 0];

/** Put those two together. Sticks are x and y, up to about GC_EDGE; `left` and
 *  `right` are how far the shoulder buttons are pressed, 0 to 1.
 *  その 2 つの数を組み立てる。スティックは x と y で、最大でおよそ GC_EDGE。
 *  `left` と `right` は L・R ボタンの押し込み具合で、0〜1。 */
function gcPad(buttons: number, [x, y]: [number, number], [cx, cy]: [number, number], left = 0, right = 0): GcPad {
  // Whoever clicks with a key or a finger has pressed all the way.
  // キーや指で押した場合は、奥まで押し込んだことにする。
  const l = buttons & Gc.GcButton.L ? 255 : Math.round(255 * left);
  const r = buttons & Gc.GcButton.R ? 255 : Math.round(255 * right);
  return [Gc.packPad(buttons, x, y), Gc.packMore(cx, cy, l, r)];
}

/** What a keyboard's keys add up to, as a GameCube pad.
 *  キーボードのキーを合わせて、ゲームキューブのコントローラーの値にする。 */
function gcKeys(held: number): GcPad {
  if (!held) return GC_NOTHING;
  const part = held & GcKey.Walk ? WALK : 1;
  return gcPad(
    held,
    keysTilt(held & GcKey.Up, held & GcKey.Down, held & GcKey.Left, held & GcKey.Right, GC_EDGE * part, GC_CORNER * part),
    keysTilt(held & GcKey.CUp, held & GcKey.CDown, held & GcKey.CLeft, held & GcKey.CRight, GC_EDGE, GC_CORNER),
  );
}

/** As mergeN64, and for each stick by itself.
 *  mergeN64 と同じ。スティックは 1 本ずつ別々に比べる。 */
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

/** Default bindings, as KeyboardEvent.code values, which don't depend on the
 *  keyboard's layout.
 *  初期設定のキー割り当て。KeyboardEvent.code の値を使うので、キーボードの配列
 *  に左右されない。 */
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
  // N64 のゲームはほとんどがスティックで操作するので、矢印キーはスティックに
  // 割り当てる。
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
  // できるだけ N64 と同じにしてある。4 つのボタンは実物のコントローラーと同じ
  // 位置にある。A を囲んで、左に B、右に X、上に Y。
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
  // The same eight buttons as on the NES, so the same keys.
  // ボタンは NES と同じ 8 個なので、キーも同じ。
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
  // The same keys as on the SNES, without the two buttons it doesn't have.
  // SNES と同じキー。ない 2 つのボタンの分だけ少ない。
  gba: {
    ArrowUp: { player: 0, button: GbaButton.Up },
    ArrowDown: { player: 0, button: GbaButton.Down },
    ArrowLeft: { player: 0, button: GbaButton.Left },
    ArrowRight: { player: 0, button: GbaButton.Right },
    KeyZ: { player: 0, button: GbaButton.B },
    KeyX: { player: 0, button: GbaButton.A },
    KeyQ: { player: 0, button: GbaButton.L },
    KeyW: { player: 0, button: GbaButton.R },
    ShiftRight: { player: 0, button: GbaButton.Select },
    Enter: { player: 0, button: GbaButton.Start },
  },
};

/**
 * Key settings from an earlier visit. Before keys could move the N64's stick,
 * the arrows were its D-pad. Everything is stored as soon as any setting is
 * changed, so those who never chose that have it stored, too.
 *
 * 以前に保存されたキー設定を読み込む。キーで N64 のスティックを操作できるように
 * なる前は、矢印キーは十字ボタンだった。何か 1 つでも設定を変えるとすべての設定
 * が保存されるので、矢印キーの割り当てを自分で選んでいない人の設定にも、その
 * 割り当てが入っている。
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

/** Button display order for remap UIs. / キー設定の画面にボタンを並べる順番。 */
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
  gba: [
    { name: "Up", button: GbaButton.Up },
    { name: "Down", button: GbaButton.Down },
    { name: "Left", button: GbaButton.Left },
    { name: "Right", button: GbaButton.Right },
    { name: "B", button: GbaButton.B },
    { name: "A", button: GbaButton.A },
    { name: "L", button: GbaButton.L },
    { name: "R", button: GbaButton.R },
    { name: "Select", button: GbaButton.Select },
    { name: "Start", button: GbaButton.Start },
  ],
};

export class Input {
  /** Which system's bindings/layout are live (set by the host on load).
   *  今どのゲーム機のキー割り当てとボタン配置を使っているか（ROM の読み込み時に
   *  ホストが設定する）。 */
  system: SystemId = "nes";
  bindings: AllBindings = structuredClone(DEFAULT_BINDINGS);
  private held = [0, 0, 0, 0];
  private padState = [0, 0, 0, 0];
  /** Each player's gamepad, as of the last poll.
   *  各プレイヤーのゲームパッド。最後に調べた時点のもの。 */
  readonly gamepads: (Gamepad | null)[] = [null, null, null, null];
  private touch = 0;
  /** GameCube: gamepads and touch, with everything they have to say.
   *  ゲームキューブ: ゲームパッドとタッチ操作の状態を、すべての情報を含めて
   *  持つ。 */
  private readonly gcPads: GcPad[] = [GC_NOTHING, GC_NOTHING, GC_NOTHING, GC_NOTHING];
  private gcTouch = GC_NOTHING;

  /** Hotkey hooks the app can attach (pause, savestate, etc.).
   *  アプリがホットキー（一時停止、ステートセーブなど）を受け取るためのフック。 */
  onHotkey: (code: string, down: boolean) => boolean = () => false;
  /** When set, the next keydown is delivered here instead (remap UI).
   *  設定されている間は、次に押されたキーをこちらに渡す（キー設定の画面）。 */
  captureNext: ((code: string) => void) | null = null;

  /**
   * Keyboard events set and clear bits; the emulator reads the result once
   * per frame.
   *
   * キーボードのイベントでビットを立てたり下ろしたりし、エミュレーターはその
   * 結果をフレームごとに 1 回読む。
   */
  attach(target: HTMLElement | Window): void {
    target.addEventListener("keydown", this.onKey as EventListener);
    target.addEventListener("keyup", this.onKey as EventListener);
  }

  /**
   * Switching consoles changes what the bits mean, so nothing may stay
   * pressed.
   *
   * ゲーム機を切り替えるとビットの意味が変わるので、押されたままのボタンが
   * あってはならない。
   */
  setSystem(system: SystemId): void {
    if (this.system !== system) {
      this.system = system;
      this.releaseAll();
    }
  }

  private onKey = (e: KeyboardEvent): void => {
    // Holding a key makes the browser send it again and again.
    // キーを押し続けると、ブラウザが同じイベントを繰り返し送ってくる。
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
    // ホットキーを先に調べ、次にゲームのボタンを調べる。preventDefault を呼ぶ
    // と、たとえば矢印キーでページがスクロールするのを防げる。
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

  /** Rebind a button to a key (clearing the key's old use).
   *  ボタンを別のキーに割り当て直す（そのキーの元の割り当ては消える）。 */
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

  /** UI helper: which key currently drives a button?
   *  画面表示用: このボタンは今どのキーに割り当てられているか。 */
  keyFor(player: Player, button: number): string {
    for (const [code, b] of Object.entries(this.bindings[this.system])) {
      if (b.player === player && b.button === button) return code;
    }
    return "-";
  }

  /**
   * Poll connected gamepads. The API gives a snapshot, so this is done once per
   * display tick. Pad 0 → player 1, pad 1 → player 2, and so on. The "standard"
   * layout maps 1:1 onto a SNES pad (bottom/right/left/top = B/A/Y/X, shoulders
   * = L/R). On the NES, Game Boy and Game Boy Advance, both right-hand columns
   * act as B/A.
   *
   * 接続されているゲームパッドの状態を調べる。この API は呼び出した時点の状態を
   * 返すので、画面の更新ごとに 1 回呼ぶ。パッド 0 がプレイヤー 1、パッド 1 が
   * プレイヤー 2 というように対応する。「standard」配列は SNES のコントローラー
   * と 1 対 1 で対応する（下/右/左/上が B/A/Y/X、肩のボタンが L/R）。NES と
   * ゲームボーイ、ゲームボーイアドバンスでは、右側のボタンが 2 列とも B/A になる。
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
      if (this.system === "n64") {
        // N64 layout on a "standard" pad: face bottom = A, face left =
        // B (where B sits on the real controller), triggers = Z,
        // shoulders = L/R, right stick = C buttons, left stick =
        // the analog stick, and Select, which the N64 doesn't have, is
        // the button on the GameShark.
        // 「standard」配列のゲームパッドでの N64 のボタン配置。下のボタンが A、
        // 左のボタンが B（実物のコントローラーで B がある位置）、トリガーが Z、
        // 肩のボタンが L/R、右スティックが C ボタン、左スティックが 3D
        // スティック。N64 にはない Select は、GameShark のボタンとして使う。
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
        // ボタンは書かれている文字ではなく位置で対応させる。A が下、B がその
        // 左、X が右、Y が上。トリガーは L と R で、どこまで押し込んだかも
        // わかる。Z は肩のボタン。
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
        if (this.system === "gba") {
          if (pressed(4) || pressed(6)) b |= GbaButton.L;
          if (pressed(5) || pressed(7)) b |= GbaButton.R;
        }
      }
      // The rest is the same everywhere, only the bits differ. The stick
      // works as a second D-pad.
      // 残りはどのゲーム機でも同じで、違うのはビットだけ。スティックは、もう 1
      // つの十字ボタンとして使える。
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
   * N64 and the GameCube get that as their analog stick, the others as 8-way
   * directions. `cx` and `cy`: the GameCube's second stick.
   * Returns the directions held ("U", "DR", ...) for display.
   *
   * 画面上のボタン（touch.tsx）。プレイヤー 1 用。押されているボタンと、親指が
   * スティックの中心からどれだけ離れているか（-1〜1、y は下向き）を渡す。N64 と
   * ゲームキューブはこれをスティックとして受け取り、ほかのゲーム機は 8 方向の
   * 入力として受け取る。`cx` と `cy` はゲームキューブの 2 本目のスティック。
   * 表示用に、押されている方向（"U"、"DR"など）を返す。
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
    const dir = BUTTONS[this.system];
    let dirs = "";
    if (Math.hypot(dx, dy) > 0.2) {
      // Eight equal slices of 45 degrees: an axis counts unless the
      // thumb is within 22.5 degrees of the other one. This can't press
      // left and right together, which real D-pads rule out too.
      // 45 度ずつ 8 等分する。親指がもう一方の軸から 22.5 度以内にある場合を除
      // き、その軸を押したことにする。こうすると左と右が同時に押されることは
      // ない。実物の十字ボタンでも、これは起こらない。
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

  /** Controller word for the coming frame: keyboard, gamepad and touch
   *  together. It is unsigned, because N64 words use bit 31 (the sign of the
   *  stick's Y; see packPad).
   *  次のフレームで使うコントローラーのワード。キーボード、ゲームパッド、タッチ
   *  操作を合わせたもの。N64 のワードはビット 31（スティックの Y の符号。
   *  packPad を参照）も使うので、符号なしの値にする。 */
  poll(player: Player): number {
    if (this.system === "gamecube") return this.pollGc(player)[0];
    const touch = player === 0 ? this.touch : 0;
    if (this.system === "n64") {
      return mergeN64(mergeN64(n64Keys(this.held[player]), this.padState[player]), touch);
    }
    return (this.held[player] | this.padState[player] | touch) >>> 0;
  }

  /** What doesn't fit into that number: 0, except on the GameCube.
   *  上の数に入りきらない分。ゲームキューブ以外では 0。 */
  pollMore(player: Player): number {
    return this.system === "gamecube" ? this.pollGc(player)[1] : 0;
  }

  /** Keyboard, gamepad and touch together, or that nothing is plugged in.
   *  キーボード、ゲームパッド、タッチ操作を合わせた値。何も接続されていない場合
   *  は、それを示す値。 */
  private pollGc(player: Player): GcPad {
    // Games look at which controllers are plugged in. Without a gamepad, that
    // is player 1's, and those of whom has chosen some keys.
    // ゲームは、どのコントローラーが接続されているかを調べる。ゲームパッドがな
    // ければ、接続されていることにするのはプレイヤー 1 と、キーが割り当てられて
    // いるプレイヤーだけ。
    if (player && !this.gamepads[player] && !Object.values(this.bindings.gamecube).some((b) => b.player === player)) {
      return [Gc.UNPLUGGED, 0];
    }
    const pad = mergeGc(gcKeys(this.held[player]), this.gcPads[player]);
    return player === 0 ? mergeGc(pad, this.gcTouch) : pad;
  }

  /** Forget held keys, whose "up" event may never arrive.
   *  押されたままのキーを忘れる。離したことを知らせるイベントが来ない場合がある
   *  ため。 */
  releaseAll(): void {
    this.held.fill(0);
    this.touch = 0;
    this.gcTouch = GC_NOTHING;
  }
}
