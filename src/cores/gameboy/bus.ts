/**
 * The bus: what is at which address, and the heartbeat of the console.
 *
 * == Memory map ==
 *
 *   $0000-$7FFF  cartridge ROM            \ see cart/mapper.ts
 *   $8000-$9FFF  video memory
 *   $A000-$BFFF  cartridge RAM            /
 *   $C000-$CFFF  work RAM, 4 KB
 *   $D000-$DFFF  4 KB more; on the Color one of seven banks
 *   $E000-$FDFF  the same as $C000-$DDFF. An address line isn't connected.
 *   $FE00-$FE9F  OAM, the sprites
 *   $FEA0-$FEFF  nothing, officially
 *   $FF00-$FF7F  hardware registers
 *   $FF80-$FFFE  127 bytes of RAM inside the CPU ("HRAM")
 *   $FFFF        IE, which interrupts are on
 *
 * == Time ==
 *
 * One rule drives everything: each M-cycle of the CPU is one call of read(),
 * write() or idle(), and each of those moves the rest of the console along
 * before it does its own work. In an M-cycle:
 *
 *   timer, link port  4 clocks
 *   PPU               4 clocks, one dot each
 *   sound             2 steps of 2 clocks
 *   OAM DMA           1 byte
 *
 * So there is no scheduler, and nothing that has to catch up. When the CPU
 * looks at a register, everything has come exactly as far as on the console.
 *
 * The Color can run its CPU twice as fast ("double speed"). M-cycles then take
 * half as long, and the picture and the sound move on by half as much in each.
 * The timer, the link port and OAM DMA belong to the CPU's side: they get
 * faster, too.
 *
 * == OAM DMA ==
 *
 * A write to $FF46 copies 160 bytes into OAM, one per M-cycle. The CPU isn't
 * stopped meanwhile, as it would be on the NES. But the copying keeps the bus
 * busy, so the CPU can only use what isn't on it: HRAM. That is what those 127
 * bytes are for. Every game has a little routine there that starts the DMA and
 * waits in a loop.
 *
 * What if a program doesn't, and uses the bus anyway? Then two chips drive the
 * same wires, with results that say a lot about how the console is wired. See
 * readDuringDma() and disturbDma().
 *
 * (Tests: mooneye acceptance/oam_dma, Gambatte oamdma, and Strikethrough.)
 *
 * == The Color's DMA ==
 *
 * It copies into video memory, 16 bytes at a time, and does stop the CPU. In
 * one go, or by itself in each HBlank, so that a game can bring in new
 * graphics while the picture is drawn.
 *
 * (Tests: SameSuite dma, Mealybug dma, Gambatte dma.)
 *
 * Tests for the whole: blargg's mem_timing, mooneye's acceptance tests.
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { CheatEngine } from "../shared/cheats";
import type { Apu } from "./apu/apu";
import type { Clock, Mapper } from "./cart/mapper";
import { type CpuBus, Stop } from "./cpu/cpu";
import type { Interrupts } from "./interrupts";
import type { Joypad } from "./joypad";
import { OamAccess } from "./ppu/oam-bug";
import type { Ppu } from "./ppu/ppu";
import type { Serial } from "./serial";
import type { Timer } from "./timer";

/** The bit of the timer's counter that drives the sound's sequencer. In
 *  double speed, it is the next one, to stay at 512 times a second. */
const SEQUENCER = 1 << 12;

const OAM_SIZE = 0xa0;

/** For how many M-cycles, at the new speed, the CPU sleeps after a change (AGE:
 *  speed-switch). */
const SPEED_SWITCH = 0x8000;

/** The sets of wires that memory is connected to. Two chips can work at the same
 *  time if they use different ones. */
const enum Lines {
  Cartridge,
  Video,
  /** Only on the Color. The first Game Boy has its work RAM on the
   *  cartridge's. */
  Work,
}

export class Bus implements CpuBus {
  /** The first Game Boy has 8 KB of it, the Color 32 KB. */
  readonly wram = new Uint8Array(0x8000);
  readonly hram = new Uint8Array(0x7f);

  /** Double speed, on the Color. */
  fast = false;

