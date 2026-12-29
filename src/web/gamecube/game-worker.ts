/**
 * Runs a GameCube game and measures it (see game-page.ts and
 * bench/game.ts). At normal speed, waiting between fields like a console
 * would: running flat out would make the phone hotter than playing does.
 */

import { describe, GameBench } from "../../cores/gamecube/bench/game";
import { boot } from "../../cores/gamecube/boot";
import { Disc, type ReadFile } from "../../cores/gamecube/disc";
import { GameCube } from "../../cores/gamecube/gamecube";
import { CpuJit } from "../../cores/gamecube/jit/cpu";
import { optimizerWarning } from "./optimized";

export type Message =
  | { type: "now"; text: string }
  | { type: "line"; text: string }
  /** The end. `slow`: 19 of 20 busy fields took less, in milliseconds. */
  | { type: "done"; slow: number; minutes: number };

/** Only in workers, so TypeScript's description of pages doesn't have it. */
declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

const FIELD = 1000 / 59.94;
const send = (m: Message): void => postMessage(m);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let waited = 0;
let stopped = false;

/**
 * Workers may read files and URLs synchronously, which pages may not. The
 * emulated disc drive needs that (see ReadFile). Pieces of 256 KB are kept,
 * as games read neighbouring things.
 */
function reader(source: File | string): ReadFile {
  const PIECE = 0x40000;
  const pieces = new Map<number, Uint8Array>();
  const files = new FileReaderSync();
  const load = (at: number): Uint8Array => {
    const from = at * PIECE;
    if (typeof source !== "string") return new Uint8Array(files.readAsArrayBuffer(source.slice(from, from + PIECE)));
    const request = new XMLHttpRequest();
    request.open("GET", source, false);
    request.responseType = "arraybuffer";
    request.setRequestHeader("Range", `bytes=${from}-${from + PIECE - 1}`);
    request.send();
    if (request.status !== 206) throw new Error(`reading the disc: status ${request.status}`);
    return new Uint8Array(request.response as ArrayBuffer);
  };
  return (offset, length) => {
    const start = performance.now();
    const out = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const at = Math.floor((offset + done) / PIECE);
      let piece = pieces.get(at);
      if (!piece) {
        if (pieces.size >= 128) pieces.delete(pieces.keys().next().value!);
        pieces.set(at, (piece = load(at)));
      }
      const inside = (offset + done) % PIECE;
      const part = piece.subarray(inside, inside + length - done);
      if (!part.length) break; // past the end
      out.set(part, done);
      done += part.length;
    }
    waited += performance.now() - start;
    return out;
  };
}

async function test(source: File | string, minutes: number): Promise<void> {
  const gc = new GameCube(new Disc(reader(source)));
  const jit = new CpuJit(gc.cpu, gc.mem);
  gc.runner = jit;
  boot(gc);
  const warning = optimizerWarning();
  if (warning) send({ type: "line", text: warning });
  send({ type: "line", text: `${gc.disc.id}. Times are per field (60 per second), of fields with many draw calls only.` });
  const bench = new GameBench(gc, jit, () => performance.now(), () => waited);
  const start = performance.now();
  let due = start; //    when the next field should start
  let shown = start;
  let minute = 1;
  let late = 0;
  while (!stopped) {
    bench.run();
    due += FIELD;
    const now = performance.now();
    if (now > due + 100) { // can't catch up: don't try
      late += now - due;
      due = now;
    }
    if (now - shown > 500) {
      shown = now;
      const s = bench.all.summary;
      send({
        type: "now",
        text: `${Math.floor((now - start) / 1000)} s, last field ${bench.ms.toFixed(1)} ms.` +
          (s ? ` Busy scenes: median ${s.median.toFixed(1)}, slowest 5% from ${s.slow.toFixed(1)} ms` : " No busy scene yet."),
      });
    }
    if (now - start > minute * 60_000) {
      const s = bench.lap();
      send({ type: "line", text: `minute ${minute}: ${s ? describe(s) : "no busy scene"}` });
      if (minute++ >= minutes) break;
    }
    // Also lets messages in and out.
    await sleep(Math.max(due - now, 0));
  }
  const s = bench.all.summary;
  const { stats } = jit;
  if (s) send({ type: "line", text: `all ${s.fields} fields: ${describe(s)}` });
  send({
    type: "line",
    text: `compiled ${(stats.instructions / 256).toFixed(0)} KB of code in ${stats.time.toFixed(0)} ms, longest pause ` +
      `${stats.longest.toFixed(1)} ms; ${(late / 1000).toFixed(1)} s behind in total; reading took ${(waited / 1000).toFixed(1)} s`,
  });
  send({ type: "done", slow: s?.slow ?? NaN, minutes: (performance.now() - start) / 60_000 });
}

onmessage = (e: MessageEvent<{ source: File | string; minutes: number } | "stop">) => {
  if (e.data === "stop") {
    stopped = true;
    return;
  }
  test(e.data.source, e.data.minutes).catch((error: unknown) => {
    send({ type: "line", text: `failed: ${error instanceof Error ? error.message : String(error)}` });
    send({ type: "done", slow: NaN, minutes: 0 });
  });
};
