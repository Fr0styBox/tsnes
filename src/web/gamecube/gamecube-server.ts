/**
 * The worker's half of the GameCube in the app. The page orders fields (60ths
 * of a second), and gets a message back for each: the same protocol as for
 * the N64, where it's explained (../n64-server.ts). What is different:
 *
 *   pictures   don't go to the page, but to a third thread that draws them
 *              (render-worker.ts), through a channel that the page has set up
 *   the disc   is too big to be sent; the worker gets the File, and reads
 *              from it what the game asks for (disc-file.ts)
 *   waiting    for the file or for who draws takes time. So requests are
 *              dealt with one after the other, in the order they came.
 *
 * Like its counterpart, this class doesn't know that it's in a worker.
 */

import { sha256Hex } from "../storage";
import type { DiscSource } from "./disc-file";
import { optimizerWarning } from "./optimized";
import { Session } from "./session";
import { SoundOut } from "./sound-out";

/** What the worker is told. Those with an `id` are answered by Done or
 *  Failed with the same id. */
export type Request =
  | { type: "start"; id: number; source: DiscSource; pictures: MessagePort | null }
  | RunRequest
  /** The button on the console. */
  | { type: "reset" }
  /** Where sound goes: into the ring, or without one, back by message. */
  | { type: "audio"; ring: SharedArrayBuffer | null; sampleRate: number };

/** Emulate one field. */
export interface RunRequest {
  type: "run";
  /** Two numbers for each controller (cores/gamecube/pad.ts). */
  pads: readonly number[];
  /** Is its sound going to be played? */
  sound: boolean;
  /** When it should have started (see Sent in render-worker.ts). */
  began: number;
}

export interface FieldReply {
  type: "frame";
  /** Fields since power-on. */
  count: number;
  /** Milliseconds it took to emulate, without waiting for the file. */
  ms: number;
  /** Left and right in turn, if there is no ring. */
  sound: Float32Array<ArrayBuffer> | null;
  /** Fields per second as they should be. The game decides. */
  fps: number;
  /** Which controllers are shaking, a bit each. */
  rumble: number;
}

/** The console once it's on. */
export interface Condition {
  count: number;
  fps: number;
  id: string;
  version: number;
  title: string;
  /** Tells apart what is stored for this game: from the disc's header and the
   *  game's program. (Reading all 1.4 GB would take minutes.) */
  hash: string;
  /** Something that makes this browser much too slow. */
  warning: string | null;
}

export type Reply =
  | FieldReply
  | { type: "done"; id: number; value: unknown }
  /** Without an id: a field went wrong. */
  | { type: "failed"; id: number | null; message: string }
  /** What it's doing before it can start. */
  | { type: "progress"; text: string };

/** On the disc: where the game's program is (a number at this place). */
const PROGRAM = 0x420;
const HEADER_BYTES = 0x440;

export class GameCubeServer {
  private session: Session | null = null;
  private count = 0;
  private out: SoundOut | null = null;
  private audio: { ring: SharedArrayBuffer | null; rate: number } | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly send: (reply: Reply, transfer: ArrayBuffer[]) => void) {}

  handle(request: Request): Promise<void> {
    return (this.queue = this.queue.then(() => this.obey(request)).catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      this.send({ type: "failed", id: "id" in request ? request.id : null, message }, []);
    }));
  }

  private async obey(r: Request): Promise<void> {
    if (r.type === "start") return this.start(r.id, r.source, r.pictures);
    if (r.type === "audio") {
      this.audio = { ring: r.ring, rate: r.sampleRate };
      this.connectSound();
      return;
    }
    const { session } = this;
    if (!session) throw new Error("the GameCube is off");
    if (r.type === "reset") session.gc.pressReset();
    else await this.run(session, r);
  }

  private async start(id: number, source: DiscSource, pictures: MessagePort | null): Promise<void> {
    const progress = (text: string): void => this.send({ type: "progress", text }, []);
    progress("starting the disc");
    const session = await Session.start(source, pictures);
    const { gc, drawing } = session;
    const { disc } = gc;
    await session.compileAhead(() => this.field(session), progress);
    progress("getting ready: shaders");
    await drawing?.prepared;
    this.session = session;
    this.connectSound();
    const { id: game, version, title } = disc;
    const value: Condition = {
      count: this.count, fps: gc.vi.fieldsPerSecond, id: game, version, title, hash: await fingerprint(disc), warning: optimizerWarning(),
    };
    this.send({ type: "done", id, value }, []);
  }

  private connectSound(): void {
    const { audio, session } = this;
    this.out = audio && session && new SoundOut(session.gc, audio.ring, audio.rate);
  }

  private field({ gc }: Session): void {
    gc.runField();
    this.count++;
  }

  private async run(session: Session, r: RunRequest): Promise<void> {
    await session.ready();
    const start = performance.now();
    const { gc, drawing, file } = session;
    const { waited } = file;
    if (drawing) {
      drawing.field = this.count;
      drawing.began = r.began;
    }
    for (let i = 0; i < 4; i++) gc.si.setPad(i, r.pads[2 * i], r.pads[2 * i + 1]);
    if (this.out) this.out.on = r.sound;
    this.field(session);
    const sound = this.out?.take() ?? null;
    const now = performance.now();
    const ms = now - start - (file.waited - waited);
    const reply: FieldReply = { type: "frame", count: this.count, ms, sound, fps: gc.vi.fieldsPerSecond, rumble: gc.si.rumble };
    this.send(reply, sound ? [sound.buffer] : []);
    session.remember(now);
  }
}

async function fingerprint(disc: { read(offset: number, length: number): Uint8Array }): Promise<string> {
  const header = disc.read(0, HEADER_BYTES);
  const at = new DataView(header.buffer, header.byteOffset).getUint32(PROGRAM);
  // A program (a "DOL") has up to 18 parts. Its header says where each begins
  // and how long it is; the end of the last one is the program's.
  const parts = new DataView(disc.read(at, 0x100).slice().buffer);
  let length = 0x100;
  for (let i = 0; i < 18; i++) length = Math.max(length, parts.getUint32(4 * i) + parts.getUint32(0x90 + 4 * i));
  const program = disc.read(at, length);
  const all = new Uint8Array(HEADER_BYTES + length);
  all.set(header);
  all.set(program, HEADER_BYTES);
  return sha256Hex(all);
}