  // ---- OAM DMA -----------------------------------------------------------------
  private dmaRegister = 0xff;
  /** M-cycles until it begins. */
  private dmaWait = 0;
  private dmaSource = 0;
  private dmaBus = Lines.Cartridge;
  private dmaNext = OAM_SIZE;
  /** The byte on its way. Whoever reads from the same bus gets this one. */
  private dmaByte = 0;
  private dmaBusy = false;
  /** The address it puts on OAM's wires, or -1. */
  private dmaAddress = -1;

  // ---- the Color's own registers ---------------------------------------------------
  private wramBank = 1; // SVBK
  private vramBank = 0; // VBK
  /** KEY1: change speed at the next STOP. */
  private speedSwitch = false;
  private vramSource = 0;
  private vramTarget = 0;
  /** Blocks of 16 bytes that are left, minus 1. */
  private vramBlocks = 0x7f;
  /** One block in each HBlank from now on. */
  private inHBlank = false;
  /** A block is due. */
  private blockDue = false;
  /** Was it HBlank when the DMA last looked? */
  private sawHBlank = false;
  private infrared = 0;
  /** $FF72-$FF75: registers without a known purpose. */
  private readonly unknown = new Uint8Array(4);

  // ---- interrupts, HALT and STOP --------------------------------------------------------
  /** The interrupt that the CPU is just taking. */
  private acknowledged = 0;
  /** HALT was more than a cycle ago. */
  private asleep = false;
  /** In HALT, or changing speed. */
  private sleeping = false;
  private stopped = false;
  /** M-cycles until the new speed is reached. */
  private switching = 0;

  constructor(
    private readonly clock: Clock,
    private readonly irq: Interrupts,
    private readonly timer: Timer,
    private readonly serial: Serial,
    private readonly joypad: Joypad,
    private readonly ppu: Ppu,
    private readonly apu: Apu,
    private readonly mapper: Mapper,
    private readonly cheats: CheatEngine,
    private readonly color: boolean,
    /** A game for the first Game Boy on a Color. The new registers are out of
     *  reach then. */
    private readonly oldGame: boolean,
  ) {
    if (color) this.dmaRegister = 0;
  }

  // ==========================================================================
  // M-cycles
  // ==========================================================================

  /** Everything but the CPU moves on by one M-cycle. */
  private tick(): void {
    const { ppu, apu } = this;
    this.tickCpuSide();
    ppu.clock();
    if (ppu.late) ppu.finishWrite();
    if (!this.fast) {
      ppu.clock();
      apu.clock();
      this.clock.now += 2;
    }
    if (this.acknowledged || this.dmaAddress !== ppu.regs.dmaAddress) this.halfway();
    if (!this.fast) ppu.clock();
    ppu.clock();
    apu.clock();
    this.clock.now += 2;
    if (ppu.hblank !== this.sawHBlank) this.hblankChanged();
  }

  /** What happens in the middle of a cycle. */
  private halfway(): void {
    this.irq.requested &= ~this.acknowledged;
    this.acknowledged = 0;
    if (this.dmaAddress !== this.ppu.regs.dmaAddress) this.reachOam();
  }

  /** What runs at the CPU's speed. */
  private tickCpuSide(): void {
    this.counterFell(this.timer.step());
    // While the CPU sleeps, this DMA rests, too.
    if ((this.dmaBusy || this.dmaWait) && !this.asleep) this.stepOamDma();
  }

  /** Bits of the timer's counter went from 1 to 0. Others listen to that. */
  private counterFell(bits: number): void {
    if (bits & 0xff) this.serial.clock(bits);
    const sequencer = this.fast ? SEQUENCER << 1 : SEQUENCER;
    if (bits & sequencer) this.apu.clockSequencer();
    // When the bit below falls, this one changes. So has it risen?
    else if (bits & (sequencer >> 1) && this.timer.counter & sequencer) this.apu.halfStep();
  }

  read(addr: number): number {
    this.tick();
    if ((addr & 0xff00) === 0xfe00) this.ppu.oamBug(OamAccess.Read);
    return this.load(addr);
  }

  readAndCount(addr: number): number {
    this.tick();
    if ((addr & 0xff00) === 0xfe00) this.ppu.oamBug(OamAccess.ReadAndCount);
    return this.load(addr);
  }

  write(addr: number, value: number): void {
    if (addr >= 0xff40 && addr < 0xff4c && addr !== 0xff46) this.writePpu(addr, value);
    else {
      this.tick();
      if ((addr & 0xff00) === 0xfe00) this.ppu.oamBug(OamAccess.Write);
      this.store(addr, value);
    }
  }

