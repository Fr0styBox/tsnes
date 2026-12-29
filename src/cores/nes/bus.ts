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
 * late in its cycle: the last 1.9 dots of it. So we step the PPU twice,
 * start the access, step once more and finish it. That split decides which
 * PPU dot a register access "lands on", which the vbl/nmi timing test ROMs
 * measure to the dot. The APU (and its IRQ) ticks once per cycle, and the
 * CPU samples its interrupt lines at the end of every cycle — DMA stalls
 * included.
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
 * The 2A03 contains two DMA units sharing the RDY line: OAM DMA (a
 * 256-byte sprite copy triggered by $4014) and DMC DMA (single sample-
 * byte fetches). Ground rules, per the NESDev "DMA" page and verified
 * against AccuracyCoin's DMA suite:
 *
 *   - DMA can halt the CPU only on a READ cycle; write cycles make it
 *     wait (a $4014 write is followed by up to 3 more write cycles of
 *     the same instruction before the halt lands).
 *   - While halted, the 6502 core keeps re-executing its stalled read
 *     on every cycle it isn't displaced by a DMA transfer — with full
 *     side effects. A DMC DMA landing on LDA $2007 really does read
 *     $2007 three or four times (halt/dummy/alignment cycles) before
 *     the instruction's "real" read finally goes through. This is THE
 *     double-$4016-controller-read glitch.
 *   - The bus alternates "get" (even cpuCycles, DMA reads) and "put"
 *     (odd, DMA writes) cycles. OAM DMA reads on gets and writes on
 *     puts; DMC DMA's fetch takes a get. When the two collide, DMC
 *     steals the get and OAM re-aligns (the famous +2 cycles).
 *   - A DMC DMA whose reason evaporates before its halt cycle (sample
 *     disabled via $4015) still halts for one cycle, then aborts — and
 *     if the halt attempt was blocked by a write cycle, the aborted
 *     DMA never happens at all.
 */

import type { Apu } from "./apu/apu";
import type { Mapper, Clock } from "./cart/mapper";
import type { Controller } from "./controller";
import type { Cpu } from "./cpu/cpu";
import type { Ppu } from "./ppu/ppu";
import type { StateReader, StateWriter, Serializable } from "../shared/serialize";

export class Bus implements Serializable {
  readonly ram = new Uint8Array(0x800);
  /** The EXTERNAL data bus: what the traces hold between transfers.
   *  Driven by every read/write except $4015 reads (APU status never
   *  leaves the 2A03) — DMA fetches drive it too. */
  openBus = 0;
  /** The 6502 core's INTERNAL data bus: updated by every CPU-driven
   *  cycle including $4015 reads, but NOT by DMA transfers. Bit 5 of a
   *  $4015 read leaks from here (AccuracyCoin "Internal Data Bus"). */
  internalBus = 0;
  /** Bit 0 of the last $4016 write. The controllers don't see this
   *  line directly: they sample it at the end of every put cycle, so a
   *  one-cycle strobe pulse that exists only during a get cycle never
   *  strobes anything (AccuracyCoin "Controller Strobing" 3/4). */
  private strobeLine = 0;

  /** Page queued by a $4014 write; consumed at the next CPU read cycle. */
  private pendingOamDma = -1;

  /** True while the most recent CPU read was preceded by DMA stall
   *  cycles — the RDY-low signal the SH* store corruption cares about. */
  lastReadStalled = false;

  /** Cycle number of the last serial read per pad, for the "contiguous
   *  reads clock the shift register once" merge (the joypad /OE line
   *  never rises between back-to-back reads, so the 4021 sees one clock). */
  private lastPadRead = [-2, -2];
  private lastPadBit = [0, 0];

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

  /** The cycle ends (after its third PPU dot, which happens during the
   *  access): the CPU samples its interrupt lines. */
  private tickPost(): void {
    // Controllers sample the strobe line at each get→put transition —
    // the end of every get (even) cycle. A one-cycle strobe pulse that
    // exists only during a put cycle strobes nothing ("Controller
    // Strobing" 3/4).
    if ((this.clock.cpuCycles & 1) === 0) {
      const on = (this.strobeLine & 1) !== 0;
      this.controllers[0].setStrobe(on);
      this.controllers[1].setStrobe(on);
    }
    this.cpu.pollInterrupts(
      this.ppu.nmiLine(),
      this.apu.irqAsserted() || this.mapper.irqAsserted(),
    );
  }

  read(addr: number): number {
    // DMA units may only halt the CPU on a read cycle. If one wants the
    // bus now, the CPU spends stall cycles re-executing this very read
    // until the DMA lets go — then performs it once more "for real".
    this.lastReadStalled = false;
    if (this.pendingOamDma >= 0 || this.apu.dmc.dmaEngages()) {
      this.dmaStalls(addr);
      this.lastReadStalled = true;
    }
    this.tickPre();
    const v = this.transferRead(addr);
    this.driveOpenBusFromRead(addr, v);
    this.internalBus = v;
    this.tickPost();
    return v;
  }

