/**
 * The N64's physical memory map, the registers behind it, and what happens
 * when.
 *
 *   0x00000000  RDRAM (4/8MB)
 *   0x03f00000  registers of the RDRAM chips themselves (fixed values)
 *   0x04000000  SP DMEM (4KB) / 0x04001000 SP IMEM (4KB), then the same again
 *   0x04040000  SP registers        0x04100000  DPC registers
 *   0x04300000  MI registers        0x04400000  VI registers
 *   0x04500000  AI registers        0x04600000  PI registers
 *   0x04700000  RI registers        0x04800000  SI registers
 *   0x08000000  cartridge, save memory (PI domain 2, cart.ts)
 *   0x10000000  cartridge, ROM (PI domain 1)
 *   0x13ff0000  ISViewer debug channel (homebrew and nemu64-test logs)
 *   0x1fc00000  PIF ROM / 0x1fc007c0 PIF RAM (64 bytes)
 *
 * All accesses are big-endian.
 *
 * DMA by the PI and SI takes about as long as it did, which decides how long
 * games load. The data moves at the start and only the "done" comes later: a
 * game can't tell, as it isn't supposed to look before. The RSP's own DMA is
 * instantaneous.
 *
 * Everything that happens by itself is an event with a time: the beam
 * reaching the line of the VI interrupt or the end of a field, the end of a
 * DMA or of a piece of sound, RSP slices, the CPU's timer. runUntil()
 * is the event loop: it lets the CPU run blocks up to the next event,
 * handles the event, takes any interrupt, and repeats.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { AudioInterface } from "./ai";
import { Cartridge } from "./cart";
import type { VR4300 } from "./cpu/cpu";
import type { Hardware } from "./library";
import { SAVE_BYTES } from "./library";
import { CPU_LEFT, type N64Memory, RDRAM_MASK, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { formatPak, PAK_BYTES, Pif } from "./pif";
import { Rdp } from "./rdp/rdp";
import type { N64Rom, TvStandard } from "./rom";
import { VI_CURRENT, VI_H_START, VI_H_SYNC, VI_INTR, VI_STATUS, VI_V_SYNC } from "./vi";
import { RdpJit } from "./jit/rdp";
import { RspJit, simdSupported } from "./jit/rsp";
import { Rsp } from "./rsp";

// MI interrupt bits (MI_INTR / MI_MASK).
export const MI_SP = 1;
export const MI_SI = 2;
export const MI_AI = 4;
export const MI_VI = 8;
export const MI_PI = 16;
export const MI_DP = 32;

/** CPU cycles per second, and per cycle of the RCP. */
export const CPU_HZ = 93750000;
const PER_RCP = 1.5;

/** RCP cycles to send 64 bytes to the PIF (measured by the ares project). */
const SI_WRITE_TIME = 4065;

/**
 * The first 16 registers of an RDRAM chip, as measured on consoles: what kind
 * it is, delays for reading and writing, how often it needs refreshing. Only
 * the boot code has a use for them, to find out how much memory there is and
 * to set it up.
 */
