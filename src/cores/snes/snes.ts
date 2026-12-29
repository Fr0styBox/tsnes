/**
 * The SNES console: 65816 + S-bus + S-PPU + the APU computer.
 *
 * Same contracts as the NES core: deterministic, fully serializable,
 * peek never perturbs. The frame atom is the V counter wrapping.
 */

import { CheatEngine, type Cheat } from "../shared/cheats";
import type { Machine } from "../machine";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";
import { SnesApu } from "./apu/apu";
import { parseSnesRom, type SnesCart } from "./cart";
import { SBus, VBLANK_LINE } from "./bus";
import { parseSnesCheat } from "./cheats";
import { SPpu } from "./ppu/ppu";
import { W65816 } from "./cpu/cpu65816";

/** SNES pad bit layout (matches the $4218 auto-read word). */
export const SnesButton = {
  // The order is the hardware's: a pad is a shift register that sends B first
  // and R last, followed by four zero bits that identify it as a standard
  // controller. Read as one word, the first bit is the top one.
  B: 0x8000,
  Y: 0x4000,
  Select: 0x2000,
  Start: 0x1000,
  Up: 0x0800,
  Down: 0x0400,
  Left: 0x0200,
  Right: 0x0100,
  A: 0x0080,
  X: 0x0040,
  L: 0x0020,
  R: 0x0010,
} as const;

export class Snes implements Machine {
  readonly system = "snes" as const;
  readonly screenWidth = 256;
  readonly screenHeight = 224;
  readonly framebuffer: Uint32Array;
  readonly cheats = new CheatEngine();

  readonly cart: SnesCart;
  readonly bus: SBus;
  readonly cpu: W65816;
  readonly apu: SnesApu;
  readonly ppu: SPpu;

  private sampleRate = 48000;
  /** 32 kHz → host-rate linear resampler position. */
  private resamplePos = 0;
  // Master clock up to which the APU has been run.
  private apuLastMaster = 0;

  // Build the console by wiring its chips together. They know each other only
  // through these callbacks, so each can be tested alone.
  constructor(romBytes: Uint8Array) {
    this.cart = parseSnesRom(romBytes);
    this.bus = new SBus(this.cart);
    this.cpu = new W65816(this.bus);
    this.bus.attachCpu(this.cpu);
    this.apu = new SnesApu();

    // The APU is its own clock domain; it catches up to the master
    // clock whenever the CPU touches the ports and at every scanline,
    // keeping slices small and replay deterministic.
    const sync = () => {
      this.apu.catchUp(this.bus.master - this.apuLastMaster);
      this.apuLastMaster = this.bus.master;
    };
    this.bus.apuRead = (addr) => {
      sync();
      return this.apu.cpuPortRead(addr);
    };
    this.bus.apuWrite = (addr, v) => {
      sync();
      this.apu.cpuPortWrite(addr, v);
    };
    this.framebuffer = new Uint32Array(this.screenWidth * this.screenHeight);
    this.framebuffer.fill(0xff000000);

    this.ppu = new SPpu(this.framebuffer);
    // The PPU can report where the beam is ($2137). Four master clocks make
    // one dot.
    this.ppu.getCounters = () => ({ h: this.bus.hPos >> 2, v: this.bus.vLine });
    this.bus.ppuRead = (addr) => this.ppu.read(addr);
    this.bus.ppuWrite = (addr, v) => this.ppu.write(addr, v);
    // The PPU draws a whole line at a time, at the line's start. Lines 1-224
    // are visible; line 0 is drawn blank on hardware, and from VBLANK_LINE on
    // the beam returns to the top.
    this.bus.onScanline = (line) => {
      sync();
      if (line === 0) this.ppu.frameStart();
      if (line >= 1 && line < VBLANK_LINE) this.ppu.renderLine(line);
    };

    this.bus.cheats = this.cheats;
    this.cpu.reset();
  }

  frameCount(): number {
    return this.bus.frame;
  }

  /** Same 21.477272 MHz master grid as the NES: 1364x262 clocks/frame. */
  nominalFps(): number {
    return 60.0988;
  }

  /**
   * Run until the V counter wraps. Interrupts are checked between
   * instructions, as on the real chip. A frame may overshoot by the last
   * instruction; the surplus simply counts towards the next.
   */
  runFrame(): void {
    const frame = this.bus.frame;
    while (this.bus.frame === frame) {
      if (!this.cpu.serviceInterrupts()) this.cpu.step();
    }
    this.cheats.applyRamFreezes((addr, value) => this.pokeRam(addr, value));
  }

  reset(): void {
    this.apu.reset();
    this.cpu.reset();
  }

  /**
   * Buttons take effect when the game next reads the pads, normally once a
   * frame during v-blank.
   */
  setButtons(player: number, buttons: number): void {
    this.bus.pads[player & 1] = buttons & 0xffff;
  }

