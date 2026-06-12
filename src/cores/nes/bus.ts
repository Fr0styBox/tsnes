/**
 * The CPU bus — and the metronome of the whole machine.
 *
 * == Memory map ==
 *
 *   $0000-$07FF  2 KiB internal RAM
 *   $0800-$1FFF  ...mirrored three more times (address lines just aren't
 *                wired) — the classic "$0 and $800 are the same byte"
 *   $2000-$2007  PPU registers, mirrored every 8 bytes up to $3FFF
 *   $4000-$4017  APU + I/O (controllers at $4016/7, OAM DMA at $4014)
 *   $4018-$401F  disabled test-mode registers (open bus)
 *   $4020-$FFFF  the cartridge's kingdom (mapper decides)
 *
 * == Timing ==
 *
 * Every read()/write() is one CPU cycle. NTSC master clock runs the PPU
 * exactly 3x the CPU, and hardware-wise the CPU's data transfer happens
 * late in its cycle — so we step the PPU twice, perform the access, then
 * step it once more. That 2/1 split decides which PPU dot a $2002 read
 * "lands on", which the vbl/nmi timing test ROMs measure to the dot. The
 * APU (and its IRQ) ticks once per cycle, and the CPU samples its
 * interrupt lines at the end of every cycle — DMA stalls included.
 *
 * == Open bus ==
 *
 * Nothing in a 6502 system drives the data bus on an unmapped read, so
 * the capacitance of the traces returns whatever byte was transferred
 * last. We track that byte (`openBus`); unmapped regions and partially-
 * driven registers ($4016's top bits) mix it in. Games genuinely rely on
 * this ("LDA $4016" leaving $40 in the high bits).
 *
 * == DMA ==
 *
 * The 2A03 contains a tiny DMA unit for copying 256 bytes of sprite data
 * to the PPU ($4014). It halts the CPU on its next read cycle, burns an
 * extra cycle if that lands on an odd ("put") cycle, then alternates
 * read/write for 512 cycles. The DMC sample fetch DMA (M3) rides the
 * same machinery and is responsible for the famous double-$4016-read
 * controller glitch, because the halted CPU's read gets re-executed.
 */

import type { Apu } from "./apu/apu";
import type { Mapper, Clock } from "./cart/mapper";
import type { Controller } from "./controller";
import type { Cpu } from "./cpu/cpu";
import type { Ppu } from "./ppu/ppu";
import type { StateReader, StateWriter, Serializable } from "../shared/serialize";

export class Bus implements Serializable {
  readonly ram = new Uint8Array(0x800);
  openBus = 0;

  /** Page queued by a $4014 write; consumed at the next CPU read cycle. */
  private pendingOamDma = -1;

  private cpu!: Cpu;

  constructor(
    private clock: Clock,
    private ppu: Ppu,
    private apu: Apu,
    private mapper: Mapper,
    private controllers: readonly [Controller, Controller],
  ) {}

  /** Break the construction cycle: the CPU needs the Bus and vice versa. */
  attachCpu(cpu: Cpu): void {
    this.cpu = cpu;
  }

  // ==========================================================================
  // The cycle primitive
  // ==========================================================================

  /** First 2 of 3 PPU dots + the APU cycle, before the data transfer. */
  private tickPre(): void {
    this.clock.cpuCycles++;
    this.apu.cycleParityOdd = (this.clock.cpuCycles & 1) !== 0;
    this.ppu.step();
    this.ppu.step();
    this.apu.step();
  }

  /** Final PPU dot, then let the CPU sample its interrupt lines. */
  private tickPost(): void {
    this.ppu.step();
    this.cpu.pollInterrupts(
      this.ppu.nmiLine(),
      this.apu.irqAsserted() || this.mapper.irqAsserted(),
    );
  }

  read(addr: number): number {
    // A queued OAM DMA halts the CPU at its next read cycle — all the
    // stall cycles happen first, then the read it wanted goes through.
    if (this.pendingOamDma >= 0) this.runOamDma(addr);
    // Same for a DMC sample fetch (RDY drops on read cycles only).
    if (this.apu.dmc.wantsFetch()) this.runDmcDma(addr);

    this.tickPre();
    const v = this.rawRead(addr);
    this.openBus = v;
    this.tickPost();
    return v;
  }

  write(addr: number, value: number): void {
    this.tickPre();
    this.rawWrite(addr, value);
    this.openBus = value;
    this.tickPost();
  }

  // ==========================================================================
  // OAM DMA
  // ==========================================================================

  /** A ticked read used by the DMA engine itself (no re-entrant DMA). */
  private dmaRead(addr: number): number {
    this.tickPre();
    const v = this.rawRead(addr);
    this.openBus = v;
    this.tickPost();
    return v;
  }

