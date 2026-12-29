/**
 * The SNES sound module: SPC700 + 64 KiB of its own RAM + the S-DSP +
 * three timers + the 64-byte IPL boot ROM — a complete second computer
 * that happens to live in a games console.
 *
 * == Talking to it ==
 *
 * The S-CPU sees exactly four bytes: $2140-$2143 ("CPUIO"), which are
 * dual-ported mailboxes wired to the SPC700's $F4-$F7. Every game boots
 * the same way: the IPL ROM writes $AA/$BB to ports 0/1 ("ready"), the
 * S-CPU answers with a transfer request, and the music driver is
 * uploaded byte-by-byte with an index handshake. Our integration test
 * drives this exact protocol — if the IPL handshake works, the whole
 * machine (CPU core, RAM map, ports) works.
 *
 * == Clocks ==
 *
 * The module has its own crystal: 24.576 MHz, /24 → 1.024 MHz for the
 * SPC700; the DSP emits one stereo sample every 32 SPC cycles (32 kHz).
 * It is genuinely asynchronous to the S-CPU on real hardware; we run it
 * at the exact nominal ratio against the master clock (deterministic,
 * standard emulator practice). The bus calls catchUp() whenever the
 * S-CPU touches the ports and at every scanline, so slices stay small.
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { SDsp } from "./dsp";
import { Spc700, type BusSpc700 } from "./spc700";

/**
 * The IPL boot ROM, byte-for-byte (transcribed from snes9x/bsnes, as
 * every emulator ships it). It clears zero page, signals $AA $BB, then
 * serves the upload protocol games use to install their sound driver.
 */
// prettier-ignore
const IPL_ROM = new Uint8Array([
  0xcd, 0xef, 0xbd, 0xe8, 0x00, 0xc6, 0x1d, 0xd0,
  0xfc, 0x8f, 0xaa, 0xf4, 0x8f, 0xbb, 0xf5, 0x78,
  0xcc, 0xf4, 0xd0, 0xfb, 0x2f, 0x19, 0xeb, 0xf4,
  0xd0, 0xfc, 0x7e, 0xf4, 0xd0, 0x0b, 0xe4, 0xf5,
  0xcb, 0xf4, 0xd7, 0x00, 0xfc, 0xd0, 0xf3, 0xab,
  0x01, 0x10, 0xef, 0x7e, 0xf4, 0x10, 0xeb, 0xba,
  0xf6, 0xda, 0x00, 0xba, 0xf4, 0xc4, 0xf4, 0xdd,
  0x5d, 0xd0, 0xdb, 0x1f, 0x00, 0x00, 0xc0, 0xff,
]);

const SPC_HZ = 1024000;
const MASTER_HZ = 21477272;

export class SnesApu implements BusSpc700 {
  readonly ram = new Uint8Array(0x10000);
  readonly spc: Spc700;
  readonly dsp: SDsp;

  /**
   * Mailboxes: cpuToApu visible at SPC $F4-7, apuToCpu at $2140-3.
   *
   * Each port is two separate bytes, one per direction: a CPU never reads
   * back what it wrote, only what the other one sent.
   */
  private cpuToApu = new Uint8Array(4);
  private apuToCpu = new Uint8Array(4);

  private iplEnabled = true;
  private dspAddr = 0;

  // Timers: stage counters ÷ targets → 4-bit outputs (read clears).
  private timerEnabled = [false, false, false];
  private timerTarget = [0, 0, 0];
  private timerStage = [0, 0, 0];
  private timerOut = [0, 0, 0];
  private timerDivider = 0;

  /** SPC cycles executed and the master-clock exchange rate. */
  private spcCycles = 0;
  private masterDebt = 0; // master-clock units not yet converted
  private dspDivider = 0;

  constructor() {
    this.spc = new Spc700(this);
    this.dsp = new SDsp(this.ram);
    this.reset();
  }

  reset(): void {
    this.iplEnabled = true;
    this.cpuToApu.fill(0);
    this.apuToCpu.fill(0);
    this.spc.pc = IPL_ROM[0x3e] | (IPL_ROM[0x3f] << 8); // $FFC0
    this.spc.stopped = false;
  }

  // ==========================================================================
  // Clock exchange: the S-bus reports master time; we owe SPC cycles.
  // ==========================================================================

  /** Run the SPC700/DSP up to the given master-clock timestamp. */
  catchUp(masterDelta: number): void {
    // Converting between clocks without fractions: instead of dividing, count
    // in units of 1 / (MASTER_HZ * SPC_HZ) seconds, where both periods are
    // whole numbers. No rounding means no drift, and replays stay exact.
    this.masterDebt += masterDelta * SPC_HZ;
    // One SPC cycle costs MASTER_HZ debt-units.
    while (this.masterDebt >= MASTER_HZ) {
      this.spc.step(); // bus methods below decrement the debt per cycle
    }
  }

  /** One SPC cycle's housekeeping (timers + DSP), from the bus methods. */
  private cycle(): void {
    this.masterDebt -= MASTER_HZ;
    this.spcCycles++;

    if (++this.dspDivider >= 32) {
      this.dspDivider = 0;
      this.dsp.sample();
    }

    // Timers 0/1 tick at 8 kHz (÷128), timer 2 at 64 kHz (÷16).
    this.timerDivider = (this.timerDivider + 1) & 127;
    if ((this.timerDivider & 15) === 0) {
      if (this.timerDivider === 0) {
        this.clockTimer(0);
        this.clockTimer(1);
      }
      this.clockTimer(2);
    }
  }

