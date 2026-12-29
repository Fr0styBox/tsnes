/**
 * The worker's half of running the N64 on a thread of its own.
 *
 * == Why a worker ==
 *
 * A web page has one thread for everything: scripts, layout, input, drawing.
 * An N64 frame can take 25 ms on a phone, and for that long nothing else
 * happens; the other way round, whatever the page does holds up the game. A
 * Web Worker is a second thread, on another processor core. (The NES and
 * SNES need so little time that they stay on the page, which is simpler.)
 *
 * == How two threads talk ==
 *
 * They share no variables. Each has its own JavaScript world, and they send
 * each other messages, which are copied. Two ways around copying matter for
 * large things:
 *
 *   transfer   an ArrayBuffer can be handed over. It arrives at once, however
 *              large, and the sender's copy becomes empty. Used for pictures,
 *              which go back and forth so that none has to be allocated.
 *   sharing    a SharedArrayBuffer is the same bytes on both sides. Used for
 *              sound (audio-ring.ts) and for RDRAM, which plugins on the page
 *              read. Only allowed if the page is cross-origin isolated; if it
 *              isn't, both are sent by message as well.
 *
 * == The protocol ==
 *
 * The page is in charge: it orders frames, one message each, and gets a
 * message back for each. An order contains the input for that frame, and
 * messages arrive in the order they were sent. So "frame 100 with A pressed,
 * save the state, frame 101" means the same as calling three functions, no
 * matter how far behind the worker is, and movies replay exactly.
 *
 * This class knows nothing about workers, so tests can run it in the same
 * thread. n64-worker.ts connects it to a real one; remote-n64.ts is the
 * page's half.
 */

import type { HardwareChoice } from "../cores/n64/library";
import { N64 } from "../cores/n64/n64";
import { SPMEM_BASE } from "../cores/n64/memory";
import type { Cheat } from "../cores/shared/cheats";
import { AudioRing } from "./audio-ring";
import { describeSpeed, measureSpeed } from "./benchmark";

/** What the worker is told. Those with an `id` are answered by Done or
 *  Failed with the same id. */
export type Request =
  /** Switch on. Without a ROM: again, with the same one. `hardware`:
   *  what should be different from the console the game expects. */
  | {
      type: "start"; id: number; rom: Uint8Array | null; battery: Uint8Array | null; shared: boolean;
      hardware: HardwareChoice;
    }
  | RunRequest
  | { type: "reset" }
  | { type: "poke"; addr: number; value: number }
  | { type: "cheats"; cheats: Cheat[] }
  /** Where sound goes: into the ring, or without one, back by message. */
  | { type: "audio"; ring: SharedArrayBuffer | null; sampleRate: number }
  | { type: "save"; id: number }
  | { type: "load"; id: number; state: Uint8Array }
  | { type: "measure"; id: number; skip: number };

/** Emulate one frame. */
export interface RunRequest {
  type: "run";
  pads: readonly number[];
  /** Is its sound going to be played, and its picture shown? */
  sound: boolean;
  picture: boolean;
  /** Send a copy of RDRAM along (for plugins, where it can't be shared). */
  ram: boolean;
  /** Fast mode: pictures that may be left out in a row. */
  skip: number;
  /** Buffers from earlier frames, to be used again. */
  spare: ArrayBuffer[];
}

export interface Picture {
  pixels: Uint32Array<ArrayBuffer>;
  width: number;
  height: number;
}

export interface FrameReply {
  type: "frame";
  /** Frames since power-on. */
  count: number;
  /** Milliseconds it took to emulate. */
  ms: number;
  /** Null if not asked for, or if fast mode left it out. */
  picture: Picture | null;
  /** Left and right in turn. */
  sound: Float32Array<ArrayBuffer> | null;
  ram: Uint8Array<ArrayBuffer> | null;
  /** Frames per second as they should be. The game decides. */
  fps: number;
  /** Which controllers are shaking, a bit each. */
  rumble: number;
  /** The cartridge's save memory, if the game has written to it. */
  battery: Uint8Array | null;
}

/** The console as it is after being switched on or loading a state. */
export interface Condition {
  count: number;
  fps: number;
  /** RDRAM and SP memory: shared, or a copy. */
  ram: Uint8Array;
  battery: Uint8Array | null;
  cheats: Cheat[];
  picture: Picture;
}

export type Reply =
  | FrameReply
  | { type: "done"; id: number; value: unknown }
  /** Without an id: a frame went wrong. */
  | { type: "failed"; id: number | null; message: string };

/** The part of memory that plugins can see. */
const VISIBLE_BYTES = SPMEM_BASE + 0x2000;

export class N64Server {
  private machine: N64 | null = null;
  private rom: Uint8Array | null = null;
  private ring: AudioRing | null = null;
  private sampleRate = 48000;
  private readonly samples = new Float32Array(16384);
  private spare: ArrayBuffer[] = [];

