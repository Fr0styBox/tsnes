/**
 * The S-CPU bus — the 5A22's whole world outside the 65816 core.
 *
 * == Geography (banks $00-$FF, 64 KiB each) ==
 *
 *   $00-$3F  "system" banks: WRAM mirror ($0000-1FFF), PPU/APU registers
 *            ($2100-21FF), CPU/DMA registers ($4000-43FF), and cartridge
 *            ROM in the upper half ($8000-FFFF)
 *   $40-$7D  cartridge space (HiROM lives here whole-bank)
 *   $7E-$7F  the 128 KiB of work RAM
 *   $80-$FF  a mirror of the lot — except ROM here can run FAST (below)
 *
 * == Time ==
 *
 * Every CPU bus event costs master clocks by region: 6 ("fast": most
 * registers + FastROM-enabled cartridge in the top banks), 8 ("slow":
 * WRAM and normal ROM — 2.68 MHz), or 12 ("extra slow": the manual
 * joypad ports). Internal cycles are 6. On top of that the DRAM
 * refresh circuit freezes the CPU 40 clocks every scanline, and the
 * DMA controller steals whole stretches. The H/V counters tick in
 * master clocks too (1 dot = 4), which is what the IRQ timers, HDMA
 * trigger and NMI compare against — so "the raster" and "CPU time" are
 * the same clock here, exactly like the real board.
 *
 * == What lives here ==
 *
 * The 5A22 is a 65816 plus a good deal of support circuitry, and that
 * circuitry is this file: the DMA/HDMA engines, H/V IRQ timers, NMI and
 * $4210, automatic joypad reading, the multiplier/divider, the WRAM port,
 * LoROM/HiROM mapping and open bus. The PPU ($2100-$213F) and the APU's
 * mailboxes ($2140-$217F) are separate modules; the Snes class connects
 * them through the callbacks below.
 */

import type { SnesCart } from "./cart";
import type { W65816, Bus65816 } from "./cpu/cpu65816";
import type { StateReader, StateWriter } from "../shared/serialize";

// NTSC frame geometry, in master clocks.
export const MASTERS_PER_LINE = 1364;
export const LINES_PER_FRAME = 262;
/** First V-blank line with overscan off (the common case). */
export const VBLANK_LINE = 225;
/** DRAM refresh position within a line (~dot 134). */
const REFRESH_AT = 538;
/** HDMA transfer trigger position (~dot 276). */
const HDMA_AT = 1104;

export class SBus implements Bus65816 {
  readonly wram = new Uint8Array(0x20000);

  /** Master clock since power-on; hPos/vLine derive from it as we go. */
  master = 0;
  hPos = 0;
  vLine = 0;
  frame = 0;

  /** Memory Data Register — the open-bus byte. */
  mdr = 0;

  private cpu!: W65816;

  // $4200 NMITIMEN
  private nmiEnable = false;
  private irqMode = 0; // 0 none, 1 H, 2 V, 3 H+V
  private autoJoyEnable = false;
  // $4210 RDNMI flag / $4211 TIMEUP flag
  private nmiFlag = false;
  private irqFlag = false;
  private htime = 0x1ff;
  private vtime = 0x1ff;
  // $420D MEMSEL
  private fastRom = false;

  // Multiplier / divider ($4202-$4206 → $4214-$4217).
  // A small arithmetic unit, because the CPU can't multiply or divide.
  private mulA = 0xff;
  private dividend = 0xffff;
  private rdMpy = 0;
  private rdDiv = 0;

  // WRAM port address ($2181-83).
  // 17 bits: an address within the 128 KiB.
  private wramAddr = 0;

  // Manual joypad serial ($4016/$4017) + auto-joypad results.
  private joyStrobe = false;
  private joyShift = [0, 0];
  /** Live pad state, 12-bit SNES layout (set by the machine). */
  readonly pads = [0, 0];
  private autoJoy = [0, 0];

  // DMA channel registers, raw ($4300-$437F).
  private dmaRegs = new Uint8Array(0x80);
  private hdmaEnable = 0;
  // HDMA per-channel runtime state.
  // Where each channel is in its table, how many lines the current entry
  // still covers (bit 7: transfer on all of them), whether this line
  // transfers, whether the table has ended, and the data pointer in indirect
  // mode.
  private hdmaTableAddr = new Int32Array(8);
  private hdmaLineCounter = new Uint8Array(8);
  private hdmaDoTransfer = new Uint8Array(8);
  private hdmaTerminated = new Uint8Array(8);
  private hdmaIndirectAddr = new Int32Array(8);

