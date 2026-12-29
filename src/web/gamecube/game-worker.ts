/**
 * Runs a GameCube game and measures it (see game-page.ts and
 * bench/game.ts). At normal speed, waiting between fields like a console
 * would: running flat out would make the phone hotter than playing does.
 */

import { describe, GameBench } from "../../cores/gamecube/bench/game";
import { boot } from "../../cores/gamecube/boot";
import { Disc, type ReadFile } from "../../cores/gamecube/disc";
import { GameCube } from "../../cores/gamecube/gamecube";
import { buffersOf, type Buffers, PictureMaker } from "../../cores/gamecube/gx/picture";
import { CpuJit } from "../../cores/gamecube/jit/cpu";
import { optimizerWarning } from "./optimized";

export interface StartGame {
  source: File | string;
  minutes: number;
  /** Where to send pictures; null: don't draw. */
  pictures: MessagePort | null;
  /** Fields to run as fast as possible, without drawing, before anything
   *  else. For looking at something late in the game. */
  skip: number;
}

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

/** Milliseconds spent waiting for the disc, and how often. */
let waited = 0;
let waits = 0;
let stopped = false;

/**
 * The file with the disc's contents, in pieces of 256 KB, which are kept, as
 * games read neighbouring things.
 *
 * The emulated drive needs its data at a fixed time, or the game would not
 * run the same way each time. So `read` has to have it at once. Workers may
 * read files and URLs synchronously, which pages may not, but then everything
 * stands still, for a tenth of a second if it comes through a network. That
 * is only the last resort: `ahead` is called when the drive gets the command,
 * and fetches the piece, and the two after it, in the background.
 */
function reader(source: File | string): { read: ReadFile; ahead: (offset: number, length: number) => void } {
  const PIECE = 0x40000;
  const MOST = 256;
  const pieces = new Map<number, Uint8Array>();
  const coming = new Set<number>();
  const files = new FileReaderSync();
  const keep = (at: number, piece: Uint8Array): Uint8Array => {
    if (pieces.size >= MOST) pieces.delete(pieces.keys().next().value!);
    pieces.set(at, piece);
    return piece;
  };
  const range = (at: number): string => `bytes=${at * PIECE}-${(at + 1) * PIECE - 1}`;
  const now = (at: number): Uint8Array => {
    const start = performance.now();
    let result: ArrayBuffer;
    if (typeof source !== "string") result = files.readAsArrayBuffer(source.slice(at * PIECE, (at + 1) * PIECE));
    else {
      const request = new XMLHttpRequest();
      request.open("GET", source, false);
      request.responseType = "arraybuffer";
      request.setRequestHeader("Range", range(at));
      request.send();
      if (request.status !== 206) throw new Error(`reading the disc: status ${request.status}`);
      result = request.response as ArrayBuffer;
    }
    waited += performance.now() - start;
    waits++;
    return new Uint8Array(result);
  };
  const later = async (at: number): Promise<void> => {
    coming.add(at);
    try {
      let result: ArrayBuffer;
      if (typeof source !== "string") result = await source.slice(at * PIECE, (at + 1) * PIECE).arrayBuffer();
      else {
        const response = await fetch(source, { headers: { Range: range(at) } });
        if (response.status !== 206) return;
        result = await response.arrayBuffer();
      }
      if (!pieces.has(at)) keep(at, new Uint8Array(result));
    } catch { // then `read` tries again, and says what is wrong
    } finally {
      coming.delete(at);
    }
  };
  return {
    read(offset, length) {
      const out = new Uint8Array(length);
      for (let done = 0; done < length;) {
        const at = Math.floor((offset + done) / PIECE);
        const piece = pieces.get(at) ?? keep(at, now(at));
        const inside = (offset + done) % PIECE;
        const part = piece.subarray(inside, inside + length - done);
        if (!part.length) break; // past the end
        out.set(part, done);
        done += part.length;
      }
      return out;
    },
    ahead(offset, length) {
      const last = Math.floor((offset + length - 1) / PIECE) + 2;
      for (let at = Math.floor(offset / PIECE); at <= last; at++) if (!pieces.has(at) && !coming.has(at)) void later(at);
    },
  };
}

/** Pictures that may be on their way or being drawn at the same time. */
const AHEAD = 2;

function startDrawing(gc: GameCube, port: MessagePort): { maker: PictureMaker; ready: () => Promise<void> } {
  const maker = new PictureMaker(gc.mem, gc.parser);
  let ahead = 0;
  let wake = (): void => {};
  maker.onPicture = (p) => {
    ahead++;
    // Not copied, but handed over: afterwards, we don't have the arrays any
    // more. They come back when the picture is drawn.
    port.postMessage(p, [...buffersOf(p), ...p.textures.map((t) => t.bytes.buffer)]);
  };
  port.onmessage = (e: MessageEvent<Buffers>) => {
    ahead--;
    maker.spare.push(e.data);
    wake();
  };
  gc.parser.drawing = maker;
  return {
    maker,
    /** If drawing doesn't keep up, the game has to wait. Pictures can't be
     *  left out: the next ones may use a texture that was drawn in them. */
    async ready() {
      while (ahead > AHEAD) await new Promise<void>((resolve) => (wake = resolve));
    },
  };
}

async function test({ source, minutes, pictures, skip }: StartGame): Promise<void> {
  const file = reader(source);
  const gc = new GameCube(new Disc(file.read, file.ahead));
  const jit = new CpuJit(gc.cpu, gc.mem);
  gc.runner = jit;
  boot(gc);
  const warning = optimizerWarning();
  if (warning) send({ type: "line", text: warning });
  send({ type: "line", text: `${gc.disc.id}. Times are per field (60 per second), of fields with many draw calls only.` });
  const bench = new GameBench(gc, jit, () => performance.now(), () => waited);
  for (let i = 0; i < skip; i++) {
    bench.run();
    if (i % 100 === 0) {
      send({ type: "now", text: `skipping: ${i} of ${skip}` });
      await sleep(0);
    }
  }
  if (skip) bench.lap();
  const drawing = pictures && startDrawing(gc, pictures);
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
    if (drawing) await drawing.ready();
  }
  if (drawing?.maker.missing.size) send({ type: "line", text: `not drawn: ${[...drawing.maker.missing].join(", ")}` });
  const s = bench.all.summary;
  const { stats } = jit;
  if (s) send({ type: "line", text: `all ${s.fields} fields: ${describe(s)}` });
  send({
    type: "line",
    text: `compiled ${(stats.instructions / 256).toFixed(0)} KB of code in ${stats.time.toFixed(0)} ms, longest pause ` +
      `${stats.longest.toFixed(1)} ms; ${(late / 1000).toFixed(1)} s behind in total; waited ${waits} times for the disc, ${(waited / 1000).toFixed(1)} s`,
  });
  send({ type: "done", slow: s?.slow ?? NaN, minutes: (performance.now() - start) / 60_000 });
}

onmessage = (e: MessageEvent<StartGame | "stop">) => {
  if (e.data === "stop") {
    stopped = true;
    return;
  }
  test(e.data).catch((error: unknown) => {
    send({ type: "line", text: `failed: ${error instanceof Error ? error.message : String(error)}` });
    send({ type: "done", slow: NaN, minutes: 0 });
  });
};
