/**
 * The console: owns every component, wires them together, and exposes
 * the API the frontend and tests drive (step, run a frame, savestates).
 *
 * Determinism contract: given the same ROM, the same reset, and the same
 * per-frame controller bytes, a Nes instance produces bit-identical
 * framebuffers and state forever. Nothing in src/cores reads wall-clock
 * time or randomness; all timing derives from clock.cpuCycles. TAS
 * replay and the savestate tests are built on this guarantee.
 */

import { Apu } from "./apu/apu";
import { Bus } from "./bus";
import { CheatEngine, type Cheat } from "../shared/cheats";
import { parseCheat } from "./cheats";
import { createMapper, type MapperOptions } from "./cart/factory";
import type { RomImage } from "./cart/ines";
import type { Clock, Mapper } from "./cart/mapper";
import { Button, Controller } from "./controller";
import { Cpu } from "./cpu/cpu";
import type { Machine } from "../machine";
import { Ppu } from "./ppu/ppu";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "../shared/serialize";

/** NES-only layout version ("NE" + a counter), checked on load, so that NES
 *  changes don't invalidate SNES states. Bump on ANY change to what the NES
 *  components serialize. */
const NES_STATE_FORMAT = 0x4e450001;

export class Nes implements Machine {
  readonly system = "nes" as const;
  readonly screenWidth = 256;
  readonly screenHeight = 240;
  readonly clock: Clock = { cpuCycles: 0 };
  readonly mapper: Mapper;
  readonly ppu: Ppu;
  readonly apu: Apu;
  readonly controllers: readonly [Controller, Controller];
  readonly bus: Bus;
  readonly cpu: Cpu;
  readonly cheats = new CheatEngine();

  constructor(
    readonly rom: RomImage,
    opts: MapperOptions = {},
  ) {
    // Build the console from its chips. The mapper comes first because the
    // PPU and the bus both read the cartridge through it.
    this.mapper = createMapper(rom, this.clock, opts);
    this.ppu = new Ppu(this.mapper);
    this.apu = new Apu();
    this.controllers = [new Controller(), new Controller()];
    this.bus = new Bus(
      this.clock,
      this.ppu,
      this.apu,
      this.mapper,
      this.controllers,
    );
    this.cpu = new Cpu(this.bus);
    this.bus.attachCpu(this.cpu);
    this.bus.cheats = this.cheats;

    // Power-on: run the CPU's 7-cycle reset sequence (the PPU/APU tick
    // along inside it — nestest's first line reads CYC:7, PPU 0,21).
    this.cpu.reset();
  }

  /** Soft reset (the console's RESET button). RAM survives. */
  reset(): void {
    this.ppu.reset();
    this.apu.reset();
    this.cpu.reset();
  }

  /** Execute one CPU instruction (or interrupt sequence). */
  stepInstruction(): void {
    this.cpu.step();
  }

  /** Run until the PPU finishes the current frame. */
  runFrame(): void {
    const frame = this.ppu.frame;
    while (this.ppu.frame === frame) {
      this.cpu.step();
    }
    // PAR-style RAM freezes re-assert their bytes once per frame.
    this.cheats.applyRamFreezes((addr, value) => {
      this.bus.ram[addr & 0x7ff] = value;
    });
  }

  /** Convenience for tests: run approximately n CPU cycles. */
  runCycles(n: number): void {
    const end = this.clock.cpuCycles + n;
    while (this.clock.cpuCycles < end) {
      this.cpu.step();
    }
  }

  /** Buttons held from now on; the game sees them when it next strobes $4016. */
  setButtons(player: number, buttons: number): void {
    this.controllers[player & 1].buttons = buttons & 0xff;
  }

  getButtons(player: number): number {
    return this.controllers[player & 1].buttons;
  }

  buttonTable(): Readonly<Record<string, number>> {
    return Button;
  }

  /** The PPU's 256x240 ABGR output, updated as each frame renders. */
  get framebuffer(): Uint32Array {
    return this.ppu.framebuffer;
  }

  /** NTSC PPU grid: 341x262 dots (minus the odd-frame skip) at 21.477272/4 MHz. */
  nominalFps(): number {
    return 60.0988;
  }

  // ---- Machine façade ---------------------------------------------------

  frameCount(): number {
    return this.ppu.frame;
  }

  peek(addr: number): number {
    return this.bus.peek(addr & 0xffff);
  }

  /** Plugin-facing write: internal RAM and cartridge PRG-RAM only. */
  pokeRam(addr: number, value: number): void {
    addr &= 0xffff;
    if (addr < 0x2000) this.bus.ram[addr & 0x7ff] = value & 0xff;
    else if (addr >= 0x6000 && addr < 0x8000) {
      this.mapper.prgRam[addr & 0x1fff] = value & 0xff;
    }
  }

  /** The plugin graphics view is a SNES-shaped (VRAM/CGRAM) capability;
   *  the NES PPU has no equivalent, so trackers fall back to text. */
  gfxView(): null {
    return null;
  }

  setSampleRate(hz: number): void {
    this.apu.setSampleRate(hz);
  }

  drainSamples(out: Float32Array): number {
    return this.apu.drainSamples(out);
  }

  /** Save RAM on the cartridge, if a battery keeps it alive. */
  batteryRam(): Uint8Array | null {
    return this.rom.battery ? this.mapper.prgRam : null;
  }

  loadBattery(saved: Uint8Array): void {
    const ram = this.batteryRam();
    if (ram?.length === saved.length) ram.set(saved);
  }

  parseCheatInput(input: string, label?: string): Cheat {
    return parseCheat(input, label);
  }

  statusText(): string {
    return `mapper ${this.rom.mapperId}`;
  }

  // ---- savestates -----------------------------------------------------------

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
    w.u32(NES_STATE_FORMAT);
    // Every chip writes its own fields. loadState() must go through them in
    // the same order.
    w.f64(this.clock.cpuCycles);
    this.cpu.saveState(w);
    this.ppu.saveState(w);
    this.apu.saveState(w);
    this.bus.saveState(w);
    this.mapper.saveState(w);
    this.controllers[0].saveState(w);
    this.controllers[1].saveState(w);
    this.cheats.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== NES_STATE_FORMAT) {
      throw new Error("this NES savestate was made by a different version of the emulator");
    }
    this.clock.cpuCycles = r.f64();
    this.cpu.loadState(r);
    this.ppu.loadState(r);
    this.apu.loadState(r);
    this.bus.loadState(r);
    this.mapper.loadState(r);
    this.controllers[0].loadState(r);
    this.controllers[1].loadState(r);
    this.cheats.loadState(r);
    r.expectEnd();
  }
}