  write(addr: number, value: number): void {
    // Write cycles ignore RDY: a due DMC halt just waits. But a DMC DMA
    // that would abort anyway (its reason vanished) never happens if a
    // write cycle blocked its halt attempt — the "1-cycle DMA" no-show.
    this.apu.dmc.dmaBlockedByWrite();
    this.tickPre();
    this.transferWrite(addr, value);
    this.openBus = value; // writes always drive the bus — even $4015
    this.internalBus = value;
    this.tickPost();
  }

  // ==========================================================================
  // DMA engine
  // ==========================================================================

  /** The stalled CPU re-executing its read during a halt/alignment
   *  cycle: a full CPU-driven cycle, internal bus included. */
  private dmaRead(addr: number): number {
    this.tickPre();
    const v = this.transferRead(addr);
    this.driveOpenBusFromRead(addr, v);
    this.internalBus = v;
    this.tickPost();
    return v;
  }

  private dmaWrite(addr: number, value: number): void {
    this.tickPre();
    this.transferWrite(addr, value);
    this.openBus = value;
    this.tickPost();
  }

  /**
   * The RDY-low stretch: runs every halted cycle until all engaged DMA
   * units are done. Cycle-type rules (see header):
   *
   *   - "get" = even cpuCycles: DMC fetch (priority) or OAM read;
   *   - "put" = odd: OAM write (if it holds a latched byte);
   *   - anything else: the CPU re-executes its stalled read — this is
   *     the halt / dummy / alignment cycle, side effects included.
   *
   * The caller performs the CPU's real read after we return.
   */
  private dmaStalls(stalledAddr: number): void {
    const dmc = this.apu.dmc;
    let oamActive = false;
    let oamHalted = false;
    let oamPage = 0;
    let oamIndex = 0;
    let oamLatch = 0;
    let oamHasLatch = false;
    if (this.pendingOamDma >= 0) {
      oamActive = true;
      oamPage = this.pendingOamDma << 8;
      this.pendingOamDma = -1;
    }
    let dmcEngaged = dmc.dmaEngages();
    let dmcHaltSeen = false;
    let dmcDummySeen = false;

    for (;;) {
      // A DMC reload scheduled mid-OAM-DMA engages on its due cycle.
      if (!dmcEngaged && dmc.dmaEngages()) {
        dmcEngaged = true;
        dmcHaltSeen = false;
        dmcDummySeen = false;
      }
      if (!oamActive && !dmcEngaged) return;

      const nextIsGet = ((this.clock.cpuCycles + 1) & 1) === 0;

      if (dmcEngaged && dmcHaltSeen && dmcDummySeen && nextIsGet) {
        // DMC sample fetch — steals the get slot from OAM DMA if both
        // want it (OAM then spends the following put re-aligning).
        const v = this.dmaFetchRead(dmc.fetchAddress(), stalledAddr);
        dmc.completeFetch(v);
        dmc.dmaFinished();
        dmcEngaged = false;
        continue;
      }
      if (oamActive && oamHalted && nextIsGet && !oamHasLatch) {
        oamLatch = this.dmaFetchRead(oamPage | oamIndex, stalledAddr);
        oamHasLatch = true;
      } else if (oamActive && oamHalted && !nextIsGet && oamHasLatch) {
        this.dmaWrite(0x2004, oamLatch);
        oamHasLatch = false;
        if (++oamIndex === 256) oamActive = false;
      } else {
        // Halt or alignment cycle: the stalled CPU read re-executes.
        this.dmaRead(stalledAddr);
        oamHalted = true;
      }

      if (dmcEngaged) {
        // The DMC's halt and dummy cycles are bookkeeping — they ride
        // whatever the bus was doing (OAM traffic or CPU re-reads).
        if (!dmcHaltSeen) {
          dmcHaltSeen = true;
          // Explicit abort: the fetch's reason vanished ($4015 disable)
          // between scheduling and the halt. One stall cycle, then out.
          if (dmc.dmaAborts()) {
            dmc.dmaFinished();
            dmcEngaged = false;
          }
        } else if (!dmcDummySeen) {
          dmcDummySeen = true;
        }
      }
    }
  }

