/**
 * Mapper 3 — CNROM (Arkanoid, Gradius, Ghostbusters...).
 *
 * UxROM's mirror image: PRG is fixed (16/32 KiB, no banking) and the
 * writes switch which 8 KiB CHR ROM bank the PPU sees. Good for games
 * with lots of graphics but a small engine. Same bus-conflict note as
 * UxROM applies.
 */

import { Mapper } from "../mapper";

export class Cnrom extends Mapper {
  reset(): void {
    this.mapPrg16k(0, 0);
    this.mapPrg16k(1, -1);
    this.mapChr8k(0);
  }

  protected writeRegister(_addr: number, value: number): void {
    this.mapChr8k(value & 0x03);
  }
}