  idle(addr: number): void {
    this.tick();
    if ((addr & 0xff00) === 0xfe00) this.ppu.oamBug(OamAccess.Write);
  }

  /**
   * A write to one of the PPU's registers. The value is on the wires during
   * the second half of the cycle, and the PPU goes on drawing meanwhile. When
   * it notices depends on the register, so let it have a look after each clock.
   */
  private writePpu(addr: number, value: number): void {
    const { ppu, apu } = this;
    this.tickCpuSide();
    if (!this.fast) {
      ppu.clock();
      if (ppu.late) ppu.finishWrite();
      ppu.clock();
      apu.clock();
      this.clock.now += 2;
      this.halfway();
    } else if (ppu.late) ppu.finishWrite();
    ppu.write(addr, value, 2);
    ppu.clock();
    if (this.fast) this.halfway();
    ppu.write(addr, value, 1);
    ppu.clock();
    ppu.write(addr, value, 0);
    apu.clock();
    this.clock.now += 2;
    if (ppu.hblank !== this.sawHBlank) this.hblankChanged();
  }

  // ---- interrupts, HALT, STOP -------------------------------------------------------

  requested(): number {
    return this.irq.requested;
  }

  enabled(): number {
    return this.irq.enabled;
  }

  pending(): number {
    return this.irq.pending();
  }

  /** The CPU's answer lasts into the next cycle. If the same interrupt is
   *  requested once more meanwhile, that gets lost (Gambatte:
   *  irq_precedence/late_m0irq_retrigger). */
  acknowledge(bit: number): void {
    this.irq.requested &= ~bit;
    if (!this.fast) this.acknowledged = bit;
  }

  /**
   * One M-cycle of HALT. Returns true if an interrupt ends it.
   *
   * The first Game Boy looks for them in the middle of the cycle, but not yet
   * in the first one. So whatever happens in the first half wakes it a cycle
   * earlier than the rest (GBMicrotest: int_*_halt_*). The Color looks at the
   * end, and then needs one more cycle to get going.
   */
  sleep(): boolean {
    this.sleeping = true;
    const awake = this.stopped ? this.sleepDeeply() : this.switching > 0 ? this.sleepWhileSwitching() : this.sleepLightly();
    if (awake) {
      this.sleeping = false;
      if (this.ppu.hblank !== this.sawHBlank) this.hblankChanged();
    }
    return awake;
  }

  private sleepLightly(): boolean {
    let awake = false;
    if (this.color) {
      this.tick();
      awake = this.irq.pending() !== 0;
      if (awake) this.tick();
    } else if (!this.asleep) {
      this.tick();
    } else {
      this.ppu.clock();
      this.ppu.clock();
      this.apu.clock();
      awake = this.irq.pending() !== 0;
      this.tickCpuSide();
      this.ppu.clock();
      this.ppu.clock();
      this.apu.clock();
      this.clock.now += 4;
    }
    this.asleep = !awake;
    return awake;
  }

  /**
   * STOP switches nearly everything off until a button is pressed. No
   * published game seems to use it for that. On the Color, after writing 1 to
   * KEY1, it is how to change the CPU's speed: the clock can't just be changed
   * under a running CPU.
   *
   * It is followed by a byte that is ignored. But if an interrupt is waiting,
   * there is none. And if a button is held already, it is a HALT.
   */
  stop(): number {
    const waiting = this.irq.pending() !== 0;
    const held = this.joypad.wires() !== 0xf;
    if (held) return waiting ? 0 : Stop.SkipByte | Stop.Sleep;

    const change = this.color && this.speedSwitch;
    if (!waiting) this.tick(); // reading the byte
    this.counterFell(this.timer.clear());
    if (change) {
      this.speedSwitch = false;
      this.fast = this.ppu.fast = !this.fast;
      // The PPU doesn't stop for this, and gets ahead by a few clocks.
      for (let i = this.fast ? 4 : 1; i > 0; i--) this.ppu.clock();
      if (waiting) return 0;
      this.switching = SPEED_SWITCH;
      return Stop.SkipByte | Stop.Sleep;
    }
    this.stopped = true;
    return waiting ? Stop.Sleep : Stop.SkipByte | Stop.Sleep;
  }

  /** While the new speed settles, the CPU sleeps, but everything else runs. */
  private sleepWhileSwitching(): boolean {
    this.tick();
    this.switching--;
    if (this.irq.pending()) this.switching = 0;
    return this.switching === 0;
  }