  // Per-line one-shot latches.
  // Which of this line's events have happened already.
  private refreshDone = false;
  private hdmaDone = false;
  private irqHDone = false;

  /** Game Genie / patch intercept (wired by Snes; null = zero cost). */
  cheats: import("../shared/cheats").CheatEngine | null = null;

  /** PPU/APU register windows, connected by Snes; -1 means open bus. */
  ppuRead: (addr: number) => number = () => -1;
  ppuWrite: (addr: number, v: number) => void = () => {};
  apuRead: (addr: number) => number = () => -1;
  apuWrite: (addr: number, v: number) => void = () => {};
  /** Called at the start of every scanline (the PPU draws, the APU syncs). */
  onScanline: (line: number) => void = () => {};

  /** hPos before which tick() has nothing to do but count. 0 means
   *  "unknown": the next tick re-examines everything. */
  private nextEvent = 0;

  /** LoROM with a power-of-two image (nearly every cart): address mask
   *  for the direct ROM path in read(). -1 = use the general decoder. */
  private readonly loromMask: number;

  constructor(private cart: SnesCart) {
    const size = cart.rom.length;
    this.loromMask =
      cart.mapping === "lorom" && (size & (size - 1)) === 0 ? size - 1 : -1;
  }

  attachCpu(cpu: W65816): void {
    this.cpu = cpu;
  }

  // ==========================================================================
  // The clock: advance master time, firing positional events in order.
  // ==========================================================================

  tick(masters: number): void {
    this.hPos += masters;
    this.master += masters;
    // This runs several times per instruction, while a line only has a
    // handful of events in its 1364 clocks.
    if (this.hPos >= this.nextEvent) this.runEvents();
  }

  /** Handle whatever has become due, then work out when to look again. */
  private runEvents(): void {
    // Per-line positional events (order matters: refresh < hdma < eol).
    if (!this.refreshDone && this.hPos >= REFRESH_AT) {
      this.refreshDone = true;
      // The DRAM refresh stall: CPU frozen 40 master clocks.
      this.hPos += 40;
      this.master += 40;
    }
    if (!this.hdmaDone && this.hPos >= HDMA_AT) {
      this.hdmaDone = true;
      if (this.vLine < VBLANK_LINE) this.runHdmaLine();
    }
    if (
      !this.irqHDone &&
      (this.irqMode === 1 || this.irqMode === 3) &&
      this.hPos >= (this.htime + 1) * 4 &&
      (this.irqMode === 1 || this.vLine === this.vtime)
    ) {
      this.irqHDone = true;
      this.irqFlag = true;
      this.cpu.irqLine = true;
    }

    while (this.hPos >= MASTERS_PER_LINE) {
      this.hPos -= MASTERS_PER_LINE;
      this.refreshDone = false;
      this.hdmaDone = false;
      this.irqHDone = false;
      this.vLine++;
      if (this.vLine === LINES_PER_FRAME) {
        this.vLine = 0;
        this.frame++;
        this.hdmaInitFrame();
      }
      this.onScanline(this.vLine);

      if (this.vLine === VBLANK_LINE) {
        // V-blank begins: the NMI flag sets unconditionally; the CPU
        // only hears about it through the $4200 enable gate.
        this.nmiFlag = true;
        if (this.nmiEnable) this.cpu.nmiPending = true;
        if (this.autoJoyEnable) this.runAutoJoypad();
      } else if (this.vLine === 0) {
        this.nmiFlag = false;
      }

      // V-only IRQ fires at the start of the matching line.
      if (this.irqMode === 2 && this.vLine === this.vtime) {
        this.irqFlag = true;
        this.cpu.irqLine = true;
      }
    }

    // When is the next one? (Timer register writes reset this to 0.)
    let next = MASTERS_PER_LINE;
    if (!this.hdmaDone) next = HDMA_AT;
    if (!this.refreshDone) next = REFRESH_AT;
    if (
      !this.irqHDone &&
      (this.irqMode === 1 || (this.irqMode === 3 && this.vLine === this.vtime))
    ) {
      next = Math.min(next, (this.htime + 1) * 4);
    }
    this.nextEvent = next;
  }

