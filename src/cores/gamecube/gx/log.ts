/**
 * Recordings of what a game sends to the graphics chip, for drawing the same
 * pictures again: here, or in Dolphin, which can play such files (".dff",
 * "FIFO logs"). It's how we find out if our pictures are right. Two emulators
 * never show the same moment of a game, but they can draw the same commands.
 * scripts/compare-gx.ts does that.
 *
 * == What a file has ==
 *
 * All numbers are little-endian, unlike the console's own.
 *
 *   header        128 bytes: where everything else is, and how much. file()
 *                 has the details
 *   frames        64 bytes each: where its commands and memory updates are
 *   registers     of BP, CP and XF, as they were before the first command
 *   texture memory, 1 MB. We leave it empty: see below
 *   per frame     its commands; 24 bytes for each memory update; their bytes
 *
 * Commands alone are not enough: vertices, display lists and textures are in
 * RAM. So the file begins with all of RAM. From then on, whenever new
 * commands arrive, what the processor has changed since is added as "memory
 * updates", with the place in the commands where it belongs. Only the lines of
 * 32 bytes that did change, not what is around them: that may be a texture
 * that the graphics chip copied from its screen. We don't write those to RAM,
 * so our RAM has something old there, which would replace it in Dolphin.
 *
 * == What is missing ==
 *
 * What the chip itself made earlier and still uses: copies of its screen in
 * textures, and palettes in its texture memory. Most games make both anew for
 * each picture. So it's best to record three pictures, and look at a later one.
 *
 * LogWriter makes a recording, and playLog() plays one. That is tested, too:
 * the pictures have to be the same both times (tests/gamecube-gx.spec.ts).
 */

import { type GameCubeMemory, RAM, RAM_MASK, RAM_SIZE } from "../memory";
import { FARTHEST } from "./depth";
import type { Drawing, Parser } from "./parser";

const MAGIC = 0x0d01f1f0; // how to recognize such a file
const VERSION = 5;
/** Sizes of the header and of the entries for a frame and a memory update. */
const HEADER = 128;
const FRAME = 64;
const UPDATE = 24;
/** Memory is compared in big pieces first, then in small ones. */
const PAGE = 4096;
const LINE = 32;
/** XF has 4096 words of memory, and then these, from 0x1000 on. */
const XF_REGISTERS = 88;
const TEXTURE_MEMORY = 0x100000;
/** Kind of update: a texture. Dolphin only tells them apart for its display. */
const TEXTURE = 1;

/** Registers of BP that make something happen, or only count for the next
 *  write. Loading them as part of the state would be wrong. "Finished" (45) and
 *  tokens (47, 48), copies of the screen (52), loading textures and palettes (63,
 *  65), forgetting cached textures (66), and the mask (fe). */
const ACTIONS = new Set([0x45, 0x47, 0x48, 0x52, 0x63, 0x65, 0x66, 0xfe]);

/** RAM has changed: what is there, from which command on (`position`, in bytes
 *  from the frame's first command). */
interface Update {
  position: number;
  address: number;
  bytes: Uint8Array;
}
interface Frame {
  commands: Uint8Array[];
  updates: Update[];
}

/** Records from the next picture on. It puts itself between those who send
 *  commands and the parser. */
export class LogWriter {
  private readonly frames: Frame[] = [];
  private frame: Frame = { commands: [], updates: [] };
  private position = 0;
  /** Null until a picture is complete, which is where we can begin. */
  private state: { bp: Uint32Array; cp: Uint32Array; xf: Uint32Array } | null = null;
  /** RAM as it was when we last looked. */
  private readonly seen = new Uint8Array(RAM_SIZE);
  private readonly seenWords = new Uint32Array(this.seen.buffer);
  private shown = false;
  /** Registers e0 to e7 have two values each: see picture.ts. The last of
   *  both kinds. The file only has room for one. */
  private readonly constants = new Uint32Array(16);
  /** The parser's own feed(), which take() replaces. */
  private readonly feed: Parser["feed"];
  private readonly drawing: Drawing | null;
  /** The last line of commands. */
  private last: Uint8Array = new Uint8Array(32);

  /** `pictures`: how many. Attach it some pictures before `begin`. */
  constructor(private readonly mem: GameCubeMemory, private readonly parser: Parser, private readonly pictures: number) {
    this.feed = parser.feed.bind(parser);
    // We hear of registers: 52 with bit 14 is the end of a picture, and bit 23 of
    // a constant is its kind. Whoever draws hears of everything, as before.
    const drawing = (this.drawing = parser.drawing);
    const watch: Drawing = {
      cp: (reg) => drawing?.cp(reg),
      xf: (from, count) => drawing?.xf(from, count),
      primitive: (kind, format, count, at, size) => drawing?.primitive(kind, format, count, at, size),
      depthAt: (x, y) => drawing?.depthAt(x, y) ?? FARTHEST,
      bp: (reg, before) => {
        drawing?.bp(reg, before);
        const v = parser.bp[reg];
        if (reg === 0x52 && v & 0x4000) this.shown = true;
        else if (reg >= 0xe0 && reg < 0xe8) this.constants[(reg - 0xe0) * 2 + (v >>> 23)] = v;
      },
    };
    parser.drawing = watch;
    parser.feed = (at, count) => this.take(at, count);
  }