  /** The clock itself stands still. Only the emulator's time goes on, and so
   *  does the one in a cartridge, which has a crystal of its own. */
  private sleepDeeply(): boolean {
    for (let i = 0; i < 4; i++) this.ppu.standStill();
    this.clock.now += 4;
    if (this.joypad.wires() !== 0xf) this.stopped = false;
    return !this.stopped;
  }

  // ==========================================================================
  // DMA
  // ==========================================================================

  private stepOamDma(): void {
    if (this.dmaWait > 0 && --this.dmaWait === 0) {
      this.dmaSource = this.dmaRegister << 8;
      this.findDmaBus();
      this.dmaNext = 0;
      this.dmaBusy = true;
    }
    if (!this.dmaBusy) return;
    if (this.dmaNext === OAM_SIZE) {
      this.dmaBusy = false;
      this.dmaAddress = -1;
      return;
    }
    // The DMA doesn't know of OAM and registers. Above $E000 it finds the same
    // RAM as at $C000 (mooneye: oam_dma/sources). On the Color, it asks the
    // cartridge, which doesn't answer.
    const from = this.dmaSource + this.dmaNext;
    if (from < 0xe000) this.dmaByte = this.loadMemory(from);
    else this.dmaByte = this.color ? 0xff : this.loadMemory(from - 0x2000);
    this.dmaAddress = this.dmaNext++;
  }

  /** Now the PPU feels the DMA, and OAM gets the byte. That is in the middle of
   *  the cycle, which matters if the PPU is looking for sprites just then
   *  (Gambatte: oamdma/late_sp*). */
  private reachOam(): void {
    const { regs } = this.ppu;
    regs.dmaAddress = this.dmaAddress;
    if (this.dmaAddress >= 0) regs.oam[this.dmaAddress] = this.dmaByte;
  }

  /** On the Color, the DMA has no way to the RAM above $E000. */
  private findDmaBus(): void {
    this.dmaBus = this.color && this.dmaSource >= 0xe000 ? Lines.Cartridge : this.busOf(this.dmaSource);
  }

  /** Does the DMA keep the bus busy that this address is on? */
  private dmaConflict(addr: number): boolean {
    return addr < 0xfe00 && this.busOf(addr) === this.dmaBus;
  }

  /** Video memory has a bus of its own, and on the Color so does work RAM. */
  private busOf(addr: number): Lines {
    if (addr >= 0x8000 && addr < 0xa000) return Lines.Video;
    return this.color && addr >= 0xc000 ? Lines.Work : Lines.Cartridge;
  }

  /** The CPU reads from the bus that the DMA is using. It gets the DMA's byte. */
  private readDuringDma(): number {
    if (this.color && this.dmaBus === Lines.Video) this.disturbDma(0);
    return this.dmaByte;
  }

  /**
   * The CPU writes to the bus that the DMA is reading from. Now two chips put
   * a value on the same wires, and something of that ends up in OAM instead of
   * the byte that belongs there (Gambatte: oamdma/oamdma_src*_busypush*).
   */
  private disturbDma(value: number): void {
    const { oam } = this.ppu.regs;
    const at = this.dmaAddress;
    if (this.color) {
      if (this.dmaBus !== Lines.Work) oam[at] = this.dmaBus === Lines.Video ? 0 : value;
    } else if (this.dmaSource >= 0xc000) oam[at] &= value; // on these wires a 0 wins
    else oam[at] = value;
  }

  /**
   * HBlank has begun, and a block is due, or HBlank is over.
   *
   * While the CPU sleeps, the DMA doesn't look. If it is still HBlank when the
   * CPU wakes up, the DMA thinks that it has just begun. But if the CPU went to
   * sleep in HBlank and also wakes up in one, the DMA hasn't noticed the time
   * between (Gambatte: dma/hdma_*halt*).
   */
  private hblankChanged(): void {
    if (this.sleeping) return;
    this.sawHBlank = this.ppu.hblank;
    if (this.sawHBlank && this.inHBlank) this.blockDue = true;
  }

  /** Copying into video memory in HBlank begins right after an opcode was
   *  fetched (Mealybug: dma/hdma_timing). */
  fetched(): void {
    if (!this.blockDue) return;
    this.blockDue = false;
    this.tick();
    this.copyBlock();
  }

