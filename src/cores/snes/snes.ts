/**
 * The SNES console (in progress — S2 stage: CPU + S-bus are real;
 * PPU renders black and the APU is silent until S3/S4).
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
import { parseSnesRom, type SnesCart } from "./cart";
import { SBus } from "./bus";
import { W65816 } from "./cpu/cpu65816";

/** SNES pad bit layout (matches the $4218 auto-read word). */
export const SnesButton = {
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

const MASTER_HZ = 21477272;

export class Snes implements Machine {
  readonly system = "snes" as const;
  readonly screenWidth = 256;
  readonly screenHeight = 224;
  readonly framebuffer: Uint32Array;
  readonly cheats = new CheatEngine();

  readonly cart: SnesCart;
  readonly bus: SBus;
  readonly cpu: W65816;

  // Until the S-DSP exists (S3), audio is silence generated at the
  // correct rate from master-clock progress, so the host's audio-paced
  // loop times frames properly.
  private sampleRate = 48000;
  private sampleCarry = 0;
  private pendingSilence = 0;
  private lastSampleMaster = 0;

  constructor(romBytes: Uint8Array) {
    this.cart = parseSnesRom(romBytes);
    this.bus = new SBus(this.cart);
    this.cpu = new W65816(this.bus);
    this.bus.attachCpu(this.cpu);
    this.framebuffer = new Uint32Array(this.screenWidth * this.screenHeight);
    this.framebuffer.fill(0xff000000);
    this.cpu.reset();
  }

  frameCount(): number {
    return this.bus.frame;
  }

  runFrame(): void {
    const frame = this.bus.frame;
    while (this.bus.frame === frame) {
      if (!this.cpu.serviceInterrupts()) this.cpu.step();
    }
    this.accountSilence();
    this.cheats.applyRamFreezes((addr, value) => this.pokeRam(addr, value));
  }

  reset(): void {
    this.cpu.reset();
  }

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

  private accountSilence(): void {
    const masters = this.bus.master - this.lastSampleMaster;
    this.lastSampleMaster = this.bus.master;
    const exact = (masters * this.sampleRate) / MASTER_HZ + this.sampleCarry;
    const n = Math.floor(exact);
    this.sampleCarry = exact - n;
    this.pendingSilence += n;
  }

  drainSamples(out: Float32Array): number {
    const n = Math.min(this.pendingSilence, out.length);
    out.fill(0, 0, n);
    this.pendingSilence = 0;
    return n;
  }

  batteryRam(): Uint8Array | null {
    return this.cart.hasBattery ? this.cart.sram : null;
  }

  parseCheatInput(input: string, label?: string): Cheat {
    // SNES Game Genie arrives with S6; raw hex codes work today:
    // "7E0019:63" (WRAM freeze) or "808123?5A:42" (ROM patch w/ compare).
    const m = /^([0-9a-fA-F]{6})(?:\?([0-9a-fA-F]{1,2}))?:([0-9a-fA-F]{1,2})$/.exec(
      input.trim(),
    );
    if (!m) throw new Error(`unrecognized SNES cheat: "${input}"`);
    const address = parseInt(m[1], 16);
    const bank = address >> 16;
    const isRam =
      bank === 0x7e || bank === 0x7f || (address & 0xffff) < 0x2000;
    return {
      source: input.trim().toUpperCase(),
      label: label || input.trim().toUpperCase(),
      enabled: true,
      address,
      value: parseInt(m[3], 16),
      compare: m[2] !== undefined ? parseInt(m[2], 16) : null,
      isRamFreeze: isRam,
    };
  }

  statusText(): string {
    return `${this.cart.mapping}${this.cart.sramSize ? " + sram" : ""}${this.cart.fastRom ? " fast" : ""}`;
  }

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    this.saveCpu(w);
    this.bus.saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    this.loadCpu(r);
    this.bus.loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
    this.lastSampleMaster = this.bus.master;
    this.pendingSilence = 0;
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
