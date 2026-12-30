/**
 * On-screen controls for phones without a controller: a D-pad (an analog
 * stick for the N64 and the GameCube) under the left thumb, the console's own
 * buttons under the right one. The GameCube's second stick and its D-pad are
 * smaller, next to those, within reach of the same thumbs.
 *
 * Fingers are tracked here rather than with a click handler per button,
 * because game thumbs don't tap: they roll from one button to the next,
 * hold two at once (run and jump), and drift off the D-pad while still
 * steering. So every finger is re-examined as it moves.
 *
 * コントローラーのないスマートフォンのための、画面上の操作ボタン。左の親指の下
 * に十字ボタン（N64 とゲームキューブではスティック）、右の親指の下にそのゲーム
 * 機のボタンを置く。ゲームキューブの 2 本目のスティックと十字ボタンは小さくし
 * て、その隣の、同じ親指が届く場所に置く。
 *
 * ボタンごとにクリック処理を付けるのではなく、ここで指の動きを追う。ゲーム中の
 * 親指は、1 回ずつ押して離すわけではないからだ。隣のボタンへ滑らせたり、2 つを
 * 同時に押したり（走りながらジャンプ）、操作を続けながら十字ボタンの外にはみ
 * 出したりする。そのため、指が動くたびにすべての指の位置を調べ直す。
 */

import { useEffect, useRef } from "preact/hooks";
import type { SystemId } from "../cores/machine";
import { BUTTON_ORDER, type Input } from "./input";

/** Fingers this far (px) outside a button still press it. Neighbours'
 *  margins overlap, so a thumb between two buttons holds both.
 *  ボタンの外側でも、この距離（px）までなら押したことにする。隣り合うボタンの
 *  範囲は重なるので、2 つの間に親指を置くと両方が押される。 */
const REACH = 9;

/** Where the round buttons sit: centre and diameter, in % of the pad.
 *  丸いボタンの位置。中心と直径を、パッドの大きさに対する割合（%）で表す。 */
type Face = [name: string, x: number, y: number, size: number];
type Layout = { face: Face[]; shoulders: boolean; left?: string; analog?: boolean };
const TWO_BUTTONS: Layout = {
  face: [["B", 24, 64, 42], ["A", 76, 44, 42]],
  shoulders: false,
  left: "Select",
};
const LAYOUT: Record<SystemId, Layout> = {
  nes: TWO_BUTTONS,
  gameboy: TWO_BUTTONS,
  gba: { ...TWO_BUTTONS, shoulders: true },
  snes: {
    face: [["X", 50, 18, 35], ["Y", 18, 50, 35], ["A", 82, 50, 35], ["B", 50, 82, 35]],
    shoulders: true,
    left: "Select",
  },
  n64: {
    face: [
      ["B", 17, 60, 34], ["A", 48, 83, 34],
      ["C-Up", 70, 12, 24], ["C-Left", 49, 33, 24],
      ["C-Right", 88, 33, 24], ["C-Down", 70, 54, 24],
    ],
    shoulders: true,
    left: "Z",
    analog: true,
  },
  // A in the middle, much bigger than the rest, as on the real one.
  // A が中央にあり、ほかよりずっと大きい。実物のコントローラーと同じ。
  gamecube: {
    face: [["A", 54, 54, 42], ["B", 17, 80, 28], ["X", 90, 40, 28], ["Y", 42, 13, 28]],
    shoulders: true,
    analog: true,
  },
};
/** The GameCube's D-pad: four small buttons.
 *  ゲームキューブの十字ボタン。小さなボタン 4 つで表す。 */
const ARROWS: Face[] = [["D-Up", 50, 18, 36], ["D-Left", 18, 50, 36], ["D-Right", 82, 50, 36], ["D-Down", 50, 82, 36]];
const LABELS: Record<string, string> = {
  "C-Up": "C▲", "C-Down": "C▼", "C-Left": "C◀", "C-Right": "C▶",
  "D-Up": "▲", "D-Down": "▼", "D-Left": "◀", "D-Right": "▶",
};

/**
 * Preact draws the buttons once; after that the pointer events below work on
 * the DOM directly, without rendering again for every movement.
 *
 * Preact がボタンを描画するのは最初の 1 回だけ。その後は、下のポインタイベント
 * が DOM を直接操作するので、指が動くたびに再描画することはない。
 */