  private dmaWrite(addr: number, value: number): void {
    this.tickPre();
    this.rawWrite(addr, value);
    this.openBus = value;
    this.tickPost();
  }

  /** A cycle where the bus carries no externally-visible transfer. */
  private idleTick(): void {
    this.tickPre();
    this.tickPost();
  }

  /**
   * DMC sample-byte DMA: halt + alignment cycles, then the fetch.
   *
   * The halt cycle *re-executes the CPU's stalled read* — THE hardware
   * glitch behind double-clocked $4016 controller reads and double-
   * incremented $2007 reads during DMC playback (blargg's
   * dmc_dma_during_read4 measures exactly one extra read, so only the
   * halt cycle repeats it; the remaining stall cycles are internal).
   */
  private runDmcDma(stalledAddr: number): void {
    this.dmaRead(stalledAddr); // halt: the duplicated read
    this.idleTick(); // dummy
    if ((this.clock.cpuCycles & 1) !== 0) {
      this.idleTick(); // alignment to a "get" cycle
    }
    const v = this.dmaRead(this.apu.dmc.fetchAddress());
    this.apu.dmc.completeFetch(v);
  }

  private runOamDma(stalledAddr: number): void {
    const page = this.pendingOamDma << 8;
    this.pendingOamDma = -1;

    // Halt cycle: the CPU's intended read happens anyway, result unused.
    this.dmaRead(stalledAddr);
    if ((this.clock.cpuCycles & 1) === 0) {
      // DMA reads must start on a "get" cycle; burn one to align. This
      // is the difference between 513- and 514-cycle DMAs (parity
      // calibrated against blargg's 4-irq_and_dma window width).
      this.dmaRead(stalledAddr);
    }
    for (let i = 0; i < 256; i++) {
      const v = this.dmaRead(page | i);
      this.dmaWrite(0x2004, v);
    }
  }

  // ==========================================================================
  // Address decoding (no timing here — raw bus fabric)
  // ==========================================================================

  private rawRead(addr: number): number {
    if (addr < 0x2000) return this.ram[addr & 0x7ff];
    if (addr < 0x4000) return this.ppu.readRegister(addr & 7);
    if (addr === 0x4016 || addr === 0x4017) {
      // Bits 4-0 come from the port (a lone pad drives only D0);
      // bits 7-5 stay open bus.
      const pad = this.controllers[addr & 1].read();
      return (this.openBus & 0xe0) | pad;
    }
    if (addr === 0x4015) {
      // Bit 5 is open bus, the rest is APU status.
      return this.apu.readStatus() | (this.openBus & 0x20);
    }
    if (addr < 0x4020) return this.openBus; // write-only/disabled regs
    const v = this.mapper.cpuRead(addr);
    if (v < 0) return this.openBus;
    // Game Genie sits between cart and CPU: last word on every byte.
    return this.cheats ? this.cheats.filterRead(addr, v) : v;
  }

  /** Wired by Nes (optional — null means zero overhead). */
  cheats: import("../shared/cheats").CheatEngine | null = null;

  private rawWrite(addr: number, value: number): void {
    if (addr < 0x2000) {
      this.ram[addr & 0x7ff] = value;
    } else if (addr < 0x4000) {
      this.ppu.writeRegister(addr & 7, value);
    } else if (addr === 0x4014) {
      this.pendingOamDma = value;
    } else if (addr === 0x4016) {
      // The strobe line is wired to both controller ports.
      this.controllers[0].setStrobe((value & 1) !== 0);
      this.controllers[1].setStrobe((value & 1) !== 0);
    } else if (addr < 0x4018) {
      this.apu.write(addr, value);
    } else if (addr >= 0x4020) {
      this.mapper.cpuWrite(addr, value);
    }
  }

  /**
   * Side-effect-free read for tracers/debuggers: no ticks, no register
   * side effects, no open-bus update. PPU/APU registers return their
   * passive faces.
   */
  peek(addr: number): number {
    if (addr < 0x2000) return this.ram[addr & 0x7ff];
    if (addr < 0x4000) return this.openBus; // don't poke live PPU regs
    if (addr === 0x4016 || addr === 0x4017) {
      return (this.openBus & 0xe0) | this.controllers[addr & 1].peek();
    }
    if (addr === 0x4015) return this.apu.peekStatus() | (this.openBus & 0x20);
    if (addr < 0x4020) return this.openBus;
    const v = this.mapper.cpuRead(addr);
    return v < 0 ? this.openBus : v;
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u8(this.openBus);
    w.i32(this.pendingOamDma);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.openBus = r.u8();
    this.pendingOamDma = r.i32();
  }
}