  private clockTimer(i: number): void {
    if (!this.timerEnabled[i]) return;
    this.timerStage[i]++;
    const target = this.timerTarget[i] === 0 ? 256 : this.timerTarget[i];
    if (this.timerStage[i] >= target) {
      this.timerStage[i] = 0;
      this.timerOut[i] = (this.timerOut[i] + 1) & 0x0f;
    }
  }

  // ==========================================================================
  // SPC700 bus (each access = 1 SPC cycle)
  // ==========================================================================

  read(addr: number): number {
    this.cycle();
    addr &= 0xffff;
    // The boot ROM covers the last 64 bytes until the driver switches it off
    // ($F1 bit 7) to use the RAM there.
    if (addr >= 0xffc0 && this.iplEnabled) return IPL_ROM[addr & 0x3f];
    if (addr >= 0x00f0 && addr <= 0x00ff) return this.ioRead(addr);
    return this.ram[addr];
  }

  write(addr: number, value: number): void {
    this.cycle();
    addr &= 0xffff;
    // Writes land in RAM even under the IPL ROM and even for I/O regs.
    this.ram[addr] = value & 0xff;
    if (addr >= 0x00f0 && addr <= 0x00ff) this.ioWrite(addr, value & 0xff);
  }

  idle(): void {
    this.cycle();
  }

  private ioRead(addr: number): number {
    switch (addr) {
      case 0xf2: return this.dspAddr;
      case 0xf3: return this.dsp.read(this.dspAddr);
      case 0xf4: case 0xf5: case 0xf6: case 0xf7:
        return this.cpuToApu[addr - 0xf4];
      case 0xfd: case 0xfe: case 0xff: {
        const v = this.timerOut[addr - 0xfd];
        this.timerOut[addr - 0xfd] = 0; // reading clears
        return v;
      }
      default:
        return this.ram[addr];
    }
  }

  private ioWrite(addr: number, v: number): void {
    switch (addr) {
      case 0xf1: { // CONTROL
        for (let i = 0; i < 3; i++) {
          const on = (v & (1 << i)) !== 0;
          if (on && !this.timerEnabled[i]) {
            this.timerStage[i] = 0;
            this.timerOut[i] = 0;
          }
          this.timerEnabled[i] = on;
        }
        if (v & 0x10) this.cpuToApu[0] = this.cpuToApu[1] = 0;
        if (v & 0x20) this.cpuToApu[2] = this.cpuToApu[3] = 0;
        this.iplEnabled = (v & 0x80) !== 0;
        break;
      }
      case 0xf2: this.dspAddr = v; break;
      case 0xf3:
        // DSP registers mirror at $80+, but only $00-$7F are writable.
        if (this.dspAddr < 0x80) this.dsp.write(this.dspAddr, v);
        break;
      case 0xf4: case 0xf5: case 0xf6: case 0xf7:
        this.apuToCpu[addr - 0xf4] = v;
        break;
      case 0xfa: case 0xfb: case 0xfc:
        this.timerTarget[addr - 0xfa] = v;
        break;
    }
  }

  // ==========================================================================
  // S-CPU side ($2140-$2143)
  // ==========================================================================

  cpuPortRead(port: number): number {
    return this.apuToCpu[port & 3];
  }

  cpuPortWrite(port: number, v: number): void {
    this.cpuToApu[port & 3] = v & 0xff;
  }

  // ==========================================================================
  // Savestate
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u16(this.spc.pc);
    w.u8(this.spc.a);
    w.u8(this.spc.x);
    w.u8(this.spc.y);
    w.u8(this.spc.sp);
    w.u8(this.spc.psw);
    w.bool(this.spc.stopped);
    w.bytes(this.cpuToApu);
    w.bytes(this.apuToCpu);
    w.bool(this.iplEnabled);
    w.u8(this.dspAddr);
    for (let i = 0; i < 3; i++) {
      w.bool(this.timerEnabled[i]);
      w.u16(this.timerTarget[i]);
      w.u16(this.timerStage[i]);
      w.u8(this.timerOut[i]);
    }
    w.u8(this.timerDivider);
    w.f64(this.spcCycles);
    w.f64(this.masterDebt);
    w.u8(this.dspDivider);
    this.dsp.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.spc.pc = r.u16();
    this.spc.a = r.u8();
    this.spc.x = r.u8();
    this.spc.y = r.u8();
    this.spc.sp = r.u8();
    this.spc.psw = r.u8();
    this.spc.stopped = r.bool();
    r.bytes(this.cpuToApu);
    r.bytes(this.apuToCpu);
    this.iplEnabled = r.bool();
    this.dspAddr = r.u8();
    for (let i = 0; i < 3; i++) {
      this.timerEnabled[i] = r.bool();
      this.timerTarget[i] = r.u16();
      this.timerStage[i] = r.u16();
      this.timerOut[i] = r.u8();
    }
    this.timerDivider = r.u8();
    this.spcCycles = r.f64();
    this.masterDebt = r.f64();
    this.dspDivider = r.u8();
    this.dsp.loadState(r);
  }
}
