/**
 * The bus: everything the CPU reads and writes, and all the time it takes.
 *
 * An address has 32 bits, and its top 8 say which chip is meant:
 *
 *   00  BIOS          16 KB   32 lines   1 cycle
 *   02  large RAM    256 KB   16 lines   3 cycles     outside the CPU's chip
 *   03  fast RAM      32 KB   32 lines   1 cycle      inside
 *   04  registers     1 KB    32 lines   1 cycle      (io.ts)
 *   05  colors         1 KB   16 lines   1 cycle      (ppu/ppu.ts, also 06, 07)
 *   06  video RAM     96 KB   16 lines   1 cycle
 *   07  sprites        1 KB   32 lines   1 cycle
 *   08  cartridge     32 MB   16 lines   3-9 cycles   08-0D are three views of the
 *                                                     same ROM, each with its own speed
 *   0E  saves         64 KB    8 lines   3-9 cycles
 *
 * Where there are only 16 lines, 32 bits take two accesses. This is why the same
 * instruction can take 1 cycle in one place and 8 in another, and why the first
 * thing every fast routine does is to have itself copied to 03.
 *
 * == This is where time passes ==
 *
 * The CPU doesn't count cycles, it only calls the methods below in the right
 * order. Each looks up what the access costs, lets that much time go by, which
 * moves all the other chips on, and only then transfers the value. So a program
 * that reads a timer gets the value it has at the end of the access.
 *
 * Before an access, the CPU may have to wait for a DMA (`waitForDma`).
 *
 * == Open bus ==
 *
 * What does a program get from an address where nothing is? The 32 data lines
 * still carry what was sent last, normally the instruction that has just been
 * fetched, and that is what the CPU takes for an answer. Some games have bugs
 * that only work because of it. So we remember what is on the lines
 * (`dataLines`), exactly, including half of it being older when 16 bits come
 * from the fast RAM. (Test ROMs: mGBA's memory suite, alyosha's Bus/.)
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Cart } from "./cart/cart";
import { Access, type Arm7tdmi, type BusArm7 } from "./cpu/arm7tdmi";
import type { BusDma, Dma } from "./dma";
import type { Timeline } from "./events";
import { type Io, UNREADABLE } from "./io";
import type { Interrupts } from "./irq";
import type { Ppu } from "./ppu/ppu";
import { Prefetch } from "./prefetch";

/** The top 8 bits of an address. */
const enum Region {
  Bios = 0x0,
  LargeRam = 0x2,
  FastRam = 0x3,
  Registers = 0x4,
  Palette = 0x5,
  Vram = 0x6,
  Oam = 0x7,
  /** The first of six for the ROM: 08 and 09 are "wait state 0", 0A and 0B
   *  1, 0C and 0D 2. */
  Rom = 0x8,
  Save = 0xe,
  SaveMirror = 0xf,
}

const BIOS_SIZE = 0x4000;
const BLOCK = 0x20000;

/** Cycles that WAITCNT adds to an access: to the first of a sequence... */
const FIRST = [4, 3, 2, 8];
/** ...and to the others, for each of the three views of the ROM. */
const FOLLOWING = [[2, 1], [4, 1], [8, 1]];

export class Bus implements BusArm7, BusDma {
  readonly bios16: Uint16Array;
  readonly bios32: Int32Array;
  readonly largeRam = new Uint8Array(0x40000);
  private readonly largeRam16 = new Uint16Array(this.largeRam.buffer);
  private readonly largeRam32 = new Int32Array(this.largeRam.buffer);
  readonly fastRam = new Uint8Array(0x8000);
  private readonly fastRam16 = new Uint16Array(this.fastRam.buffer);
  private readonly fastRam32 = new Int32Array(this.fastRam.buffer);

  /** Cycles for an access of up to 16 bits, or of 32, by region. The first 16
   *  are for accesses that begin a sequence, the others for the rest. */
  private readonly cycles16 = new Uint8Array(32).fill(1);
  private readonly cycles32 = new Uint8Array(32).fill(1);

