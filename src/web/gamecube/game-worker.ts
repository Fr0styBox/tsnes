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
import { CLOCK } from "../../cores/gamecube/hw/machine";
import { CpuJit, type Learned } from "../../cores/gamecube/jit/cpu";
import { discSpeed } from "./disc-speed";
import { optimizerWarning } from "./optimized";
import { recall, remember } from "./remember";
import type { Hello, Sent } from "./render-worker";
import { SoundOut } from "./sound-out";

export interface StartGame {
  source: File | string;
  minutes: number;
  /** Where to send pictures; null: don't draw. */
  pictures: MessagePort | null;
  /** Where to put the sound (audio-ring.ts), and samples per second there. */
  sound: { ring: SharedArrayBuffer; rate: number } | null;
  /** Fields to run as fast as possible, without drawing, before anything
   *  else. For looking at something late in the game. */
  skip: number;
  /** Milliseconds by which reading the file is slowed down, to see on a fast
   *  computer what a phone does. */
  slow: number;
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
const FIELD_CYCLES = CLOCK / 59.94;
const send = (m: Message): void => postMessage(m);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Milliseconds spent waiting for the disc, and how often. */
let waited = 0;
let waits = 0;
/** How long each piece of the file took. */
const times: number[] = [];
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
 * and fetches the piece, and some after it, in the background. The drive
 * takes its time (hw/di.ts), and usually the piece is there before it's done.
 * If not, `ready` waits for it. Call that before a field in which the drive
 * will be done. (Emulated time doesn't pass then, so the game doesn't notice.)
 */
function reader(source: File | string, slow: number): {
  read: ReadFile; ahead: (offset: number, length: number) => void; ready: () => Promise<void>;
} {
  const PIECE = 0x40000;
  const MOST = 256;
  const pieces = new Map<number, Uint8Array>();
  /** Pieces per command to fetch before the game asks for them: 1 MB. */
  const MORE = 4;
  /** What the emulated drive reads in a field, at most. */
  const PER_FIELD = 60_000;
  const coming = new Map<number, Promise<void>>();
  /** Pieces for commands that aren't done. */
  const wanted = new Set<number>();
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
    const start = performance.now();
    try {
      if (slow) await sleep(slow);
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
      times.push(performance.now() - start);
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
      const first = Math.floor(offset / PIECE);
      const last = Math.floor((offset + length - 1) / PIECE);
      // What comes next on the disc can be read in the same field.
      const next = Math.floor((offset + length + PER_FIELD) / PIECE);
      for (let at = first; at <= next; at++) wanted.add(at);
      for (let at = first; at <= last + MORE; at++) if (!pieces.has(at) && !coming.has(at)) coming.set(at, later(at));
    },
    async ready() {
      const needed = [...wanted].flatMap((at) => coming.get(at) ?? []);
      wanted.clear();
      if (!needed.length) return;
      const start = performance.now();
      await Promise.all(needed);
      waited += performance.now() - start;
      waits++;
    },
  };
}

/** For lists of what to remember. Other versions of a game have other code. */
const nameOf = (gc: GameCube): string => `${gc.disc.id}-${gc.disc.read(7, 1)[0]}`;

/** Compile the code that was hot the last time (remember.ts). */
async function compileAhead(gc: GameCube, jit: CpuJit, bench: GameBench): Promise<void> {
  const learned = await recall<Learned>(`${nameOf(gc)}/code`);
  if (!learned) return;
  const start = performance.now();
  // Two seconds are enough for a game to set itself up. If a format changes
  // later (one does in Melee, at field 327), code that relies on it is compiled
  // again. That's a pause, and still has to be avoided (docs/GAMECUBE.md).
  while (!jit.hasFormats(learned) && bench.field < 120) bench.run();
  for (const done of jit.compileAhead(learned)) {
    send({ type: "now", text: `getting ready: the game's code, ${Math.floor(100 * done)}%` });
    await sleep(0);
  }
  send({
    type: "line",
    text: `compiled ahead, at field ${bench.field}: ${(jit.stats.instructions / 256).toFixed(0)} KB of code, in ${((performance.now() - start) / 1000).toFixed(1)} s`,
  });
  jit.stats.time = jit.stats.longest = jit.stats.instructions = 0; // of interest is what comes now
}

/** Pictures that may be on their way or being drawn at the same time. */
const AHEAD = 2;

/** `field`: the current one's number; `began`: when it should have started. */
function startDrawing(gc: GameCube, port: MessagePort, field: () => number, began: () => number): {
  maker: PictureMaker; ready: () => Promise<void>; prepared: Promise<void>;
} {
  const maker = new PictureMaker(gc.mem, gc.parser);
  let ahead = 0;
  let wake = (): void => {};
  maker.onPicture = (p) => {
    ahead++;
    // Not copied, but handed over: afterwards, we don't have the arrays any
    // more. They come back when the picture is drawn.
    const message: Sent = { picture: p, field: field(), began: performance.timeOrigin + began() };
    port.postMessage(message, [...buffersOf(p), ...p.textures.map((t) => t.bytes.buffer)]);
  };
  let isPrepared = (): void => {};
  const prepared = new Promise<void>((resolve) => (isPrepared = resolve));
  port.onmessage = (e: MessageEvent<Buffers | "ready">) => {
    if (e.data === "ready") return isPrepared();
    ahead--;
    maker.spare.push(e.data);
    wake();
  };
  gc.parser.drawing = maker;
  const hello: Hello = { game: nameOf(gc) };
  port.postMessage(hello);
  return {
    maker,
    /** Shaders from the last time are compiled. */
    prepared,
    /** If drawing doesn't keep up, the game has to wait. Pictures can't be
     *  left out: the next ones may use a texture that was drawn in them. */
    async ready() {
      while (ahead > AHEAD) await new Promise<void>((resolve) => (wake = resolve));
    },
  };
}