  constructor(private readonly send: (reply: Reply, transfer: ArrayBuffer[]) => void) {}

  async handle(request: Request): Promise<void> {
    try {
      await this.obey(request);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.send({ type: "failed", id: "id" in request ? request.id : null, message }, []);
    }
  }

  private async obey(r: Request): Promise<void> {
    if (r.type === "start") {
      if (r.rom) this.rom = r.rom;
      const machine = new N64(this.rom!, r.shared, r.hardware);
      machine.setSampleRate(this.sampleRate);
      if (r.battery) machine.loadBattery(r.battery);
      this.machine = machine;
      return this.answerWithCondition(r.id);
    }
    if (r.type === "audio") {
      this.ring = r.ring && new AudioRing(r.ring);
      this.sampleRate = r.sampleRate;
      this.machine?.setSampleRate(r.sampleRate);
      return;
    }
    const machine = this.machine;
    if (!machine) throw new Error("the N64 is off");
    switch (r.type) {
      case "run":
        return this.run(machine, r);
      case "reset":
        return machine.reset();
      case "poke":
        return machine.pokeRam(r.addr, r.value);
      case "cheats":
        machine.cheats.cheats = r.cheats;
        return machine.cheats.refresh();
      case "save": {
        const state = machine.saveState() as Uint8Array<ArrayBuffer>;
        return this.send({ type: "done", id: r.id, value: state }, [state.buffer]);
      }
      case "load":
        machine.loadState(r.state);
        return this.answerWithCondition(r.id);
      case "measure": {
        const copy = new N64(this.rom!, machine.mem.shared, machine.hardware);
        copy.loadState(machine.saveState());
        copy.setSampleRate(this.sampleRate);
        copy.skipPictures(r.skip);
        const report = describeSpeed(await measureSpeed(copy), copy.nominalFps());
        return this.send({ type: "done", id: r.id, value: report }, []);
      }
    }
  }

  private run(machine: N64, r: RunRequest): void {
    const start = performance.now();
    this.spare.push(...r.spare);
    r.pads.forEach((buttons, player) => machine.setButtons(player, buttons));
    machine.skipPictures(r.skip);
    machine.runFrame();

    // Sound first: it is what must not be late.
    const n = machine.drainSamples(this.samples);
    let sound: FrameReply["sound"] = null;
    if (r.sound && this.ring) this.ring.push(this.samples, n >> 1);
    else if (r.sound) sound = this.samples.slice(0, n);

    const battery = machine.hasSaved() ? (machine.batteryRam()?.slice() ?? null) : null;
    const picture = r.picture && !machine.pictureSkipped ? this.picture(machine) : null;
    const ram = r.ram ? this.ramCopy(machine) : null;

    const transfer: ArrayBuffer[] = [];
    if (picture) transfer.push(picture.pixels.buffer);
    if (sound) transfer.push(sound.buffer);
    if (ram) transfer.push(ram.buffer);
    const ms = performance.now() - start;
    const { rumble } = machine;
    const fps = machine.nominalFps();
    this.send({ type: "frame", count: machine.frameCount(), ms, picture, sound, ram, battery, fps, rumble }, transfer);
  }

  private answerWithCondition(id: number): void {
    const machine = this.machine!;
    const { mem } = machine;
    const picture = this.picture(machine);
    const ram = mem.shared ? mem.u8.subarray(0, VISIBLE_BYTES) : this.ramCopy(machine);
    const value: Condition = {
      count: machine.frameCount(),
      fps: machine.nominalFps(),
      ram,
      battery: machine.batteryRam()?.slice() ?? null,
      cheats: machine.cheats.cheats,
      picture,
    };
    const transfer = [picture.pixels.buffer];
    // Shared memory is simply mentioned in the message, not transferred.
    if (!mem.shared) transfer.push(ram.buffer as ArrayBuffer);
    this.send({ type: "done", id, value }, transfer);
  }

  private picture(machine: N64): Picture {
    const { framebuffer, screenWidth: width, screenHeight: height } = machine;
    const pixels = new Uint32Array(this.buffer(framebuffer.byteLength));
    pixels.set(framebuffer);
    return { pixels, width, height };
  }

  private ramCopy(machine: N64): Uint8Array<ArrayBuffer> {
    const copy = new Uint8Array(this.buffer(VISIBLE_BYTES));
    copy.set(machine.mem.u8.subarray(0, VISIBLE_BYTES));
    return copy;
  }

  /** A used buffer of the right size if there is one: allocating a megabyte
   *  60 times a second would keep the garbage collector busy. */
  private buffer(bytes: number): ArrayBuffer {
    const i = this.spare.findIndex((b) => b.byteLength === bytes);
    if (i >= 0) return this.spare.splice(i, 1)[0];
    if (this.spare.length > 6) this.spare.length = 0; // left over from another resolution
    return new ArrayBuffer(bytes);
  }
}
