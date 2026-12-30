/**
 * The input viewer: every button of every console has to be there, and light up
 * for exactly what is pressed.
 *
 * 入力ビューアー。どのゲーム機のどのボタンも表示され、押されているものだけが光らなけ
 * ればならない。
 */

import { describe, expect, it } from "vitest";
import { GameBoyButton } from "../src/cores/gameboy/joypad";
import { GcButton, packMore, packPad as packGc, UNPLUGGED } from "../src/cores/gamecube/pad";
import { GbaButton } from "../src/cores/gba/keypad";
import type { SystemId } from "../src/cores/machine";
import { PORTS } from "../src/cores/machine";
import { N64Button, packPad } from "../src/cores/n64/n64";
import { Button as NesButton } from "../src/cores/nes/controller";
import { Movie } from "../src/cores/shared/movie";
import { SnesButton } from "../src/cores/snes/snes";
import { type Context2D, drawInputs, LAYOUTS, type PadState, playersIn } from "../src/web/input-viewer";

const { GameShark, ...n64 } = N64Button;
const BUTTONS: Record<SystemId, Record<string, number>> = {
  nes: NesButton, snes: SnesButton, n64, gamecube: GcButton, gameboy: GameBoyButton, gba: GbaButton,
};
const SYSTEMS = Object.keys(BUTTONS) as SystemId[];

interface Shape {
  color: string;
  /** Its middle and size on the canvas. / canvas 上での中心と大きさ。 */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Notes down what would be drawn. / 描かれるはずのものを書き留める。 */
function drawn(system: SystemId, pads: PadState[], players = [0], width = 320, height = 240): { shapes: Shape[]; texts: string[] } {
  const shapes: Shape[] = [];
  const texts: string[] = [];
  let [scale, left, top] = [1, 0, 0];
  let box = [0, 0, 0, 0];
  const g = {
    fillStyle: "",
    save() {}, restore() {}, beginPath() {},
    setTransform: (a: number, _b: number, _c: number, _d: number, e: number, f: number) => ([scale, left, top] = [a, e, f]),
    roundRect: (...at: number[]) => (box = at),
    fill() {
      const [x, y, w, h] = box;
      shapes.push({ color: g.fillStyle, x: left + scale * (x + w / 2), y: top + scale * (y + h / 2), width: scale * w, height: scale * h });
    },
    fillText: (text: string) => void texts.push(text),
  };
  drawInputs(g as unknown as Context2D, width, height, system, pads, players);
  return { shapes, texts };
}

describe.each(SYSTEMS)("the %s's controller", (system) => {
  const layout = LAYOUTS[system];
  const all = Object.values(BUTTONS[system]);

  it("has every button once", () => {
    const bits = layout.buttons.map(({ bit }) => bit).filter((bit) => bit !== 0);
    expect([...bits].sort((a, b) => a - b)).toEqual([...all].sort((a, b) => a - b));
  });

  it("has them where they can be seen, and not over each other", () => {
    const parts = [
      ...layout.buttons,
      ...(layout.sticks ?? []).map(({ x, y, radius }) => ({ x, y, width: 2 * radius, height: 2 * radius })),
    ];
    parts.forEach((a, i) => {
      expect(a.x - a.width / 2).toBeGreaterThanOrEqual(0);
      expect(a.y - a.height / 2).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width / 2).toBeLessThanOrEqual(layout.width);
      expect(a.y + a.height / 2).toBeLessThanOrEqual(layout.height);
      for (const b of parts.slice(i + 1)) {
        // Round ones may come closer than their boxes, diagonally.
        // 丸いものどうしは、斜めなら、外接する四角より近づいてよい。
        const apart = Math.hypot(a.x - b.x, a.y - b.y) >= (a.height + b.height) / 2 - 0.01;
        const beside = Math.abs(a.x - b.x) >= (a.width + b.width) / 2 - 0.01 || Math.abs(a.y - b.y) >= (a.height + b.height) / 2 - 0.01;
        expect(apart || beside).toBe(true);
      }
    });
  });

  it("lights up what is pressed", () => {
    const count = (word: number): number => {
      const released = drawn(system, [{ word: 0 }]).shapes;
      return drawn(system, [{ word }]).shapes.filter((shape, i) => shape.color !== released[i].color).length;
    };
    expect(count(0)).toBe(0);
    for (const bit of all) expect(count(bit)).toBe(1);
    expect(count(all.reduce((a, b) => a | b) >>> 0)).toBe(all.length);
  });

  it("fits into the picture with all players", () => {
    const players = Array.from({ length: PORTS[system] }, (_, i) => i);
    for (const [width, height] of [[320, 240], [1024, 896], [640, 576], [200, 240]]) {
      const { shapes, texts } = drawn(system, [], players, width, height);
      for (const { x, y, width: w, height: h } of shapes) {
        expect(x - w / 2).toBeGreaterThanOrEqual(0);
        expect(x + w / 2).toBeLessThanOrEqual(width);
        expect(y + h / 2).toBeLessThanOrEqual(height);
      }
      expect(texts.includes("1")).toBe(players.length > 1);
    }
  });
});

it("moves the sticks, also those that are pushed further than possible", () => {
  // The knob is drawn last. / つまみは最後に描かれる。
  const knob = (system: SystemId, pad: PadState): Shape => drawn(system, [pad]).shapes.at(-1)!;
  const middle = knob("n64", { word: 0 });
  const right = knob("n64", { word: packPad(0, 84, 0) });
  const up = knob("n64", { word: packPad(0, 0, 40) });
  expect([right.x > middle.x, right.y]).toEqual([true, middle.y]);
  expect([up.x, up.y < middle.y]).toEqual([middle.x, true]);
  expect(knob("n64", { word: packPad(0, 127, 0) })).toEqual(right);
  // The GameCube's second stick is in the second number.
  // ゲームキューブの 2 本目のスティックは、2 つ目の数に入っている。
  const rest = knob("gamecube", { word: packGc(0, 50, 50) });
  expect(knob("gamecube", { word: 0, more: 0 })).toEqual(rest);
  expect(knob("gamecube", { word: 0, more: packMore(-90, 0, 0, 0) }).x).toBeLessThan(rest.x);
});

it("shows the first player, and everybody who does something", () => {
  const movie = new Movie();
  for (let f = 0; f < 10; f++) movie.setFrame(f, [0, UNPLUGGED, f === 5 ? 1 : 0, 0]);
  expect(playersIn(movie)).toEqual([0, 2]);
  expect(playersIn(new Movie())).toEqual([0]);
  expect(GameShark).toBe(0x40); // isn't on the controller / コントローラーにはないボタン
});
