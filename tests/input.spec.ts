/** Keyboard, gamepads and rumble, without a browser: the few things of it
 *  that are needed are made up here.
 *  キーボード、ゲームパッド、振動を、ブラウザなしで試す。ブラウザの機能のうち
 *  必要なものだけを、ここで作る。 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { GameBoyButton } from "../src/cores/gameboy/joypad";
import * as Gc from "../src/cores/gamecube/pad";
import { GbaButton } from "../src/cores/gba/keypad";
import type { SystemId } from "../src/cores/machine";
import { N64Button, packPad, padStickX, padStickY } from "../src/cores/n64/n64";
import { type AllBindings, DEFAULT_BINDINGS, GcKey, Input, restoreBindings, StickKey } from "../src/web/input";
import { Rumble } from "../src/web/rumble";

/** An Input that listens to `press` and `release`.
 *  `press` と `release` を受け取る Input。 */
function keyboard(system: SystemId) {
  const input = new Input();
  input.setSystem(system);
  let listener: (e: unknown) => void = () => {};
  input.attach({ addEventListener: (_: string, f: typeof listener) => (listener = f) } as unknown as Window);
  const send = (type: string) => (code: string) => listener({ type, code, repeat: false, preventDefault() {} });
  return { input, press: send("keydown"), release: send("keyup") };
}

const stick = (word: number): [number, number] => [padStickX(word), padStickY(word)];

/** `triggers`: how far the two of them are pressed, 0 to 1.
 *  `triggers`: 2 つのトリガーをどこまで押しているか（0〜1）。 */
function gamepads(...pads: { buttons?: number[]; axes?: number[]; triggers?: [number, number] }[]): void {
  const list = pads.map(({ buttons = [], axes = [0, 0, 0, 0], triggers = [0, 0] }, index) => ({
    index, axes,
    buttons: Array.from({ length: 17 }, (_, i) => {
      const value = buttons.includes(i) ? 1 : i === 6 || i === 7 ? triggers[i - 6] : 0;
      return { pressed: value > 0.1, value };
    }),
  }));
  vi.stubGlobal("navigator", { getGamepads: () => [null, ...list] });
}
afterEach(() => vi.unstubAllGlobals());

describe("keyboard on the N64", () => {
  it("moves the stick with the arrows", () => {
    const { input, press, release } = keyboard("n64");
    press("ArrowUp");
    expect(input.poll(0)).toBe(packPad(0, 0, 84));
    press("ArrowLeft");
    press("KeyX");
    expect(input.poll(0)).toBe(packPad(N64Button.A, -70, 70)); // the corner of the hole / スティックの穴の角
    press("ArrowRight"); // left and right cancel out / 左と右は打ち消し合う
    expect(stick(input.poll(0))).toEqual([0, 84]);
    release("ArrowLeft");
    release("ArrowRight");
    press("ShiftLeft");
    expect(stick(input.poll(0))).toEqual([0, 38]);
    release("ArrowUp");
    expect(input.poll(0)).toBe(N64Button.A);
    press("KeyT");
    expect(input.poll(0)).toBe(N64Button.A | N64Button.Up);
  });

  it("gives players 2 to 4 keys of their own", () => {
    const { input, press } = keyboard("n64");
    input.rebind(3, StickKey.Down, "Numpad2");
    expect(input.keyFor(3, StickKey.Down)).toBe("Numpad2");
    press("Numpad2");
    expect([input.poll(0), input.poll(1), input.poll(2)]).toEqual([0, 0, 0]);
    expect(stick(input.poll(3))).toEqual([0, -84]);
  });

  it("brings old settings up to date, but not changed ones", () => {
    const old = structuredClone(DEFAULT_BINDINGS);
    for (const [code, name] of [["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"]] as const) {
      old.n64[code] = { player: 0, button: N64Button[name] };
    }
    for (const code of ["KeyT", "KeyG", "KeyF", "KeyH", "ShiftLeft", "KeyB"]) delete old.n64[code];
    old.n64.KeyG = { player: 0, button: N64Button.Z }; // the player's own choice / プレイヤー自身が選んだもの
    const now = restoreBindings(structuredClone(old));
    expect(now.n64.ArrowUp.button).toBe(StickKey.Up);
    expect(now.n64.KeyT.button).toBe(N64Button.Up);
    expect(now.n64.KeyG.button).toBe(N64Button.Z);
    expect(now.nes).toEqual(old.nes);
    // Whoever puts the D-pad back on the arrows keeps it there.
    // 十字ボタンを矢印キーに戻した人の設定は、そのまま残す。
    now.n64.ArrowUp = { player: 0, button: N64Button.Up };
    expect(restoreBindings(structuredClone(now))).toEqual(now);
    // From before there was an N64.
    // N64 に対応する前の設定。
    const { nes, snes } = old;
    expect(restoreBindings({ nes, snes } as Partial<AllBindings>).n64).toEqual(DEFAULT_BINDINGS.n64);
  });
});

