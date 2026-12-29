/**
 * MBC5: up to 8 MB of ROM and 128 KB of RAM, and the only one that Nintendo
 * promised would keep up with the Game Boy Color's double speed. Pokémon
 * Yellow, Link's Awakening DX, and most later games.
 *
 *   $0000-$1FFF  RAM on, if the value is $0A (all eight bits this time)
 *   $2000-$2FFF  ROM bank at $4000, lower 8 bits
 *   $3000-$3FFF  ROM bank, bit 8
 *   $4000-$5FFF  RAM bank, 4 bits
 *
 * No special cases any more: bank 0 really is bank 0.
 *
 * Some boards have a motor, to shake the whole Game Boy: Pokémon Pinball,
 * Perfect Dark. It is wired to the highest line of the RAM bank, because the
 * chip had no pin left. A program makes it weaker by switching it on and off
 * quickly.
 *
 * Tests: mooneye emulator-only/mbc5.
 *
 * MBC5。ROM は 8 MB まで、RAM は 128 KB まで。ゲームボーイカラーの倍速モード
 * でも動くと任天堂が保証しているのは、これだけ。海外版の「ポケットモンスター
 * ピカチュウ」、「ゼルダの伝説 夢をみる島DX」など、後期のほとんどのゲームで使
 * われている。
 *
 *   $0000〜$1FFF  値が $0A なら RAM をオン（今度は 8 ビットすべてを見る）
 *   $2000〜$2FFF  $4000 の ROM バンク、下位 8 ビット
 *   $3000〜$3FFF  ROM バンクのビット 8
 *   $4000〜$5FFF  RAM のバンク、4 ビット
 *
 * 特別な場合はなくなり、バンク 0 を選べば本当にバンク 0 になる。
 *
 * ゲームボーイ全体を振動させるモーターが付いた基板もある。
 * 「ポケモンピンボール」、「Perfect Dark」。チップに空いているピンがなかった
 * ので、モーターは RAM バンクの最上位の線につながっている。プログラムは、素早く
 * オンとオフを切り替えて振動を弱くする。
 *
 * テスト: mooneye の emulator-only/mbc5。
 */

import type { StateReader, StateWriter } from "../../../shared/serialize";
import type { GameBoyRom } from "../header";
import { Mapper } from "../mapper";

export class Mbc5 extends Mapper {
  private bank = 1;

  constructor(
    rom: GameBoyRom,
    private readonly motor: boolean,
  ) {
    super(rom);
  }

  override writeRom(addr: number, value: number): void {
    switch (addr >> 12) {
      case 0: case 1: this.ramOn = value === 0x0a; break;
      case 2: this.bank = (this.bank & 0x100) | value; break;
      case 3: this.bank = (this.bank & 0xff) | ((value & 1) << 8); break;
      case 4: case 5:
        if (this.motor) this.rumble = (value & 8) !== 0;
        this.ramStart = this.ramBank(value & (this.motor ? 7 : 0xf));
        break;
    }
    this.high = this.romBank(this.bank);
  }

  override saveState(w: StateWriter): void {
    super.saveState(w);
    w.u16(this.bank);
  }

  override loadState(r: StateReader): void {
    super.loadState(r);
    this.bank = r.u16();
  }
}
