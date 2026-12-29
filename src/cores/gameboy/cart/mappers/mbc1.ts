/**
 * MBC1: the first one. Up to 2 MB of ROM, up to 32 KB of RAM.
 * Super Mario Land, The Legend of Zelda: Link's Awakening.
 *
 *   $0000-$1FFF  RAM on, if the lower half of the value is $A
 *   $2000-$3FFF  BANK1, 5 bits: ROM bank at $4000
 *   $4000-$5FFF  BANK2, 2 bits: more bits for the ROM, or the RAM bank
 *   $6000-$7FFF  MODE, 1 bit
 *
 * BANK1 can't be 0; the chip makes 1 of it. The idea was that bank 0 is
 * visible anyway. But the check only looks at BANK1's own five bits, so banks
 * $20, $40 and $60 can't be reached either: asking for them gives $21, $41
 * and $61. Games are laid out around that.
 *
 * BANK2 is a compromise to save pins. The chip has two output lines for it,
 * and what they are soldered to depends on the board: upper address lines of
 * a big ROM, or of a big RAM. MODE decides if they count while the CPU looks
 * at $0000-$3FFF or at RAM. With MODE = 0 they are held at 0 there.
 *
 * "Multicarts" with several games solder it differently once more. Only four
 * lines of BANK1 are connected, and BANK2 takes the place of the fifth and
 * sixth. So BANK2 selects one of four games of 256 KB, and in mode 1 also the
 * bank at $0000, for each game to find its own beginning there.
 *
 * Tests: mooneye emulator-only/mbc1.
 *
 * MBC1。最初に作られた MBC。ROM は 2 MB まで、RAM は 32 KB まで。
 * 「スーパーマリオランド」、「ゼルダの伝説 夢をみる島」。
 *
 *   $0000〜$1FFF  値の下位 4 ビットが $A なら RAM をオン
 *   $2000〜$3FFF  BANK1、5 ビット: $4000 の ROM バンク
 *   $4000〜$5FFF  BANK2、2 ビット: ROM の上位ビット、または RAM のバンク
 *   $6000〜$7FFF  MODE、1 ビット
 *
 * BANK1 は 0 にできず、チップが 1 に変える。バンク 0 はいつも見えているから、
 * という考えによる。ただ、BANK1 の 5 ビットしか調べないので、バンク $20、$40、
 * $60 も選べない。指定すると $21、$41、$61 になる。ゲームは、それに合わせて
 * データを配置している。
 *
 * BANK2 は、ピンを節約するための工夫。チップには BANK2 用の出力が 2 本あり、
 * それをどこにつなぐかは基板によって違う。大きな ROM の上位アドレス線か、大きな
 * RAM の上位アドレス線になる。CPU が $0000〜$3FFF や RAM を見ているときにも
 * BANK2 を使うかどうかは、MODE で決まる。MODE = 0 なら、そのとき 2 本とも 0 に
 * なる。
 *
 * 複数のゲームが入った「マルチカート」では、さらに配線が違う。BANK1 は 4 本だけ
 * がつながっていて、5 本目と 6 本目の位置に BANK2 が入る。そのため BANK2 は、
 * 256 KB のゲーム 4 本のうちの 1 本を選ぶ。モード 1 では $0000 のバンクも
 * 切り替わるので、どのゲームも、そこに自分の先頭を見つけられる。
 *
 * テスト: mooneye の emulator-only/mbc1。
 */

import type { StateReader, StateWriter } from "../../../shared/serialize";
import { type GameBoyRom, hasLogoAt } from "../header";
import { Mapper } from "../mapper";

export class Mbc1 extends Mapper {
  private bank1 = 1;
  private bank2 = 0;
  private mode = 0;
  /** How many lines of BANK1 are connected to the ROM.
   *  BANK1 のうち、ROM につながっている線の数。 */
  private readonly lines: number;

  constructor(rom: GameBoyRom) {
    super(rom);
    // All multicarts are 1 MB, with a game every 256 KB.
    // マルチカートはすべて 1 MB で、256 KB ごとに 1 本ずつゲームが入っている。
    const multicart = rom.bytes.length === 0x100000 && hasLogoAt(rom.bytes, 0x40000);
    this.lines = multicart ? 4 : 5;
  }

  override writeRom(addr: number, value: number): void {
    switch (addr >> 13) {
      case 0: this.ramOn = (value & 0xf) === 0xa; break;
      case 1: this.bank1 = value & 0x1f || 1; break;
      case 2: this.bank2 = value & 3; break;
      default: this.mode = value & 1;
    }
    const upper = this.bank2 << this.lines;
    this.low = this.romBank(this.mode ? upper : 0);
    this.high = this.romBank(upper | (this.bank1 & ((1 << this.lines) - 1)));
    this.ramStart = this.ramBank(this.mode ? this.bank2 : 0);
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u8(this.bank1);
    w.u8(this.bank2);
    w.u8(this.mode);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.bank1 = r.u8();
    this.bank2 = r.u8();
    this.mode = r.u8();
  }
}