const RDRAM_REGISTERS = [0xb4190010, 0, 0x2b3b1a0b, 0, 0, 0, 0x101c0a04, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** What is left of MI_MODE to read: the repeat count and two test modes. */
const MI_MODE_KEPT = 0x37f;

export class N64Bus {
  /** Controllers and EEPROM. */
  readonly pif: Pif;
  get pifRam(): Uint8Array {
    return this.pif.ram;
  }
  /** ROM and the other kinds of save memory. */
  readonly cart: Cartridge;
  /** Everything that outlives the console being switched off: what is on the
   *  cartridge, then four Controller Paks. */
  readonly saves: Uint8Array;
  readonly ai: AudioInterface;
  /** The Video Interface's registers as written; vi.ts makes the picture. */
  readonly vi = new Uint32Array(16);

  // MI (MIPS interface — the interrupt concentrator, and the CPU's way to
  // RDRAM).
  private miMode = 0;
  /**
   * Repeat mode is on: see repeat(). For the CPU, which has to do its next
   * uncached store with it. As compiled code writes to RDRAM by itself, all
   * code is interpreted until then (jit/cpu.ts).
   */
  repeating = false;
  /**
   * MI_INTR: a bit for each source that wants attention. MI_MASK has the ones
   * the game cares about, and the CPU has a single line for all of it.
   */
  miIntr = 0;
  miMask = 0;
  /** Wired to the CPU's IP2 line by the machine. */
  onIrqChange: (pending: boolean) => void = () => {};
  /** Packed controller word per port (see packPad in n64.ts). */
  readPad: (port: number) => number = () => 0;

  // Peripheral Interface. A cartridge is slow, so nothing is read from it
  // directly if it can be helped: the game asks for a block to be copied to
  // RDRAM and gets an interrupt when it's there.
  piDramAddr = 0;
  piCartAddr = 0;
  /** How fast the cartridge is, for ROM and for save memory: latency, pulse
   *  width, page size, release. The first are in the ROM's header. */
  private readonly piTiming = new Uint8Array(8);
  /** The cycle when the DMA in progress ends. */
  private piDone = Infinity;
  private piError = 0;

  // Serial Interface: moves PIF RAM's 64 bytes to and from RDRAM.
  siDramAddr = 0;
  private siDone = Infinity;
  /** It is a transfer from the PIF: RDRAM still has to be written. */
  private siReading = false;

  /**
   * ISViewer: a development cartridge with a debug channel. A program puts
   * text in the buffer at +0x20 and its length in +0x14. Homebrew first
   * checks if there is one, by reading back what it has written. Consoles
   * people have at home don't, so that only works if `isviewer` is set: a
   * game that finds one could start to talk, and behave differently.
   */
  isviewer = false;
  private readonly isviewerBuf = new Uint8Array(0x1000);
  isviewerText = "";

  /** The absolute cycle the CPU may run to before coming back here. It
   *  counts CPU_LEFT down towards it, which makes the current time... */
  private deadline = 0;
  /** ...PCLK cycles since power-on, exact even in mid-block. */
  get cycles(): number {
    return this.deadline - this.mem.i32[CPU_LEFT >> 2];
  }
  /** The field being drawn: one pass of the beam, 60 or 50 a second. This is
   *  what the machine calls a frame. When it began, how long it takes, how
   *  many half lines it has, and whether it is an odd one. */
  private fieldStart = 0;
  cyclesPerFrame = 0;
  private halflines = 0;
  field = 0;
  get fieldEnd(): number {
    return this.fieldStart + this.cyclesPerFrame;
  }
  /** Next cycle at which a scheduled event fires. */
  private nextEvent = Infinity;
  /** The CPU's Count/Compare match. */
  private timerCycle = Infinity;
  onTimer: () => void = () => {};
  /** When the RSP runs its next slice, or finishes a BREAK. */
  private rspCycle = Infinity;
  /** Absolute cycle of the next VI interrupt. */
  private nextViCycle = 0;

  /** The RSP lives behind the SP registers; it executes in bounded
   *  slices from the event loop while un-halted. */
  readonly rsp: Rsp;
  /** The RDP consumes DPC command buffers and draws into RDRAM. */
  readonly rdp: Rdp;

  /** Pages of RDRAM with compiled code made from them (jit/cpu.ts). A
   *  write to one has to be reported. */
  readonly codePages = new Uint8Array(RDRAM_SIZE >>> 12);
  onCodeWrite: (addr: number, length: number) => void = () => {};

  /** RDRAM was changed by something other than a CPU store. */
  ramWritten(addr: number, length: number): void {
    const last = Math.min(addr + length, RDRAM_SIZE) - 1;
    for (let p = addr >>> 12; p <= last >>> 12; p++) {
      if (!this.codePages[p]) continue;
      this.onCodeWrite(addr, last + 1 - addr);
      return;
    }
  }

  readonly tv: TvStandard;

  constructor(readonly mem: N64Memory, rom: N64Rom, hardware: Hardware) {
    this.tv = rom.tv;
    const onCart = SAVE_BYTES[hardware.save];
    const eeprom = hardware.save.startsWith("eeprom");
    this.saves = new Uint8Array(onCart + 4 * PAK_BYTES);
    // Never written: EEPROM and flash memory read as all ones, SRAM as
    // whatever it woke up with.
    if (hardware.save !== "sram" && hardware.save !== "sram96k") this.saves.fill(0xff, 0, onCart);
    for (let port = 0; port < 4; port++) formatPak(this.saves.subarray(onCart + port * PAK_BYTES));
    this.cart = new Cartridge(rom.data, hardware.save, this.saves.subarray(0, eeprom ? 0 : onCart));
    this.pif = new Pif(
      this.saves.subarray(0, eeprom ? onCart : 0),
      this.saves.subarray(onCart),
      hardware.paks,
      rom.cic.name === "6105",
      (port) => this.readPad(port),
    );
    this.ai = new AudioInterface(mem, rom.tv, () => this.raise(MI_AI));
    this.rsp = new Rsp(this);
    this.rdp = new Rdp(this);
    if (simdSupported()) {
      this.rsp.jit = new RspJit(this.rsp, this.mem);
      this.rdp.jit = new RdpJit(this.mem, this.rdp.modes);
    }
    const speed = rom.data; // the header's first word, 80371240 for all games
    this.piTiming.set([speed[3], speed[2], speed[1] & 15, speed[1] >> 4]);
    this.startField(0);
  }

  /**
   * What the boot code does to the rest of the console, however it was found.
   * Matters for the reset button, which only the CPU notices by itself.
   */
  reset(): void {
    this.rsp.statusWrite(0xaaaaae); // halted, everything else off
    this.dpcWrite(3, 0x15); // RAM, not frozen
    this.vi.fill(0);
    this.vi[VI_INTR] = 1023; // never
    this.vi[VI_H_START] = 0; // black
    this.ai.reset();
    this.piDone = this.siDone = Infinity;
    this.pif.rumble = 0;
    this.miIntr = this.miMask = 0;
    this.repeating = false;
    this.rdp.busy = false;
    this.onIrqChange(false);
    this.armVi(false);
  }

  /** Instructions per RSP slice — a compromise between concurrency
   *  fidelity (CPU and RSP genuinely overlap) and speed. */
  private static readonly RSP_SLICE = 2048;

  /** SP_STATUS cleared halt: the first slice runs from the event loop,
   *  as soon as the CPU's current block ends. */
  rspWoke(): void {
    if (this.rspCycle === Infinity) this.rspCycle = this.cycles;
    this.scheduleEvents();
  }

  dpcRead(reg: number): number {
    return this.rdp.regRead(reg);
  }

  dpcWrite(reg: number, v: number): void {
    this.rdp.regWrite(reg, v);
  }

  // ---- the event loop -----------------------------------------------------------

  /** Run the CPU, and everything it shares time with, up to a cycle.
   *  Ends on a block boundary, so usually a few cycles past it. */
  runUntil(end: number, cpu: VR4300): void {
    const { i32 } = this.mem;
    const LEFT = CPU_LEFT >> 2;
    for (;;) {
      if (cpu.irqPending) cpu.takeInterrupt();
      const now = this.cycles;
      if (now >= end) return;
      if (now >= this.nextEvent) {
        this.runEvents();
        continue;
      }
      this.deadline = Math.min(this.nextEvent, end);
      i32[LEFT] = this.deadline - now;
      cpu.run();
    }
  }

  /** Let time pass without executing anything (tests). */
  tick(n: number): void {
    const target = this.cycles + n;
    this.mem.i32[CPU_LEFT >> 2] = 0;
    while (this.nextEvent <= target) {
      this.deadline = Math.max(this.nextEvent, this.deadline);
      this.runEvents();
    }
    this.deadline = target;
  }

  /** Up to the end of the field the beam is in. */
  runField(cpu: VR4300): void {
    if (this.cycles >= this.fieldEnd) this.runEvents(); // the last one's end
    this.runUntil(this.fieldEnd, cpu);
  }

  /** Make the CPU return to runUntil() when its current block ends. */
  stop(): void {
    this.deadline = this.cycles;
    this.mem.i32[CPU_LEFT >> 2] = 0;
  }

  setTimer(cycle: number): void {
    this.timerCycle = cycle;
    this.scheduleEvents();
  }

  /** See BusVR4300. "Infinity" means "until the next event": nothing
   *  but the event loop changes memory or raises interrupts. */
  constantUntil(paddr: number, since: number): number {
    if (paddr < 0x04040000) return Infinity; // RDRAM, SP memory
    switch (paddr) {
      case 0x04400010: { // VI_CURRENT: until the beam moves two half-lines
        const line = this.halfline() & ~1;
        // The beam may have moved between the caller's load and now.
        if (since < this.cycleOf(line)) return 0;
        return this.cycleOf(line + 2);
      }
      case 0x04040010: // SP_STATUS
      case 0x04040014: // SP_DMA_FULL
      case 0x04040018: // SP_DMA_BUSY
      case 0x0410000c: // DPC_STATUS
      case 0x04300008: // MI_INTR
      case 0x0450000c: // AI_STATUS
      case 0x04800018: // SI_STATUS
        return Infinity;
      case 0x04600010: { // PI_STATUS: "busy" also stands for the CPU's writes
        const { busyUntil } = this.cart;
        if (busyUntil <= since) return Infinity;
        return busyUntil > this.cycles ? busyUntil : 0;
      }
    }
    return 0; // clocks, semaphores (reading takes them), anything else
  }

  // ---- interrupts --------------------------------------------------------------

  /**
   * An RCP device wants attention. The CPU is interrupted if the game has
   * enabled that source.
   */
  raise(bit: number): void {
    this.miIntr |= bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  /** Acknowledged: each device has its own register for that. */
  lower(bit: number): void {
    this.miIntr &= ~bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- MI repeat mode ------------------------------------------------------------

  /**
   * MI_MODE, written: a length for repeat mode, and pairs of bits that turn
   * things off and on. Both at once change nothing.
   */
  private writeMode(v: number): void {
    const repeat = (v >>> 7) & 3;
    if (repeat === 1) this.repeating = false;
    if (repeat === 2) {
      this.repeating = true;
      this.miMode = (this.miMode & ~0x7f) | (v & 0x7f);
      this.stop(); // compiled code can't do the next store
    }
    // Two modes for testing RDRAM, which do nothing here.
    if (v & 0x200) this.miMode &= ~0x100;
    if (v & 0x400) this.miMode |= 0x100;
    if (v & 0x1000) this.miMode &= ~0x200;
    if (v & 0x2000) this.miMode |= 0x200;
    if (v & 0x800) this.lower(MI_DP); // clear DP interrupt
  }

  /**
   * A store in repeat mode. RDRAM is slow to start a transfer but quick once
   * it runs, so here is a way to fill up to 128 bytes with one instruction:
   * the 8 bytes that the CPU sends go to RDRAM again and again.
   *
   * The length counts from the start of the 8 bytes that the address is in,
   * not from the address, and transfers stay within one 2KB row of the chip.
   * One store ends the mode, even if that was to RDRAM's registers (which
   * nothing happens to here).
   */
  repeat(paddr: number, high: number, low: number): void {
    this.repeating = false;
    if (paddr >= RDRAM_SIZE) return;
    const row = paddr & ~0x7ff;
    const from = paddr & 0x7f8;
    for (let i = paddr & 7; i <= (this.miMode & 0x7f); i++) {
      this.mem.u8[(row | ((from + i) & 0x7ff)) ^ 3] = (i & 4 ? low : high) >>> (24 - ((i & 3) << 3));
    }
    this.ramWritten(row, 0x800);
  }

  // ---- event scheduling ----------------------------------------------------------

  /**
   * The beam starts over at the top. A TV expects 60 or 50 of these a second,
   * but it is the game that programs the VI, and it can be a little off: an
   * ordinary NTSC picture has half a line too much, at 59.83 Hz.
   */
  startField(at = this.fieldEnd): void {
    const { tv, vi } = this;
    this.fieldStart = at;
    this.field ^= 1;
    this.halflines = (vi[VI_V_SYNC] & 0x3ff) + 1;
    let line = (vi[VI_H_SYNC] & 0xfff) + 1;
    // Not set up yet, or nothing that a TV could show.
    if (this.halflines < 400 || line < 2000) {
      this.halflines = tv.vSync + 1;
      line = tv.hSync + 1;
    }
    this.cyclesPerFrame = Math.round(((this.halflines / 2) * line * CPU_HZ) / tv.clock);
    this.armVi(true);
  }

  /** The cycle when the beam reaches a half line of this field. */
  private cycleOf(halfline: number): number {
    return this.fieldStart + Math.ceil((halfline * this.cyclesPerFrame) / this.halflines);
  }

  /**
   * Where the beam is, in half lines from the top of the field. Nothing moves
   * it: it follows from the time.
   */
  private halfline(): number {
    return Math.floor(((this.cycles - this.fieldStart) * this.halflines) / this.cyclesPerFrame);
  }

  /** The VI interrupt comes when the beam reaches the line in VI_INTR, once
   *  per field. If that is changed too late, not in this one. */
  private armVi(newField: boolean): void {
    const line = this.vi[VI_INTR] & 0x3ff;
    const at = line < this.halflines ? this.cycleOf(line) : Infinity;
    this.nextViCycle = newField || at > this.cycles ? at : Infinity;
    this.scheduleEvents();
  }

  /**
   * When is the next thing due? Rather than asking every device after every
   * instruction, the CPU runs freely until the earliest event. Whatever
   * changes a device's schedule calls this.
   */
  private scheduleEvents(): void {
    this.nextEvent = Math.min(
      this.nextViCycle,
      this.timerCycle,
      this.rspCycle,
      this.ai.nextEvent,
      this.piDone,
      this.siDone,
      this.fieldEnd,
    );
    // Registers are written mid-run, so the CPU may be headed for a
    // later deadline than this: pull it in.
    if (this.nextEvent < this.deadline) {
      const now = this.cycles;
      this.deadline = Math.max(this.nextEvent, now);
      this.mem.i32[CPU_LEFT >> 2] = this.deadline - now;
    }
  }

  /** Handle everything that has come due. */
  private runEvents(): void {
    const now = this.cycles;
    if (now >= this.timerCycle) this.onTimer();
    if (now >= this.ai.nextEvent) this.ai.finish();
    if (now >= this.piDone) {
      this.piDone = Infinity;
      this.raise(MI_PI);
    }
    if (now >= this.siDone) this.finishSi();
    // In this order: the interrupt may be on a field's last line.
    if (now >= this.nextViCycle) {
      this.nextViCycle = Infinity;
      this.raise(MI_VI);
    }
    if (now >= this.fieldEnd) this.startField();
    if (now >= this.rspCycle) this.runRsp();
    this.scheduleEvents();
  }

  /**
   * The RSP's turn. It runs ahead by one slice, then waits until the CPU has
   * caught up with the time that took.
   */
  private runRsp(): void {
    const { rsp } = this;
    if (rsp.breakPending) rsp.finishBreak();
    if (rsp.halted) {
      this.rspCycle = Infinity;
      return;
    }
    const n = rsp.run(N64Bus.RSP_SLICE);
    // One instruction per 62.5 MHz RCP clock = 1.5 PCLK. A BREAK in this
    // slice takes effect when that time has passed.
    this.rspCycle += Math.ceil(n * 1.5);
  }

  // ---- PI: the cartridge ----------------------------------------------------------

  /** "Write" as RDRAM sees it: from the cartridge. */
  private piWrite(length: number): void {
    const { cart, mem } = this;
    const to = this.piDramAddr & RDRAM_MASK;
    const from = this.piCartAddr;
    if ((to & 7) === 0) {
      // Short runs can be odd, longer ones are rounded up.
      const n = length < 127 ? length : (length + 1) & ~1;
      if (to + n <= RDRAM_SIZE) {
        cart.copyOut(mem, to, from, n, this.cycles);
        this.ramWritten(to, n);
      }
      this.piDramAddr = (to + n + 7) & 0xfffff8;
    } else {
      this.piWriteCrooked(to, from, length);
    }
    this.finishPi(from, length);
  }

  /**
   * The PI collects 128 bytes at a time before it writes to RDRAM, and gets
   * confused if the address there isn't a multiple of 8: the first load is
   * shorter, but it still counts as if it weren't, and the last few bytes of
   * it are lost. Games stay clear of this.
   */
  private piWriteCrooked(to: number, from: number, length: number): void {
    const crooked = to & 7;
    let most = 128;
    for (let left = length, first = true; left > 0; first = false) {
      const missing = first ? crooked : 0;
      const row = 0x800 - (to & 0x7ff); // RDRAM's rows have 2KB
      const load = Math.min(left, most - missing, row);
      const n = (first && load < 127 - missing ? load : (load + 1) & ~1) - missing;
      if (n > 0) {
        this.cart.copyOut(this.mem, to, from, n, this.cycles);
        this.ramWritten(to, n);
      }
      to = (to + Math.max(n, 0) + 7) & 0x7ffff8;
      from += (load + 1) & ~1;
      left -= load;
      // If the first load was cut off by the end of a row before it got past
      // the missing bytes, they are missing once more.
      most = row < 8 ? 128 - crooked : 128;
    }
    this.piDramAddr = to;
  }

  /** The other direction: to save memory. */
  private piRead(length: number): void {
    const from = this.piDramAddr & RDRAM_MASK & ~1;
    const n = (length + 1) & ~1;
    this.cart.copyIn(this.mem, from, this.piCartAddr, Math.min(n, RDRAM_SIZE - from));
    this.piDramAddr = (from + n + 7) & 0xfffff8;
    this.finishPi(this.piCartAddr, length);
  }

  /**
   * When is it done? The cartridge gets an address and some time to find it
   * (latency), then every halfword takes a pulse and a pause (release). At
   * the end of each page the address has to be sent again. With the usual
   * settings that is about 5 MB a second.
   */
  private finishPi(from: number, length: number): void {
    const saves = from >= 0x08000000 && from < 0x10000000;
    const [latency, pulse, pageBits, release] = this.piTiming.subarray(saves ? 4 : 0);
    const halves = (length + 1) >> 1;
    const page = pageBits + 2;
    const pages = ((from + 2 * halves - 2) >>> page) - (from >>> page) + 1;
    // RDRAM is written 128 bytes at a time.
    const time = pages * (latency + 15) + halves * (pulse + release + 2) + (halves * 28) / 64;
    this.piCartAddr = (from + 2 * halves) >>> 0;
    this.piDone = this.cycles + Math.ceil(time * PER_RCP);
    this.scheduleEvents();
  }

  // ---- SI: the PIF -------------------------------------------------------------------

  private startSi(reading: boolean): void {
    let time = SI_WRITE_TIME;
    if (reading) {
      // The controllers are asked now, and the answer arrives later.
      time = this.pif.run();
    } else {
      const from = this.siDramAddr & RDRAM_MASK;
      for (let b = 0; b < 64; b++) this.pif.ram[b] = this.mem.u8[((from + b) & RDRAM_MASK) ^ 3];
      this.pif.written();
    }
    this.siReading = reading;
    this.siDone = this.cycles + Math.ceil(time * PER_RCP);
    this.scheduleEvents();
  }

  private finishSi(): void {
    this.siDone = Infinity;
    if (this.siReading) {
      const to = this.siDramAddr & RDRAM_MASK;
      for (let b = 0; b < 64; b++) this.mem.u8[((to + b) & RDRAM_MASK) ^ 3] = this.pif.ram[b];
      this.ramWritten(to, 64);
    }
    this.raise(MI_SI);
  }

  // ---- 32-bit access (the CPU's native width) --------------------------------

  /**
   * Where an address leads. RDRAM comes first because it is what nearly
   * everything asks for. Registers are decoded by their top bits, as the chip
   * does; unmapped addresses read 0 here.
   */
  read32(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u32[a >> 2];
    if (a >= 0x04000000 && a < 0x04040000) {
      return this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2];
    }
    switch (a & 0xfff00000) {
      case 0x03f00000: return RDRAM_REGISTERS[(a >>> 2) & 15]; // of any chip
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0: return this.miMode | (this.repeating ? 0x80 : 0);
          case 0x4: return 0x02020102; // MI_VERSION
          case 0x8: return this.miIntr >>> 0;
          case 0xc: return this.miMask >>> 0;
        }
        return 0;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          // While interlacing, bit 0 tells the two fields apart.
          const field = this.vi[VI_STATUS] & 0x40 ? this.field : 0;
          return ((this.halfline() & ~1) | field) >>> 0;
        }
        return this.vi[idx] >>> 0;
      }
      case 0x04500000: // AI
        return this.ai.read((a >>> 2) & 7, this.cycles);
      case 0x04600000: // PI
        switch (a & 0x3f) {
          case 0x00: return this.piDramAddr >>> 0;
          case 0x04: return this.piCartAddr >>> 0;
          case 0x08: case 0x0c: return 0x7f; // what is left after a DMA
          case 0x10: // PI_STATUS: busy with DMA or a write, error, interrupt
            return (this.piDone !== Infinity ? 1 : 0) | (this.cycles < this.cart.busyUntil ? 2 : 0) |
              (this.piError << 2) | (this.miIntr & MI_PI ? 8 : 0);
          default: return this.piTiming[((a & 0x3f) - 0x14) >> 2] ?? 0;
        }
      case 0x04700000: // RI — nonzero RI_SELECT means RDRAM is initialized
        if ((a & 0x1f) === 0x0c) return 0x14;
        return 0;
      case 0x04800000: // SI
        if ((a & 0x1f) === 0x18) { // SI_STATUS: busy, interrupt
          return (this.siDone !== Infinity ? 1 : 0) | (this.miIntr & MI_SI ? 0x1000 : 0);
        }
        return 0;
      case 0x04000000: // SP registers → the RSP
        return this.rsp.cpuRead(a);
      case 0x04100000: // DPC registers
        return this.dpcRead((a >>> 2) & 7);
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    if (this.isviewer && a >= 0x13ff0020 && a < 0x13ff0020 + this.isviewerBuf.length) {
      const m = this.isviewerBuf;
      const o = a - 0x13ff0020;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    if (a >= 0x08000000 && a < 0x1fc00000) return this.cart.read32(a, this.cycles);
    return 0;
  }

  /**
   * The same for stores. Many registers do something when written rather than
   * keep the value: start a DMA, acknowledge an interrupt.
   */
  write32(paddr: number, value: number): void {
    const a = paddr >>> 0;
    const v = value >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u32[a >> 2] = v;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 4);
      return;
    }
    if (a >= 0x04000000 && a < 0x04040000) {
      this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2] = v;
      if (a & 0x1000) this.rsp.imemDirty = true;
      return;
    }
    switch (a & 0xfff00000) {
      case 0x04000000: // SP registers → the RSP
        this.rsp.cpuWrite(a, v);
        return;
      case 0x04100000: // DPC registers
        this.dpcWrite((a >>> 2) & 7, v);
        return;
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0: this.writeMode(v); return;
          case 0xc: {
            // MI_MASK write: bit pairs (clear, set) per source.
            for (let b = 0; b < 6; b++) {
              if (v & (1 << (b * 2))) this.miMask &= ~(1 << b);
              if (v & (2 << (b * 2))) this.miMask |= 1 << b;
            }
            this.onIrqChange((this.miIntr & this.miMask) !== 0);
            return;
          }
        }
        return;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          this.lower(MI_VI); // writing VI_CURRENT acks the interrupt
          return;
        }
        this.vi[idx] = v;
        if (idx === VI_INTR) this.armVi(false);
        return;
      }
      case 0x04500000: // AI
        if ((a & 0x1f) === 0x0c) { // AI_STATUS write = ack
          this.lower(MI_AI);
          return;
        }
        this.ai.write((a >>> 2) & 7, v, this.cycles);
        this.scheduleEvents();
        return;
      case 0x04600000: { // PI
        const reg = a & 0x3f;
        if (reg === 0x10) { // PI_STATUS write: bit 0 reset, bit 1 clear interrupt
          if (v & 1) {
            this.piDone = Infinity;
            this.piError = 0;
          }
          if (v & 2) this.lower(MI_PI);
          return;
        }
        // One DMA at a time: until it is done, nothing else gets in.
        if (this.piDone !== Infinity) {
          this.piError = 1;
          return;
        }
        switch (reg) {
          case 0x00: this.piDramAddr = v & 0xfffffe; return;
          case 0x04: this.piCartAddr = (v & ~1) >>> 0; return;
          // Writing a length starts the transfer.
          case 0x08: this.piRead((v & 0xffffff) + 1); return;
          case 0x0c: this.piWrite((v & 0xffffff) + 1); return;
          default: if (reg >= 0x14 && reg < 0x34) this.piTiming[(reg - 0x14) >> 2] = v;
        }
        return;
      }
      case 0x04800000: // SI
        switch (a & 0x1f) {
          case 0x00: this.siDramAddr = v & 0xfffff8; return;
          case 0x04: this.startSi(true); return; //  64 bytes from the PIF
          case 0x10: this.startSi(false); return; // 64 bytes to it
          case 0x18: this.lower(MI_SI); return; //   SI_STATUS write = ack
        }
        return;
      case 0x13f00000: // ISViewer
        if (a === 0x13ff0014) {
          const n = Math.min(v, this.isviewerBuf.length);
          let s = "";
          for (let b = 0; b < n; b++) s += String.fromCharCode(this.isviewerBuf[b]);
          this.isviewerText += s;
          if (this.isviewerText.length > 65536) this.isviewerText = this.isviewerText.slice(-65536);
          return;
        }
        if (a >= 0x13ff0020 && a < 0x13ff0020 + this.isviewerBuf.length) {
          const o = a - 0x13ff0020;
          this.isviewerBuf[o] = v >>> 24;
          this.isviewerBuf[o + 1] = (v >>> 16) & 0xff;
          this.isviewerBuf[o + 2] = (v >>> 8) & 0xff;
          this.isviewerBuf[o + 3] = v & 0xff;
          return;
        }
        return;
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      m[o] = v >>> 24;
      m[o + 1] = (v >>> 16) & 0xff;
      m[o + 2] = (v >>> 8) & 0xff;
      m[o + 3] = v & 0xff;
      if (o === 60) {
        const run = (v & 1) !== 0;
        this.pif.written();
        if (run) this.pif.run(); // for programs that don't use SI DMA
      }
      return;
    }
    // Everything from here to the PIF is the PI's. The rest is nobody's.
    if (a >= 0x05000000 && a < 0x1fc00000) this.cart.write32(a, v, this.cycles);
  }

  // ---- savestates -----------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    this.pif.saveState(w);
    this.cart.saveState(w);
    this.ai.saveState(w);
    for (let i = 0; i < 16; i++) w.u32(this.vi[i]);
    w.u32(this.miMode | (this.repeating ? 0x10000 : 0));
    w.u32(this.miIntr);
    w.u32(this.miMask);
    w.u32(this.piDramAddr);
    w.u32(this.piCartAddr);
    w.bytes(this.piTiming);
    w.f64(this.piDone);
    w.u8(this.piError);
    w.u32(this.siDramAddr);
    w.f64(this.siDone);
    w.bool(this.siReading);
    w.f64(this.cycles);
    w.f64(this.fieldStart);
    w.f64(this.cyclesPerFrame);
    w.u32(this.halflines);
    w.u8(this.field);
    w.f64(this.nextViCycle);
    w.f64(this.rspCycle);
    w.f64(this.timerCycle);
    this.rsp.saveState(w);
    this.rdp.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    this.pif.loadState(r);
    this.cart.loadState(r);
    this.ai.loadState(r);
    for (let i = 0; i < 16; i++) this.vi[i] = r.u32();
    const mode = r.u32();
    this.miMode = mode & MI_MODE_KEPT;
    this.repeating = (mode & 0x10000) !== 0;
    this.miIntr = r.u32();
    this.miMask = r.u32();
    this.piDramAddr = r.u32();
    this.piCartAddr = r.u32();
    r.bytes(this.piTiming);
    this.piDone = r.f64();
    this.piError = r.u8();
    this.siDramAddr = r.u32();
    this.siDone = r.f64();
    this.siReading = r.bool();
    this.deadline = r.f64();
    this.mem.i32[CPU_LEFT >> 2] = 0;
    this.fieldStart = r.f64();
    this.cyclesPerFrame = r.f64();
    this.halflines = r.u32();
    this.field = r.u8();
    this.nextViCycle = r.f64();
    this.rspCycle = r.f64();
    this.timerCycle = r.f64();
    this.rsp.loadState(r);
    this.rdp.loadState(r);
    this.ai.restart(this.cycles);
    this.scheduleEvents();
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- other widths -----------------------------------------------------------
  // RDRAM can do them all. The RCP's own registers and memories, and the
  // cartridge, take only whole words: they ignore the information that just
  // a part of it is meant. Reading still works, as the CPU picks out what it
  // needs. But a store of a byte replaces the word, with the register shifted
  // to where the byte should go; and of a 64-bit store only the first half
  // arrives.

  write64(paddr: number, high: number, low: number): void {
    this.write32(paddr, high);
    if (paddr >>> 0 < RDRAM_SIZE) this.write32(paddr + 4, low);
  }

  private writePart(a: number, value: number, bytes: number): void {
    this.write32((a & ~3) >>> 0, value << ((4 - bytes - (a & 3)) << 3));
  }

  private readPart(a: number, bytes: number): number {
    // The PI has a flaw: asked for the second half of a word, it gives the
    // first half of the next.
    if (a >= 0x05000000 && a < 0x1fc00000) a += a & 2;
    return this.read32((a & ~3) >>> 0) >>> ((4 - bytes - (a & 3)) << 3);
  }

  read8(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u8[a ^ 3];
    if (a >= 0x04000000 && a < 0x04040000) return this.mem.u8[(SPMEM_BASE + (a & 0x1fff)) ^ 3];
    return this.readPart(a, 1) & 0xff;
  }

  write8(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u8[a ^ 3] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 1);
      return;
    }
    this.writePart(a, value, 1);
  }

  read16(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u16[(a ^ 2) >> 1];
    if (a >= 0x04000000 && a < 0x04040000) {
      return this.mem.u16[((SPMEM_BASE + (a & 0x1fff)) ^ 2) >> 1];
    }
    return this.readPart(a, 2) & 0xffff;
  }

  write16(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u16[(a ^ 2) >> 1] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 2);
      return;
    }
    this.writePart(a, value, 2);
  }
}
