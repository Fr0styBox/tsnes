/**
 * The machine: processor, memory and hardware, and time, which is what holds
 * them together.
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

/** What executes instructions: the interpreter, or the compiler. */
export interface Runner {
  run(cycles: number): void;
}

/** The time base, which programs use as a clock, counts every 12th cycle. */
const TICK = 12;

/** Special registers with something behind them. */
const DEC = 22;
const TIME_LOW = 268;
const TIME_HIGH = 269;
const SET_TIME_LOW = 284;
const SET_TIME_HIGH = 285;
const VERSION = 287;
const WRITE_PIPE = 921;
const DMA_HIGH = 922;
const DMA_LOW = 923;
const L2_CONTROL = 1017;

/** Registers that aren't worth a file: memory protection, for one. */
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
    this.pi.onBurst = () => this.cp.burst();
    this.pi.onPending = () => this.interruptible();
    this.events.onEarlier = () => this.shorten(this.events.next);
    this.events.handle(Event.Decrementer, () => {
      this.mem.i32[PENDING >> 2] |= 2;
    });
    this.vi.onField = () => {
      this.si.poll();
      if (this.resetFields && --this.resetFields === 0) this.pi.resetButton(false);
    };
  }

  // ---- time ----------------------------------------------------------------------

  /** Time at the start of the processor's turn, and how long that is. */
  private turnStart = 0;
  private turn = 0;
  private running = false;

  get now(): number {
    return this.running ? this.turnStart + this.turn - this.mem.i32[LEFT >> 2] : this.turnStart;
  }

  /** End the processor's turn at `time`, if that is earlier than planned. */
  private shorten(time: number): void {
    if (!this.running) return;
    const less = Math.min(this.turnStart + this.turn - time, this.mem.i32[LEFT >> 2]);
    if (less <= 0) return;
    this.turn -= less;
    this.mem.i32[LEFT >> 2] -= less;
  }

  run(cycles: number): void {
    const end = this.turnStart + cycles;
    const { i32 } = this.mem;
    while (this.turnStart < end) {
      this.turn = Math.ceil(Math.min(end, this.events.next) - this.turnStart);
      if (this.turn > 0) {
        this.running = true;
        this.runner.run(this.turn);
        this.running = false;
        this.turnStart += this.turn - i32[LEFT >> 2];
        this.drain();
      }
      this.events.run(this.turnStart);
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

  /** Bring graphics commands to where they have to go. */
  drain(): void {
    this.pi.drain();
    if (!this.cp.waiting) return;
    const start = this.clock?.() ?? 0;
    this.cp.run();
    this.graphicsTime += (this.clock?.() ?? 0) - start;
  }
  /** For measurements: milliseconds spent on graphics commands. */
  graphicsTime = 0;
  clock: (() => number) | null = null;

  // ---- special registers -----------------------------------------------------------

  /** The time base is 64 bits: what the cycles say, plus this, in halves. */
  private timeLow = 0;
  private timeHigh = 0;
  private decrementer = { value: 0xffffffff, since: 0 };

  private timeBase(high: boolean): number {
    const ticks = Math.floor(this.now / TICK);
    const low = (ticks >>> 0) + this.timeLow;
    return high ? (Math.floor(ticks / 2 ** 32) + this.timeHigh + (low > 0xffffffff ? 1 : 0)) | 0 : low | 0;
  }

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

  writeSpr(n: number, v: number): void {
    const { now } = this;
    switch (n) {
      case SET_TIME_LOW: case SET_TIME_HIGH: {
        const ticks = Math.floor(now / TICK);
        if (n === SET_TIME_LOW) this.timeLow = (v - ticks) >>> 0;
        else this.timeHigh = (v - Math.floor(ticks / 2 ** 32) - ((ticks >>> 0) + this.timeLow > 0xffffffff ? 1 : 0)) | 0;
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

  /** Copy lines of 32 bytes between RAM and the locked cache. */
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

  read(addr: number, size: number): number {
    const device = this.deviceAt(addr);
    if (!device) {
      this.onUnknown("read", addr);
      return 0;
    }
    if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
    const reg = this.regOf(addr);
    if (device.width === 4) {
      const v = device.read(reg & ~3);
      return size === 4 ? v : (v >>> (8 * (4 - size - (reg & 3)))) & (size === 2 ? 0xffff : 0xff);
    }
    if (size === 4) return (device.read(reg) << 16) | device.read(reg + 2);
    return size === 2 ? device.read(reg) : (device.read(reg & ~1) >> (reg & 1 ? 0 : 8)) & 0xff;
  }

  write(addr: number, size: number, v: number): void {
    if (addr >>> 12 === 0xcc008) {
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
      else {
        const shift = 8 * (4 - size - (reg & 3));
        const mask = (size === 2 ? 0xffff : 0xff) << shift;
        device.write(reg & ~3, ((device.read(reg & ~3) & ~mask) | ((v << shift) & mask)) >>> 0);
      }
    } else if (size === 4) {
      device.write(reg, v >>> 16);
      device.write(reg + 2, v & 0xffff);
    } else device.write(reg & ~1, v & 0xffff);
  }
}
