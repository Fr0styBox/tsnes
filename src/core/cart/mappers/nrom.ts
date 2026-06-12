/**
 * Mapper 0 — NROM. The launch-era "no mapper" board (Super Mario Bros.,
 * Donkey Kong, Excitebike...).
 *
 * 16 or 32 KiB of PRG ROM sits at $8000-$FFFF (a 16 KiB ROM appears
 * twice), 8 KiB of CHR at $0000-$1FFF, mirroring soldered at the factory.
 * There are no registers — writes to ROM space do nothing — which makes
 * NROM the reference case: if a game misbehaves on NROM the bug is in the
 * console emulation, never the cart.
 *
 * Note: official NROM boards had no PRG RAM, but the blargg test ROMs
 * (and Family BASIC) expect RAM at $6000-$7FFF, so the base class always
 * provides it. Real hardware running those tests uses a board that has it.
 */

import { Mapper } from "../mapper";

export class Nrom extends Mapper {
  reset(): void {
    this.mapPrg16k(0, 0);
    this.mapPrg16k(1, -1); // 32K: bank 1; 16K: wraps back to bank 0
    this.mapChr8k(0);
  }

  protected writeRegister(_addr: number, _value: number): void {
    // No mapper hardware: writes to $8000+ fall on deaf ears.
  }
}