  /** 16 bytes, always two in four clocks. */
  private copyBlock(): void {
    const { ppu } = this;
    for (let i = 0; i < 16; i++) {
      if (this.fast || !(i & 1)) this.tick();
      const from = this.vramSource;
      // From video memory itself nothing sensible can be copied.
      const v = from >= 0x8000 && from < 0xa000 ? 0xff : this.loadMemory(from >= 0xe000 ? from - 0x4000 : from);
      ppu.writeVram(this.vramBank * 0x2000 + (this.vramTarget & 0x1fff), v);
      this.vramSource = (this.vramSource + 1) & 0xffff;
      this.vramTarget = (this.vramTarget + 1) & 0x1fff;
    }
    this.vramBlocks = (this.vramBlocks - 1) & 0x7f;
    if (this.vramBlocks === 0x7f) this.inHBlank = false;
  }

  /** HDMA5: how many blocks, and in which way. */
  private startVramDma(value: number): void {
    const stop = this.inHBlank && !(value & 0x80);
    this.vramBlocks = value & 0x7f;
    this.inHBlank = (value & 0x80) !== 0;
    if (stop) return;
    if (this.inHBlank) {
      // The first block goes at once if it is HBlank right now, or if the LCD
      // is off (SameSuite: dma/hdma_mode0, hdma_lcd_off).
      if (this.ppu.hblank || !this.ppu.on) this.blockDue = true;
      return;
    }
    this.tick();
    do this.copyBlock();
    while (this.vramBlocks !== 0x7f);
  }

  // ==========================================================================
  // Memory map
  // ==========================================================================

  /** What the CPU gets, with everything that may be in its way. */
  private load(addr: number): number {
    if (this.dmaBusy && this.dmaConflict(addr)) return this.readDuringDma();
    if (addr < 0x8000) return this.cheats.filterRead(addr, this.mapper.readRom(addr));
    if (addr < 0xa000) return this.ppu.readVram(this.vramBank * 0x2000 + addr - 0x8000);
    if (addr < 0xc000) return this.mapper.readRam(addr - 0xa000);
    if (addr < 0xfe00) return this.wram[this.wramAddress(this.mixUp(addr))];
    if (addr < 0xff00) return this.loadOam(addr);
    return this.loadRegister(addr);
  }

  /** Plain memory below $FE00, as the DMAs and debuggers see it, too. */
  private loadMemory(addr: number): number {
    if (addr < 0x8000) return this.cheats.filterRead(addr, this.mapper.readRom(addr));
    if (addr < 0xa000) return this.ppu.regs.vram[this.vramBank * 0x2000 + addr - 0x8000];
    if (addr < 0xc000) return this.mapper.readRam(addr - 0xa000);
    return this.wram[this.wramAddress(addr)];
  }

  private loadOam(addr: number): number {
    if (this.dmaBusy) return 0xff;
    if (addr < 0xfea0) return this.ppu.readOam(addr - 0xfe00);
    // Nothing is there. The first Game Boy gives 0, the last Colors repeat a
    // part of the address.
    if (!this.color) return this.ppu.readOam(0) === 0xff ? 0xff : 0;
    return (addr & 0xf0) | ((addr >> 4) & 0xf);
  }

  /**
   * Work RAM on the Color has its own wires, but one of them, A12, comes from
   * whoever has the cartridge's bus. During an OAM DMA that isn't the CPU, and
   * then $C000 and $D000 can get mixed up (Gambatte: oamdma/oamdma_*_busypopDFFF).
   */
  private mixUp(addr: number): number {
    if (!this.dmaBusy || !this.color || this.dmaBus !== Lines.Cartridge) return addr;
    return (addr & 0xefff) | (this.dmaSource & 0x1000);
  }

  private wramAddress(addr: number): number {
    return addr & 0x1000 ? this.wramBank * 0x1000 + (addr & 0xfff) : addr & 0xfff;
  }

  private store(addr: number, value: number): void {
    if (this.dmaBusy && addr < 0xff00) {
      if (addr >= 0xfe00) return;
      if (this.dmaConflict(addr)) {
        this.disturbDma(value);
        return;
      }
    }
    if (addr < 0x8000) this.mapper.writeRom(addr, value);
    else if (addr < 0xa000) this.ppu.writeVram(this.vramBank * 0x2000 + addr - 0x8000, value);
    else if (addr < 0xc000) this.mapper.writeRam(addr - 0xa000, value);
    else if (addr < 0xfe00) this.wram[this.wramAddress(this.mixUp(addr))] = value;
    else if (addr < 0xfea0) this.ppu.writeOam(addr - 0xfe00, value);
    else if (addr >= 0xff00) this.storeRegister(addr, value);
  }

