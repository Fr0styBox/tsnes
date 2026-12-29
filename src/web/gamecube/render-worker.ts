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
 * and from then on each has a time at which it's DUE. Pictures say which field
 * they belong to, and a field is a 60th of a second. (Games don't make one in
 * each field: some make 30 per second, and none while they load something.)
 * Only a picture that comes later than that is really late.
 * The price is that everything is seen a 60th of a second later.
 *
 * After a short delay, the game catches up. After a long one it doesn't try
 * (game-worker.ts), and then all other pictures would be late by the same
 * amount, though they'd move evenly. So if ten in a row are late, the times
 * are moved, with a field held back again. The report also says how often the
 * picture stood still, which is closer to what somebody sees.
 *
 * If there is sound, the game goes by the speaker's clock (sound-out.ts),
 * and says when each field should have started. That moves a little with
 * every field, as sound is played in chunks, so we follow it slowly.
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
import { recall, remember } from "./remember";
import { Renderer } from "./renderer";

export interface Start {
  canvas: OffscreenCanvas;
  pictures: MessagePort;
  scale: number;
}
/** What comes from the game's worker. First of all, which game it is. The
 *  answer to that is "ready", when all programs are compiled that it used the
 *  last time. */
export interface Hello {
  game: string;
}
export interface Sent {
  picture: Picture;
  /** Counts the emulated 60ths of a second. */
  field: number;
  /** When it should have started, in milliseconds since 1970: workers don't
   *  start counting at the same time. NaN if there is no sound to go by. 0:
   *  nobody cares about a rhythm, as in fast-forward; show it at once. */
  began: number;
  /** Its arrays are copies: they aren't needed back. */
  small: boolean;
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
/** Most pictures that the graphics chip has to do at a time. With more, one
 *  would see them later, */
const AT_ONCE = 2;
/** but it's the way to get through many. */
const HURRY = 4;
/** Draws in a picture that make it count for the report. Melee's fights have
 *  500 or more, title and loading screens a few dozen. */
const BUSY = 200;

/** The picture stood still if a new one came this much later after the last
 *  one than the game wanted: 3 fields. */
const STILL = 3.2 * FIELD;
/** So many late ones in a row are a delay for good. */
const LATES = 10;
/** With sound: a picture is due so long after its field should have started.
 *  Making it takes less than one field, if all is well. */
const LATER = 1.8 * FIELD;
/** How fast to follow the sound's clock, and from where on to jump. */
const FOLLOW = 0.05;
const JUMP = 50;

class Pace {
  still = 0; //   times it stood still,
  stood = 0; //   for how long altogether,
  longest = 0; // and at most
  readonly work: number[] = []; //  time for drawing, per picture
  readonly delays: number[] = []; // how long after it was due it was drawn
  private readonly start = performance.now();
  get age(): number {
    return performance.now() - this.start;
  }
  /** Time from one picture to the next, beyond what the game wanted. */
  gap(ms: number): void {
    if (!(ms >= STILL)) return; // or NaN: the first one
    this.still++;
    this.stood += ms;
    this.longest = Math.max(this.longest, ms);
  }
  get gaps(): string {
    return `stood still ${this.still} times, ${(this.stood / 1000).toFixed(1)} s` + (this.still ? `, at most ${this.longest.toFixed(0)} ms` : "");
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
  const waiting: Sent[] = [];
  /** When field 0 would have been due. */
  let zero = NaN;
  /** Late pictures in a row, and the least that one of them was late. */
  let [lates, least] = [0, Infinity];
  let refreshes: number[] = [];
  let [refresh, before] = [FIELD, 0];
  /** The last picture, and when it was drawn. */
  let last = { at: NaN, field: 0 };

  // Programs from the last time, and for the next time (remember.ts).
  let list = "";
  let kept = 0;
  let keptAt = 0;
  const compileAhead = async ({ game }: Hello): Promise<void> => {
    list = `${game}/shaders`;
    const goOn = renderer.compileAhead((await recall<string[]>(list)) ?? []);
    for (let done = 0; (done = goOn()) < 1;) {
      send({ type: "drawing", text: `getting ready: shaders, ${Math.floor(100 * done)}%` });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    kept = renderer.programCount;
    pictures.postMessage("ready");
  };
  const keep = (): void => {
    const now = performance.now();
    if (renderer.programCount === kept || now - keptAt < 10_000) return;
    [kept, keptAt] = [renderer.programCount, now];
    void remember(list, renderer.learned);
  };

  const draw = (p: Picture, delay: number, small: boolean): void => {
    const start = performance.now();
    try {
      renderer.draw(p);
      renderer.mark();
    } catch (error) {
      renderer.problems.add(error instanceof Error ? error.message : String(error));
    }
    if (small) pictures.postMessage("drawn");
    else {
      const back: Buffers = { vertices: p.vertices, indices: p.indices, matrices: p.matrices, colours: p.colours, blocks: p.blocks, records: p.records };
      pictures.postMessage(back, buffersOf(back));
    }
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
        text: `${((1000 * second.work.length) / second.age).toFixed(1)} pictures per second, ${second.text(refresh)}; ${stats.draws} draws, ${stats.textures} textures; ${renderer.programCount} programs, ${stats.fresh} of them new` +
          `${renderer.parallel ? "" : " (this browser can't compile in the background)"}, the slowest ready after ${stats.slowest.toFixed(0)} ms, ` +
          `everything waited ${stats.blocked.toFixed(0)} ms for them, ${stats.left} draws left out` +
          (problems.size ? `; PROBLEMS: ${[...problems].slice(0, 3).join(" / ").slice(0, 1500)}` : ""),
      });
      second = new Pace();
      keep();
    }
    if (minute.age >= 60_000) {
      send({ type: "minute", text: `${minute.text(refresh)}; ${minute.gaps}; screen ${(1000 / refresh).toFixed(0)} per second; all so far: ${all.text(refresh)}; ${all.gaps}` });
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
    // Sometimes two are due, after a delay, or many (see Backlog in
    // session.ts), or in fast-forward. All have to be drawn, as each may use
    // textures from the one before, but only the last is seen.
    const most = waiting.length > HURRY || waiting[0]?.began === 0 ? HURRY : AT_ONCE;
    while (waiting.length && renderer.keepsUp(most)) {
      const { picture, field, began, small } = waiting[0];
      const delay = now - (zero + field * FIELD);
      if (delay < -0.5) break;
      waiting.shift();
      for (const pace of [minute, all]) pace.gap(now - last.at - (field - last.field - 1) * FIELD);
      last = { at: now, field };
      draw(picture, delay, small);
      if (delay > refresh + FIELD / 4) {
        lates++;
        least = Math.min(least, delay);
      } else [lates, least] = [0, Infinity];
      if (lates === LATES && Number.isNaN(began)) {
        zero += least + FIELD;
        [lates, least] = [0, Infinity];
      }
    }
  };
  requestAnimationFrame(tick);
  pictures.onmessage = (m: MessageEvent<Hello | Sent>) => {
    if ("game" in m.data) {
      void compileAhead(m.data);
      return;
    }
    const { field, began } = m.data;
    if (began === 0) zero = performance.now() - field * FIELD;
    else if (!Number.isNaN(began)) {
      const target = began - performance.timeOrigin + LATER - field * FIELD;
      if (Math.abs(target - zero) < JUMP) zero += FOLLOW * (target - zero);
      else zero = target; // the first one, or after a delay
    } else if (Number.isNaN(zero)) zero = performance.now() + (1 - field) * FIELD; // the first one
    waiting.push(m.data);
  };
};
