/**
 * Mapper 2: UxROM (Mega Man, Castlevania, Contra, Metal Gear...).
 *
 * A very simple bank switcher: a 74161 counter latches any write to $8000-$FFFF
 * as the 16 KiB bank number for the $8000 window, while $C000-$FFFF permanently
 * shows the last bank (so the reset vector and the core of the game never
 * move). CHR is always 8 KiB of RAM, so the game has to copy its graphics there
 * from PRG ROM before it can show them.
 *
 * Real boards have bus conflicts: the ROM also drives the data bus during the
 * write, so the board sees the AND of the value and the byte at that address.
 * Games avoid this by writing to an address that already contains the value
 * (the `STA bank_table,X` idiom). Games that care already obey the constraint,
 * so emulating the conflict adds nothing here.
 *
 * マッパー 2: UxROM（NES 版の「ロックマン」、「悪魔城ドラキュラ」、「魂斗羅」、
 * 「メタルギア」など）。
 *
 * とても単純なバンク切り替え。$8000〜$FFFF のどこかに書き込むと、74161 カウンタ
 * がその値をラッチし、$8000 の窓に見せる 16 KiB のバンクの番号にする。$C000〜
 * $FFFF にはいつも最後のバンクが見えるので、リセットベクタとゲームの中心部分は
 * 動かない。CHR は必ず 8 KiB の RAM なので、ゲームは絵を表示する前に、PRG ROM
 * からそこへコピーしておかなければならない。
 *
 * 実物の基板ではバス衝突（bus conflict）が起きる。書き込みの間も ROM が
 * データバスに値を出すので、基板には、書き込む値とそのアドレスのバイトの AND が
 * 見える。ゲームは、同じ値が入っているアドレスに書き込んでこれを避ける（`STA
 * bank_table,X` という定番の書き方）。影響を受けるゲームは最初からこの制約を
 * 守っているので、ここで衝突をエミュレートしても得るものはない。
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