  /** Set this to start with the next picture. */
  begin = false;
  get done(): boolean {
    return this.frames.length === this.pictures;
  }
  /** Give the parser back as it was. */
  stop(): void {
    this.parser.feed = this.feed;
    this.parser.drawing = this.drawing;
  }

  /** Commands arrive. They are passed on in lines of 32 bytes, so as to see
   *  after which one a picture is complete. */
  private take(at: number, count: number): void {
    if (this.done) return this.feed(at, count);
    if (this.state) this.addChanges();
    for (let i = 0; i < count; i += 32) {
      const line = this.mem.load(at + i, 32);
      this.feed(at + i, 32);
      if (this.state) this.add(line);
      if (this.shown) this.finish(line);
      this.shown = false;
      this.last = line;
    }
  }
  private add(line: Uint8Array): void {
    this.frame.commands.push(line);
    this.position += line.length;
  }

  /** The picture ends somewhere in this line. What comes after that belongs
   *  to the next. In each, the other's part is replaced by 0, which is the
   *  command that does nothing. */
  private finish(line: Uint8Array): void {
    // The command for the end is 61 52 and three more bytes, the middle one with
    // bit 14 of the value. It may begin in the line before. Look for it from the
    // back; its last byte is at end - 1.
    const both = new Uint8Array(64);
    both.set(this.last);
    both.set(line, 32);
    let end = 64;
    while (end > 32 && !(both[end - 5] === 0x61 && both[end - 4] === 0x52 && both[end - 2] & 0x40)) end--;
    end -= 32;
    if (end <= 0) throw new Error("log: the end of the picture isn't where it should be");
    if (this.state) {
      const { commands } = this.frame;
      commands[commands.length - 1] = line.slice().fill(0, end);
      this.frames.push(this.frame);
    } else if (this.begin) {
      const { bp, cp, xf } = this.parser;
      this.state = { bp: bp.slice(), cp: cp.slice(), xf: xf.slice() };
    } else return;
    this.frame = { commands: [], updates: [] };
    this.position = 0;
    if (this.done) return;
    if (this.frames.length === 0) {
      // The first frame begins with the constants of both kinds, as commands.
      // After this, the state is complete. 96: 16 commands of 5 bytes, and zeros
      // up to a multiple of 32.
      const both = new Uint8Array(96);
      this.constants.forEach((v, i) => {
        both[5 * i] = 0x61;
        new DataView(both.buffer).setUint32(5 * i + 1, (((0xe0 + (i >> 1)) << 24) | (i & 1 ? v | 0x800000 : v & 0x7fffff)) >>> 0);
      });
      this.add(both);
      this.addChanges();
    }
    this.add(line.slice().fill(0, 0, end));
  }

  /** Lines of RAM that have changed; the first time, all that aren't empty. */
  private addChanges(): void {
    const { mem, seen } = this;
    let from = -1; // where the current run of changed lines begins
    /** The run ends before `at`. */
    const end = (at: number): void => {
      if (from < 0) return;
      seen.set(mem.u8.subarray(RAM + from, RAM + at), from);
      this.frame.updates.push({ position: this.position, address: from, bytes: mem.load(from, at - from) });
      from = -1;
    };
    for (let at = 0; at < RAM_SIZE; at += PAGE) {
      if (!this.changed(at, PAGE)) {
        end(at);
        continue;
      }
      for (let line = at; line < at + PAGE; line += LINE) {
        if (!this.changed(line, LINE)) end(line);
        else if (from < 0) from = line;
      }
    }
    end(RAM_SIZE);
  }
  private changed(at: number, bytes: number): boolean {
    const now = this.mem.u32;
    const before = this.seenWords;
    for (let i = at >> 2, k = (RAM + at) >> 2; i < (at + bytes) >> 2; i++, k++) if (now[k] !== before[i]) return true;
    return false;
  }

