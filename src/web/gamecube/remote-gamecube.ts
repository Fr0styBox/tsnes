/**
 * The page's half of a GameCube: stands in for the console, whose parts are in
 * two workers.
 *
 *   page  ---- orders fields -------->  gamecube-worker.ts   emulates
 *     ^  <---- "done", rumble, ... ----       |
 *     |                                       | pictures, through a channel
 *     |                                       v that doesn't touch the page
 *     '------- the canvas ------------  render-worker.ts     draws
 *
 * remote-n64.ts is the same for the N64, and explains how orders work. Here,
 * pictures never come to the page. It hands its canvas to the drawing worker
 * when the game starts ("offscreen canvas"), and from then on that worker
 * draws on it directly, however busy the page is.
 *
 * Who decides when a field is ordered? emu-host.ts, for all consoles. Read on
 * in gamecube-server.ts to see what happens to an order.
 */

import type { Feature, GfxView, MachineHandle } from "../../cores/machine";
import { GcButton, UNPLUGGED } from "../../cores/gamecube/pad";
import { type Cheat, CheatEngine } from "../../cores/shared/cheats";
import type { AudioRing } from "../audio-ring";
import { WorkerFailure } from "../remote-n64";
import type { DiscSource } from "./disc-file";
import type { Condition, FieldReply, Reply, Request } from "./gamecube-server";
import type { RenderMessage, Start } from "./render-worker";

/** Pixels of the canvas: what a TV showed. The page stretches it. */
const WIDTH = 640;
const HEIGHT = 480;

export class RemoteGameCube implements MachineHandle {
  readonly system = "gamecube" as const;
  readonly lacks: ReadonlySet<Feature> = new Set<Feature>(["states", "movies", "cheats", "filters", "measuring"]);
  readonly displayAspect = 4 / 3;
  readonly screenWidth = WIDTH;
  readonly screenHeight = HEIGHT;
  readonly framebuffer = null;
  /** Stays empty (see `lacks`), but every console has one. */
  readonly cheats = new CheatEngine();
  /** Fields are ordered one by one, each at the moment when it should start.
   *  (The N64's are ordered when the display ticks. Its pictures come to the
   *  page and are shown at the next tick, so that is early enough.) */
  readonly punctual = true;

  /** A field is done. */
  onFrame: (frame: FieldReply & { busy: number }) => void = () => {};
  /** The game has saved: batteryRam() is new. */
  onSaved: () => void = () => {};
  /** A field or a whole worker failed. */
  onCrash: (message: string) => void = () => {};

  /** Which controllers are shaking, a bit each. */
  rumble = 0;
  /** How drawing goes, as text: updated every second. */
  drawingReport = "";
  /** The console as it was when the game started. start() sets it before
   *  anybody else gets this object. */
  private condition!: Condition;

  /** The console's settings, if a game has changed them. */
  settings: Uint8Array | null = null;
  /** Has the game saved since it was started? */
  private saved = false;

  /** For the next order: two numbers for each controller (setButtons). */
  private readonly pads = [0, 0, UNPLUGGED, 0, UNPLUGGED, 0, UNPLUGGED, 0];
  /** As of the last field that is done. */
  private count = 0;
  private fps = 60;
  /** When each field that isn't done yet was ordered. */
  private readonly ordered: number[] = [];
  /** When the last answer came. */
  private lastDone = 0;
  /** Requests that wait for an answer, by id. */
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private nextId = 1;

  private constructor(private readonly game: Worker, private readonly render: Worker, private readonly progress: (text: string) => void) {
    game.onmessage = (e: MessageEvent<Reply>) => this.receive(e.data);
    game.onerror = (e) => this.fail(e.message || "the GameCube's worker failed");
    render.onmessage = (e: MessageEvent<RenderMessage>) => {
      if (e.data.type === "failed") this.fail(`drawing: ${e.data.text}`);
      else if (e.data.type === "drawing") this.drawingReport = e.data.text;
    };
    render.onerror = (e) => this.fail(e.message || "the worker that draws failed");
  }

  /**
   * Switch on a GameCube, with a canvas that nobody has drawn on yet.
   * `progress` is told what it's doing: the first seconds go into getting
   * ready. `started` gets a function that stops that.
   */
  static async start(
    source: DiscSource, canvas: HTMLCanvasElement, progress: (text: string) => void, started: (stop: () => void) => void = () => {},
  ): Promise<RemoteGameCube> {
    // Vite recognizes this exact form and bundles the workers' code.
    const game = new Worker(new URL("./gamecube-worker.ts", import.meta.url), { type: "module" });
    const render = new Worker(new URL("./render-worker.ts", import.meta.url), { type: "module" });
    const gc = new RemoteGameCube(game, render, progress);
    started(() => {
      gc.fail("stopped");
      gc.stop();
    });
    try {
      canvas.width = WIDTH;
      canvas.height = HEIGHT;
      // A channel has two ends, and what goes in at one comes out at the
      // other. Each worker gets an end, and from then on they talk to each
      // other without the page.
      const { port1, port2 } = new MessageChannel();
      const offscreen = canvas.transferControlToOffscreen();
      const start: Start = { canvas: offscreen, pictures: port1, scale: 1 };
      render.postMessage(start, [offscreen, port1]);
      gc.condition = await new Promise<Condition>((resolve, reject) => {
        const id = gc.nextId++;
        gc.waiting.set(id, { resolve, reject });
        gc.post({ type: "start", id, source, pictures: port2 }, [port2]);
      });
      gc.count = gc.condition.count;
      gc.fps = gc.condition.fps;
      return gc;
    } catch (e) {
      gc.stop();
      throw e;
    }
  }

