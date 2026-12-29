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
 *
 * remote-gamecube.ts is the page's half. For how a field gets everything it
 * needs in time, read on in session.ts.
 */

import { newCard } from "../../cores/gamecube/card-files";
import type { GameCube } from "../../cores/gamecube/gamecube";
import { CARD_ID_BYTES } from "../../cores/gamecube/hw/settings";
import { GAMECUBE_SETTINGS, sha256Hex, Storage } from "../storage";
import type { DiscSource } from "./disc-file";
import { optimizerWarning } from "./optimized";
import { Session } from "./session";
import { SoundOut } from "./sound-out";

/** What the worker is told. Those with an `id` are answered by "done" or
 *  "failed" with the same id. */
export type Request =
  /** Switch on. `pictures`: the end of the channel to who draws. */
  | { type: "start"; id: number; source: DiscSource; pictures: MessagePort | null }
  | RunRequest
  /** The reset button on the console. */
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

/** A field is done. */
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
  /** The memory card, if there was one from an earlier time, or a new one. */
  card: Uint8Array;
  /** Something that makes this browser much too slow. */
  warning: string | null;
}

export type Reply =
  | FieldReply
  | { type: "done"; id: number; value: unknown }
  /** Without an id: a field went wrong. */
  | { type: "failed"; id: number | null; message: string }
  /** The game has saved: a copy of the memory card, and of the console's
   *  settings, which some games change. */
  | { type: "saved"; card: Uint8Array; settings: Uint8Array }
  /** What it's doing before it can start. */
  | { type: "progress"; text: string };

/** A new memory card: 2 MB, "251 blocks". Every game can use that size, which
 *  isn't true for the biggest ones, and storing it takes no time. */
const CARD_BYTES = 0x200000;
/** Milliseconds without a change after which a save is complete. */
const QUIET = 500;

/** The time where the player is, in seconds since 2000: the console's clock
 *  has no time zones. (getTimezoneOffset() is in minutes, and positive to
 *  the west of Greenwich.) */
function localTime(): number {
  const now = new Date();
  return Math.floor((now.getTime() - Date.UTC(2000, 0)) / 1000) - 60 * now.getTimezoneOffset();
}

/** On the disc: where the game's program is (a number at this place). */
const PROGRAM = 0x420;
/** The disc's header, with the game's ID, version and name. */
const HEADER_BYTES = 0x440;

export class GameCubeServer {
  /** The console, once it's ready to be played. */
  private session: Session | null = null;
  /** Fields since power-on. */
  private count = 0;
  private out: SoundOut | null = null;
  private audio: { ring: SharedArrayBuffer | null; rate: number } | null = null;
  /** Done when everything is that was asked for so far. */
  private queue: Promise<void> = Promise.resolve();
  private hash = "";
  /** Changes to the card and the settings so far, and the alarm for sending
   *  them to the page when no more come. */
  private changes = 0;
  private saving: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly send: (reply: Reply, transfer: ArrayBuffer[]) => void) {}

  /** Do this when everything before it is done. (While a function waits for
   *  the file with `await`, the worker already gets the next message. Without
   *  a queue, that would begin in the middle of the last one.) */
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

  /**
   * Switch on, and get ready: everything that can be compiled now won't make
   * the game stutter later. Compiling code takes this thread's time, and
   * shaders that of the one that draws, so both happen at once. Then the page
   * is told all about the game.
   */
  private async start(id: number, source: DiscSource, pictures: MessagePort | null): Promise<void> {
    const progress = (text: string): void => this.send({ type: "progress", text }, []);
    progress("starting the disc");
    const session = await Session.start(source, pictures, 0, (gc) => this.prepare(gc));
    const { gc, drawing } = session;
    const { disc } = gc;
    await session.compileAhead(() => this.field(session), progress);
    progress("getting ready: shaders");
    await drawing?.prepared;
    this.session = session;
    this.connectSound();
    const { id: game, version, title } = disc;
    const value: Condition = {
      count: this.count, fps: gc.vi.fieldsPerSecond, id: game, version, title, hash: this.hash,
      card: gc.exi.cards[0]!.data.slice(), warning: optimizerWarning(),
    };
    this.send({ type: "done", id, value }, []);
  }

  /** Before it's switched on: what it remembers from the last time. */
  private async prepare(gc: GameCube): Promise<void> {
    this.hash = await fingerprint(gc.disc);
    const { settings } = gc.exi;
    const known = await Storage.loadSetting<Uint8Array>(GAMECUBE_SETTINGS);
    if (known?.length === settings.sram.length) settings.sram.set(known);
    settings.time = localTime();
    // Not checked closely: if a card is damaged, that's for the game to say,
    // and for the player to decide what happens with it.
    const stored = await Storage.loadBattery(this.hash);
    gc.exi.insert(0, stored ?? newCard(CARD_BYTES, crypto.getRandomValues(new Uint8Array(CARD_ID_BYTES)), settings.time));
  }

  /**
   * Has the game changed something that must be kept? A save is hundreds of
   * small changes. Halfway through, a card is of little use, so the page gets
   * it when there haven't been any more for a while. An alarm sees to that, not
   * the next field, as the player may have paused the game or left the page.
   */
  private noticeChanges({ exi }: GameCube): void {
    const card = exi.cards[0]!;
    const changes = card.changes + exi.settings.changes;
    if (changes === this.changes) return;
    this.changes = changes;
    clearTimeout(this.saving);
    this.saving = setTimeout(() => {
      const [data, settings] = [card.data.slice(), exi.settings.sram.slice()];
      this.send({ type: "saved", card: data, settings }, [data.buffer, settings.buffer]);
    }, QUIET);
  }

  /** Sound needs a console and somewhere to go, and either may come first:
   *  browsers don't allow sound before the player has touched something. */
  private connectSound(): void {
    const { audio, session } = this;
    this.out = audio && session && new SoundOut(session.gc, audio.ring, audio.rate);
  }

  private field({ gc }: Session): void {
    gc.runField();
    this.count++;
  }

  /** One field: wait for what it needs, press the buttons, run it, and tell
   *  the page. Its picture and (if there is a ring) its sound have already gone
   *  their own ways by then. */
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
    // Sometimes the file has to be read in the middle of a field after all.
    const ms = now - start - (file.waited - waited);
    const reply: FieldReply = { type: "frame", count: this.count, ms, sound, fps: gc.vi.fieldsPerSecond, rumble: gc.si.rumble };
    this.send(reply, sound ? [sound.buffer] : []);
    this.noticeChanges(gc);
    session.remember(now);
  }
}

/** A checksum (SHA-256) of the disc's header and the game's program: see
 *  Condition.hash. */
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