  getButtons(player: number): number {
    return this.bus.pads[player & 1];
  }

  buttonTable(): Readonly<Record<string, number>> {
    return SnesButton;
  }

  peek(addr: number): number {
    return this.bus.peek(addr & 0xffffff);
  }

  /** Expose VRAM/CGRAM for plugins (auto-tracker icon extraction). The
   *  game decompresses its HUD/menu tiles into VRAM itself, so reading
   *  them here works for any ROM — vanilla or a randomizer that
   *  relocated its graphics. */
  gfxView(): { vram: Uint16Array; cgram: Uint16Array } {
    return { vram: this.ppu.vram, cgram: this.ppu.cgram };
  }

  /**
   * Write for cheats and plugins: straight into memory, without costing any
   * emulated time.
   */
  pokeRam(addr: number, value: number): void {
    addr &= 0xffffff;
    const bank = addr >> 16;
    const off = addr & 0xffff;
    if (bank === 0x7e || bank === 0x7f) {
      this.bus.wram[((bank - 0x7e) << 16) | off] = value & 0xff;
    } else if (off < 0x2000 && (bank < 0x40 || (bank >= 0x80 && bank < 0xc0))) {
      this.bus.wram[off] = value & 0xff;
    } else if (this.cart.sramSize > 0) {
      // Allow direct SRAM pokes through the mapped windows.
      this.bus.write(addr, value & 0xff);
    }
  }

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
  }

  /** Drain the DSP's 32 kHz stereo stream as host-rate mono (linear
   *  resample; stereo host output is a future frontend upgrade). */
  drainSamples(out: Float32Array): number {
    const src = this.apu.dsp.out;
    const frames = this.apu.dsp.outWrite >> 1;
    if (frames === 0) return 0;
    // How far to move through the 32 kHz input for each output sample: 0.667
    // at 48 kHz.
    const step = 32000 / this.sampleRate;
    let n = 0;
    let pos = this.resamplePos;
    while (pos < frames - 1 && n < out.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      // Linear interpolation: a weighted average of the two nearest inputs.
      const mono0 = (src[i * 2] + src[i * 2 + 1]) * 0.5;
      const mono1 = (src[i * 2 + 2] + src[i * 2 + 3]) * 0.5;
      out[n++] = mono0 + (mono1 - mono0) * f;
      pos += step;
    }
    // What we overshot by carries over, so the pitch stays exact however the
    // samples are divided into calls.
    this.resamplePos = pos - (frames - 1);
    // Keep the last frame for interpolation continuity.
    src[0] = src[(frames - 1) * 2];
    src[1] = src[(frames - 1) * 2 + 1];
    this.apu.dsp.outWrite = 2;
    return n;
  }

  /**
   * Save RAM that a battery on the cartridge keeps alive; the frontend stores
   * it between sessions.
   */
  batteryRam(): Uint8Array | null {
    return this.cart.hasBattery ? this.cart.sram : null;
  }

  loadBattery(saved: Uint8Array): void {
    const ram = this.batteryRam();
    if (ram?.length === saved.length) ram.set(saved);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseSnesCheat(input, label);
  }

  statusText(): string {
    return `${this.cart.mapping}${this.cart.sramSize ? " + sram" : ""}${this.cart.fastRom ? " fast" : ""}`;
  }

  /**
   * The complete machine, chip by chip. loadState() must read the same fields
   * in the same order.
   */
  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    this.saveCpu(w);
    this.bus.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    w.f64(this.apuLastMaster);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    this.loadCpu(r);
    this.bus.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.apuLastMaster = r.f64();
    this.cheats.loadState(r);
    r.expectEnd();
    // Audio waiting to be played belongs to the timeline we just left.
    this.resamplePos = 0;
    this.apu.dsp.outWrite = 0;
  }

  private saveCpu(w: StateWriter): void {
    const c = this.cpu;
    w.u16(c.a);
    w.u16(c.x);
    w.u16(c.y);
    w.u16(c.s);
    w.u16(c.d);
    w.u8(c.dbr);
    w.u8(c.pbr);
    w.u16(c.pc);
    w.u8(c.p);
    w.bool(c.e);
    w.bool(c.waiting);
    w.bool(c.stopped);
    w.bool(c.nmiPending);
    w.bool(c.irqLine);
  }

  private loadCpu(r: StateReader): void {
    const c = this.cpu;
    c.a = r.u16();
    c.x = r.u16();
    c.y = r.u16();
    c.s = r.u16();
    c.d = r.u16();
    c.dbr = r.u8();
    c.pbr = r.u8();
    c.pc = r.u16();
    c.p = r.u8();
    c.e = r.bool();
    c.waiting = r.bool();
    c.stopped = r.bool();
    c.nmiPending = r.bool();
    c.irqLine = r.bool();
  }
}