  readonly prefetch = new Prefetch();
  /** WAITCNT: how fast the cartridge is. */
  waitControl = 0;
  /** The register at 04000800, which can do the same for the large RAM. */
  private ramControl = 0x0d000020;

  /** What was last on the data lines, as a whole and in halves. (An array
   *  only because that makes it easy to change one half.) */
  private readonly lines32 = new Int32Array(1);
  private readonly lines16 = new Uint16Array(this.lines32.buffer);
  /** The same for the BIOS, which has its own: see `readBios`. */
  private biosLines = 0;
  /** And for the fast RAM. It always puts 32 bits on the lines, but if only 16
   *  were asked for, just that half is new. */
  private readonly ramLines32 = new Int32Array(1);
  private readonly ramLines16 = new Uint16Array(this.ramLines32.buffer);

  /** The CPU was busy with itself, and the cartridge was left alone. */
  private idled = false;
  /** SWP is between its read and its write. */
  private locked = false;
  /** A DMA has used the bus since the CPU last did. */
  private afterDma = false;
  /** Cycles of that DMA in which the CPU could still do internal work. */
  private headStart = 0;
  /** It was that DMA that put the CPU to sleep. */
  private haltedByDma = false;
  /** The next instruction from the BIOS has been fetched, as far as time is
   *  concerned. See `wakeUp`. */
  private fetched = false;

  private cpu!: Arm7tdmi;

  constructor(
    private readonly time: Timeline,
    private readonly irq: Interrupts,
    private readonly dma: Dma,
    private readonly io: Io,
    private readonly ppu: Ppu,
    private readonly cart: Cart,
    bios: Uint8Array,
  ) {
    const image = new Uint8Array(BIOS_SIZE);
    image.set(bios);
    this.bios16 = new Uint16Array(image.buffer);
    this.bios32 = new Int32Array(image.buffer);
    for (const first of [0, 16]) {
      this.cycles32[first + Region.Palette] = 2;
      this.cycles32[first + Region.Vram] = 2;
    }
    this.setWaitControl(0);
    this.setRamControl(this.ramControl);
  }

  connect(cpu: Arm7tdmi): void {
    this.cpu = cpu;
  }

  /** The BIOS has just been running, although it hasn't: we skip its start. */
  prepare(biosLines: number): void {
    this.biosLines = biosLines;
  }

  get dataLines(): number {
    return this.lines32[0];
  }
  set dataLines(value: number) {
    this.lines32[0] = value;
  }

  // ---- speed -----------------------------------------------------------------------

  /**
   * WAITCNT, 04000204. Cartridges differ in speed, so the program has to say
   * how long to wait for its own. Bits 0-1 are for the saves; then for each
   * view of the ROM two bits for the first access and one for those that
   * follow. Bit 14 switches on the prefetch.
   */
  setWaitControl(value: number): void {
    this.waitControl = value & 0x5fff;
    this.prefetch.enabled = (value & 0x4000) !== 0;
    for (let view = 0; view < 3; view++) {
      const bits = value >>> (2 + 3 * view);
      const first = 1 + FIRST[bits & 3];
      const following = 1 + FOLLOWING[view][(bits >>> 2) & 1];
      for (const region of [Region.Rom + 2 * view, Region.Rom + 2 * view + 1]) {
        this.cycles16[region] = first;
        this.cycles16[16 + region] = following;
        this.cycles32[region] = first + following;
        this.cycles32[16 + region] = 2 * following;
      }
    }
    for (const region of [Region.Save, Region.SaveMirror]) {
      for (const first of [0, 16]) {
        this.cycles16[first + region] = 1 + FIRST[value & 3];
        this.cycles32[first + region] = 1 + FIRST[value & 3];
      }
    }
  }

  /**
   * 04000800: not in Nintendo's manuals. Bits 24-27 are 15 minus the cycles to
   * wait for the large RAM, normally 2. One less works on most consoles, but
   * not on the Micro.
   */
  private setRamControl(value: number): void {
    this.ramControl = value & 0xff00002f;
    const cycles = 16 - ((value >>> 24) & 15);
    for (const first of [0, 16]) {
      this.cycles16[first + Region.LargeRam] = cycles;
      this.cycles32[first + Region.LargeRam] = 2 * cycles;
    }
  }