  private loadRegister(addr: number): number {
    if (addr === 0xffff) return this.irq.enabled;
    if (addr >= 0xff80) return this.hram[addr - 0xff80];
    if (addr === 0xff00) return this.joypad.read();
    if (addr < 0xff03) return addr > 0xff00 ? this.serial.read(addr) : 0xff;
    if (addr < 0xff08) return addr > 0xff03 ? this.timer.read(addr) : 0xff;
    if (addr === 0xff0f) return this.irq.requested | 0xe0;
    if (addr < 0xff10) return 0xff;
    if (addr < 0xff40) return this.apu.read(addr);
    if (addr === 0xff46) return this.dmaRegister;
    if (addr < 0xff4c) return this.ppu.read(addr);
    return this.color ? this.loadColorRegister(addr) : 0xff;
  }

  private storeRegister(addr: number, value: number): void {
    if (addr === 0xffff) this.irq.enabled = value;
    else if (addr >= 0xff80) this.hram[addr - 0xff80] = value;
    else if (addr === 0xff00) this.joypad.write(value);
    else if (addr === 0xff01 || addr === 0xff02) this.serial.write(addr, value);
    else if (addr === 0xff04) this.counterFell(this.timer.clear());
    else if (addr > 0xff04 && addr < 0xff08) this.timer.write(addr, value);
    else if (addr === 0xff0f) this.irq.requested = value & 0x1f;
    else if (addr === 0xff26) {
      const watched = this.fast ? SEQUENCER << 1 : SEQUENCER;
      this.apu.switch((value & 0x80) !== 0, (this.timer.counter & watched) !== 0);
    } else if (addr >= 0xff10 && addr < 0xff40) this.apu.write(addr, value);
    else if (addr === 0xff46) {
      this.dmaRegister = value;
      this.dmaWait = 2;
    } else if (this.color && addr >= 0xff4c) this.storeColorRegister(addr, value);
  }

  // ==========================================================================
  // Registers that only the Color has
  // ==========================================================================
  //
  //   KEY1 $FF4D  bit 7: fast now; bit 0: change it at the next STOP
  //   VBK  $FF4F  bank of video memory
  //   HDMA1-HDMA5 $FF51-$FF55  DMA into video memory
  //   RP   $FF56  the infrared light at the top of the console
  //   BCPS BCPD OCPS OCPD  $FF68-$FF6B  palettes (ppu/palette.ts)
  //   OPRI $FF6C  which sprite is in front (only the boot ROM can change it)
  //   SVBK $FF70  bank of work RAM

  private loadColorRegister(addr: number): number {
    switch (addr) {
      case 0xff4f: return this.vramBank | 0xfe;
      case 0xff68: case 0xff6a: return this.ppu.readPalette(addr);
      case 0xff72: case 0xff73: return this.unknown[addr - 0xff72];
      case 0xff75: return this.unknown[3] | 0x8f;
      case 0xff76: case 0xff77: return this.apu.outputs(addr & 1);
    }
    if (this.oldGame) return 0xff;
    switch (addr) {
      case 0xff4d: return (this.fast ? 0xfe : 0x7e) | (this.speedSwitch ? 1 : 0);
      case 0xff55: return this.vramBlocks | (this.inHBlank ? 0 : 0x80);
      case 0xff56: return this.infrared | 0x3e;
      case 0xff69: case 0xff6b: return this.ppu.readPalette(addr);
      case 0xff6c: return (this.ppu.pipeline.priorityByX ? 1 : 0) | 0xfe;
      case 0xff70: return this.wramBank | 0xf8;
      case 0xff74: return this.unknown[2];
      default: return 0xff;
    }
  }