/** Where the time goes in fields that take so long that it's seen. */
class Pauses {
  private n = 0;
  private readonly times = { "game code to compile": 0, disc: 0, drawing: 0, "the game itself": 0 };

  add(ms: number, compiling: number, disc: number, drawing: number): void {
    if (ms < 3 * FIELD) return;
    this.n++;
    this.times["game code to compile"] += compiling;
    this.times.disc += disc;
    this.times.drawing += drawing;
    this.times["the game itself"] += ms - compiling - disc - drawing;
  }
  get text(): string {
    if (!this.n) return "no pauses over 50 ms";
    const parts = Object.entries(this.times).map(([what, ms]) => `${what} ${(ms / 1000).toFixed(1)}`);
    return `${this.n} pauses over 50 ms, seconds for: ${parts.join(", ")}`;
  }
}

async function test({ source, minutes, pictures, sound, skip, slow }: StartGame): Promise<void> {
  const file = reader(source, slow);
  const gc = new GameCube(new Disc(file.read, file.ahead));
  const jit = new CpuJit(gc.cpu, gc.mem);
  gc.runner = jit;
  boot(gc);
  const warning = optimizerWarning();
  if (warning) send({ type: "line", text: warning });
  send({ type: "line", text: `${gc.disc.id}. Times are per field (60 per second), of fields with many draw calls only.` });
  const bench = new GameBench(gc, jit, () => performance.now(), () => waited);
  await compileAhead(gc, jit, bench);
  for (let i = 0; i < skip; i++) {
    bench.run();
    if (i % 100 === 0) {
      send({ type: "now", text: `skipping: ${i} of ${skip}` });
      await sleep(0);
    }
  }
  if (skip) bench.lap();
  /** By the sound's clock, when the current field should have started. */
  let began = NaN;
  const drawing = pictures && startDrawing(gc, pictures, () => bench.field, () => began);
  if (drawing) {
    send({ type: "now", text: "getting ready: shaders" });
    const start = performance.now();
    await drawing.prepared;
    send({ type: "line", text: `waited ${((performance.now() - start) / 1000).toFixed(1)} s for shaders before the start` });
  }
  const out = sound && new SoundOut(gc, sound.ring, sound.rate);
  const start = performance.now();
  let due = start; //    when the next field should start
  let shown = start;
  let minute = 1;
  let late = 0;
  let kept = { places: jit.learned.places.length, at: start };
  const pauses = new Pauses();
  let recent = new Pauses();
  while (!stopped) {
    const [before, compiling, disc] = [performance.now(), jit.stats.time, waited];
    if (drawing) await drawing.ready();
    const free = performance.now();
    // Will the drive be done in this field? With a little more, as fields
    // don't end at the exact cycle.
    if (gc.di.due < gc.now + 1.1 * FIELD_CYCLES) await file.ready();
    began = out ? out.next(performance.now()) : NaN;
    bench.run();
    due += FIELD;
    const now = performance.now();
    for (const p of [pauses, recent]) p.add(now - before, jit.stats.time - compiling, waited - disc, free - before);
    // The sound's clock counts, if there is one.
    const next = out ? out.next(now) : NaN;
    if (next === next) due = next;
    else if (now > due + 100) { // can't catch up: don't try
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
    if (now - kept.at > 10_000) {
      const { learned } = jit;
      if (learned.places.length > kept.places) void remember(`${nameOf(gc)}/code`, learned);
      kept = { places: learned.places.length, at: now };
    }
    if (now - start > minute * 60_000) {
      const s = bench.lap();
      send({ type: "line", text: `minute ${minute}: ${s ? describe(s) : "no busy scene"}; ${recent.text}${out ? `; the sound broke off ${out.gaps()} times` : ""}` });
      recent = new Pauses();
      if (minute++ >= minutes) break;
    }
    // Also lets messages in and out.
    await sleep(Math.max(due - now, 0));
  }
  if (drawing?.maker.missing.size) send({ type: "line", text: `not drawn: ${[...drawing.maker.missing].join(", ")}` });
  const s = bench.all.summary;
  const { stats } = jit;
  times.sort((a, b) => a - b);
  const part = (x: number): string => times[Math.floor(x * times.length)]?.toFixed(0) ?? "-";
  send({ type: "line", text: `in total: ${pauses.text}${out ? `; the sound broke off ${out.allGaps} times` : ""}` });
  if (s) send({ type: "line", text: `all ${s.fields} fields: ${describe(s)}` });
  send({
    type: "line",
    text: `compiled ${(stats.instructions / 256).toFixed(0)} KB of code in ${stats.time.toFixed(0)} ms, longest pause ` +
      `${stats.longest.toFixed(1)} ms; ${(late / 1000).toFixed(1)} s behind in total; waited ${waits} times for the disc, ${(waited / 1000).toFixed(1)} s; ` +
      `its file took ${part(0.5)} ms per piece, slowest 5% from ${part(0.95)}`,
  });
  const ran = (performance.now() - start) / 60_000;
  if (typeof source !== "string") {
    send({ type: "now", text: "Now a few seconds for the speed of the disc's file…" });
    send({ type: "line", text: await discSpeed(source) });
  }
  send({ type: "done", slow: s?.slow ?? NaN, minutes: ran });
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
