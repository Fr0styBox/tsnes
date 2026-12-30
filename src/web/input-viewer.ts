/**
 * The input viewer: draws the controllers over the game, with the buttons lit
 * that are pressed. For watching a TAS, where half of the interest is in what the
 * player does.
 *
 * The same function draws on the page and into exported videos (export/), so the
 * two look alike. It uses a unit of its own, 1/240 of the picture's height, which
 * makes a controller take up the same part of the screen on every console.
 *
 * Each controller is a list of parts, laid out like the real thing. So a new
 * console only needs a new list.
 *
 * 入力ビューアー。ゲームの上にコントローラーを描き、押されているボタンを光らせる。
 * TAS では、プレイヤーが何をしているかが見どころの半分を占める。
 *
 * ページの表示にも、書き出す動画（export/）にも同じ関数を使うので、見た目は同じに
 * なる。長さの単位は独自のもので、画面の高さの 1/240。そのため、どのゲーム機でも、
 * コントローラーは画面の同じ割合を占める。
 *
 * コントローラーは部品の一覧で表し、実物と同じように並べる。新しいゲーム機に必要な
 * のは、新しい一覧だけ。
 */

import { GameBoyButton } from "../cores/gameboy/joypad";
import { cStickX, cStickY, GcButton, stickX, stickY, UNPLUGGED } from "../cores/gamecube/pad";
import { GbaButton } from "../cores/gba/keypad";
import type { SystemId } from "../cores/machine";
import { N64Button, padStickX, padStickY } from "../cores/n64/n64";
import { Button as NesButton } from "../cores/nes/controller";
import type { Movie } from "../cores/shared/movie";
import { SnesButton } from "../cores/snes/snes";
import { GC_EDGE, STICK_EDGE } from "./input";
import type { PictureArea } from "./plugins/overlay";
import { Layer } from "./plugins/overlay";

/** What works both on the page and in a worker.
 *  ページでもワーカーでも使えるもの。 */
export type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** What one controller says. `more` is the GameCube's second number.
 *  1 つのコントローラーの値。`more` はゲームキューブの 2 つ目の数。 */
export interface PadState {
  word: number;
  more?: number;
}

interface ButtonPart {
  /** 0: no button, only a part of the shape.
   *  0: ボタンではなく、形の一部。 */
  bit: number;
  /** The middle. / 中心。 */
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
  color?: string;
}
interface StickPart {
  x: number;
  y: number;
  radius: number;
  color?: string;
  /** Its position, up to about 1 in each direction, up is positive.
   *  スティックの位置。各方向に最大でおよそ 1。上が正。 */
  read: (pad: PadState) => [number, number];
}
export interface Layout {
  width: number;
  height: number;
  buttons: readonly ButtonPart[];
  sticks?: readonly StickPart[];
}

// ---- the controllers / コントローラー ----------------------------------------------------

const YELLOW = "#ffd23f";

const round = (bit: number, x: number, y: number, size: number, label = "", color?: string): ButtonPart =>
  ({ bit, x, y, width: size, height: size, label, color });
const pill = (bit: number, x: number, y: number, width: number, label = ""): ButtonPart =>
  ({ bit, x, y, width, height: label ? 7 : 4, label });

type Directions = Readonly<Record<"Up" | "Down" | "Left" | "Right", number>>;
/** Four buttons around a middle. / 中心を囲む 4 つのボタン。 */
const cross = ({ Up, Down, Left, Right }: Directions, x: number, y: number, size: number): ButtonPart[] => {
  const arm = size / 3;
  return [
    { bit: Up, x, y: y - arm, width: arm, height: arm },
    { bit: Down, x, y: y + arm, width: arm, height: arm },
    { bit: Left, x: x - arm, y, width: arm, height: arm },
    { bit: Right, x: x + arm, y, width: arm, height: arm },
    { bit: 0, x, y, width: arm, height: arm },
  ];
};

/** The NES and the Game Boy have the same eight buttons.
 *  NES とゲームボーイのボタンは、同じ 8 個。 */
const eightButtons = (b: Directions & Readonly<Record<"A" | "B" | "Select" | "Start", number>>): Layout => ({
  width: 74,
  height: 30,
  buttons: [
    ...cross(b, 16, 15, 22),
    pill(b.Select, 34, 20, 8), pill(b.Start, 44, 20, 8),
    round(b.B, 54.5, 17, 11, "B"), round(b.A, 66, 13, 11, "A"),
  ],
});

const { CUp, CDown, CLeft, CRight } = N64Button;

