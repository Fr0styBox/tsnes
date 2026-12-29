/**
 * The machine: processor, memory and hardware, and time, which is what holds
 * them together.
 *
 * == What's in a GameCube ==
 *
 *   Gekko      the processor, a PowerPC with 486 MHz (cpu/, jit/)
 *   Flipper    one chip with everything else: graphics (gx/), sound (sound/),
 *              and the interfaces to whatever is plugged in (hw/)
 *   24 MB      main memory, which both of them use (memory.ts)
 *   16 MB      slow memory, called ARAM, mostly for sounds (hw/dsp.ts)
 *   disc       1.4 GB, read a bit at a time (disc.ts, hw/di.ts)
 *
 * A program controls the hardware by writing to its registers, which have
 * addresses like memory does. hw/machine.ts has the list. Big things, like
 * pictures, sounds and graphics commands, are left in main memory, where the
 * hardware gets them by itself. When something is done, the hardware
 * INTERRUPTS the processor: it drops what it's doing and runs a function of the
 * operating system that deals with it. (Each game brings its own copy of that
 * operating system. The console has none.)
 *
 * To follow a game from the beginning, go on with boot.ts.
 *
 * == Time ==
 *
 * The processor runs until the next event is due (hw/machine.ts), a bit
 * further to a CHECKPOINT (cpu/gekko.ts), then the event happens, and so on.
 * If the processor itself causes something that is due earlier, its time is
 * shortened. Interrupts are looked at in between.
 *
 * None of this depends on how fast the real computer is: the same disc and
 * the same buttons give the same result, down to the last bit.
 */

import { Gekko, type Hardware, MSR_EE, Vector } from "./cpu/gekko";
import type { Disc } from "./disc";
import { FARTHEST } from "./gx/depth";
import { Parser } from "./gx/parser";
import { AudioInterface } from "./hw/ai";
import { CommandProcessor, PixelEngine } from "./hw/cp";
import { DiscInterface } from "./hw/di";
import { Dsp } from "./hw/dsp";
import { ExternalInterface } from "./hw/exi";
import { type Device, Event, type Irq, type Machine, Scheduler } from "./hw/machine";
import { ProcessorInterface } from "./hw/pi";
import { SerialInterface } from "./hw/si";
import { VideoInterface } from "./hw/vi";
import { GameCubeMemory, LEFT, LOCKED_CACHE, LOCKED_CACHE_SIZE, MSR, PENDING, PIPE_COUNT, RAM, RAM_MASK, SPR } from "./memory";

/** What executes instructions: the interpreter (cpu/gekko.ts), or the compiler
 *  (jit/cpu.ts). It runs for so many cycles, and on to the next checkpoint. */
export interface Runner {
  run(cycles: number): void;
}

/** The time base, which programs use as a clock, counts every 12th cycle. */
const TICK = 12;

/** Special registers with something behind them. These are inside the
 *  processor, and have numbers instead of addresses. */
const DEC = 22; //           the decrementer: counts down, and interrupts below 0
const TIME_LOW = 268; //     TBL and TBU, the time base, for reading
const TIME_HIGH = 269;
const SET_TIME_LOW = 284; // the same, for writing
const SET_TIME_HIGH = 285;
const VERSION = 287; //      PVR: which processor this is
const WRITE_PIPE = 921; //   WPAR: where the graphics pipe is (hw/pi.ts)
const DMA_HIGH = 922; //     DMAU, DMAL: see lockedCacheDma()
const DMA_LOW = 923;
const L2_CONTROL = 1017; //  L2CR: the second cache, which isn't emulated

/** MI, the memory interface: protects parts of memory from being written, which
 *  finds mistakes in programs. That isn't built, so its registers only keep
 *  what they are given. */
class Plain implements Device {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x800);
  read(reg: number): number {
    return this.regs[(reg & 0xfff) >> 1];
  }
  write(reg: number, v: number): void {
    this.regs[(reg & 0xfff) >> 1] = v;
  }
}

export class GameCube implements Machine, Hardware {
  readonly mem: GameCubeMemory;
  readonly events = new Scheduler();
  readonly cpu: Gekko;
  /** Replace it by a compiler. */
  runner: Runner;