  // ==========================================================================
  // Bus65816: every event advances time by its region's cost
  // ==========================================================================

  read(addr: number): number {
    // Straight to the two places nearly every access goes; the results
    // are those of speed() + dispatchRead() below.
    const bank = (addr >> 16) & 0xff;
    const off = addr & 0xffff;
    if (bank === 0x7e || bank === 0x7f) {
      this.tick(8);
      return (this.mdr = this.wram[((bank & 1) << 16) | off]);
    }
    if (off >= 0x8000) {
      if (this.loromMask >= 0) {
        this.tick(bank >= 0x80 && this.fastRom ? 6 : 8);
        const v = this.cart.rom[(((bank & 0x7f) << 15) | (off & 0x7fff)) & this.loromMask];
        return (this.mdr = this.cheats ? this.cheats.filterRead(addr, v) : v);
      }
    } else if (off < 0x2000 && (bank & 0x40) === 0) {
      this.tick(8);
      return (this.mdr = this.wram[off]);
    }

    this.tick(this.speed(addr));
    const v = this.dispatchRead(addr);
    if (v >= 0) this.mdr = v;
    return this.mdr;
  }

  write(addr: number, value: number): void {
    this.tick(this.speed(addr));
    this.mdr = value;
    this.dispatchWrite(addr, value);
  }

  idle(): void {
    this.tick(6);
  }

  /** Side-effect-free read (debugger/plugins): RAM and ROM are live,
   *  register space returns the open bus rather than poking hardware. */
  peek(addr: number): number {
    const bank = (addr >> 16) & 0xff;
    const off = addr & 0xffff;
    if (bank === 0x7e || bank === 0x7f) {
      return this.wram[((bank - 0x7e) << 16) | off];
    }
    const sys = bank < 0x40 || (bank >= 0x80 && bank < 0xc0);
    if (sys) {
      if (off < 0x2000) return this.wram[off];
      if (off < 0x6000) return this.mdr; // live registers: hands off
    }
    const v = this.cartRead(bank, off);
    return v < 0 ? this.mdr : v;
  }

  /** Master-clock cost of an access (the famous 6/8/12 map). */
  private speed(addr: number): number {
    const bank = (addr >> 16) & 0xff;
    const off = addr & 0xffff;
    if (bank >= 0x40 && bank <= 0x7f) return 8; // cart + WRAM banks
    if (bank >= 0xc0) return this.fastRom ? 6 : 8;
    // Banks $00-3F / $80-BF:
    if (off < 0x2000) return 8; // WRAM mirror
    if (off < 0x4000) return 6; // PPU/APU registers
    if (off < 0x4200) return 12; // manual joypad ($4016/$4017)
    if (off < 0x6000) return 6; // CPU/DMA registers
    if (off < 0x8000) return 8; // expansion
    return bank >= 0x80 && this.fastRom ? 6 : 8; // ROM half
  }

  // ==========================================================================
  // Address decoding
  // ==========================================================================

  /** Cartridge read honoring the mapping mode. -1 = unmapped. */
  private cartRead(bank: number, off: number): number {
    const cart = this.cart;
    if (cart.mapping === "lorom") {
      const b = bank & 0x7f;
      // SRAM window first: banks $70-$7D (mirrored at $F0-$FD), lower
      // halves. This must be decoded BEFORE the ROM mirror below —
      // these banks also satisfy its "A15 ignored above $40" test, and
      // a save chip whose reads land in ROM is exactly how a game's
      // create-file checksum verification fails (ALTTP writes the save
      // to $70:0000, reads it back, and deletes it when the sum is
      // wrong).
      if (b >= 0x70 && b <= 0x7d && off < 0x8000) {
        if (cart.sramSize === 0) return -1; // no chip wired: open bus
        return cart.sram[(((b & 0x0f) << 15) | off) % cart.sramSize];
      }
      if (off >= 0x8000 || b >= 0x40) {
        // 32 KiB pages: bank picks the page, A15 ignored.
        return cart.rom[((b << 15) | (off & 0x7fff)) % cart.rom.length];
      }
      return -1;
    }
    // HiROM/ExHiROM: 64 KiB banks at $40-7D / $C0-FF; the $00-3F upper
    // halves mirror them.
    const hb = bank & 0x7f;
    if (hb >= 0x40 && hb <= 0x7d) {
      return cart.rom[(((hb - 0x40) << 16) | off) % cart.rom.length];
    }
    if (off >= 0x8000) {
      return cart.rom[((hb << 16) | off) % cart.rom.length];
    }
    if (cart.sramSize > 0 && hb >= 0x20 && hb <= 0x3f && off >= 0x6000 && off < 0x8000) {
      return cart.sram[(((hb & 0x1f) << 13) | (off - 0x6000)) % cart.sramSize];
    }
    return -1;
  }