  /** Switch off. A worker doesn't have to be asked: whatever it's doing, it
   *  ends, and all of its memory is free again. */
  stop(): void {
    this.onFrame = this.onCrash = this.onSaved = () => {};
    this.game.terminate();
    this.render.terminate();
  }

  get hash(): string {
    return this.condition.hash;
  }
  /** Which game this is, "GALE01". */
  get gameId(): string {
    return this.condition.id;
  }
  /** The memory card as it was after the last change. */
  get card(): Uint8Array {
    return this.condition.card;
  }
  get title(): string {
    return this.condition.title;
  }
  get warning(): string | null {
    return this.condition.warning;
  }

  // ---- fields ------------------------------------------------------------------------

  /** Fields ordered but not done yet. */
  get inFlight(): number {
    return this.ordered.length;
  }

  /** Have a field emulated, with the buttons as they are now. `began`: when it
   *  should start, in this page's time, or null if its picture should be
   *  shown as soon as there is one. (Each thread's performance.now() counts
   *  from when that thread began, so to be understood by others, the time is
   *  sent as milliseconds since 1970.) */
  order(what: { sound: boolean; began: number | null }): void {
    this.ordered.push(performance.now());
    const began = what.began === null ? 0 : performance.timeOrigin + what.began;
    this.post({ type: "run", pads: [...this.pads], sound: what.sound, began });
  }

  private post(request: Request, transfer: Transferable[] = []): void {
    this.game.postMessage(request, transfer);
  }

  private receive(reply: Reply): void {
    switch (reply.type) {
      case "frame": {
        const now = performance.now();
        // How long the worker had it, if it started right after the last one.
        const busy = now - Math.max(this.ordered.shift() ?? now, this.lastDone);
        this.lastDone = now;
        this.count = reply.count;
        this.fps = reply.fps;
        this.rumble = reply.rumble;
        this.onFrame({ ...reply, busy });
        return;
      }
      case "saved":
        this.condition.card = reply.card;
        this.settings = reply.settings;
        this.saved = true;
        this.onSaved();
        return;
      case "progress":
        this.progress(reply.text);
        return;
      case "done":
        this.settle(reply.id)?.resolve(reply.value as never);
        return;
      case "failed":
        if (reply.id !== null) this.settle(reply.id)?.reject(new Error(reply.message));
        else {
          this.ordered.shift();
          this.onCrash(reply.message);
        }
    }
  }

  /** The request with this id is answered: who was waiting for it? */
  private settle(id: number): { resolve: (v: never) => void; reject: (e: Error) => void } | undefined {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    return waiting;
  }

  /** A worker is gone: whoever is waiting for it must not wait forever. */
  private fail(message: string): void {
    for (const { reject } of this.waiting.values()) reject(new WorkerFailure(message));
    this.waiting.clear();
    this.ordered.length = 0;
    this.onCrash(message);
  }

  // ---- what every console can do -------------------------------------------------------

  nominalFps(): number {
    return this.fps;
  }
  frameCount(): number {
    return this.count;
  }
  reset(): void {
    this.post({ type: "reset" });
  }
  setButtons(player: number, buttons: number, more = 0): void {
    this.pads[2 * (player & 3)] = buttons >>> 0;
    this.pads[2 * (player & 3) + 1] = more >>> 0;
  }
  getButtons(player: number): number {
    return this.pads[2 * (player & 3)];
  }
  buttonTable(): Readonly<Record<string, number>> {
    return GcButton;
  }
  setAudio(ring: AudioRing | null, sampleRate: number): void {
    this.post({ type: "audio", ring: ring?.buffer ?? null, sampleRate });
  }

  /** Memory is in the worker, and too big to be sent for each field. */
  peek(): number {
    return 0;
  }
  pokeRam(): void {}
  gfxView(): GfxView | null {
    return null;
  }
  /** Null until the game saves: before that, there's nothing to store. */
  batteryRam(): Uint8Array | null {
    return this.saved ? this.condition.card : null;
  }

  // Those that are missing (see `lacks`). The page doesn't offer them, but
  // plugins may try.
  saveState(): Promise<Uint8Array> {
    return Promise.reject(new Error("the GameCube has no save states yet"));
  }
  loadState(): Promise<void> {
    return Promise.reject(new Error("the GameCube has no save states yet"));
  }
  parseCheatInput(): Cheat {
    throw new Error("there are no cheats for the GameCube yet");
  }

  statusText(): string {
    const { id, version } = this.condition;
    return `${id} v1.${String(version).padStart(2, "0")}`;
  }
}