  readonly pi: ProcessorInterface;
  readonly vi: VideoInterface;
  readonly si: SerialInterface;
  readonly exi: ExternalInterface;
  readonly di: DiscInterface;
  readonly ai: AudioInterface;
  readonly dsp: Dsp;
  readonly cp: CommandProcessor;
  readonly pe: PixelEngine;
  readonly parser: Parser;
  private readonly plain = new Plain();

  /** Told about addresses where there is nothing. */
  onUnknown: (what: string, addr: number) => void = () => {};

  /** `shared`: other threads can see the memory. */
  constructor(readonly disc: Disc, shared = false) {
    this.mem = new GameCubeMemory(shared);
    this.cpu = new Gekko(this.mem, this);
    this.runner = this.cpu;
    this.pi = new ProcessorInterface(this.mem);
    this.pe = new PixelEngine(this);
    this.parser = new Parser(this.mem, this.pe);
    this.cp = new CommandProcessor(this, this.parser);
    this.vi = new VideoInterface(this);
    this.si = new SerialInterface(this);
    this.exi = new ExternalInterface(this);
    this.di = new DiscInterface(this, disc);
    this.ai = new AudioInterface(this);
    this.dsp = new Dsp(this, this.ai);
    // What one part causes in another one. They don't know each other.
    this.pi.onBurst = () => this.cp.burst();
    this.pi.onPending = () => this.interruptible();
    this.events.onEarlier = () => this.shorten(this.events.next);
    this.events.handle(Event.Decrementer, () => {
      this.mem.i32[PENDING >> 2] |= 2;
    });
    this.vi.onField = () => {
      // The console asks its controllers a few times per field. The page has
      // news from them only once per field.
      this.si.poll();
      if (this.resetFields && --this.resetFields === 0) this.pi.resetButton(false);
    };
  }

  // ---- time ----------------------------------------------------------------------

  /** Time at the start of the processor's turn, and how long that is. All
   *  times are in cycles of the processor since power on. */
  private turnStart = 0;
  private turn = 0;
  private running = false;

  /** While the processor runs, LEFT says how much of its turn remains. So the
   *  time is always exact, and nobody has to count it. */
  get now(): number {
    return this.running ? this.turnStart + this.turn - this.mem.i32[LEFT >> 2] : this.turnStart;
  }

  /** End the processor's turn at `time`, if that is earlier than planned. Both
   *  numbers become smaller by the same amount, so `now` stays the same. */
  private shorten(time: number): void {
    if (!this.running) return;
    const less = Math.min(this.turnStart + this.turn - time, this.mem.i32[LEFT >> 2]);
    if (less <= 0) return;
    this.turn -= less;
    this.mem.i32[LEFT >> 2] -= less;
  }

  /** Run for so many cycles, and the few until the next checkpoint. */
  run(cycles: number): void {
    const end = this.turnStart + cycles;
    const { i32 } = this.mem;
    while (this.turnStart < end) {
      // Rounded up: an event can be due between two cycles, for example when
      // a sample of sound isn't a whole number of them.
      this.turn = Math.ceil(Math.min(end, this.events.next) - this.turnStart);
      if (this.turn > 0) {
        this.running = true;
        this.runner.run(this.turn);
        this.running = false;
        // LEFT is below 0 if the checkpoint came after the end of the turn.
        this.turnStart += this.turn - i32[LEFT >> 2];
        this.drain();
      }
      this.events.run(this.turnStart);
      // An interrupt, if the program allows them now. PENDING has two bits. 1:
      // some device wants it. That stays until the program has dealt with the
      // device. 2: the decrementer, which asks only once.
      const pending = i32[PENDING >> 2];
      if (pending && i32[MSR >> 2] & MSR_EE) {
        if (pending & 1) this.cpu.interrupt(Vector.External);
        else {
          i32[PENDING >> 2] &= ~2;
          this.cpu.interrupt(Vector.Decrementer);
        }
      }
    }
  }

  /** Run to the end of the current field: a 60th of a second. */
  runField(): void {
    const before = this.vi.fields;
    while (this.vi.fields === before) this.run(100_000);
  }

