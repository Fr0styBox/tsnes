/**
 * Cartridge mapper base class.
 *
 * The NES gives a cartridge two windows: the CPU's $4020-$FFFF (in
 * practice $6000-$7FFF for work/save RAM and $8000-$FFFF for program ROM)
 * and the PPU's $0000-$1FFF (pattern tables) plus control of how the
 * PPU's $2000-$2FFF nametable region maps onto the console's measly 2 KiB
 * of internal VRAM ("CIRAM"). A mapper is the cart-side hardware that
 * decides, at any instant, which physical ROM/RAM bytes those windows
 * show — from NROM's "none, what you see is what you get" to MMC3's
 * fine-grained banking plus a scanline IRQ counter.
 *
 * Emulation approach: banking is precomputed into offset tables
 * (`prgMap`: four 8 KiB CPU slots, `chrMap`: eight 1 KiB PPU slots) so
 * the per-access cost is one shift, one mask, one add — important
 * because every CHR fetch during rendering goes through here.
 */

import type { RomImage } from "./ines";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";

export const enum MirrorMode {
  Vertical,
  Horizontal,
  SingleA,
  SingleB,
  FourScreen,
}

/**
 * Which 1 KiB physical VRAM page each of the four logical nametables
 * ($2000, $2400, $2800, $2C00) shows, per mirroring mode.
 *
 * The names describe the mirror *axis*, which is the opposite of the
 * scroll direction they enable: "vertical mirroring" gives two distinct
 * nametables side by side (left/right) with top/bottom as copies — what a
 * horizontally scrolling game like Super Mario Bros. wants — while
 * "horizontal mirroring" stacks two distinct nametables vertically for
 * vertical scrollers like Ice Climber.
 */
const NT_LAYOUT: readonly (readonly number[])[] = [
  [0, 1, 0, 1], // Vertical
  [0, 0, 1, 1], // Horizontal
  [0, 0, 0, 0], // SingleA  (AxROM bank bit low)
  [1, 1, 1, 1], // SingleB  (AxROM bank bit high)
  [0, 1, 2, 3], // FourScreen (cart supplies 2 KiB extra VRAM)
];

/** Shared cycle counter, owned by Nes — lets mappers see CPU time. */
export interface Clock {
  cpuCycles: number;
}

export abstract class Mapper implements Serializable {
  readonly rom: RomImage;
  protected clock: Clock;

  /** PRG ROM offsets for the four 8 KiB slots at $8000/$A000/$C000/$E000. */
  protected prgMap = new Int32Array(4);
  /** CHR offsets for the eight 1 KiB slots at $0000..$1C00. */
  protected chrMap = new Int32Array(8);

  protected prg: Uint8Array;
  /** CHR ROM, or CHR RAM when the cart has none (chrIsRam). */
  protected chr: Uint8Array;
  protected chrIsRam: boolean;

  /** 8 KiB work/save RAM at $6000-$7FFF (battery-backed on some boards). */
  prgRam: Uint8Array;
  protected prgRamEnabled = true;

  /**
   * Console-internal VRAM (CIRAM). It lives in the NES, but its address
   * line A10 is wired through the cartridge connector, which is exactly
   * how carts control mirroring — so modelling it here keeps that logic
   * in one place. Four-screen carts add 2 KiB of their own.
   */
  protected ciram: Uint8Array;
  protected mirror: MirrorMode;

  constructor(rom: RomImage, clock: Clock) {
    this.rom = rom;
    this.clock = clock;
    this.prg = rom.prg;
    this.chrIsRam = rom.chr.length === 0;
    this.chr = this.chrIsRam ? new Uint8Array(rom.chrRamSize || 8192) : rom.chr;
    this.prgRam = new Uint8Array(Math.max(rom.prgRamSize, 8192));
    this.ciram = new Uint8Array(rom.mirroring === "fourScreen" ? 4096 : 2048);
    this.mirror =
      rom.mirroring === "fourScreen"
        ? MirrorMode.FourScreen
        : rom.mirroring === "vertical"
          ? MirrorMode.Vertical
          : MirrorMode.Horizontal;
  }

  // ---- banking helpers ----------------------------------------------------