  private storeColorRegister(addr: number, value: number): void {
    switch (addr) {
      case 0xff72: case 0xff73: this.unknown[addr - 0xff72] = value; return;
      case 0xff75: this.unknown[3] = value & 0x70; return;
    }
    if (this.oldGame) return;
    switch (addr) {
      case 0xff4d: this.speedSwitch = (value & 1) !== 0; break;
      case 0xff4f: this.vramBank = value & 1; break;
      case 0xff51: this.vramSource = (value << 8) | (this.vramSource & 0xf0); break;
      case 0xff52: this.vramSource = (this.vramSource & 0xff00) | (value & 0xf0); break;
      case 0xff53: this.vramTarget = ((value & 0x1f) << 8) | (this.vramTarget & 0xf0); break;
      case 0xff54: this.vramTarget = (this.vramTarget & 0x1f00) | (value & 0xf0); break;
      case 0xff55: this.startVramDma(value); break;
      case 0xff56: this.infrared = value & 0xc1; break;
      case 0xff68: case 0xff69: case 0xff6a: case 0xff6b: this.ppu.writePalette(addr, value); break;
      case 0xff70: this.wramBank = value & 7 || 1; break;
      case 0xff74: this.unknown[2] = value; break;
    }
  }

  // ==========================================================================
  // For debuggers, plugins and cheats
  // ==========================================================================

  /**
   * Look without touching anything. Memory shows as it is, even while the CPU
   * couldn't get at it. `bank` selects the RAM bank at $D000, the video memory
   * or cartridge RAM bank; -1 is the one that is switched on.
   */
  peek(addr: number, bank = -1): number {
    if (addr >= 0xff00) return this.loadRegister(addr);
    if (addr >= 0xfea0) return 0xff;
    if (addr >= 0xfe00) return this.ppu.regs.oam[addr - 0xfe00];
    if (addr >= 0xa000 && addr < 0xc000) return this.mapper.peekRam(addr - 0xa000);
    if (bank >= 0) {
      if (addr >= 0xc000 && addr & 0x1000) return this.wram[(bank & 7 || 1) * 0x1000 + (addr & 0xfff)];
      if (addr >= 0x8000 && addr < 0xa000) return this.ppu.regs.vram[(bank & 1) * 0x2000 + addr - 0x8000];
    }
    return this.loadMemory(addr);
  }

  /** Change RAM: work RAM, HRAM or the cartridge's. */
  poke(addr: number, value: number, bank = -1): void {
    if (addr >= 0xa000 && addr < 0xc000) this.mapper.pokeRam(addr - 0xa000, value);
    else if (addr >= 0xc000 && addr < 0xfe00) {
      const at = bank >= 0 && addr & 0x1000 ? (bank & 7 || 1) * 0x1000 + (addr & 0xfff) : this.wramAddress(addr);
      this.wram[at] = value;
    } else if (addr >= 0xff80 && addr < 0xffff) this.hram[addr - 0xff80] = value;
  }

  // ---- savestate -------------------------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.wram);
    w.bytes(this.hram);
    w.bytes(this.unknown);
    for (const v of [
      this.dmaRegister, this.dmaWait, this.dmaNext, this.dmaByte, this.wramBank, this.vramBank,
      this.vramBlocks, this.infrared, this.acknowledged,
    ]) w.u8(v);
    w.i32(this.dmaAddress);
    w.u16(this.dmaSource);
    w.u16(this.vramSource);
    w.u16(this.vramTarget);
    w.u16(this.switching);
    for (const v of [
      this.fast, this.dmaBusy, this.speedSwitch, this.inHBlank, this.blockDue, this.sawHBlank, this.asleep,
      this.sleeping, this.stopped,
    ]) w.bool(v);
  }

  loadState(r: StateReader): void {
    r.bytes(this.wram);
    r.bytes(this.hram);
    r.bytes(this.unknown);
    this.dmaRegister = r.u8();
    this.dmaWait = r.u8();
    this.dmaNext = r.u8();
    this.dmaByte = r.u8();
    this.wramBank = r.u8();
    this.vramBank = r.u8();
    this.vramBlocks = r.u8();
    this.infrared = r.u8();
    this.acknowledged = r.u8();
    this.dmaAddress = r.i32();
    this.dmaSource = r.u16();
    this.findDmaBus();
    this.vramSource = r.u16();
    this.vramTarget = r.u16();
    this.switching = r.u16();
    this.fast = this.ppu.fast = r.bool();
    this.dmaBusy = r.bool();
    this.speedSwitch = r.bool();
    this.inHBlank = r.bool();
    this.blockDue = r.bool();
    this.sawHBlank = r.bool();
    this.asleep = r.bool();
    this.sleeping = r.bool();
    this.stopped = r.bool();
  }
}
