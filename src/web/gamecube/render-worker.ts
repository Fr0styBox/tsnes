/**
 * The drawing worker: gets pictures from the game's worker (game-worker.ts)
 * through a channel of their own, draws them, and sends the big arrays back
 * for the next one. The page only hears how it goes.
 *
 * == In time ==
 *
 * Some fields take the game's worker longer than others, so pictures arrive
 * unevenly, even if there is enough time for all of them. Shown at once, that
 * would look like stuttering. So the first one is held back for one field,
 * and from then on each has a time at which it's DUE, a 60th of a second after
 * the one before. Only a picture that comes later than that is really late.
 * The price is that everything is seen a 60th of a second later.
 *
 * The screen has a rhythm of its own, and calls us before each refresh
 * (requestAnimationFrame): 60, 90 or 120 times per second. So a picture can
 * only be shown up to one refresh after it's due.
 *
 * The study's last question is about this: 60 pictures per second, 19 of 20
 * of them no more than a quarter of a field late. None is drawn before the
 * graphics chip is done with the last but one, so if the chip is too slow,
 * that shows, too.
 */

import { buffersOf, type Buffers, type Picture } from "../../cores/gamecube/gx/picture";
import { Renderer } from "./renderer";

export interface Start {
  canvas: OffscreenCanvas;
  pictures: MessagePort;
  scale: number;
}
/** "drawing": how it goes now. "minute": a line for the report. */
export type RenderMessage = { type: "drawing" | "minute" | "failed"; text: string };

const send = (m: RenderMessage): void => postMessage(m);

/** Value below which `part` of all are. */
const below = (values: number[], part: number): number => {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(Math.floor(sorted.length * part), sorted.length - 1)] ?? NaN;
};
const FIELD = 1000 / 59.94;
/** Draws in a picture that make it count for the report. Melee's fights have
 *  500 or more, title and loading screens a few dozen. */
const BUSY = 200;

class Pace {
  readonly work: number[] = []; //  time for drawing, per picture
  readonly delays: number[] = []; // how long after it was due it was drawn
  private readonly start = performance.now();
  get age(): number {
    return performance.now() - this.start;
  }
  /** `refresh`: time from one refresh of the screen to the next. */
  text(refresh: number): string {
    const { work, delays } = this;
    const late = delays.filter((x) => x > refresh + FIELD / 4).length / delays.length;
    if (!work.length) return "none in busy scenes";
    return `${(100 * late).toFixed(1)}% of ${work.length} late, the worst by ` +
      `${Math.max(...delays).toFixed(0)} ms; drawing ${below(work, 0.5).toFixed(1)} ms, slowest 5% from ${below(work, 0.95).toFixed(1)}`;
  }
}

onmessage = (e: MessageEvent<Start>) => {
  const { canvas, pictures, scale } = e.data;
  let renderer: Renderer;
  try {
    renderer = new Renderer(canvas, scale);
  } catch (error) {
    send({ type: "failed", text: error instanceof Error ? error.message : String(error) });
    return;
  }
  let [second, minute] = [new Pace(), new Pace()];
  const all = new Pace();
  const waiting: Picture[] = [];
  let due = -Infinity;
  let refreshes: number[] = [];
  let [refresh, before] = [FIELD, 0];

  const draw = (p: Picture, delay: number): void => {
    const start = performance.now();
    try {
      renderer.draw(p);
      renderer.mark();
    } catch (error) {
      renderer.problems.add(error instanceof Error ? error.message : String(error));
    }
    const back: Buffers = { vertices: p.vertices, indices: p.indices, matrices: p.matrices, blocks: p.blocks, records: p.records };
    pictures.postMessage(back, buffersOf(back));
    const work = performance.now() - start;
    const { stats, problems } = renderer;
    for (const pace of [second, minute, all]) {
      if (pace !== second && stats.draws < BUSY) continue;
      pace.work.push(work);
      pace.delays.push(delay);
    }
    if (second.age >= 1000) {
      send({
        type: "drawing",
        text: `${((1000 * second.work.length) / second.age).toFixed(1)} pictures per second, ${second.text(refresh)}; ${stats.draws} draws, ${stats.programs} programs, compiled in ${stats.compiling.toFixed(0)} ms, ${stats.textures} textures` +
          (problems.size ? `; PROBLEMS: ${[...problems].slice(0, 3).join(" / ").slice(0, 1500)}` : ""),
      });
      second = new Pace();
    }
    if (minute.age >= 60_000) {
      send({ type: "minute", text: `${minute.text(refresh)}; screen ${(1000 / refresh).toFixed(0)} per second; all so far: ${all.text(refresh)}` });
      minute = new Pace();
    }
    stats.draws = 0;
  };

  const tick = (now: number): void => {
    requestAnimationFrame(tick);
    refreshes.push(now - before);
    before = now;
    if (refreshes.length === 100) {
      refresh = Math.min(below(refreshes, 0.5), FIELD);
      refreshes = [];
    }
    // Sometimes two are due, after a delay. Both have to be drawn, as the
    // second may use textures from the first, but the first isn't seen.
    for (let i = 0; i < 2 && waiting.length && now >= due - 0.5 && renderer.keepsUp(); i++) {
      draw(waiting.shift()!, now - due);
      due += FIELD;
      if (now - due > 3 * FIELD) due = now; // too far behind to catch up
    }
  };
  requestAnimationFrame(tick);
  pictures.onmessage = (m: MessageEvent<Picture>) => {
    const now = performance.now();
    if (!waiting.length && now - due > 3 * FIELD) due = now + FIELD; // the first one, or after a pause
    waiting.push(m.data);
  };
};