  /** Fields until somebody's finger leaves the reset button. */
  private resetFields = 0;
  /** Press it. Games look at it once per picture, so not too briefly. */
  pressReset(): void {
    this.resetFields = 6;
    this.pi.resetButton(true);
  }

  irq(line: Irq, on: boolean): void {
    this.pi.irq(line, on);
  }
  /** An interrupt is waiting. If it's allowed, the processor's turn is over. */
  interruptible(): void {
    if (this.mem.i32[MSR >> 2] & MSR_EE) this.shorten(-Infinity);
  }

  /** Bring graphics commands to where they have to go: from the pipe to the
   *  ring buffer in RAM (PI), and from there to the graphics chip (CP). */
  drain(): void {
    this.pi.drain();
    if (!this.cp.waiting) return;
    const start = this.clock?.() ?? 0;
    this.cp.run();
    this.graphicsTime += (this.clock?.() ?? 0) - start;
  }
  /** For measurements: milliseconds spent on graphics commands. The core has
   *  no clock of the real world, so whoever wants to know has to give it one. */
  graphicsTime = 0;
  clock: (() => number) | null = null;

  // ---- special registers -----------------------------------------------------------

  // Clocks that count all the time aren't counted here. It's enough to
  // remember what was written to them, and when; the rest follows from `now`.

  /** The time base is 64 bits: what the cycles say, plus this, in halves. */
  private timeLow = 0;
  private timeHigh = 0;
  /** What was written to it, and at which time. */
  private decrementer = { value: 0xffffffff, since: 0 };

  /** One half of the time base. JavaScript's integer operations have 32 bits,
   *  so the carry from the lower half to the upper one is added by hand. */
  private timeBase(high: boolean): number {
    const ticks = Math.floor(this.now / TICK);
    const low = (ticks >>> 0) + this.timeLow;
    return high ? (Math.floor(ticks / 2 ** 32) + this.timeHigh + (low > 0xffffffff ? 1 : 0)) | 0 : low | 0;
  }

  /** From the processor: read a special register. undefined: there is nothing
   *  behind it, and it has the value that was written to it. */
  readSpr(n: number): number | undefined {
    switch (n) {
      case TIME_LOW: return this.timeBase(false);
      case TIME_HIGH: return this.timeBase(true);
      case DEC: return (this.decrementer.value - Math.floor((this.now - this.decrementer.since) / TICK)) | 0;
      case VERSION: return 0x00083214;
      case WRITE_PIPE: return this.mem.i32[(SPR >> 2) + n] & ~1; // nothing is waiting
      case L2_CONTROL: return this.mem.i32[(SPR >> 2) + n] & ~1; // not busy
    }
    return undefined;
  }

  /** From the processor: a special register was written. */
  writeSpr(n: number, v: number): void {
    const { now } = this;
    switch (n) {
      case SET_TIME_LOW: case SET_TIME_HIGH: {
        // What both halves should be now: one is new, the other stays as it is.
        const low = n === SET_TIME_LOW ? v : this.timeBase(false);
        const high = n === SET_TIME_HIGH ? v : this.timeBase(true);
        // Keep the difference to what the cycles say. The upper half depends on
        // the lower one, by the carry, so it's always worked out again.
        const ticks = Math.floor(now / TICK);
        this.timeLow = (low - ticks) >>> 0;
        const carry = (ticks >>> 0) + this.timeLow > 0xffffffff ? 1 : 0;
        this.timeHigh = (high - Math.floor(ticks / 2 ** 32) - carry) | 0;
        return;
      }
      case DEC: // interrupts when it goes from 0 to -1
        this.decrementer = { value: v >>> 0, since: now };
        if (v >= 0) this.events.at(Event.Decrementer, now + (v + 1) * TICK);
        else this.events.cancel(Event.Decrementer);
        return;
      case DMA_LOW: if (v & 2) this.lockedCacheDma(this.mem.i32[(SPR >> 2) + DMA_HIGH], v);
    }
  }

