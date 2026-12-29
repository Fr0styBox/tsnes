/**
 * MBC2: up to 256 KB of ROM, and a little RAM inside the chip itself, which
 * saved a chip on the board. Final Fantasy Adventure has one.
 *
 * The RAM has 512 places of only four bits. The upper four data lines aren't
 * connected, so they read as 1. It shows up again and again in the whole
 * window from $A000 to $BFFF.
 *
 * There are two registers, both at $0000-$3FFF. Bit 8 of the address says
 * which one is meant, in other words, if the third digit is odd:
 *
 *   $0000 (even)  RAM on, if the lower half of the value is $A
 *   $0100 (odd)   ROM bank at $4000, four bits, and 0 means 1
 *
 * Tests: mooneye emulator-only/mbc2.
 */

import type { GameBoyRom } from "../header";
import { Mapper } from "../mapper";

export class Mbc2 extends Mapper {
  constructor(rom: GameBoyRom) {
    super(rom, 512);
  }

  override writeRom(addr: number, value: number): void {
    if (addr >= 0x4000) return;
    if (addr & 0x100) this.high = this.romBank(value & 0xf || 1);
    else this.ramOn = (value & 0xf) === 0xa;
  }

  override readRam(addr: number): number {
    return super.readRam(addr) | 0xf0;
  }

  override writeRam(addr: number, value: number): void {
    super.writeRam(addr, value & 0xf);
  }
}
