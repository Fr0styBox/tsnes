/**
 * A GameCube with everything a browser adds to it: a compiler, the disc's
 * file, somebody who draws, and what is known from the last time the game ran
 * (remember.ts). For the workers that run a game: the app's
 * (gamecube-server.ts) and the test page's (game-worker.ts).
 *
 * == Waiting without the game noticing ==
 *
 * The core knows nothing about waiting: it's called to run a field, and has
 * done so when it returns. But the file or who draws may not be ready yet, and
 * a worker only hears of them when no function is running. So all waiting
 * happens between two fields, in ready(). Emulated time stands still
 * meanwhile, and the game does the same thing on a fast device and a slow one.
 *
 * Read on in disc-file.ts (the disc), render-worker.ts (what happens to the
 * pictures) and jit/cpu.ts in the core (what "compiling ahead" does).
 */

import { boot } from "../../cores/gamecube/boot";
import { Disc } from "../../cores/gamecube/disc";
import { GameCube } from "../../cores/gamecube/gamecube";
import { PictureMaker } from "../../cores/gamecube/gx/picture";
import { buffersOf, type Buffers, trimmed } from "../../cores/gamecube/gx/records";
import { CLOCK } from "../../cores/gamecube/hw/machine";
import { CpuJit, type Learned } from "../../cores/gamecube/jit/cpu";
import { DiscFile, type DiscSource } from "./disc-file";
import { recall, remember } from "./remember";
import type { Hello, Sent } from "./render-worker";

/** Processor cycles in a field. A "field" is what a TV shows in a 60th of a
 *  second; 59.94 is the exact number per second. */
const FIELD_CYCLES = CLOCK / 59.94;
/** Pictures that may be on their way or being drawn at the same time. With
 *  one, the two threads would take turns instead of working side by side; with
 *  more, one would see later what one does... */
const AHEAD = 2;
/** ... and for a moment, if drawing is held up: 0.75 seconds. One takes 2.6 MB
 *  in Melee's fights, so this is much for a phone, but it's soon free again. */
const BURST = 45;
/** By so many fewer pictures, the pile has shrunk. One or two are chance. */
const SHRUNK = 4;
/** Milliseconds without that, after which it isn't just a moment, */
const PATIENCE = 1200;
/** and for how long drawing then counts as too slow. */
const STRICT = 10_000;
/** Milliseconds between two looks at whether there is something to remember. */
const REMEMBER = 10_000;

/** Give the browser a turn. While a function runs, however long it takes, a
 *  worker does nothing else, such as receiving messages. */
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

export class Session {
  /** For the name of lists. Other versions of a game have other code. */
  readonly name: string;
  /** What was written down last: how many places in the code, and when. */
  private lists = { places: 0, at: 0 };

  private constructor(readonly gc: GameCube, readonly jit: CpuJit, readonly file: DiscFile, readonly drawing: Drawing | null) {
    this.name = `${gc.disc.id}-${gc.disc.version}`;
  }

  /** Switch a console on. `pictures` leads to who draws (render-worker.ts);
   *  null: nobody does. `slow` is for tests, see DiscFile.open(). `prepare` is
   *  for what has to be done while it's still off, such as putting in a memory
   *  card. */
  static async start(
    source: DiscSource, pictures: MessagePort | null, slow = 0, prepare: (gc: GameCube) => Promise<void> = async () => {},
  ): Promise<Session> {
    const file = await DiscFile.open(source, slow);
    const gc = new GameCube(new Disc(file.read, file.ahead));
    const jit = new CpuJit(gc.cpu, gc.mem);
    gc.runner = jit;
    jit.clock = () => performance.now(); // only for statistics: the core has no clock
    await prepare(gc);
    boot(gc);
    return new Session(gc, jit, file, pictures && new Drawing(gc, pictures));
  }

  /**
   * Compile the code that was hot the last time. That code relies on formats
   * for numbers which the game sets up when it starts, so the game runs up to
   * there: `run` has to run a field. Returns how many KB it was, and the time
   * in seconds, or null if nothing is known yet.
   *
   * Without this, all of it would be compiled while the game is running, each
   * piece at the moment when it's needed most.
   */
  async compileAhead(run: () => void, progress: (text: string) => void): Promise<{ kb: number; seconds: number } | null> {
    const { jit } = this;
    const learned = await recall<Learned>(`${this.name}/code`);
    if (!learned) return null;
    const start = performance.now();
    // Two seconds are enough for a game to set itself up. If a format changes
    // later (one does in Melee, at field 327), jit/cpu.ts has a version of the
    // code for that one as well.
    for (let i = 0; !jit.hasFormats(learned) && i < 120; i++) run();
    for (const done of jit.compileAhead(learned)) {
      progress(`getting ready: the game's code, ${Math.floor(100 * done)}%`);
      await pause();
    }
    // An instruction has 4 bytes, so 256 of them are a KB.
    return { kb: jit.stats.instructions / 256, seconds: (performance.now() - start) / 1000 };
  }

