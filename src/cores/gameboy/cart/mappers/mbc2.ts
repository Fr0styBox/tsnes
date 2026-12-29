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
 *
 * MBC2。ROM は 256 KB まで。チップの中に小さな RAM があるので、基板のチップを 1
 * つ減らせる。「聖剣伝説 ファイナルファンタジー外伝」で使われている。
 *
 * RAM は 512 個で、1 個は 4 ビットしかない。上位 4 本のデータ線はつながってい
 * ないので、読むと 1 になる。$A000〜$BFFF の窓全体に、同じ内容が繰り返し
 * 見える。
 *
 * レジスタは 2 つあり、どちらも $0000〜$3FFF にある。どちらを指すかは、アドレス
 * のビット 8 で決まる。つまり、16 進数で上から 2 桁目が奇数かどうか。
 *
 *   $0000（偶数）  値の下位 4 ビットが $A なら RAM をオン
 *   $0100（奇数）  $4000 の ROM バンク、4 ビット。0 は 1 になる
 *
 * テスト: mooneye の emulator-only/mbc2。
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
