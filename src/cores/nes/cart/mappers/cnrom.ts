/**
 * Mapper 3: CNROM (Arkanoid, Gradius, Ghostbusters...).
 *
 * The reverse of UxROM: PRG is fixed (16/32 KiB, no banking), and writes switch
 * which 8 KiB CHR ROM bank the PPU sees. Good for games with lots of graphics
 * but little code. The note about bus conflicts in UxROM applies here too.
 *
 * マッパー 3: CNROM（「アルカノイド」、「グラディウス」、「ゴーストバスターズ」
 * など）。
 *
 * UxROM とは逆に、PRG は固定（16/32 KiB、切り替えなし）で、書き込みによって、
 * PPU に見える 8 KiB の CHR ROM のバンクが切り替わる。グラフィックが多く、
 * プログラムが小さいゲームに向く。UxROM に書いたバス衝突の説明は、ここにも
 * 当てはまる。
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