/** The GameShark's button, which is in an N64 pad's word as well, isn't on the
 *  controller and isn't shown.
 *  N64 のパッドの値には GameShark のボタンも入っているが、コントローラーのボタンで
 *  はないので表示しない。 */
export const LAYOUTS: Readonly<Record<SystemId, Layout>> = {
  nes: eightButtons(NesButton),
  gameboy: eightButtons(GameBoyButton),
  gba: {
    width: 78,
    height: 36,
    buttons: [
      pill(GbaButton.L, 15, 6, 20, "L"), pill(GbaButton.R, 63, 6, 20, "R"),
      ...cross(GbaButton, 16, 22, 21),
      pill(GbaButton.Select, 35, 27, 8), pill(GbaButton.Start, 45, 27, 8),
      round(GbaButton.B, 57, 25, 11, "B"), round(GbaButton.A, 69, 20, 11, "A"),
    ],
  },
  snes: {
    width: 86,
    height: 42,
    buttons: [
      pill(SnesButton.L, 16, 6, 22, "L"), pill(SnesButton.R, 70, 6, 22, "R"),
      ...cross(SnesButton, 16, 26, 22),
      pill(SnesButton.Select, 37, 28, 8), pill(SnesButton.Start, 47, 28, 8),
      round(SnesButton.X, 69, 17.5, 9.5, "X"), round(SnesButton.B, 69, 34.5, 9.5, "B"),
      round(SnesButton.Y, 59.5, 26, 9.5, "Y"), round(SnesButton.A, 78.5, 26, 9.5, "A"),
    ],
  },
  n64: {
    width: 76,
    height: 44,
    buttons: [
      pill(N64Button.L, 12, 6, 18, "L"), pill(N64Button.Z, 38, 6, 18, "Z"), pill(N64Button.R, 64, 6, 18, "R"),
      ...cross(N64Button, 11, 19, 14),
      round(N64Button.Start, 11, 35, 7, "S"),
      round(N64Button.B, 48.5, 27, 9, "B"), round(N64Button.A, 55.5, 36, 9, "A"),
      round(CUp, 65, 15, 6, "", YELLOW), round(CDown, 65, 27, 6, "", YELLOW),
      round(CLeft, 59, 21, 6, "", YELLOW), round(CRight, 71, 21, 6, "", YELLOW),
    ],
    sticks: [{ x: 31, y: 27, radius: 11, read: ({ word }) => [padStickX(word) / STICK_EDGE, padStickY(word) / STICK_EDGE] }],
  },
  gamecube: {
    width: 76,
    height: 44,
    buttons: [
      pill(GcButton.L, 12, 6, 18, "L"), pill(GcButton.Z, 44, 6, 16, "Z"), pill(GcButton.R, 64, 6, 18, "R"),
      ...cross(GcButton, 28, 35, 12),
      round(GcButton.Start, 35, 19, 6, "S"),
      round(GcButton.A, 58, 23, 11, "A"), round(GcButton.B, 49, 26.5, 7, "B"),
      round(GcButton.X, 68.5, 21, 7, "X"), round(GcButton.Y, 55, 13.5, 7, "Y"),
    ],
    sticks: [
      { x: 14, y: 24, radius: 10, read: ({ word }) => [stickX(word) / GC_EDGE, stickY(word) / GC_EDGE] },
      {
        x: 47, y: 37, radius: 5.5, color: YELLOW,
        read: ({ more = 0 }) => [cStickX(more) / GC_EDGE, cStickY(more) / GC_EDGE],
      },
    ],
  },
};

// ---- drawing / 描画 ------------------------------------------------------------------------

/** The picture's height in our units. / この単位で表した画面の高さ。 */
const UNITS = 240;
const MARGIN = 5;

const BODY = "#000000a0";
const RELEASED = "#ffffff38";
const PRESSED = "#ffffff";

function shape(g: Context2D, x: number, y: number, width: number, height: number, radius: number): void {
  g.beginPath();
  g.roundRect(x - width / 2, y - height / 2, width, height, radius);
  g.fill();
}