export function TouchControls({ input, system }: { input: Input; system: SystemId }) {
  const root = useRef<HTMLDivElement>(null);
  const layout = LAYOUT[system];
  const bit = (name: string) =>
    BUTTON_ORDER[system].find((b) => b.name === name)!.button;

  useEffect(() => {
    const el = root.current!;
    /** The one on the left first; only the GameCube has a second.
     *  左側のスティックが先。2 本目があるのはゲームキューブだけ。 */
    const sticks = [...el.querySelectorAll<HTMLElement>(".touch-stick")];
    const buttons = [...el.querySelectorAll<HTMLElement>("[data-bit]")];
    /** Fingers down, by pointer id. One that lands on the stick keeps
     *  steering until lifted, wherever it wanders.
     *  画面に触れている指を、ポインタ ID ごとに持つ。スティックの上に置かれた指
     *  は、離すまで、どこへ動いてもスティックを操作し続ける。 */
    const fingers = new Map<number, { x: number; y: number; steering: HTMLElement | null }>();

    /** How far a stick is pushed: offset from the centre, -1..1; past the rim
     *  it counts as full tilt.
     *  スティックの倒し具合。中心からのずれで表し、範囲は -1〜1。縁より外に出た
     *  場合は、いっぱいまで倒したものとする。 */
    const tilt = (stick: HTMLElement | undefined): [number, number] => {
      const f = [...fingers.values()].find(({ steering }) => steering === stick);
      if (!stick || !f) return [0, 0];
      const r = stick.getBoundingClientRect();
      const dx = (f.x - r.left - r.width / 2) / (r.width / 2);
      const dy = (f.y - r.top - r.height / 2) / (r.height / 2);
      const far = Math.max(1, Math.hypot(dx, dy));
      return [dx / far, dy / far];
    };

    // Work out from scratch what all fingers together are pressing. Simpler
    // than tracking changes, and nothing can get stuck.
    // すべての指が合わせて何を押しているかを、毎回最初から計算し直す。変化を
    // 追うより簡単で、ボタンが押されたままになることもない。
    const update = () => {
      let held = 0;
      for (const b of buttons) {
        const r = b.getBoundingClientRect();
        const down = [...fingers.values()].some(
          (f) =>
            !f.steering &&
            f.x > r.left - REACH && f.x < r.right + REACH &&
            f.y > r.top - REACH && f.y < r.bottom + REACH,
        );
        b.toggleAttribute("data-down", down);
        if (down) held |= Number(b.dataset.bit);
      }
      const tilts = [tilt(sticks[0]), tilt(sticks[1])] as const;
      sticks[0].dataset.dirs = input.setTouch(held, ...tilts[0], ...tilts[1]);
      sticks.forEach((stick, i) => {
        stick.style.setProperty("--dx", String(tilts[i][0]));
        stick.style.setProperty("--dy", String(tilts[i][1]));
      });
    };

    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      e.preventDefault();
      // Keep getting this finger's moves after it leaves the element.
      // この指が要素の外に出ても、動きを受け取り続けるようにする。
      target.setPointerCapture(e.pointerId);
      const steering = target.closest<HTMLElement>(".touch-stick");
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, steering });
      update();
    };
    const onMove = (e: PointerEvent) => {
      const f = fingers.get(e.pointerId);
      if (!f) return;
      f.x = e.clientX;
      f.y = e.clientY;
      update();
    };
    const onUp = (e: PointerEvent) => {
      if (fingers.delete(e.pointerId)) update();
    };
    // A long press would open the browser's own menu.
    // 長押しすると、ブラウザのメニューが開いてしまう。
    const noMenu = (e: Event) => e.preventDefault();

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    el.addEventListener("contextmenu", noMenu);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      el.removeEventListener("contextmenu", noMenu);
      // Opening the menu mid-press must not leave a button stuck.
      // ボタンを押している途中でメニューが開いても、押されたままにならないよう
      // にする。
      input.setTouch(0, 0, 0);
    };
  }, [input, system]);

  const pill = (name: string, cls = "") => (
    <div class={`touch-btn touch-pill ${cls}`} data-bit={bit(name)}>
      {name}
    </div>
  );

  const round = ([name, x, y, size]: Face) => (
    <div
      class={`touch-btn touch-face ${name.startsWith("C-") ? "touch-c" : ""}`}
      data-bit={bit(name)}
      style={{ left: `${x}%`, top: `${y}%`, width: `${size}%`, height: `${size}%` }}
    >
      {LABELS[name] ?? name}
    </div>
  );

  return (
    // Keyed: another console means other buttons, so start afresh.
    // key を付ける。ゲーム機が変わるとボタンも変わるので、最初から作り直す。
    <div class="touch" ref={root} key={system}>
      {layout.shoulders && pill("L", "touch-l")}
      {layout.shoulders && pill("R", "touch-r")}
      {system === "gamecube" && pill("Z", "touch-z")}
      {system === "gamecube" && <div class="touch-pad touch-small touch-arrows">{ARROWS.map(round)}</div>}
      <div class="touch-side touch-left">
        {layout.left && pill(layout.left)}
        <div class={`touch-pad touch-stick ${layout.analog ? "touch-analog" : "touch-dpad"}`}>
          {layout.analog ? (
            <i class="touch-knob" />
          ) : (
            ["up", "down", "left", "right"].map((d) => <i class={`touch-arm-${d}`} />)
          )}
        </div>
      </div>
      <div class="touch-side touch-right">
        {pill("Start")}
        <div class="touch-pad">{layout.face.map(round)}</div>
      </div>
      {system === "gamecube" && (
        <div class="touch-pad touch-small touch-stick touch-cstick">
          <i class="touch-knob" />
        </div>
      )}
    </div>
  );
}