  /**
   * Copy lines of 32 bytes between RAM and the locked cache, 16 KB of very fast
   * memory that games use for calculations.
   *
   *   DMAU   address in RAM; its lowest 5 bits: number of lines, upper part
   *   DMAL   address in the cache; bits 2 and 3: number of lines, lower part;
   *          10: from RAM to the cache; 2: start
   *
   * 7 bits can't say 128, so that's what 0 means. It's done at once here.
   */
  private lockedCacheDma(high: number, low: number): void {
    const lines = ((high & 31) << 2) | ((low >> 2) & 3) || 128;
    const { u8 } = this.mem;
    const ram = RAM + (high & RAM_MASK & ~31);
    const cache = LOCKED_CACHE + (low & (LOCKED_CACHE_SIZE - 1) & ~31);
    if (low & 0x10) u8.copyWithin(cache, ram, ram + 32 * lines);
    else u8.copyWithin(ram, cache, cache + 32 * lines);
    this.mem.i32[(SPR >> 2) + DMA_LOW] &= ~2;
  }

  // ---- registers in memory -----------------------------------------------------------

  /** Each device has 4 KB of addresses, except for four that share a block, with
   *  1 KB for each. */
  private deviceAt(addr: number): Device | null {
    if (addr >>> 16 !== 0xcc00) return null;
    switch ((addr >> 12) & 15) {
      case 0: return this.cp;
      case 1: return this.pe;
      case 2: return this.vi;
      case 3: return this.pi;
      case 4: return this.plain;
      case 5: return this.dsp;
      case 6: return addr & 0x800 ? (addr & 0x400 ? this.ai : this.exi) : addr & 0x400 ? this.si : this.di;
    }
    return null;
  }
  /** The register's number: the address within its device's block. */
  private regOf(addr: number): number {
    return addr & (((addr >> 12) & 15) === 6 ? 0x3ff : 0xfff);
  }

  /** From the processor: read 1, 2 or 4 bytes that aren't RAM. Devices only
   *  know their registers as a whole. So a part of one is cut out here, and
   *  two of 16 bits are put together. The GameCube is big-endian: what comes
   *  first is the upper part. */
  read(addr: number, size: number): number {
    const device = this.deviceAt(addr);
    if (!device) {
      // The graphics chip's own memory with the unfinished picture, and bit 22: how
      // far away each pixel is. See gx/depth.ts. If nobody draws, it's empty.
      if ((addr >>> 22) === (0xc8400000 >>> 22)) {
        if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
        return this.parser.drawing?.depthAt((addr >> 2) & 0x3ff, (addr >> 12) & 0x3ff) ?? FARTHEST;
      }
      this.onUnknown("read", addr);
      return 0;
    }
    // Graphics commands that were written earlier must have arrived by now, as
    // the register may say how far they are.
    if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
    const reg = this.regOf(addr);
    if (device.width === 4) {
      const v = device.read(reg & ~3);
      return size === 4 ? v : (v >>> (8 * (4 - size - (reg & 3)))) & (size === 2 ? 0xffff : 0xff);
    }
    if (size === 4) return (device.read(reg) << 16) | device.read(reg + 2);
    return size === 2 ? device.read(reg) : (device.read(reg & ~1) >> (reg & 1 ? 0 : 8)) & 0xff;
  }

  /** From the processor: write 1, 2 or 4 bytes to something that isn't RAM. */
  write(addr: number, size: number, v: number): void {
    if (addr >>> 12 === 0xcc008) { // the graphics pipe
      if (this.mem.pushPipe(size, v)) this.drain();
      return;
    }
    const device = this.deviceAt(addr);
    if (!device) {
      this.onUnknown("write", addr);
      return;
    }
    if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
    const reg = this.regOf(addr);
    if (device.width === 4) {
      if (size === 4) device.write(reg, v >>> 0);
      else { // a part of a register: the rest keeps its value
        const shift = 8 * (4 - size - (reg & 3));
        const mask = (size === 2 ? 0xffff : 0xff) << shift;
        device.write(reg & ~3, ((device.read(reg & ~3) & ~mask) | ((v << shift) & mask)) >>> 0);
      }
    } else if (size === 4) {
      device.write(reg, v >>> 16);
      device.write(reg + 2, v & 0xffff);
    } else device.write(reg & ~1, v & 0xffff); // (a single byte is taken for all 16 bits)
  }
}
