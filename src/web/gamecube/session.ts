/**
 * A GameCube with everything a browser adds to it: a compiler, the disc's
 * file, somebody who draws, and what is known from the last time the game ran
 * (remember.ts). For the workers that run a game: the app's
 * (gamecube-server.ts) and the test page's (game-worker.ts).
 */

import { boot } from "../../cores/gamecube/boot";
import { Disc } from "../../cores/gamecube/disc";
import { GameCube } from "../../cores/gamecube/gamecube";
import { buffersOf, type Buffers, PictureMaker, trimmed } from "../../cores/gamecube/gx/picture";
import { CLOCK } from "../../cores/gamecube/hw/machine";
import { CpuJit, type Learned } from "../../cores/gamecube/jit/cpu";
import { DiscFile, type DiscSource } from "./disc-file";
import { recall, remember } from "./remember";
import type { Hello, Sent } from "./render-worker";

const FIELD_CYCLES = CLOCK / 59.94;
/** Pictures that may be on their way or being drawn at the same time... */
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

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

export class Session {
  /** For the name of lists. Other versions of a game have other code. */
  readonly name: string;
  private lists = { places: 0, at: 0 };

  private constructor(readonly gc: GameCube, readonly jit: CpuJit, readonly file: DiscFile, readonly drawing: Drawing | null) {
    this.name = `${gc.disc.id}-${gc.disc.version}`;
  }

  /** Switch a console on. `pictures` leads to who draws (render-worker.ts).
   *  `prepare` is for what has to be done while it's still off, such as
   *  putting in a memory card. */
  static async start(
    source: DiscSource, pictures: MessagePort | null, slow = 0, prepare: (gc: GameCube) => Promise<void> = async () => {},
  ): Promise<Session> {
    const file = await DiscFile.open(source, slow);
    const gc = new GameCube(new Disc(file.read, file.ahead));
    const jit = new CpuJit(gc.cpu, gc.mem);
    gc.runner = jit;
    jit.clock = () => performance.now();
    await prepare(gc);
    boot(gc);
    return new Session(gc, jit, file, pictures && new Drawing(gc, pictures));
  }

  /**
   * Compile the code that was hot the last time. That code relies on formats
   * for numbers which the game sets up when it starts, so the game runs up to
   * there: `run` has to run a field. Returns how many KB it was, and the time
   * in seconds, or null if nothing is known yet.
   */
  async compileAhead(run: () => void, progress: (text: string) => void): Promise<{ kb: number; seconds: number } | null> {
    const { jit } = this;
    const learned = await recall<Learned>(`${this.name}/code`);
    if (!learned) return null;
    const start = performance.now();
    // Two seconds are enough for a game to set itself up. If a format changes
    // later (one does in Melee, at field 327), code that relies on it is compiled
    // again. That's a pause, and still has to be avoided (docs/GAMECUBE.md).
    for (let i = 0; !jit.hasFormats(learned) && i < 120; i++) run();
    for (const done of jit.compileAhead(learned)) {
      progress(`getting ready: the game's code, ${Math.floor(100 * done)}%`);
      await pause();
    }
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

  /** May the game make another picture? */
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

/** The game's end of the channel to who draws. */
export class Drawing {
  readonly maker: PictureMaker;
  /** For the next picture: which field it's from, and when that should have
   *  started (see Sent). */
  field = 0;
  began = NaN;
  /** Shaders from the last time are compiled. */
  readonly prepared: Promise<void>;
  private readonly backlog = new Backlog();
  private wake = (): void => {};

  constructor(gc: GameCube, port: MessagePort) {
    this.maker = new PictureMaker(gc.mem, gc.parser);
    this.maker.onPicture = (picture) => {
      // Not copied, but handed over: afterwards, we don't have the arrays any
      // more. They come back when the picture is drawn. They have room for big
      // pictures, though, so when many are waiting, better copy what's in them.
      const small = this.backlog.waiting++ > AHEAD;
      const { vertices, indices, matrices, colours, blocks, records } = picture;
      if (small) this.maker.spare.push({ vertices, indices, matrices, colours, blocks, records });
      const message: Sent = { picture: small ? trimmed(picture) : picture, field: this.field, began: this.began, small };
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

  async keepsUp(): Promise<void> {
    while (!this.backlog.hasRoom(performance.now())) await new Promise<void>((resolve) => (this.wake = resolve));
  }
}
