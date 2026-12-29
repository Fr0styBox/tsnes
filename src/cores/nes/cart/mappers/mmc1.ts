/**
 * Mapper 1: MMC1 (Zelda, Metroid, Mega Man 2, Final Fantasy...).
 *
 * Nintendo's first ASIC mapper is programmed serially. The CPU writes five
 * times to $8000-$FFFF, one bit at a time (bit 0 of each write). On the fifth
 * write the assembled value goes into one of four registers, chosen by the
 * address of that last write:
 *
 *   $8000-$9FFF control: mirroring, PRG mode, CHR mode
 *   $A000-$BFFF CHR bank 0
 *   $C000-$DFFF CHR bank 1
 *   $E000-$FFFF PRG bank (+ PRG-RAM disable on bit 4)
 *
 * Writing with bit 7 set resets the shifter and forces PRG mode 3. Games use
 * this in their init code. Two details matter to games and test ROMs:
 *
 * - When writes come on consecutive CPU cycles, only the first counts. A
 *   read-modify-write like `INC $FFFF` performs two writes back-to-back, so its
 *   second one is ignored. Games (e.g. Bill & Ted) rely on it.
 * - PRG-RAM can be disabled entirely (bit 4 of the PRG register), which test
 *   ROMs for open bus check.
 *
 * マッパー 1: MMC1（NES 版の「ゼルダの伝説」、「メトロイド」、「ロックマン
 * 2」、「ファイナルファンタジー」など）。
 *
 * 任天堂の最初の ASIC マッパーで、値をシリアルで受け取る。CPU は $8000〜$FFFF
 * に 5 回書き込み、1 回に 1 ビットずつ（各書き込みのビット 0）送る。5 回目の
 * 書き込みで、組み立てた値が 4 つのレジスタのどれかに入る。どれに入るかは、最後
 * の書き込みのアドレスで決まる。
 *
 *   $8000〜$9FFF コントロール: ミラーリング、PRG モード、CHR モード
 *   $A000〜$BFFF CHR バンク 0
 *   $C000〜$DFFF CHR バンク 1
 *   $E000〜$FFFF PRG バンク（ビット 4 は PRG-RAM の無効化）
 *
 * ビット 7 を 1 にして書き込むと、シフトレジスタがリセットされ、PRG モード 3 に
 * なる。ゲームは初期化のコードでこれを使う。ほかに、ゲームやテスト ROM に関わる
 * 点が 2 つある。
 *
 * - 連続した CPU サイクルの書き込みは、最初の 1 回だけが有効になる。`INC $FFFF`
 *   のようなリードモディファイライト（RMW）命令は続けて 2 回書き込むので、2 回
 *   目は無視される。これに依存するゲームがある（Bill & Ted など）。
 * - PRG-RAM は完全に無効にできる（PRG レジスタのビット 4）。オープンバスの
 *   テスト ROM がこれを調べる。
 */

import { Mapper, MirrorMode } from "../mapper";

export class Mmc1 extends Mapper {
  private shift = 0;
  private shiftCount = 0;
  private control = 0x0c; // PRG mode 3 at power: last bank fixed at $C000
                          // 電源投入時は PRG モード 3: 最後のバンクを $C000 に固定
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
    // 連続したサイクルの書き込み（RMW 命令の 2 回書き）は無視する。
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

  /** Recompute all banking/mirroring from the four registers.
   *  4 つのレジスタから、バンクとミラーリングをすべて計算し直す。 */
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
      // 32 KiB モード（バンク番号の最下位ビットは無視）。
      this.mapPrg32k(prgBank >> 1);
    } else if (prgMode === 2) {
      this.mapPrg16k(0, 0); // first bank fixed at $8000 / 最初のバンクを $8000 に固定
      this.mapPrg16k(1, prgBank);
    } else {
      this.mapPrg16k(0, prgBank);
      this.mapPrg16k(1, -1); // last bank fixed at $C000 / 最後のバンクを $C000 に固定
    }

    if ((this.control & 0x10) !== 0) {
      // 4 KiB CHR mode: two independent banks.
      // CHR の 4 KiB モード: 独立した 2 つのバンク。
      this.mapChr4k(0, this.chr0);
      this.mapChr4k(1, this.chr1);
    } else {
      // 8 KiB mode (chr0's low bit ignored).
      // 8 KiB モード（chr0 の最下位ビットは無視）。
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
