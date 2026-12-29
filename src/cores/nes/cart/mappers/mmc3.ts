/**
 * Mapper 4: MMC3. Used by Super Mario Bros. 2 and 3, Mega Man 3-6, Kirby's
 * Adventure and many other games from the later years of the NES.
 *
 * It does two things. The first is switching memory in small pieces. There are
 * eight bank registers (R0-R7), selected through $8000 and loaded through
 * $8001. They control 2x2 KiB + 4x1 KiB of CHR and 2x8 KiB of PRG. One mode bit
 * swaps the two halves of CHR, another decides which PRG bank is fixed.
 *
 * The second is a scanline counter, although the cartridge can't see scanlines.
 * All it can watch is the PPU's address bus, so the MMC3 counts rising edges of
 * address line A12. With the usual setup (sprites at $1000, background at
 * $0000), A12 goes high for the sprite pattern fetches, in one short burst per
 * rendered line. A low-pass filter ignores the fast toggling within that burst
 * (it is in our PPU, see watchA12). Each filtered rise clocks the IRQ counter:
 * at zero it reloads from a latch, otherwise it counts down, and if it is then
 * zero and IRQs are enabled, it asserts the IRQ line. Games use this for status
 * bars and split screens, without having to keep polling the PPU.
 *
 * Chip revisions differ when the latch is 0. The common "new" MMC3 (made by
 * Sharp, and what blargg's 5-MMC3 expects) asserts the IRQ on every clock while
 * the counter stays at 0. The older one does so only when the counter goes from
 * 1 to 0. We implement the new behavior. blargg's mmc3_test_2 also has a test
 * for the old one, 6-MMC3_alt. It fails here, as it has to: no chip can pass
 * both.
 *
 * マッパー 4: MMC3。「スーパーマリオ USA」、「スーパーマリオブラザーズ 3」、
 * 「ロックマン 3」〜「6」、「星のカービィ 夢の泉の物語」など、NES 後期の多くの
 * ゲームが使っている。
 *
 * 役割は 2 つある。1 つ目はメモリを細かい単位で切り替えること。8 個の
 * バンクレジスタ（R0〜R7）があり、$8000 で選んで $8001 で値を書き込む。切り替え
 * られるのは、CHR が 2 KiB×2 と 1 KiB×4、PRG が 8 KiB×2。さらに、CHR の前半と
 * 後半を入れ替えるビットと、PRG のどのバンクを固定するかを決めるビットがある。
 *
 * 2 つ目は走査線カウンタ。ただし、カートリッジから走査線は見えない。見えるのは
 * PPU のアドレスバスだけなので、MMC3 はアドレス線 A12 の立ち上がりを数える。
 * 一般的な設定（スプライトが $1000、背景が $0000）では、A12 はスプライトの
 * パターンを読むときに、描画する走査線ごとに 1 回、短い間だけまとまって High に
 * なる。その間の細かい上下はローパスフィルタで無視する（フィルタは PPU 側に
 * ある。watchA12 を参照）。フィルタを通った立ち上がりごとに IRQ カウンタが
 * 動く。0 ならラッチから再読み込みし、そうでなければ 1 減らす。その結果が 0
 * で、IRQ が許可されていれば、IRQ 線をアサートする。ゲームはこれを使い、PPU を
 * ポーリングし続けることなく、ステータスバーや画面分割を実現している。
 *
 * ラッチが 0 のときの動作はチップの版によって違う。広く使われた「新しい」MMC3
 * （シャープ製。blargg の 5-MMC3 が想定しているもの）は、カウンタが 0 の間、
 * クロックごとに IRQ をアサートする。古い版は、カウンタが 1 から 0 になったとき
 * だけアサートする。ここでは新しい版の動作を実装している。blargg の mmc3_test_2
 * には古い版のテスト（6-MMC3_alt）もあり、ここでは失敗するが、それで正しい。
 * 両方に通るチップは存在しない。
 */

import { Mapper, MirrorMode } from "../mapper";
import type { Clock } from "../mapper";
import type { RomImage } from "../ines";

export class Mmc3 extends Mapper {
  private bankSelect = 0;
  private banks = new Int32Array(8); // R0-R7
  private ramProtect = 0;

  private irqLatch = 0;
  private irqCounter = 0;
  private irqReload = false;
  private irqEnabled = false;
  private irqLine = false;

  /** True for the older revision (roughly the MMC3A), where only a change from
   *  1 to 0 raises an IRQ.
   *  古い版（おおよそ MMC3A）の動作にするなら true。カウンタが 1 から 0 に
   *  なったときだけ IRQ が起きる。 */
  constructor(rom: RomImage, clock: Clock, private altIrq = false) {
    super(rom, clock);
  }

  reset(): void {
    this.bankSelect = 0;
    this.banks.fill(0);
    this.banks[6] = 0;
    this.banks[7] = 1;
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReload = false;
    this.irqEnabled = false;
    this.irqLine = false;
    this.apply();
  }