it("the keyboard has the Game Boy's buttons, also with settings from before there was one", () => {
  const { input, press, release } = keyboard("gameboy");
  const { nes, snes, n64 } = DEFAULT_BINDINGS;
  input.bindings = restoreBindings({ nes, snes, n64 } as Partial<AllBindings>);
  press("ArrowUp");
  press("KeyX");
  expect(input.poll(0)).toBe(GameBoyButton.Up | GameBoyButton.A);
  release("ArrowUp");
  release("KeyX");
  press("Enter");
  expect(input.poll(0)).toBe(GameBoyButton.Start);
});

describe("the Game Boy Advance", () => {
  it("has the SNES's keys, as far as it goes", () => {
    const { input, press, release } = keyboard("gba");
    for (const code of ["ArrowUp", "KeyX", "KeyQ", "ShiftRight"]) press(code);
    expect(input.poll(0)).toBe(GbaButton.Up | GbaButton.A | GbaButton.L | GbaButton.Select);
    for (const code of ["ArrowUp", "KeyX", "KeyQ", "ShiftRight"]) release(code);
    for (const code of ["ArrowLeft", "KeyZ", "KeyW", "Enter"]) press(code);
    expect(input.poll(0)).toBe(GbaButton.Left | GbaButton.B | GbaButton.R | GbaButton.Start);
  });

  it("takes one gamepad: two buttons on each side of the right hand, and all four shoulders", () => {
    const { input } = keyboard("gba");
    const held = (...buttons: number[]): number => {
      gamepads({ buttons }, { buttons: [0] });
      input.pollGamepads();
      return input.poll(0);
    };
    expect([held(0), held(1), held(2), held(3)]).toEqual([GbaButton.A, GbaButton.A, GbaButton.B, GbaButton.B]);
    expect([held(4), held(5), held(6), held(7)]).toEqual([GbaButton.L, GbaButton.R, GbaButton.L, GbaButton.R]);
    expect(held(8, 9, 13, 15)).toBe(GbaButton.Select | GbaButton.Start | GbaButton.Down | GbaButton.Right);
    expect(input.poll(1)).toBe(0);
    gamepads({ axes: [-1, 0.2, 0, 0] }); // the stick is a second D-pad / スティックはもう 1 つの十字ボタン
    input.pollGamepads();
    expect(input.poll(0)).toBe(GbaButton.Left);
  });

  it("gets its keys when the settings are from before it was there", () => {
    const { nes, snes } = structuredClone(DEFAULT_BINDINGS);
    expect(restoreBindings({ nes, snes }).gba).toEqual(DEFAULT_BINDINGS.gba);
  });
});

describe("gamepads", () => {
  it("are for four players on the N64 and two elsewhere", () => {
    const { input } = keyboard("n64");
    gamepads({ buttons: [0] }, { buttons: [2] }, { buttons: [9] }, { buttons: [6] }, { buttons: [0] });
    input.pollGamepads();
    expect([0, 1, 2, 3].map((p) => input.poll(p as 0))).toEqual([N64Button.A, N64Button.B, N64Button.Start, N64Button.Z]);
    expect(input.gamepads.map((p) => p?.index)).toEqual([0, 1, 2, 3]);
    input.setSystem("snes");
    input.pollGamepads();
    expect(input.gamepads.map((p) => p?.index)).toEqual([0, 1, undefined, undefined]);
    expect([input.poll(2), input.poll(3)]).toEqual([0, 0]);
  });

  it("have two columns of buttons for A and B, and a stick that is a D-pad", () => {
    const { input } = keyboard("gameboy");
    const press = (buttons: number[], axes?: number[]): number => {
      gamepads({ buttons, axes }, { buttons: [9] }); // the second one has no console to go to
                                                     // 2 つ目には、つなぐ先の本体がない
      input.pollGamepads();
      return input.poll(0);
    };
    expect([press([0]), press([1])]).toEqual([GameBoyButton.A, GameBoyButton.A]);
    expect([press([2]), press([3])]).toEqual([GameBoyButton.B, GameBoyButton.B]);
    expect(press([8, 9])).toBe(GameBoyButton.Select | GameBoyButton.Start);
    expect(press([12, 14])).toBe(GameBoyButton.Up | GameBoyButton.Left);
    expect(press([], [0.9, 0.9])).toBe(GameBoyButton.Right | GameBoyButton.Down);
    expect(press([4, 5, 6, 7])).toBe(0);
  });

  it("have a dead zone, and reach the edge", () => {
    const { input } = keyboard("n64");
    const at = (x: number, y: number): [number, number] => {
      gamepads({ axes: [x, y, 0, 0] });
      input.pollGamepads();
      return stick(input.poll(0));
    };
    expect(at(0.06, -0.07)).toEqual([0, 0]);
    expect(at(0.11, 0)).toEqual([1, 0]); // no jump behind it / 遊びの範囲を出ても、急に大きくならない
    expect(at(0, -1)).toEqual([0, 84]);
    expect(at(-1, 0)).toEqual([-84, 0]);
    const [x, y] = at(0.75, 0.75);
    expect(Math.hypot(x, y)).toBeGreaterThan(80);
    expect(Math.hypot(x, y)).toBeLessThan(86);
  });

  it("share a player with keyboard and screen: the stick is one of them, not a mix", () => {
    const { input, press } = keyboard("n64");
    gamepads({ buttons: [0], axes: [0.2, 0, 0, 0] });
    input.pollGamepads();
    press("ArrowLeft");
    input.setTouch(N64Button.Z, 0, 0.5);
    expect(input.poll(0)).toBe(packPad(N64Button.A | N64Button.Z, -84, 0));
  });
});