  private cartWrite(bank: number, off: number, v: number): void {
    const cart = this.cart;
    if (cart.sramSize === 0) return;
    if (cart.mapping === "lorom") {
      const b = bank & 0x7f;
      if (b >= 0x70 && b <= 0x7d && off < 0x8000) {
        cart.sram[(((b & 0x0f) << 15) | off) % cart.sramSize] = v;
      }
      return;
    }
    const hb = bank & 0x7f;
    if (hb >= 0x20 && hb <= 0x3f && off >= 0x6000 && off < 0x8000) {
      cart.sram[(((hb & 0x1f) << 13) | (off - 0x6000)) % cart.sramSize] = v;
    }
  }

  private dispatchRead(addr: number): number {
    const bank = (addr >> 16) & 0xff;
    const off = addr & 0xffff;

    if (bank === 0x7e || bank === 0x7f) {
      return this.wram[((bank - 0x7e) << 16) | off];
    }
    const sys = bank < 0x40 || (bank >= 0x80 && bank < 0xc0);
    if (sys) {
      if (off < 0x2000) return this.wram[off];
      if (off >= 0x2100 && off < 0x2140) return this.ppuRead(off);
      if (off >= 0x2140 && off < 0x2180) return this.apuRead(0x2140 | (off & 3));
      if (off >= 0x2180 && off <= 0x2183) return this.wramPortRead(off);
      if (off === 0x4016 || off === 0x4017) return this.joySerialRead(off);
      if (off >= 0x4200 && off < 0x4380) return this.cpuRegRead(off);
    }
    const v = this.cartRead(bank, off);
    if (v < 0 || !this.cheats) return v;
    return this.cheats.filterRead(addr, v);
  }

  private dispatchWrite(addr: number, v: number): void {
    const bank = (addr >> 16) & 0xff;
    const off = addr & 0xffff;

    if (bank === 0x7e || bank === 0x7f) {
      this.wram[((bank - 0x7e) << 16) | off] = v;
      return;
    }
    const sys = bank < 0x40 || (bank >= 0x80 && bank < 0xc0);
    if (sys) {
      if (off < 0x2000) {
        this.wram[off] = v;
        return;
      }
      if (off >= 0x2100 && off < 0x2140) return this.ppuWrite(off, v);
      if (off >= 0x2140 && off < 0x2180) return this.apuWrite(0x2140 | (off & 3), v);
      if (off >= 0x2180 && off <= 0x2183) return this.wramPortWrite(off, v);
      if (off === 0x4016) {
        this.joyStrobeWrite(v);
        return;
      }
      if (off >= 0x4200 && off < 0x4380) return this.cpuRegWrite(off, v);
    }
    this.cartWrite(bank, off, v);
  }

  // ==========================================================================
  // WRAM data port ($2180-$2183) — B-bus window into work RAM; DMA's
  // favorite way to blast WRAM.
  // ==========================================================================

  private wramPortRead(off: number): number {
    if (off === 0x2180) {
      const v = this.wram[this.wramAddr];
      this.wramAddr = (this.wramAddr + 1) & 0x1ffff;
      return v;
    }
    return -1;
  }

  private wramPortWrite(off: number, v: number): void {
    switch (off) {
      case 0x2180:
        this.wram[this.wramAddr] = v;
        this.wramAddr = (this.wramAddr + 1) & 0x1ffff;
        break;
      case 0x2181:
        this.wramAddr = (this.wramAddr & 0x1ff00) | v;
        break;
      case 0x2182:
        this.wramAddr = (this.wramAddr & 0x100ff) | (v << 8);
        break;
      case 0x2183:
        this.wramAddr = (this.wramAddr & 0x0ffff) | ((v & 1) << 16);
        break;
    }
  }