  /** What an access costs. Above 0FFFFFFF there is nothing, and nothing takes
   *  one cycle. */
  private cost(table: Uint8Array, address: number, access: Access): number {
    const region = address >>> 24;
    return region < 16 ? table[(access << 4) | region] : 1;
  }

  // ---- the CPU and DMA -------------------------------------------------------------

  /**
   * The CPU wants the bus. If a DMA has asked for it, that comes first. After a
   * DMA, the CPU's access is never in sequence: the cartridge has been told
   * other addresses in the meantime, or at least might have been.
   */
  private waitForDma(access: Access): Access {
    if (this.dma.ready !== 0 && !this.locked) this.runDma();
    if (!this.afterDma) return access;
    this.afterDma = false;
    this.headStart = 0;
    return Access.NonSequential;
  }

  /** Let the DMA work while the CPU stands still. */
  runDma(): void {
    const began = this.time.now;
    // If the CPU is asleep, it already stands still.
    const { halted } = this.irq;
    if (!halted) this.irq.freeze();
    // If another channel wants the bus while it is being given back, the CPU
    // doesn't get in between. (Test ROM: alyosha's DMA/DMA_pause_timing_end_4.)
    do this.dma.run();
    while (this.dma.ready !== 0);
    if (!halted) {
      if (this.irq.halted) this.haltedByDma = true;
      else this.irq.thaw();
    }
    this.afterDma = true;
    this.headStart = this.time.now - began;
  }

  /**
   * The CPU goes on after a halt.
   *
   * It didn't stop right after writing to HALTCNT, but one access later. That was
   * the next instruction of the BIOS: only the BIOS can halt. For us it is
   * simpler to stop between two instructions, so we have skipped it, and it
   * doesn't cost anything now.
   *
   * If it was a DMA that wrote to HALTCNT, it is the other way round. The CPU was
   * waiting to make an access, and we have let it, but in truth it only comes
   * now. (Test ROMs: hw-test's haltcnt, alyosha's Interactions/Halt_DMA_IRQ.)
   */
  wakeUp(): void {
    this.irq.wakeUp();
    if (this.haltedByDma) this.time.advance(1);
    else this.fetched = true;
    this.haltedByDma = false;
  }

  /**
   * A cycle in which the CPU works without the bus, as it does while it
   * multiplies. A DMA can use the bus then, and both happen at the same time.
   * We let the DMA finish first, and then give the CPU as many cycles for free
   * as that took. (Test ROMs: alyosha's Interactions/Internal_Cycle_*.)
   */
  idle(): void {
    if (this.dma.ready !== 0 && !this.locked) this.runDma();
    if (this.headStart > 0) {
      this.irq.passMeanwhile(this.time.now - this.headStart);
      this.headStart--;
    } else {
      this.time.advance(1);
    }
    this.idled = true;
  }

  lock(on: boolean): void {
    this.locked = on;
  }

  // ---- instructions ----------------------------------------------------------------

  fetch32(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const region = address >>> 24;
    switch (region) {
      case Region.FastRam:
        this.time.advance(1);
        return (this.lines32[0] = this.ramLines32[0] = this.fastRam32[(address & 0x7fff) >>> 2]);
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.fetchFromRom(address, access, 2);
        return (this.lines32[0] = this.cart.fetch32(address));
      case Region.Bios:
        if (this.fetched) {
          this.fetched = false;
          this.irq.passMeanwhile(this.time.now);
        } else {
          this.time.advance(1);
        }
        if (address < BIOS_SIZE) this.biosLines = this.lines32[0] = this.bios32[address >>> 2];
        return this.lines32[0];
      default:
        this.time.advance(this.cost(this.cycles32, address, access));
        return (this.lines32[0] = this.get32(address, access));
    }
  }