  /** Map an 8 KiB CPU slot (0-3 → $8000/$A000/$C000/$E000). Negative banks
   *  count back from the end of ROM, e.g. -1 = last bank. */
  protected mapPrg8k(slot: number, bank: number): void {
    const count = this.prg.length >> 13;
    bank = ((bank % count) + count) % count;
    this.prgMap[slot] = bank << 13;
  }

  protected mapPrg16k(slot16: number, bank: number): void {
    this.mapPrg8k(slot16 * 2, bank * 2);
    this.mapPrg8k(slot16 * 2 + 1, bank * 2 + 1);
  }

  protected mapPrg32k(bank: number): void {
    for (let i = 0; i < 4; i++) this.mapPrg8k(i, bank * 4 + i);
  }

  protected mapChr1k(slot: number, bank: number): void {
    const count = this.chr.length >> 10;
    bank = ((bank % count) + count) % count;
    this.chrMap[slot] = bank << 10;
  }

  protected mapChr2k(slot2: number, bank: number): void {
    this.mapChr1k(slot2 * 2, bank * 2);
    this.mapChr1k(slot2 * 2 + 1, bank * 2 + 1);
  }

  protected mapChr4k(slot4: number, bank: number): void {
    for (let i = 0; i < 4; i++) this.mapChr1k(slot4 * 4 + i, bank * 4 + i);
  }

  protected mapChr8k(bank: number): void {
    for (let i = 0; i < 8; i++) this.mapChr1k(i, bank * 8 + i);
  }

  // ---- CPU bus ($4020-$FFFF window) ---------------------------------------

  /** Returns -1 for "nothing here" → the bus substitutes open-bus data. */
  cpuRead(addr: number): number {
    if (addr >= 0x8000) {
      return this.prg[this.prgMap[(addr >> 13) & 3] | (addr & 0x1fff)];
    }
    if (addr >= 0x6000) {
      return this.prgRamEnabled ? this.prgRam[addr & 0x1fff] : -1;
    }
    return -1;
  }

  cpuWrite(addr: number, value: number): void {
    if (addr >= 0x8000) {
      this.writeRegister(addr, value);
    } else if (addr >= 0x6000 && this.prgRamEnabled) {
      this.prgRam[addr & 0x1fff] = value;
    }
  }

  /** $8000-$FFFF writes hit mapper registers, not ROM. */
  protected abstract writeRegister(addr: number, value: number): void;

  // ---- PPU bus ------------------------------------------------------------

  ppuRead(addr: number): number {
    if (addr < 0x2000) {
      return this.chr[this.chrMap[addr >> 10] | (addr & 0x3ff)];
    }
    return this.ciram[this.ntIndex(addr)];
  }

  ppuWrite(addr: number, value: number): void {
    if (addr < 0x2000) {
      if (this.chrIsRam) this.chr[this.chrMap[addr >> 10] | (addr & 0x3ff)] = value;
    } else {
      this.ciram[this.ntIndex(addr)] = value;
    }
  }

  /** $2000-$3EFF → physical CIRAM offset via the active mirroring. */
  private ntIndex(addr: number): number {
    const logical = (addr >> 10) & 3;
    return (NT_LAYOUT[this.mirror][logical] << 10) | (addr & 0x3ff);
  }

  // ---- signals ------------------------------------------------------------

  /** Level of the cart's IRQ output (MMC3 and friends). */
  irqAsserted(): boolean {
    return false;
  }

  /**
   * The PPU calls this when pattern-table address line A12 rises after
   * having been low for several cycles ("filtered rise"). MMC3 clocks its
   * scanline counter off this signal; everyone else ignores it.
   */
  notifyA12Rise(): void {}

  abstract reset(): void;

  // ---- savestates ---------------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.prgRam);
    w.bytes(this.ciram);
    if (this.chrIsRam) w.bytes(this.chr);
    w.u8(this.mirror);
    w.bool(this.prgRamEnabled);
    w.i32s(this.prgMap);
    w.i32s(this.chrMap);
  }

  loadState(r: StateReader): void {
    r.bytes(this.prgRam);
    r.bytes(this.ciram);
    if (this.chrIsRam) r.bytes(this.chr);
    this.mirror = r.u8();
    this.prgRamEnabled = r.bool();
    r.i32s(this.prgMap);
    r.i32s(this.chrMap);
  }
}