  // ==========================================================================
  // Joypads: manual serial + the auto-read the OS-era games rely on
  // ==========================================================================

  private joyStrobeWrite(v: number): void {
    const on = (v & 1) !== 0;
    if (this.joyStrobe && !on) {
      this.joyShift[0] = this.pads[0];
      this.joyShift[1] = this.pads[1];
    }
    this.joyStrobe = on;
  }

  private joySerialRead(off: number): number {
    const i = off & 1;
    let bit: number;
    if (this.joyStrobe) {
      bit = (this.pads[i] >> 15) & 1;
    } else {
      bit = (this.joyShift[i] >> 15) & 1;
      this.joyShift[i] = ((this.joyShift[i] << 1) | 1) & 0xffff;
    }
    // Bits 7-2 open bus, bit 1 = port's second data line (unused).
    return (this.mdr & 0xfc) | bit;
  }

  private runAutoJoypad(): void {
    // Hardware strobes and serially clocks both pads over ~4224 master
    // clocks during early v-blank; we model the result, and $4212 bit 0
    // reports "busy" for the duration via timestamps.
    this.autoJoy[0] = this.pads[0];
    this.autoJoy[1] = this.pads[1];
    this.joyShift[0] = this.pads[0];
    this.joyShift[1] = this.pads[1];
    this.autoJoyBusyUntil = this.master + 4224;
  }

  private autoJoyBusyUntil = 0;

  // ==========================================================================
  // CPU registers ($4200-$437F)
  // ==========================================================================

  /** Registers of the 5A22 itself. */
  private cpuRegRead(off: number): number {
    switch (off) {
      case 0x4210: {
        // RDNMI: flag + CPU version; reading clears the flag.
        const v = (this.nmiFlag ? 0x80 : 0) | 0x02 | (this.mdr & 0x70);
        this.nmiFlag = false;
        return v;
      }
      case 0x4211: {
        // TIMEUP: IRQ flag, cleared on read (this is the IRQ ack).
        const v = (this.irqFlag ? 0x80 : 0) | (this.mdr & 0x7f);
        this.irqFlag = false;
        this.cpu.irqLine = false;
        return v;
      }
      case 0x4212: {
        const vblank = this.vLine >= VBLANK_LINE;
        const hblank = this.hPos >= 1096 || this.hPos < 4;
        return (
          (vblank ? 0x80 : 0) |
          (hblank ? 0x40 : 0) |
          (this.master < this.autoJoyBusyUntil ? 0x01 : 0) |
          (this.mdr & 0x3e)
        );
      }
      case 0x4214: return this.rdDiv & 0xff;
      case 0x4215: return (this.rdDiv >> 8) & 0xff;
      case 0x4216: return this.rdMpy & 0xff;
      case 0x4217: return (this.rdMpy >> 8) & 0xff;
      case 0x4218: return this.autoJoy[0] & 0xff;
      case 0x4219: return (this.autoJoy[0] >> 8) & 0xff;
      case 0x421a: return this.autoJoy[1] & 0xff;
      case 0x421b: return (this.autoJoy[1] >> 8) & 0xff;
      case 0x421c: case 0x421d: case 0x421e: case 0x421f:
        return 0; // pads 3/4 (multitap): absent
      default:
        if (off >= 0x4300 && off < 0x4380) return this.dmaRegs[off & 0x7f];
        return -1;
    }
  }

