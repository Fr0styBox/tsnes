/**
 * Runs a GameCube game and measures it (see game-page.ts and
 * bench/game.ts). At normal speed, waiting between fields like a console
 * would: running flat out would make the phone hotter than playing does.
 *
 * It takes the place of gamecube-server.ts, which does this in the app. There,
 * the page orders each field. Here, the page only says "start", and this has a
 * loop of its own, so that nothing the page does can disturb the measurement.
 *
 * == Reading the report ==
 *
 * A field has 16.7 ms. What counts is "slowest 5% from": 19 of 20 busy fields
 * took less. Those over 16.7 are late, which the sound that is waiting can
 * hide now and then, but not if there are many in a row. "Pauses" are fields
 * that took three times as long or more, with what they were spent on.
 */

import { describe, GameBench } from "../../cores/gamecube/bench/game";
import type { DiscSource } from "./disc-file";
import { discSpeed } from "./disc-speed";
import { optimizerWarning } from "./optimized";
import { Session } from "./session";
import { SoundOut } from "./sound-out";

export interface StartGame {
  source: DiscSource;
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
  /** What it's doing at the moment. */
  | { type: "now"; text: string }
  /** For the report. */
  | { type: "line"; text: string }
  /** The end. `slow`: 19 of 20 busy fields took less, in milliseconds. */
  | { type: "done"; slow: number; minutes: number };

/** Milliseconds. */
const FIELD = 1000 / 59.94;
const send = (m: Message): void => postMessage(m);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The player pressed Stop. */
let stopped = false;

/** Where the time goes in fields that take so long that it's seen. */
class Pauses {
  private n = 0;
  /** Milliseconds for each. */
  private readonly times = { "game code to compile": 0, disc: 0, drawing: 0, "the game itself": 0 };

  /** A field that took `ms`, and how much of that was spent on what. */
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

/** The whole test: get ready as the app does, run for some minutes, report. */
async function test({ source, minutes, pictures, sound, skip, slow }: StartGame): Promise<void> {
  const session = await Session.start(source, pictures, slow);
  const { gc, jit, file, drawing } = session;
  const warning = optimizerWarning();
  if (warning) send({ type: "line", text: warning });
  send({ type: "line", text: `${gc.disc.id}. Times are per field (60 per second), of fields with many draw calls only.` });
  const bench = new GameBench(gc, jit, () => performance.now(), () => file.waited);
  const ahead = await session.compileAhead(() => bench.run(), (text) => send({ type: "now", text }));
  if (ahead) {
    send({ type: "line", text: `compiled ahead, at field ${bench.field}: ${ahead.kb.toFixed(0)} KB of code, in ${ahead.seconds.toFixed(1)} s` });
    jit.stats.time = jit.stats.longest = jit.stats.instructions = 0; // of interest is what comes now
  }
  for (let i = 0; i < skip; i++) {
    bench.run();
    if (i % 100 === 0) {
      send({ type: "now", text: `skipping: ${i} of ${skip}` });
      await sleep(0);
    }
  }
  if (skip) bench.lap();
  if (drawing) {
    send({ type: "now", text: "getting ready: shaders" });
    const start = performance.now();
    await drawing.prepared;
    send({ type: "line", text: `waited ${((performance.now() - start) / 1000).toFixed(1)} s for shaders before the start` });
  }
  const out = sound && new SoundOut(gc, sound.ring, sound.rate);
  const start = performance.now();
  let due = start; //    when the next field should start
  let shown = start; //  when "now" was last sent
  let minute = 1;
  let late = 0; //       milliseconds that were given up
  const pauses = new Pauses(); // all of them,
  let recent = new Pauses(); //   and those of this minute
  while (!stopped) {
    const [before, compiling, disc] = [performance.now(), jit.stats.time, file.waited];
    await session.ready();
    // When drawing had room for another picture: waiting that wasn't for the
    // disc was for that.
    const free = performance.now() - (file.waited - disc);
    if (drawing) {
      drawing.field = bench.field;
      drawing.began = performance.timeOrigin + (out ? out.next(performance.now()) : NaN);
    }
    bench.run();
    due += FIELD;
    const now = performance.now();
    for (const p of [pauses, recent]) p.add(now - before, jit.stats.time - compiling, file.waited - disc, free - before);
    // The sound's clock counts, if there is one. (NaN is the only number that
    // isn't equal to itself, so the comparison asks whether there is a time.)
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
    session.remember(now);
    if (now - start > minute * 60_000) {
      const s = bench.lap();
      send({ type: "line", text: `minute ${minute}: ${s ? describe(s) : "no busy scene"}; ${recent.text}${out ? `; the sound broke off ${out.gaps()} times` : ""}` });
      recent = new Pauses();
      if (minute++ >= minutes) break;
    }
    // Even if it's 0: a worker gets messages only while no function is
    // running, and one may be "stop", or say that a picture is drawn.
    await sleep(Math.max(due - now, 0));
  }
  if (drawing?.maker.missing.size) send({ type: "line", text: `not drawn: ${[...drawing.maker.missing].join(", ")}` });
  const s = bench.all.summary;
  const { stats } = jit;
  const { times } = file;
  times.sort((a, b) => a - b);
  // The time that this part of all pieces stayed below.
  const part = (x: number): string => times[Math.floor(x * times.length)]?.toFixed(0) ?? "-";
  send({ type: "line", text: `in total: ${pauses.text}${out ? `; the sound broke off ${out.allGaps} times` : ""}` });
  if (s) send({ type: "line", text: `all ${s.fields} fields: ${describe(s)}` });
  send({
    type: "line",
    text: `compiled ${(stats.instructions / 256).toFixed(0)} KB of code in ${stats.time.toFixed(0)} ms, longest pause ` +
      `${stats.longest.toFixed(1)} ms; ${(late / 1000).toFixed(1)} s behind in total; waited ${file.waits} times for the disc, ${(file.waited / 1000).toFixed(1)} s; ` +
      `its file took ${part(0.5)} ms per piece, slowest 5% from ${part(0.95)}`,
  });
  const ran = (performance.now() - start) / 60_000;
  if (source instanceof File) {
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
