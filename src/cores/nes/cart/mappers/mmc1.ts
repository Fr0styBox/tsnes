/**
 * Mapper 1 — MMC1 (Zelda, Metroid, Mega Man 2, Final Fantasy...).
 *
 * Nintendo's first ASIC mapper talks SERIALLY: the CPU writes five times
 * to $8000-$FFFF, one bit at a time (bit 0 of each write), and on the
 * fifth write the assembled value lands in one of four registers chosen
 * by the address of that LAST write:
 *
 *   $8000-$9FFF control   — mirroring, PRG mode, CHR mode
 *   $A000-$BFFF CHR bank 0
 *   $C000-$DFFF CHR bank 1
 *   $E000-$FFFF PRG bank (+ PRG-RAM disable on bit 4)
 *
 * Writing with bit 7 set resets the shifter and forces PRG mode 3 —
 * games' init code leans on this. Two quirks worth their silicon:
 *
 *  - Writes on consecutive CPU cycles are ignored after the first; a
 *    read-modify-write like `INC $FFFF` performs two writes back-to-back
 *    and only the first counts. Games (e.g. Bill & Ted) rely on it.
 *  - PRG-RAM can be disabled entirely (bit 4 of the PRG register),
 *    which test ROMs for open bus poke at.
 */

import { Mapper, MirrorMode } from "../mapper";

export class Mmc1 extends Mapper {
  private shift = 0;
  private shiftCount = 0;
  private control = 0x0c; // PRG mode 3 at power: last bank fixed at $C000
  private chr0 = 0;
  private chr1 = 0;
  private prgReg = 0;
  private lastWriteCycle = -2;

  reset(): void {
    this.shift = 0;
    this.shiftCount = 0;
    this.control = 0x0c;
    this.chr0 = 0;
    this.chr1 = 0;
    this.prgReg = 0;
    this.apply();
  }

  protected writeRegister(addr: number, value: number): void {
    // Consecutive-cycle writes (RMW instructions' double write) ignored.
    const cycle = this.clock.cpuCycles;
    if (cycle === this.lastWriteCycle + 1) {
      this.lastWriteCycle = cycle;
      return;
    }
    this.lastWriteCycle = cycle;

    if (value & 0x80) {
      this.shift = 0;
      this.shiftCount = 0;
      this.control |= 0x0c;
      this.apply();
      return;
    }

    this.shift |= (value & 1) << this.shiftCount;
    if (++this.shiftCount < 5) return;

    const reg = (addr >> 13) & 3;
    switch (reg) {
      case 0:
        this.control = this.shift;
        break;
      case 1:
        this.chr0 = this.shift;
        break;
      case 2:
        this.chr1 = this.shift;
        break;
      case 3:
        this.prgReg = this.shift;
        break;
    }
    this.shift = 0;
    this.shiftCount = 0;
    this.apply();
  }

  /** Recompute all banking/mirroring from the four registers. */
  private apply(): void {
    switch (this.control & 3) {
      case 0: this.mirror = MirrorMode.SingleA; break;
      case 1: this.mirror = MirrorMode.SingleB; break;
      case 2: this.mirror = MirrorMode.Vertical; break;
      case 3: this.mirror = MirrorMode.Horizontal; break;
    }

    const prgMode = (this.control >> 2) & 3;
    const prgBank = this.prgReg & 0x0f;
    if (prgMode < 2) {
      // 32 KiB mode (bank number's low bit ignored).
      this.mapPrg32k(prgBank >> 1);
    } else if (prgMode === 2) {
      this.mapPrg16k(0, 0); // first bank fixed at $8000
      this.mapPrg16k(1, prgBank);
    } else {
      this.mapPrg16k(0, prgBank);
      this.mapPrg16k(1, -1); // last bank fixed at $C000
    }

    if ((this.control & 0x10) !== 0) {
      // 4 KiB CHR mode: two independent banks.
      this.mapChr4k(0, this.chr0);
      this.mapChr4k(1, this.chr1);
    } else {
      // 8 KiB mode (chr0's low bit ignored).
      this.mapChr4k(0, this.chr0 & ~1);
      this.mapChr4k(1, (this.chr0 & ~1) + 1);
    }

    this.prgRamEnabled = (this.prgReg & 0x10) === 0;
  }

  override saveState(w: Parameters<Mapper["saveState"]>[0]): void {
    super.saveState(w);
    w.u8(this.shift);
    w.u8(this.shiftCount);
    w.u8(this.control);
    w.u8(this.chr0);
    w.u8(this.chr1);
    w.u8(this.prgReg);
    w.f64(this.lastWriteCycle);
  }

  override loadState(r: Parameters<Mapper["loadState"]>[0]): void {
    super.loadState(r);
    this.shift = r.u8();
    this.shiftCount = r.u8();
    this.control = r.u8();
    this.chr0 = r.u8();
    this.chr1 = r.u8();
    this.prgReg = r.u8();
    this.lastWriteCycle = r.f64();
  }
}