  private cpuRegWrite(off: number, v: number): void {
    switch (off) {
      case 0x4200: {
        const wasEnabled = this.nmiEnable;
        this.nmiEnable = (v & 0x80) !== 0;
        this.irqMode = (v >> 4) & 3;
        this.nextEvent = 0;
        this.autoJoyEnable = (v & 0x01) !== 0;
        // Enabling NMI while the flag is up fires immediately (games
        // enable it mid-vblank and expect the NMI right away).
        if (!wasEnabled && this.nmiEnable && this.nmiFlag) {
          this.cpu.nmiPending = true;
        }
        if (this.irqMode === 0) {
          this.irqFlag = false;
          this.cpu.irqLine = false;
        }
        break;
      }
      case 0x4202: this.mulA = v; break;
      case 0x4203:
        // 8x8 multiply. Hardware needs 8 CPU cycles; games that read
        // early get shift-register garbage — modeled as instant (the
        // known deviation is harmless for the v1 library).
        this.rdMpy = this.mulA * v;
        break;
      case 0x4204: this.dividend = (this.dividend & 0xff00) | v; break;
      case 0x4205: this.dividend = (this.dividend & 0x00ff) | (v << 8); break;
      case 0x4206:
        // 16/8 divide (16 cycles on hardware; instant here, same note).
        if (v === 0) {
          this.rdDiv = 0xffff;
          this.rdMpy = this.dividend;
        } else {
          this.rdDiv = Math.floor(this.dividend / v);
          this.rdMpy = this.dividend % v;
        }
        break;
      case 0x4207: this.htime = (this.htime & 0x100) | v; this.nextEvent = 0; break;
      case 0x4208: this.htime = (this.htime & 0x0ff) | ((v & 1) << 8); this.nextEvent = 0; break;
      case 0x4209: this.vtime = (this.vtime & 0x100) | v; this.nextEvent = 0; break;
      case 0x420a: this.vtime = (this.vtime & 0x0ff) | ((v & 1) << 8); this.nextEvent = 0; break;
      case 0x420b: this.runGpDma(v); break;
      case 0x420c: this.hdmaEnable = v; break;
      case 0x420d: this.fastRom = (v & 1) !== 0; break;
      default:
        if (off >= 0x4300 && off < 0x4380) this.dmaRegs[off & 0x7f] = v;
        break;
    }
  }

  // ==========================================================================
  // DMA — the general-purpose blaster ($420B) and the per-line HDMA
  // ==========================================================================

  /** B-bus transfer-unit patterns by mode: offsets added to BBAD. */
  private static DMA_PATTERNS: readonly (readonly number[])[] = [
    [0], [0, 1], [0, 0], [0, 0, 1, 1],
    [0, 1, 2, 3], [0, 1, 0, 1], [0, 0], [0, 0, 1, 1],
  ];

  private dmaParam(ch: number, reg: number): number {
    return this.dmaRegs[(ch << 4) | reg];
  }

  /**
   * DMA copies between two address buses. The A-bus is the CPU's normal
   * 24-bit one; the B-bus is a second 8-bit one that only reaches
   * $2100-$21FF, where the PPU and APU ports are. A byte travels directly
   * from one to the other, never through the CPU.
   */
  private bRead(b: number): number {
    const off = 0x2100 | b;
    if (off >= 0x2140 && off < 0x2180) return this.apuRead(0x2140 | (off & 3)) & 0xff;
    if (off >= 0x2180 && off <= 0x2183) {
      const v = this.wramPortRead(off);
      return v < 0 ? this.mdr : v;
    }
    const v = this.ppuRead(off);
    return v < 0 ? this.mdr : v;
  }

  private bWrite(b: number, v: number): void {
    const off = 0x2100 | b;
    if (off >= 0x2140 && off < 0x2180) return this.apuWrite(0x2140 | (off & 3), v);
    if (off >= 0x2180 && off <= 0x2183) return this.wramPortWrite(off, v);
    this.ppuWrite(off, v);
  }

  /** A-bus read for DMA (cannot see the B-bus or DMA registers). */
  private aRead(addr: number): number {
    const v = this.dispatchRead(addr);
    return v < 0 ? this.mdr : v;
  }

  private aWrite(addr: number, v: number): void {
    this.dispatchWrite(addr, v);
  }