  /**
   * A DMA-driven read: the DMA unit owns the bus, so the value never
   * reaches the 6502 core's internal data bus — only the external one.
   *
   * Register activation quirk: the 6502 core still outputs the *stalled*
   * address on its pins, and the 2A03's register-decode combines the
   * core's A15-A5 with the DMA address's A4-A0. So a DMA read while the
   * CPU is parked on $4000-$401F activates register $40xx|(dma & $1F) —
   * side effects and all. On the data bus the register only drives the
   * bits it owns (D0-D4 for the pads); the rest come from whatever the
   * DMA address decodes to (usually cart ROM). $4015 activates (its
   * frame-IRQ-flag clear happens) but never drives the external bus.
   */
  private dmaFetchRead(dmaAddr: number, coreAddr: number): number {
    this.tickPre();
    let v: number;
    let external = -1; // set when the external bus carries another value
    if ((coreAddr & 0xffe0) === 0x4000) {
      const reg = 0x4000 | (dmaAddr & 0x1f);
      // Whatever the DMA address itself decodes to supplies the bits
      // the activated register doesn't drive.
      let bg = this.openBus;
      if (dmaAddr < 0x2000) bg = this.ram[dmaAddr & 0x7ff];
      else if (dmaAddr >= 0x4020) {
        const cart = this.mapper.cpuRead(dmaAddr);
        if (cart >= 0) bg = cart;
      }
      if (reg === 0x4016 || reg === 0x4017) {
        // The pad is clocked either way, but internal RAM out-drives
        // it completely, while a cart-driven byte only supplies the
        // bits the pad doesn't (APU Register Activation test 7 vs the
        // DMC bus-conflict test pin both cases).
        const pad = this.readPad(reg & 1);
        v = dmaAddr < 0x2000 ? bg : (bg & 0xe0) | (pad & 0x1f);
      } else if (reg === 0x4015) {
        // The status byte reaches the DMA over the 2A03-internal data
        // path — OAM gets the real value, bit 5 from the external byte.
        // The external bus never sees it: that carries what the DMA
        // address itself decodes to ("DMC DMA Bus Conflicts" test 2).
        v = (this.apu.readStatus() & ~0x20) | (bg & 0x20);
        external = bg;
      } else {
        v = bg; // write-only registers don't drive reads
      }
    } else if ((dmaAddr & 0xffe0) === 0x4000) {
      // The DMA address alone can't activate an APU/IO register — the
      // decode needs the CORE's A15-A5 in range. Nothing drives the bus.
      v = this.openBus;
    } else {
      this.openBus = v = this.transferRead(dmaAddr);
      this.tickPost();
      return v;
    }
    this.ppu.step();
    this.openBus = external < 0 ? v : external;
    this.tickPost();
    return v;
  }

  /**
   * Reads drive the data bus with the value transferred — except $4015:
   * the APU status register is internal to the 2A03 and never drives
   * the external bus (AccuracyCoin "Open Bus" error 7).
   */
  private driveOpenBusFromRead(addr: number, v: number): void {
    if (addr === 0x4015) return;
    this.openBus = v;
  }

  // ==========================================================================
  // Address decoding (no timing here — raw bus fabric)
  // ==========================================================================

  /**
   * One serial pad read with the /OE-merge quirk: the joypad output-
   * enable line never rises between reads on adjacent CPU cycles, so
   * the 4021 sees a single clock — the second read returns the SAME bit
   * without shifting (this is why the DMC-DMA double-$4016-read counts
   * as one controller clock).
   */
  private readPad(port: number): number {
    const contiguous = this.clock.cpuCycles === this.lastPadRead[port] + 1;
    this.lastPadRead[port] = this.clock.cpuCycles;
    if (!contiguous) this.lastPadBit[port] = this.controllers[port].read();
    return this.lastPadBit[port];
  }

  /**
   * The access itself plus the cycle's last PPU dot. PPU registers are on the
   * bus for that dot, and the CPU takes the value at its end — except for the
   * VBL flag, which $2002 samples at the start.
   */
  private transferRead(addr: number): number {
    if (addr >= 0x2000 && addr < 0x4000) {
      const reg = addr & 7;
      if (reg === 2) this.ppu.beginStatusRead();
      this.ppu.step();
      return this.ppu.readRegister(reg);
    }
    const v = this.rawRead(addr);
    this.ppu.step();
    return v;
  }

  private transferWrite(addr: number, value: number): void {
    if (addr >= 0x2000 && addr < 0x4000) {
      this.ppu.step();
      this.ppu.writeRegister(addr & 7, value);
    } else {
      this.rawWrite(addr, value);
      this.ppu.step();
    }
  }

  private rawRead(addr: number): number {
    if (addr < 0x2000) return this.ram[addr & 0x7ff];
    if (addr === 0x4016 || addr === 0x4017) {
      // Bits 4-0 come from the port (a lone pad drives only D0);
      // bits 7-5 stay open bus.
      const pad = this.readPad(addr & 1);
      return (this.openBus & 0xe0) | pad;
    }
    if (addr === 0x4015) {
      // Bit 5 leaks from the CPU's internal data bus (the status byte
      // never touches the external bus, so external open bus is wrong
      // here), the rest is APU status.
      return this.apu.readStatus() | (this.internalBus & 0x20);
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
    } else if (addr === 0x4014) {
      this.pendingOamDma = value;
    } else if (addr === 0x4016) {
      // The strobe line is wired to both ports, but the pads only see
      // it when it's sampled at the end of a put cycle (tickPost).
      this.strobeLine = value & 1;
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
    w.u8(this.internalBus);
    w.u8(this.strobeLine);
    w.i32(this.pendingOamDma);
    w.f64(this.lastPadRead[0]);
    w.f64(this.lastPadRead[1]);
    w.u8(this.lastPadBit[0]);
    w.u8(this.lastPadBit[1]);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.openBus = r.u8();
    this.internalBus = r.u8();
    this.strobeLine = r.u8();
    this.pendingOamDma = r.i32();
    this.lastPadRead[0] = r.f64();
    this.lastPadRead[1] = r.f64();
    this.lastPadBit[0] = r.u8();
    this.lastPadBit[1] = r.u8();
  }
}