describe("GameCube controllers", () => {
  /** Both numbers taken apart: buttons, stick, C stick, shoulders.
   *  2 つの数を分解したもの: ボタン、スティック、C スティック、L/R ボタン。 */
  const pad = (input: Input, player: 0 | 1 | 2 | 3 = 0): unknown[] => {
    const [first, more] = [input.poll(player), input.pollMore(player)];
    return [
      first >>> 16, [Gc.stickX(first), Gc.stickY(first)], [Gc.cStickX(more), Gc.cStickY(more)], [(more >> 8) & 255, more & 255],
    ];
  };
  const { GcButton } = Gc;

  it("have two sticks and pressed shoulders on the keyboard", () => {
    const { input, press, release } = keyboard("gamecube");
    expect([input.poll(0), input.pollMore(0)]).toEqual([0, 0]);
    for (const code of ["ArrowLeft", "ArrowUp", "KeyK", "KeyX", "KeyQ"]) press(code);
    expect(pad(input)).toEqual([(GcButton.A | GcButton.L) >>> 16, [-72, 72], [0, -100], [255, 0]]);
    press("ShiftLeft");
    release("ArrowUp");
    expect(pad(input)[1]).toEqual([-45, 0]);
    input.setSystem("nes");
    expect([input.poll(0), input.pollMore(0)]).toEqual([0, 0]);
  });

  it("feel on a gamepad how far a shoulder button is pressed, and click at the end", () => {
    const { input, press } = keyboard("gamecube");
    gamepads({ buttons: [1, 5], axes: [1, 0, 0, -1], triggers: [0.5, 0.95] });
    input.pollGamepads();
    expect(pad(input)).toEqual([(GcButton.X | GcButton.Z | GcButton.R) >>> 16, [100, 0], [0, 100], [128, 255]]);
    press("ArrowDown"); // tilted as far as the gamepad's: then the keyboard counts
                        // ゲームパッドと同じだけ傾いているときは、キーボードを使う
    press("KeyQ");
    expect(pad(input)).toEqual([(GcButton.X | GcButton.Z | GcButton.R | GcButton.L) >>> 16, [0, -100], [0, 100], [255, 255]]);
  });

  it("are plugged in if somebody can use them", () => {
    const { input } = keyboard("gamecube");
    const plugged = (): boolean[] => ([0, 1, 2, 3] as const).map((p) => input.poll(p) !== Gc.UNPLUGGED);
    gamepads();
    input.pollGamepads();
    expect(plugged()).toEqual([true, false, false, false]);
    gamepads({}, {});
    input.pollGamepads();
    expect(plugged()).toEqual([true, true, false, false]);
    input.rebind(3, GcKey.Up, "Numpad8");
    expect(plugged()).toEqual([true, true, false, true]);
  });
});

describe("rumble", () => {
  /** Frames of a motor, and the effects that a gamepad got.
   *  モーターを動かすフレームと、ゲームパッドに届いた振動の指示。 */
  function play(motor: (frame: number) => boolean, frames = 60): { at: number; strength: number }[] {
    const effects: { at: number; strength: number }[] = [];
    let now = 1000;
    const pad = {
      vibrationActuator: {
        playEffect: async (_: string, e: { strongMagnitude: number }) => void effects.push({ at: now, strength: e.strongMagnitude }),
      },
    } as unknown as Gamepad;
    const rumble = new Rumble();
    for (let f = 0; f < frames; f++, now += 1000 / 60) rumble.update(motor(f) ? 0b0100 : 0, [null, null, pad, null], now);
    return effects;
  }

  it("is as strong as the motor is on, on average", () => {
    vi.stubGlobal("navigator", {});
    expect(play(() => false)).toEqual([]);
    const full = play(() => true);
    expect(full.at(-1)!.strength).toBeCloseTo(1, 2);
    // Not a message per frame.
    // フレームごとに指示を送るわけではない。
    expect(full.length).toBeGreaterThan(8);
    expect(full.length).toBeLessThan(14);
    const third = play((f) => f % 3 === 0);
    for (const { strength } of third.slice(3)) expect(Math.abs(strength - 1 / 3)).toBeLessThan(0.17);
    // It ends soon after the motor.
    // モーターが止まると、振動もすぐに終わる。
    expect(play((f) => f < 30).at(-1)!.at).toBeLessThan(1000 + 40 * (1000 / 60));
  });

  it("shakes the phone if player 1 has no gamepad, and copes with gamepads that can't", () => {
    const vibrate = vi.fn();
    vi.stubGlobal("navigator", { vibrate });
    const rumble = new Rumble();
    for (let f = 0; f < 10; f++) rumble.update(0b0011, [null, {} as Gamepad, null, null], 1000 + f * 17);
    expect(vibrate).toHaveBeenCalledTimes(2);
  });
});