function drawPad(g: Context2D, layout: Layout, pad: PadState, name: string): void {
  g.fillStyle = BODY;
  shape(g, layout.width / 2, layout.height / 2, layout.width, layout.height, 6);
  for (const { bit, x, y, width, height, label, color = PRESSED } of layout.buttons) {
    const pressed = (pad.word & bit) !== 0;
    g.fillStyle = pressed ? color : RELEASED;
    // The arms of a cross are square, everything else is round at the ends.
    // 十字ボタンの腕は四角く、それ以外は端を丸くする。
    shape(g, x, y, width, height, label === undefined ? 1 : height / 2);
    if (!label) continue;
    g.fillStyle = pressed ? "#000000" : "#ffffffc0";
    g.font = `bold ${Math.min(7, height * 0.8)}px sans-serif`;
    g.fillText(label, x, y + 0.4);
  }
  for (const { x, y, radius, color = PRESSED, read } of layout.sticks ?? []) {
    g.fillStyle = RELEASED;
    shape(g, x, y, 2 * radius, 2 * radius, radius);
    const [right, up] = read(pad);
    // Movies can contain more than a real stick can do.
    // ムービーには、実物のスティックでは出せない値も入れられる。
    const tooFar = Math.max(1, Math.hypot(right, up));
    const knob = radius * 0.45;
    g.fillStyle = color;
    shape(g, x + (right / tooFar) * (radius - knob / 2), y - (up / tooFar) * (radius - knob / 2), 2 * knob, 2 * knob, knob);
  }
  if (!name) return;
  g.fillStyle = "#ffffffc0";
  g.font = "bold 6px sans-serif";
  g.fillText(name, layout.width / 2, layout.height - 4.5);
}

/**
 * Draw the controllers of `players` side by side, in the bottom left corner of a
 * canvas that is filled by the picture. Most games have their numbers at the top.
 *
 * `players` のコントローラーを、canvas の左下の隅に並べて描く。canvas は、ゲームの画
 * 面全体に重なっているものとする。得点などの表示は、画面の上のほうにあるゲームが多
 * い。
 */
export function drawInputs(
  g: Context2D, width: number, height: number, system: SystemId, pads: readonly PadState[], players: readonly number[],
): void {
  const layout = LAYOUTS[system];
  const step = layout.width + 3;
  // All of them have to fit, also into a narrow picture.
  // 画面の幅が狭くても、全員分が収まらなければならない。
  const room = (width / height) * UNITS - 2 * MARGIN;
  const fit = Math.min(1, room / (players.length * step - 3));
  const scale = (height / UNITS) * fit;
  g.save();
  g.textAlign = "center";
  g.textBaseline = "middle";
  players.forEach((player, i) => {
    g.setTransform(
      scale, 0, 0, scale,
      (MARGIN * height) / UNITS + i * step * scale, height - (MARGIN * height) / UNITS - layout.height * scale,
    );
    drawPad(g, layout, pads[player] ?? { word: 0 }, players.length > 1 ? `${player + 1}` : "");
  });
  g.restore();
}

/** Has somebody touched this controller? / このコントローラーが操作されたか。 */
export const isUsed = (word: number): boolean => word !== 0 && word !== UNPLUGGED;

/** The players whose controllers are worth showing: the first, and everybody who
 *  does something in the movie.
 *  コントローラーを表示する意味のあるプレイヤー。1 人目と、ムービーの中で何か操作す
 *  る全員。 */
export const playersIn = ({ pads }: Pick<Movie, "pads">): number[] =>
  pads.flatMap((words, player) => (player === 0 || words.some(isUsed) ? [player] : []));

// ---- on the page / ページ上の表示 --------------------------------------------------------------

/** What the page shows right now. / ページに今表示するもの。 */
export interface ShownInputs {
  system: SystemId;
  pads: readonly PadState[];
  players: readonly number[];
  picture: PictureArea;
}

export class InputViewer {
  private layer: Layer | null = null;
  private drawn = "";

  /** `container` lies over the game (see plugins/overlay.ts). `shown` returns
   *  null if there is nothing to show.
   *  `container` はゲームの上に重なる要素（plugins/overlay.ts を参照）。`shown` は、
   *  表示するものがなければ null を返す。 */
  constructor(private readonly container: HTMLElement, private readonly shown: () => ShownInputs | null) {
    // The picture moves with the window and with what is beside it, also while
    // the game is paused.
    // 画像の位置は、ウィンドウや横にあるものに合わせて変わる。一時停止中でも変わる。
    new ResizeObserver(() => this.draw()).observe(container);
  }

  /** Call it with every new picture, and when the setting changes.
   *  新しい画像のたびと、設定が変わったときに呼ぶ。 */
  draw(): void {
    const now = this.shown();
    if (!now?.picture.width) {
      this.layer?.remove();
      this.layer = null;
      this.drawn = "";
      return;
    }
    // Most frames have the same buttons as the one before.
    // ほとんどのフレームでは、ボタンは直前のフレームと同じ。
    const state = JSON.stringify([now, devicePixelRatio]);
    if (state === this.drawn) return;
    this.drawn = state;
    this.layer ??= new Layer(this.container);
    const g = this.layer.begin(now.picture);
    drawInputs(g, g.canvas.width, g.canvas.height, now.system, now.pads, now.players);
  }
}