  fetch16(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const region = address >>> 24;
    let value: number;
    switch (region) {
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.fetchFromRom(address, access, 1);
        value = this.cart.peek16(address);
        break;
      case Region.FastRam:
        this.time.advance(1);
        value = this.fastRam16[(address & 0x7fff) >>> 1];
        this.ramLines16[(address >>> 1) & 1] = value;
        this.lines32[0] = this.ramLines32[0];
        return value;
      case Region.Bios:
        this.time.advance(1);
        if (address < BIOS_SIZE) this.biosLines = this.lines32[0] = this.bios32[address >>> 2];
        return this.lines16[(address >>> 1) & 1];
      case Region.Oam:
        // These two always put 32 bits on the lines.
        this.time.advance(1);
        this.lines32[0] = this.ppu.oam32[(address & 0x3ff) >>> 2];
        return this.lines16[(address >>> 1) & 1];
      default:
        this.time.advance(this.cost(this.cycles16, address, access));
        value = this.get16(address, access);
    }
    this.lines32[0] = value | (value << 16);
    return value;
  }

  /** The time it takes to get an instruction from the cartridge. `units` is how
   *  many times 16 bits. */
  private fetchFromRom(address: number, access: Access, units: number): void {
    if ((address & (BLOCK - 1)) === 0) access = Access.NonSequential;
    // Nobody needed the cartridge during the CPU's internal cycle, and without
    // the prefetch, that ends the sequence. nocash calls it the "prefetch
    // disable bug".
    if (this.idled && !this.prefetch.enabled) access = Access.NonSequential;
    this.idled = false;

    const region = (access << 4) | (address >>> 24);
    let cycles = units === 1 ? this.cycles16[region] : this.cycles32[region];
    if (this.prefetch.enabled) {
      const view = address >>> 24;
      const { now } = this.time;
      const begins = access === Access.NonSequential;
      cycles = this.prefetch.fetch(address, units, now, cycles, this.cycles16[view], this.cycles16[16 + view], begins);
    }
    this.time.advance(cycles);
  }

  // ---- data ------------------------------------------------------------------------

  // The CPU's accesses. A DMA that is waiting goes first. LDM and STM, which
  // access several addresses in a row, begin again at a new block.

  read32(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    if (access === Access.Sequential && (address & (BLOCK - 1)) < 4) access = Access.NonSequential;
    return (this.lines32[0] = this.load32(address, access));
  }

  read16(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const value = this.load16(address, access);
    this.leaveOnLines(address, value);
    return value;
  }