  /**
   * The file. `ring`: where in RAM the game keeps commands on their way.
   *
   *   header   00  magic number, version, oldest version that can read it
   *            0c  registers of BP, of CP, XF's memory, XF's registers, and the
   *                frames: for each, where it is (8 bytes) and how many (4)
   *            4c  texture memory: where, and how many bytes
   *            58  size of RAM
   *            60  the game's id
   *   frame    00  commands: where (8 bytes), and how many bytes (4)
   *            0c  first and last address of the ring buffer
   *            14  memory updates: where (8), and how many (4)
   *   update   00  before which command, address in RAM
   *            08  its bytes: where (8), and how many (4)
   *            14  its kind, one byte
   */
  file(game: string, ring: { start: number; end: number }): Uint8Array<ArrayBuffer> {
    if (!this.state || !this.done) throw new Error("log: not complete");
    const { frames, state } = this;
    // First, where everything goes: place() reserves some bytes at the end.
    let size = HEADER + FRAME * frames.length;
    const place = (bytes: number): number => (size += bytes) - bytes;
    const [bp, cp, xf, registers, texture] = [256, 256, 4096, XF_REGISTERS, TEXTURE_MEMORY / 4].map((words) => place(4 * words));
    const parts = frames.map((f) => ({
      commands: place(f.commands.reduce((n, c) => n + c.length, 0)),
      updates: place(UPDATE * f.updates.length),
      bytes: f.updates.map((u) => place(u.bytes.length)),
    }));
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    const word = (at: number, v: number): void => view.setUint32(at, v, true);
    const words = (at: number, from: Uint32Array, count: number, start = 0): void => {
      for (let i = 0; i < count; i++) word(at + 4 * i, from[start + i]);
    };
    word(0x00, MAGIC);
    word(0x04, VERSION);
    word(0x08, 1); // the oldest version of the player that can read it
    // Places are numbers of 64 bits; the upper half stays 0.
    [[0x0c, bp, 256], [0x18, cp, 256], [0x24, xf, 4096], [0x30, registers, XF_REGISTERS], [0x3c, HEADER, frames.length]].forEach(([at, where, count]) => {
      word(at, where);
      word(at + 8, count);
    });
    word(0x4c, texture);
    word(0x54, TEXTURE_MEMORY);
    word(0x58, RAM_SIZE);
    for (let i = 0; i < Math.min(game.length, 8); i++) out[0x60 + i] = game.charCodeAt(i);
    words(bp, state.bp, 256);
    word(bp + 4 * 0xfe, 0xffffff); // the mask: all bits
    words(cp, state.cp, 256);
    words(xf, state.xf, 4096);
    words(registers, state.xf, XF_REGISTERS, 0x1000);
    frames.forEach((f, i) => {
      const [at, p] = [HEADER + FRAME * i, parts[i]];
      word(at, p.commands);
      word(at + 0x08, p.updates - p.commands);
      word(at + 0x0c, ring.start);
      word(at + 0x10, ring.end);
      word(at + 0x14, p.updates);
      word(at + 0x1c, f.updates.length);
      let to = p.commands;
      for (const c of f.commands) {
        out.set(c, to);
        to += c.length;
      }
      f.updates.forEach((u, k) => {
        const at = p.updates + UPDATE * k;
        word(at, u.position);
        word(at + 0x04, u.address);
        word(at + 0x08, p.bytes[k]);
        word(at + 0x10, u.bytes.length);
        out[at + 0x14] = TEXTURE;
        out.set(u.bytes, p.bytes[k]);
      });
    });
    return out;
  }
}

/** Bytes per step when playing. */
const STEP = 0x4000;

/** Plays a file: gives everything in it to `parser`, whose `drawing` then
 *  makes the pictures. Uses the ring's place in RAM like the game did. */
export function playLog(file: Uint8Array, mem: GameCubeMemory, parser: Parser): void {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const word = (at: number): number => view.getUint32(at, true);
  if (word(0) !== MAGIC) throw new Error("log: not a FIFO log");
  const frames = word(0x3c);
  const ring = word(frames + 0x0c) & RAM_MASK;
  // Commands have to be in RAM for the parser, as in the console.
  const send = (bytes: Uint8Array): void => {
    for (let at = 0; at < bytes.length; at += STEP) {
      const some = bytes.subarray(at, at + STEP);
      mem.store(ring, some);
      parser.feed(ring, some.length);
    }
  };

  // The registers, as commands (see parser.ts): 61 for BP, 08 for CP, 10 for XF,
  // with 8 words at a time.
  const start: number[] = [];
  const bytes = (v: number): void => void start.push(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  for (let reg = 0; reg < 256; reg++) {
    if (ACTIONS.has(reg)) continue;
    start.push(0x61);
    bytes(((reg << 24) | (word(word(0x0c) + 4 * reg) & 0xffffff)) >>> 0);
  }
  for (let reg = 0x30; reg < 0xc0; reg++) {
    start.push(0x08, reg);
    bytes(word(word(0x18) + 4 * reg));
  }
  const xf = (from: number, count: number, at: number): void => {
    for (let i = 0; i < count; i += 8) {
      const n = Math.min(count - i, 8);
      start.push(0x10);
      bytes(((n - 1) << 16) | (from + i));
      for (let k = 0; k < n; k++) bytes(word(at + 4 * (i + k)));
    }
  };
  xf(0, 4096, word(0x24));
  xf(0x1000, XF_REGISTERS, word(0x30));
  while (start.length & 31) start.push(0);
  send(Uint8Array.from(start));

  // Frame by frame: commands up to a memory update, the update, and so on.
  for (let i = 0; i < word(0x44); i++) {
    const at = frames + FRAME * i;
    const commands = file.subarray(word(at), word(at) + word(at + 0x08));
    let position = 0;
    for (let k = 0; k < word(at + 0x1c); k++) {
      const update = word(at + 0x14) + UPDATE * k;
      send(commands.subarray(position, word(update)));
      position = word(update);
      mem.store(word(update + 0x04), file.subarray(word(update + 0x08), word(update + 0x08) + word(update + 0x10)));
    }
    send(commands.subarray(position));
  }
}
