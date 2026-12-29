/**
 * The drawing worker: gets pictures from the game's worker (game-worker.ts)
 * through a channel of their own, draws them, and sends the big arrays back
 * for the next one. The page only hears how it goes.
 */

import { buffersOf, type Buffers, type Picture } from "../../cores/gamecube/gx/picture";
import { Renderer } from "./renderer";

export interface Start {
  canvas: OffscreenCanvas;
  pictures: MessagePort;
  scale: number;
}
export type RenderMessage = { type: "drawing" | "failed"; text: string };

const send = (m: RenderMessage): void => postMessage(m);

/** Value below which `part` of all are. */
const below = (sorted: Float64Array, part: number): number => sorted[Math.min(Math.floor(sorted.length * part), sorted.length - 1)] ?? NaN;

onmessage = (e: MessageEvent<Start>) => {
  const { canvas, pictures, scale } = e.data;
  let renderer: Renderer;
  try {
    renderer = new Renderer(canvas, scale);
  } catch (error) {
    send({ type: "failed", text: error instanceof Error ? error.message : String(error) });
    return;
  }
  let times: number[] = []; //  of our work, per picture
  let between: number[] = []; // from one picture to the next
  let last = 0;
  let reported = performance.now();
  pictures.onmessage = (m: MessageEvent<Picture>) => {
    const p = m.data;
    const start = performance.now();
    try {
      renderer.draw(p);
    } catch (error) {
      renderer.problems.add(error instanceof Error ? error.message : String(error));
    }
    const back: Buffers = { vertices: p.vertices, indices: p.indices, matrices: p.matrices, blocks: p.blocks, records: p.records };
    pictures.postMessage(back, buffersOf(back));
    const now = performance.now();
    times.push(now - start);
    if (last) between.push(now - last);
    last = now;
    if (now - reported < 1000) return;
    const [work, gaps] = [Float64Array.from(times).sort(), Float64Array.from(between).sort()];
    const { stats, problems } = renderer;
    send({
      type: "drawing",
      text: `${((1000 * times.length) / (now - reported)).toFixed(0)} pictures per second, one every ${below(gaps, 0.5).toFixed(1)} ms ` +
        `(slowest 5% from ${below(gaps, 0.95).toFixed(1)}); drawing ${below(work, 0.5).toFixed(1)} ms (${below(work, 0.95).toFixed(1)}), ` +
        `${(stats.draws / times.length).toFixed(0)} draws; ${stats.programs} programs, compiled in ${stats.compiling.toFixed(0)} ms, ${stats.textures} textures` +
        (problems.size ? `; PROBLEMS: ${[...problems].slice(0, 3).join(" / ").slice(0, 1500)}` : ""),
    });
    stats.draws = 0;
    [times, between, reported] = [[], [], now];
  };
};
