/**
 * On-screen controls for phones without a controller: a D-pad (an analog
 * stick for the N64) under the left thumb, the console's own buttons
 * under the right one.
 *
 * Fingers are tracked here rather than with a click handler per button,
 * because game thumbs don't tap: they roll from one button to the next,
 * hold two at once (run and jump), and drift off the D-pad while still
 * steering. So every finger is re-examined as it moves.
 */

import { useEffect, useRef } from "preact/hooks";
import type { SystemId } from "../cores/machine";
import { BUTTON_ORDER, type Input } from "./input";

/** Fingers this far (px) outside a button still press it. Neighbours'
 *  margins overlap, so a thumb between two buttons holds both. */
const REACH = 9;

/** Where the round buttons sit: centre and diameter, in % of the pad. */
type Face = [name: string, x: number, y: number, size: number];
type Layout = { face: Face[]; shoulders: boolean; left: string };
const TWO_BUTTONS: Layout = {
  face: [["B", 24, 64, 42], ["A", 76, 44, 42]],
  shoulders: false,
  left: "Select",
};
const LAYOUT: Record<SystemId, Layout> = {
  nes: TWO_BUTTONS,
  gameboy: TWO_BUTTONS,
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
  },
};
const LABELS: Record<string, string> = {
  "C-Up": "C▲", "C-Down": "C▼", "C-Left": "C◀", "C-Right": "C▶",
};

/**
 * Preact draws the buttons once; after that the pointer events below work on
 * the DOM directly, without rendering again for every movement.
 */
export function TouchControls({ input, system }: { input: Input; system: SystemId }) {
  const root = useRef<HTMLDivElement>(null);
  const layout = LAYOUT[system];
  const bit = (name: string) =>
    BUTTON_ORDER[system].find((b) => b.name === name)!.button;

  useEffect(() => {
    const el = root.current!;
    const stick = el.querySelector<HTMLElement>(".touch-stick")!;
    const buttons = [...el.querySelectorAll<HTMLElement>("[data-bit]")];
    /** Fingers down, by pointer id. One that lands on the stick keeps
     *  steering until lifted, wherever it wanders. */
    const fingers = new Map<number, { x: number; y: number; steering: boolean }>();

    // Work out from scratch what all fingers together are pressing. Simpler
    // than tracking changes, and nothing can get stuck.
    const update = () => {
      let held = 0, dx = 0, dy = 0;
      for (const f of fingers.values()) {
        if (!f.steering) continue;
        const r = stick.getBoundingClientRect();
        dx = (f.x - r.left - r.width / 2) / (r.width / 2);
        dy = (f.y - r.top - r.height / 2) / (r.height / 2);
        // Offset from the centre, -1..1; past the rim it counts as full tilt.
        const far = Math.max(1, Math.hypot(dx, dy));
        dx /= far;
        dy /= far;
      }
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
      const dirs = input.setTouch(held, dx, dy);
      stick.dataset.dirs = dirs;
      stick.style.setProperty("--dx", String(dx));
      stick.style.setProperty("--dy", String(dy));
    };

    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      e.preventDefault();
      // Keep getting this finger's moves after it leaves the element.
      target.setPointerCapture(e.pointerId);
      const steering = !!target.closest(".touch-stick");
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
      input.setTouch(0, 0, 0);
    };
  }, [input, system]);

  const pill = (name: string, cls = "") => (
    <div class={`touch-btn touch-pill ${cls}`} data-bit={bit(name)}>
      {name}
    </div>
  );

  return (
    // Keyed: another console means other buttons, so start afresh.
    <div class="touch" ref={root} key={system}>
      {layout.shoulders && pill("L", "touch-l")}
      {layout.shoulders && pill("R", "touch-r")}
      <div class="touch-side touch-left">
        {pill(layout.left)}
        <div class={`touch-pad touch-stick ${system === "n64" ? "touch-analog" : "touch-dpad"}`}>
          {system === "n64" ? (
            <i class="touch-knob" />
          ) : (
            ["up", "down", "left", "right"].map((d) => <i class={`touch-arm-${d}`} />)
          )}
        </div>
      </div>
      <div class="touch-side touch-right">
        {pill("Start")}
        <div class="touch-pad">
          {layout.face.map(([name, x, y, size]) => (
            <div
              class={`touch-btn touch-face ${name.startsWith("C-") ? "touch-c" : ""}`}
              data-bit={bit(name)}
              style={{ left: `${x}%`, top: `${y}%`, width: `${size}%`, height: `${size}%` }}
            >
              {LABELS[name] ?? name}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