  /** Call this before each field: waits until there is what it needs. */
  async ready(): Promise<void> {
    // Pictures can't be left out if drawing doesn't keep up: the next ones may
    // use a texture that was drawn in them. So the game has to wait.
    if (this.drawing) await this.drawing.keepsUp();
    // Will the drive be done in this field? With a little more, as fields
    // don't end at the exact cycle.
    if (this.gc.di.due < this.gc.now + 1.1 * FIELD_CYCLES) await this.file.ready();
  }

  /** Call this now and then: writes down what was compiled. */
  remember(now: number): void {
    if (now - this.lists.at < REMEMBER) return;
    const { learned } = this.jit;
    if (learned.places.length > this.lists.places) void remember(`${this.name}/code`, learned);
    this.lists = { places: learned.places.length, at: now };
  }
}

/**
 * How many pictures may wait to be drawn?
 *
 * If drawing is always too slow, few: they'd only be seen later and later. But
 * some browsers can't compile a shader without everything else in that thread
 * waiting for it, half a second on a phone. The game isn't to blame for that,
 * and if it had to wait as well, the sound would break off. So then it may go
 * on, and drawing catches up afterwards.
 *
 * The difference: after being held up, drawing is faster than the game, and the
 * pile shrinks. When it's too slow, the pile only grows. How long there has been
 * a pile says nothing: catching up can take longer than the shader did.
 */
export class Backlog {
  /** Pictures that were sent and aren't drawn yet. Drawing counts it up and
   *  down. */
  waiting = 0;
  /** When the pile last shrank, or began. */
  private since = NaN;
  /** The most pictures waiting since then. */
  private most = 0;
  /** The game waits until half of a full pile is drawn. */
  private full = false;
  /** How often this pile was full. */
  private fills = 0;
  private strictUntil = -Infinity;

  /** May the game make another picture? Asked before each field, and again
   *  after each picture that was drawn while it waits. `now` is in
   *  milliseconds, on any clock. */
  hasRoom(now: number): boolean {
    if (this.waiting <= AHEAD) {
      this.since = NaN;
      this.full = false;
      this.fills = 0;
      return true;
    }
    if (this.full) {
      // It shrinks now because the game waits. That doesn't count.
      if (this.waiting > BURST / 2) return false;
      this.full = false;
      this.since = NaN;
    }
    if (Number.isNaN(this.since) || this.waiting <= this.most - SHRUNK) {
      this.since = now;
      this.most = this.waiting;
    }
    this.most = Math.max(this.most, this.waiting);
    if (this.waiting > BURST) {
      this.full = true;
      // Again, without having caught up in between: too slow.
      if (++this.fills > 1) this.strictUntil = now + STRICT;
    } else if (now - this.since > PATIENCE) this.strictUntil = now + STRICT;
    return !this.full && now >= this.strictUntil;
  }
}

/**
 * The game's end of the channel to who draws (render-worker.ts):
 *
 *   ->  Hello              which game it is, first of all
 *   <-  "ready"            its shaders are compiled
 *   ->  Sent               a picture
 *   <-  Buffers, "drawn"   it's drawn; with its arrays, if they weren't copies
 */
export class Drawing {
  readonly maker: PictureMaker;
  /** For the next picture: which field it's from, and when that should have
   *  started (see Sent). */
  field = 0;
  began = NaN;
  /** Shaders from the last time are compiled. */
  readonly prepared: Promise<void>;
  private readonly backlog = new Backlog();
  /** Lets keepsUp() go on, if it's waiting. */
  private wake = (): void => {};

  constructor(gc: GameCube, port: MessagePort) {
    this.maker = new PictureMaker(gc.mem, gc.parser);
    this.maker.onPicture = (picture) => {
      // Not copied, but handed over ("transferred"): afterwards, we don't have
      // the arrays any more. They come back when the picture is drawn, and are
      // used again, as making new ones for each picture would keep the browser
      // busy with cleaning up. They have room for big pictures, though, so when
      // many are waiting, better copy what's in them.
      const small = this.backlog.waiting++ > AHEAD;
      const { vertices, indices, matrices, colours, blocks, records } = picture;
      if (small) this.maker.spare.push({ vertices, indices, matrices, colours, blocks, records });
      const message: Sent = { picture: small ? trimmed(picture) : picture, field: this.field, began: this.began, small };
      // The second list says what is handed over. All else is copied.
      port.postMessage(message, [...buffersOf(message.picture), ...picture.textures.map((t) => t.bytes.buffer)]);
    };
    this.prepared = new Promise((prepared) => {
      port.onmessage = (e: MessageEvent<Buffers | "drawn" | "ready">) => {
        if (e.data === "ready") return prepared();
        this.backlog.waiting--;
        if (e.data !== "drawn") this.maker.spare.push(e.data);
        this.wake();
      };
    });
    gc.parser.drawing = this.maker;
    const hello: Hello = { game: `${gc.disc.id}-${gc.disc.version}` };
    port.postMessage(hello);
  }

  /** Wait until there is room for another picture. */
  async keepsUp(): Promise<void> {
    while (!this.backlog.hasRoom(performance.now())) await new Promise<void>((resolve) => (this.wake = resolve));
  }
}