  /** $420B: run the enabled channels to completion, lowest first. The
   *  CPU is frozen throughout (we just burn master clocks). */
  private runGpDma(mask: number): void {
    // 8 master clocks a byte, about 2.7 MB per second. A CPU loop takes
    // several times longer.
    this.tick(8); // engine startup overhead
    for (let ch = 0; ch < 8; ch++) {
      if ((mask & (1 << ch)) === 0) continue;
      this.tick(8); // per-channel overhead

      const param = this.dmaParam(ch, 0);
      const bbad = this.dmaParam(ch, 1);
      let aAddr =
        this.dmaParam(ch, 2) |
        (this.dmaParam(ch, 3) << 8) |
        (this.dmaParam(ch, 4) << 16);
      let count = this.dmaParam(ch, 5) | (this.dmaParam(ch, 6) << 8);
      if (count === 0) count = 0x10000;

      // Control byte: bit 7 direction, bits 4-3 how the A address moves (up,
      // fixed, down), bits 2-0 the pattern. Pattern [0, 1] writes alternately
      // to two registers, as VRAM's 16-bit port needs. A fixed source fills
      // memory with one value.
      const pattern = SBus.DMA_PATTERNS[param & 7];
      const toA = (param & 0x80) !== 0;
      const step = (param & 0x08) !== 0 ? 0 : (param & 0x10) !== 0 ? -1 : 1;

      let pi = 0;
      while (count-- > 0) {
        const b = (bbad + pattern[pi]) & 0xff;
        pi = (pi + 1) % pattern.length;
        if (toA) {
          this.aWrite(aAddr, this.bRead(b));
        } else {
          this.bWrite(b, this.aRead(aAddr));
        }
        aAddr = ((aAddr + step) & 0xffff) | (aAddr & 0xff0000); // bank fixed
        this.tick(8);
      }

      // Hardware leaves the registers updated — games re-trigger.
      this.dmaRegs[(ch << 4) | 2] = aAddr & 0xff;
      this.dmaRegs[(ch << 4) | 3] = (aAddr >> 8) & 0xff;
      this.dmaRegs[(ch << 4) | 5] = 0;
      this.dmaRegs[(ch << 4) | 6] = 0;
    }
  }

  /** Frame start: latch HDMA table addresses for active channels. */
  private hdmaInitFrame(): void {
    for (let ch = 0; ch < 8; ch++) {
      this.hdmaTerminated[ch] = 0;
      this.hdmaLineCounter[ch] = 0;
      this.hdmaDoTransfer[ch] = 0;
      if ((this.hdmaEnable & (1 << ch)) !== 0) {
        this.hdmaTableAddr[ch] =
          this.dmaParam(ch, 2) |
          (this.dmaParam(ch, 3) << 8) |
          (this.dmaParam(ch, 4) << 16);
      }
    }
  }

