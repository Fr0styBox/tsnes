/**
 * Mapper 2 — UxROM (Mega Man, Castlevania, Contra, Metal Gear...).
 *
 * The minimal viable bank switcher: a 74161 counter latches any write to
 * $8000-$FFFF as the 16 KiB bank number for the $8000 window, while
 * $C000-$FFFF permanently shows the LAST bank (so the reset vector and
 * core engine never move). CHR is always 8 KiB of RAM the game draws
 * into at runtime — why these games have distinctive "built" title
 * screens instead of instant ones.
 *
 * Real boards have bus conflicts (the ROM also drives the data bus
 * during the write, so games AND the value with the byte at the address
 * — the famous `STA bank_table,X` idiom). Games that care already obey
 * the constraint, so emulating the conflict adds nothing here.
 */

import { Mapper } from "../mapper";

export class Uxrom extends Mapper {
  reset(): void {
    this.mapPrg16k(0, 0);
    this.mapPrg16k(1, -1);
    this.mapChr8k(0);
  }

  protected writeRegister(_addr: number, value: number): void {
    this.mapPrg16k(0, value & 0x0f);
  }
}