  read8(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles16, address, access));
    const value = this.get8(address, access);
    this.leaveOnLines(address, value * 0x0101);
    return value;
  }

  /**
   * What the lines carry after the CPU has read 16 bits. Its next fetch replaces
   * that, so only a DMA that starts in between can find it. (Test ROMs:
   * alyosha's Bus/. What a byte leaves behind isn't tested.)
   */
  private leaveOnLines(address: number, value: number): void {
    switch (address >>> 24) {
      case Region.FastRam: this.lines32[0] = this.ramLines32[0]; break;
      case Region.Oam: this.lines32[0] = this.ppu.oam32[(address & 0x3ff) >>> 2]; break;
      case Region.LargeRam:
      case Region.Palette:
      case Region.Vram:
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.lines32[0] = value | (value << 16);
        break;
    }
  }

  write32(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    if (access === Access.Sequential && (address & (BLOCK - 1)) < 4) access = Access.NonSequential;
    this.store32(address, value, access);
  }

  write16(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.store16(address, value, access);
  }

  write8(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles16, address, access));
    this.put8(address, value, access);
  }

  // The same for a DMA, which already has the bus.

  load32(address: number, access: Access): number {
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles32, address, access));
    return this.get32(address, access);
  }

  load16(address: number, access: Access): number {
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles16, address, access));
    return this.get16(address, access);
  }

  store32(address: number, value: number, access: Access): void {
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles32, address, access));
    this.put32(address, value, access);
  }

  store16(address: number, value: number, access: Access): void {
    this.stopPrefetch(address);
    this.time.advance(this.cost(this.cycles16, address, access));
    this.put16(address, value, access);
  }

  /** Data from the cartridge gets in the way of the prefetch. */
  private stopPrefetch(address: number): void {
    if (address >>> 27 !== 1) return; // not 08-0F
    const wait = this.prefetch.stop(this.time.now);
    if (wait > 0) this.time.advance(wait);
  }

  // ---- what is where: reading ------------------------------------------------------

  private get32(address: number, access: Access): number {
    switch (address >>> 24) {
      case Region.Bios: return this.readBios(address);
      case Region.LargeRam: return this.largeRam32[(address & 0x3ffff) >>> 2];
      case Region.FastRam: return (this.ramLines32[0] = this.fastRam32[(address & 0x7fff) >>> 2]);
      case Region.Registers: {
        const low = this.readRegister(address & ~3);
        return (low & 0xffff) | (this.readRegister(address | 2) << 16);
      }
      case Region.Palette: return this.ppu.palette32[(address & 0x3ff) >>> 2];
      case Region.Vram: return this.ppu.vram32[this.ppu.vramOffset(address) >>> 2];
      case Region.Oam: return this.ppu.oam32[(address & 0x3ff) >>> 2];
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return this.cart.read32(address & ~3, access === Access.NonSequential);
      case Region.Save:
      case Region.SaveMirror: return (this.cart.save.read(address) * 0x01010101) | 0;
      default: return this.lines32[0];
    }
  }

  private get16(address: number, access: Access): number {
    switch (address >>> 24) {
      case Region.Bios: return (this.readBios(address) >>> (8 * (address & 2))) & 0xffff;
      case Region.LargeRam: return this.largeRam16[(address & 0x3ffff) >>> 1];
      case Region.FastRam: return (this.ramLines16[(address >>> 1) & 1] = this.fastRam16[(address & 0x7fff) >>> 1]);
      case Region.Registers: return this.readRegister(address & ~1);
      case Region.Palette: return this.ppu.palette16[(address & 0x3ff) >>> 1];
      case Region.Vram: return this.ppu.vram16[this.ppu.vramOffset(address) >>> 1];
      case Region.Oam: return this.ppu.oam16[(address & 0x3ff) >>> 1];
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return this.cart.read16(address & ~1, access === Access.NonSequential);
      case Region.Save:
      case Region.SaveMirror: return this.cart.save.read(address) * 0x0101;
      default: return this.lines16[(address >>> 1) & 1];
    }
  }

  private get8(address: number, access: Access): number {
    switch (address >>> 24) {
      case Region.LargeRam: return this.largeRam[address & 0x3ffff];
      case Region.FastRam: return this.fastRam[address & 0x7fff];
      case Region.Save:
      case Region.SaveMirror: return this.cart.save.read(address);
      default: return (this.get16(address, access) >>> (8 * (address & 1))) & 0xff;
    }
  }

  /**
   * The BIOS only shows itself to itself. If the program that is running isn't
   * inside, reading from there gives the last instruction that was fetched from
   * the BIOS, whatever the address. It was a protection against copying.
   */
  private readBios(address: number): number {
    if (address >= BIOS_SIZE) return this.lines32[0];
    return this.inBios ? this.bios32[address >>> 2] : this.biosLines;
  }

  /** Is the CPU executing the BIOS? */
  get inBios(): boolean {
    return this.cpu.r[15] >>> 0 < BIOS_SIZE;
  }

  /** 16 bits of the registers. */
  private readRegister(address: number): number {
    const register = address & 0x00ffffff;
    if (register < 0x400) {
      const value = this.io.read(register);
      if (value !== UNREADABLE) return value;
      // Registers come in pairs of 32 bits. If the other one can be read, this
      // half of the lines is 0; if neither can, nobody drives them at all.
      if (this.io.read(register ^ 2) !== UNREADABLE) return 0;
    } else if ((register & 0xfffc) === 0x800) {
      return register & 2 ? this.ramControl >>> 16 : this.ramControl & 0xffff;
    }
    return this.lines16[(address >>> 1) & 1];
  }

  // ---- what is where: writing ------------------------------------------------------

  private put32(address: number, value: number, access: Access): void {
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam32[(address & 0x3ffff) >>> 2] = value; break;
      case Region.FastRam: this.fastRam32[(address & 0x7fff) >>> 2] = this.ramLines32[0] = value; break;
      case Region.Registers:
        this.writeRegister(address & ~3, value & 0xffff, 0xffff);
        this.writeRegister(address | 2, value >>> 16, 0xffff);
        break;
      case Region.Palette: this.ppu.palette32[(address & 0x3ff) >>> 2] = value; break;
      case Region.Vram: this.ppu.vram32[this.ppu.vramOffset(address) >>> 2] = value; break;
      case Region.Oam: this.ppu.oam32[(address & 0x3ff) >>> 2] = value; break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write32(address & ~3, value, access === Access.NonSequential);
        break;
      // Eight lines: only the byte that belongs to the address arrives.
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, (value >>> (8 * (address & 3))) & 0xff); break;
    }
  }

  private put16(address: number, value: number, access: Access): void {
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam16[(address & 0x3ffff) >>> 1] = value; break;
      case Region.FastRam: this.fastRam16[(address & 0x7fff) >>> 1] = this.ramLines16[(address >>> 1) & 1] = value; break;
      case Region.Registers: this.writeRegister(address & ~1, value & 0xffff, 0xffff); break;
      case Region.Palette: this.ppu.palette16[(address & 0x3ff) >>> 1] = value; break;
      case Region.Vram: this.ppu.vram16[this.ppu.vramOffset(address) >>> 1] = value; break;
      case Region.Oam: this.ppu.oam16[(address & 0x3ff) >>> 1] = value; break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write16(address & ~1, value & 0xffff, access === Access.NonSequential);
        break;
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, (value >>> (8 * (address & 1))) & 0xff); break;
    }
  }

  private put8(address: number, value: number, access: Access): void {
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam[address & 0x3ffff] = value; break;
      case Region.FastRam: this.fastRam[address & 0x7fff] = value; break;
      case Region.Registers: {
        const shift = 8 * (address & 1);
        this.writeRegister(address & ~1, (value & 0xff) << shift, 0xff << shift);
        break;
      }
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: this.ppu.writeByte(address, value); break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write16(address & ~1, (value & 0xff) * 0x0101, access === Access.NonSequential);
        break;
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, value & 0xff); break;
    }
  }

  private writeRegister(address: number, value: number, mask: number): void {
    const register = address & 0x00ffffff;
    if (register < 0x400) {
      this.io.write(register, value, mask);
    } else if ((register & 0xfffc) === 0x800) {
      const shift = 8 * (register & 2);
      this.setRamControl((this.ramControl & ~(mask << shift)) | ((value & mask) << shift));
    }
  }

  // ---- for debuggers and plugins ---------------------------------------------------

  /** A byte, without using up time or disturbing anything. */
  peek(address: number): number {
    const shift = 8 * (address & 1);
    switch (address >>> 24) {
      case Region.Bios: return address < BIOS_SIZE ? (this.bios16[address >>> 1] >>> shift) & 0xff : 0;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return (this.cart.peek16(address) >>> shift) & 0xff;
      default: return this.get8(address >>> 0, Access.NonSequential);
    }
  }

  // ---- savestates ------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.largeRam);
    w.bytes(this.fastRam);
    w.u16(this.waitControl);
    w.i32(this.ramControl);
    w.i32(this.lines32[0]);
    w.i32(this.biosLines);
    w.i32(this.ramLines32[0]);
    w.bool(this.idled);
    w.bool(this.afterDma);
    w.u32(this.headStart);
    w.bool(this.haltedByDma);
    w.bool(this.fetched);
    this.prefetch.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.largeRam);
    r.bytes(this.fastRam);
    this.setWaitControl(r.u16());
    this.setRamControl(r.i32());
    this.lines32[0] = r.i32();
    this.biosLines = r.i32();
    this.ramLines32[0] = r.i32();
    this.idled = r.bool();
    this.afterDma = r.bool();
    this.headStart = r.u32();
    this.haltedByDma = r.bool();
    this.fetched = r.bool();
    this.locked = false; // only during an instruction
    this.prefetch.loadState(r);
  }
}