  /**
   * One scanline's HDMA work (during h-blank of visible lines).
   *
   * HDMA changes registers between lines without the CPU: another scroll,
   * color or matrix for each line, for gradients, waves and Mode 7
   * perspective. A table in memory drives each channel. Every entry begins
   * with a count byte:
   *
   *   $00        the end, until the next frame
   *   $01-$80    write the data once, then wait that many lines
   *   $81-$FF    write new data on each of the next (count - $80) lines
   *
   * Indirect mode stores a pointer to the data instead of the data itself.
   */
  private runHdmaLine(): void {
    for (let ch = 0; ch < 8; ch++) {
      if ((this.hdmaEnable & (1 << ch)) === 0 || this.hdmaTerminated[ch]) {
        continue;
      }
      const param = this.dmaParam(ch, 0);
      const indirect = (param & 0x40) !== 0;

      if (this.hdmaLineCounter[ch] === 0) {
        // Reload: next table entry.
        const entry = this.aRead(this.hdmaTableAddr[ch]);
        this.hdmaTableAddr[ch] =
          ((this.hdmaTableAddr[ch] + 1) & 0xffff) |
          (this.hdmaTableAddr[ch] & 0xff0000);
        this.tick(8);
        if (entry === 0) {
          this.hdmaTerminated[ch] = 1;
          continue;
        }
        this.hdmaLineCounter[ch] = entry;
        this.hdmaDoTransfer[ch] = 1;
        if (indirect) {
          const lo = this.aRead(this.hdmaTableAddr[ch]);
          this.hdmaTableAddr[ch] =
            ((this.hdmaTableAddr[ch] + 1) & 0xffff) |
            (this.hdmaTableAddr[ch] & 0xff0000);
          const hi = this.aRead(this.hdmaTableAddr[ch]);
          this.hdmaTableAddr[ch] =
            ((this.hdmaTableAddr[ch] + 1) & 0xffff) |
            (this.hdmaTableAddr[ch] & 0xff0000);
          this.hdmaIndirectAddr[ch] =
            (this.dmaParam(ch, 7) << 16) | (hi << 8) | lo;
          this.tick(16);
        }
      }

      if (this.hdmaDoTransfer[ch]) {
        const bbad = this.dmaParam(ch, 1);
        const pattern = SBus.DMA_PATTERNS[param & 7];
        for (const pOff of pattern) {
          const b = (bbad + pOff) & 0xff;
          if (indirect) {
            this.bWrite(b, this.aRead(this.hdmaIndirectAddr[ch]));
            this.hdmaIndirectAddr[ch] =
              ((this.hdmaIndirectAddr[ch] + 1) & 0xffff) |
              (this.hdmaIndirectAddr[ch] & 0xff0000);
          } else {
            this.bWrite(b, this.aRead(this.hdmaTableAddr[ch]));
            this.hdmaTableAddr[ch] =
              ((this.hdmaTableAddr[ch] + 1) & 0xffff) |
              (this.hdmaTableAddr[ch] & 0xff0000);
          }
          this.tick(8);
        }
      }

      // Bit 7 survives the count, so it still says whether to transfer again.
      this.hdmaLineCounter[ch]--;
      this.hdmaDoTransfer[ch] = (this.hdmaLineCounter[ch] & 0x80) !== 0 ? 1 : 0;
      if ((this.hdmaLineCounter[ch] & 0x7f) === 0) {
        this.hdmaLineCounter[ch] = 0; // reload next line
      }
    }
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(this.wram);
    w.f64(this.master);
    w.u16(this.hPos);
    w.u16(this.vLine);
    w.u32(this.frame);
    w.u8(this.mdr);
    w.bool(this.nmiEnable);
    w.u8(this.irqMode);
    w.bool(this.autoJoyEnable);
    w.bool(this.nmiFlag);
    w.bool(this.irqFlag);
    w.u16(this.htime);
    w.u16(this.vtime);
    w.bool(this.fastRom);
    w.u8(this.mulA);
    w.u16(this.dividend);
    w.u32(this.rdMpy);
    w.u32(this.rdDiv);
    w.u32(this.wramAddr);
    w.bool(this.joyStrobe);
    w.u16(this.joyShift[0]);
    w.u16(this.joyShift[1]);
    w.u16(this.pads[0]);
    w.u16(this.pads[1]);
    w.u16(this.autoJoy[0]);
    w.u16(this.autoJoy[1]);
    w.f64(this.autoJoyBusyUntil);
    w.bytes(this.dmaRegs);
    w.u8(this.hdmaEnable);
    w.i32s(this.hdmaTableAddr);
    w.bytes(this.hdmaLineCounter);
    w.bytes(this.hdmaDoTransfer);
    w.bytes(this.hdmaTerminated);
    w.i32s(this.hdmaIndirectAddr);
    w.bool(this.refreshDone);
    w.bool(this.hdmaDone);
    w.bool(this.irqHDone);
    if (this.cart.sramSize > 0) w.bytes(this.cart.sram);
  }

  loadState(r: StateReader): void {
    r.bytes(this.wram);
    this.master = r.f64();
    this.hPos = r.u16();
    this.vLine = r.u16();
    this.frame = r.u32();
    this.mdr = r.u8();
    this.nmiEnable = r.bool();
    this.irqMode = r.u8();
    this.autoJoyEnable = r.bool();
    this.nmiFlag = r.bool();
    this.irqFlag = r.bool();
    this.htime = r.u16();
    this.vtime = r.u16();
    this.fastRom = r.bool();
    this.mulA = r.u8();
    this.dividend = r.u16();
    this.rdMpy = r.u32();
    this.rdDiv = r.u32();
    this.wramAddr = r.u32();
    this.joyStrobe = r.bool();
    this.joyShift[0] = r.u16();
    this.joyShift[1] = r.u16();
    this.pads[0] = r.u16();
    this.pads[1] = r.u16();
    this.autoJoy[0] = r.u16();
    this.autoJoy[1] = r.u16();
    this.autoJoyBusyUntil = r.f64();
    r.bytes(this.dmaRegs);
    this.hdmaEnable = r.u8();
    r.i32s(this.hdmaTableAddr);
    r.bytes(this.hdmaLineCounter);
    r.bytes(this.hdmaDoTransfer);
    r.bytes(this.hdmaTerminated);
    r.i32s(this.hdmaIndirectAddr);
    this.refreshDone = r.bool();
    this.hdmaDone = r.bool();
    this.irqHDone = r.bool();
    this.nextEvent = 0;
    if (this.cart.sramSize > 0) r.bytes(this.cart.sram);
  }
}