  // Eight registers in four pairs. The chip only looks at address bits 14, 13
  // and 0, so every even or odd address within an 8 KiB range reaches the
  // same one.
  // 8 個のレジスタが 2 個ずつ 4 組になっている。チップが見るのはアドレスの
  // ビット 14、13、0 だけなので、8 KiB の範囲内なら、どの偶数アドレスも
  // （あるいはどの奇数アドレスも）同じレジスタにつながる。
  protected writeRegister(addr: number, value: number): void {
    const odd = (addr & 1) !== 0;
    switch (addr & 0xe000) {
      case 0x8000:
        if (!odd) this.bankSelect = value;
        else this.banks[this.bankSelect & 7] = value;
        this.apply();
        break;
      case 0xa000:
        if (!odd) {
          // Hard-wired four-screen boards ignore this.
          // 4 画面分の VRAM を持つ基板は配線が固定なので、この設定を無視する。
          if (this.mirror !== MirrorMode.FourScreen) {
            this.mirror = value & 1 ? MirrorMode.Horizontal : MirrorMode.Vertical;
          }
        } else {
          this.ramProtect = value;
          this.prgRamEnabled = (value & 0x80) !== 0;
        }
        break;
      case 0xc000:
        if (!odd) this.irqLatch = value;
        else this.irqReload = true; // counter reloads on its next clock
                                    // カウンタは次のクロックで再読み込みされる
        break;
      case 0xe000:
        if (!odd) {
          this.irqEnabled = false;
          this.irqLine = false; // acknowledge / IRQ を取り下げる
        } else {
          this.irqEnabled = true;
        }
        break;
    }
  }

  override cpuWrite(addr: number, value: number): void {
    if (addr >= 0x6000 && addr < 0x8000) {
      // Write-protect bit on top of the base class's enable.
      // 基底クラスの許可ビットに加えて、書き込み禁止ビットも調べる。
      if (this.prgRamEnabled && (this.ramProtect & 0x40) === 0) {
        this.prgRam[addr & 0x1fff] = value;
      }
      return;
    }
    super.cpuWrite(addr, value);
  }

  // Turn the bank registers into the actual memory map. Negative numbers
  // count from the end of the ROM: the last bank always stays in place
  // because it holds the reset and interrupt vectors.
  // バンクレジスタの値を実際のメモリマップに反映する。負の数は ROM の末尾から
  // 数える。最後のバンクには、リセットと割り込みのベクタがあるので、常に同じ
  // 場所に置かれる。
  private apply(): void {
    const chrInvert = (this.bankSelect & 0x80) !== 0 ? 4 : 0;
    // R0/R1 are 2 KiB banks (low bit ignored); R2-R5 are 1 KiB.
    // R0 と R1 は 2 KiB のバンク（最下位ビットは無視）、R2〜R5 は 1 KiB の
    // バンク。
    this.mapChr1k(0 ^ chrInvert, this.banks[0] & ~1);
    this.mapChr1k(1 ^ chrInvert, (this.banks[0] & ~1) | 1);
    this.mapChr1k(2 ^ chrInvert, this.banks[1] & ~1);
    this.mapChr1k(3 ^ chrInvert, (this.banks[1] & ~1) | 1);
    this.mapChr1k(4 ^ chrInvert, this.banks[2]);
    this.mapChr1k(5 ^ chrInvert, this.banks[3]);
    this.mapChr1k(6 ^ chrInvert, this.banks[4]);
    this.mapChr1k(7 ^ chrInvert, this.banks[5]);

    if ((this.bankSelect & 0x40) === 0) {
      this.mapPrg8k(0, this.banks[6]);
      this.mapPrg8k(1, this.banks[7]);
      this.mapPrg8k(2, -2);
      this.mapPrg8k(3, -1);
    } else {
      this.mapPrg8k(0, -2);
      this.mapPrg8k(1, this.banks[7]);
      this.mapPrg8k(2, this.banks[6]);
      this.mapPrg8k(3, -1);
    }
  }

  override notifyA12Rise(): void {
    const wasZero = this.irqCounter === 0;
    if (wasZero || this.irqReload) {
      this.irqCounter = this.irqLatch;
      this.irqReload = false;
    } else {
      this.irqCounter--;
    }

    const fire = this.altIrq
      ? this.irqCounter === 0 && !wasZero // old rev: 1→0 transitions only / 旧版: 1→0 の変化のときだけ
      : this.irqCounter === 0; // new rev: every clock at zero / 新版: 0 の間はクロックごとに
    if (fire && this.irqEnabled) this.irqLine = true;
  }

  // The IRQ line stays active until the game writes to $E000.
  // IRQ 線は、ゲームが $E000 に書き込むまでアサートされたままになる。
  override irqAsserted(): boolean {
    return this.irqLine;
  }

  override saveState(w: Parameters<Mapper["saveState"]>[0]): void {
    super.saveState(w);
    w.u8(this.bankSelect);
    w.i32s(this.banks);
    w.u8(this.ramProtect);
    w.u8(this.irqLatch);
    w.u8(this.irqCounter);
    w.bool(this.irqReload);
    w.bool(this.irqEnabled);
    w.bool(this.irqLine);
  }

  override loadState(r: Parameters<Mapper["loadState"]>[0]): void {
    super.loadState(r);
    this.bankSelect = r.u8();
    r.i32s(this.banks);
    this.ramProtect = r.u8();
    this.irqLatch = r.u8();
    this.irqCounter = r.u8();
    this.irqReload = r.bool();
    this.irqEnabled = r.bool();
    this.irqLine = r.bool();
  }
}
