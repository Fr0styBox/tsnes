/**
 * The console: owns every component, wires them together, and exposes
 * the API the frontend and tests drive (step, run a frame, savestates).
 *
 * Determinism contract: given the same ROM, the same reset, and the same
 * per-frame controller bytes, a Nes instance produces bit-identical
 * framebuffers and state forever. Nothing in src/core reads wall-clock
 * time or randomness; all timing derives from clock.cpuCycles. TAS
 * replay and the savestate tests are built on this guarantee.
 */

import { Apu } from "./apu/apu";
import { Bus } from "./bus";
import { CheatEngine } from "./cheats";
import { createMapper, type MapperOptions } from "./cart/factory";
import type { RomImage } from "./cart/ines";
import type { Clock, Mapper } from "./cart/mapper";
import { Controller } from "./controller";
import { Cpu } from "./cpu/cpu";
import { Ppu } from "./ppu/ppu";
import {
  readEnvelope,
  StateReader,
  StateWriter,
  writeEnvelope,
} from "./serialize";

export class Nes {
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
    // The $2002-read NMI race reaches from the PPU into the CPU's edge
    // latch; wire that one narrow channel explicitly.
    this.ppu.cancelNmi = () => this.cpu.cancelNmi();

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

  setButtons(player: 0 | 1, buttons: number): void {
    this.controllers[player].buttons = buttons & 0xff;
  }

  /** The PPU's 256x240 ABGR output, updated as each frame renders. */
  get framebuffer(): Uint32Array {
    return this.ppu.framebuffer;
  }

  // ---- savestates -----------------------------------------------------------

  saveState(): Uint8Array {
    const w = new StateWriter();
    writeEnvelope(w);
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
