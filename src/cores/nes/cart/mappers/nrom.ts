/**
 * Mapper 0: NROM. The board without a mapper, from the time of the console's
 * launch (Super Mario Bros., Donkey Kong, Excitebike...).
 *
 * 16 or 32 KiB of PRG ROM sits at $8000-$FFFF (a 16 KiB ROM appears twice), 8
 * KiB of CHR at $0000-$1FFF, and the mirroring is soldered at the factory.
 * There are no registers, and writes to ROM space do nothing. That makes NROM
 * the reference case: if a game misbehaves on NROM, the bug is in the emulation
 * of the console and not in that of the cart.
 *
 * Note: official NROM boards had no PRG RAM, but the blargg test ROMs (and
 * Family BASIC) expect RAM at $6000-$7FFF, so the base class always provides
 * it. Real hardware running those tests uses a board that has it.
 *
 * マッパー 0: NROM。本体の発売当初からある、マッパーのない基板
 * （「スーパーマリオブラザーズ」、「ドンキーコング」、「エキサイトバイク」
 * など）。
 *
 * $8000〜$FFFF に 16 または 32 KiB の PRG ROM（16 KiB なら同じものが 2 回
 * 現れる）、$0000〜$1FFF に 8 KiB の CHR がある。ミラーリングは工場でのはんだ
 * 付けで決まる。レジスタはなく、ROM の領域に書き込んでも何も起きない。
 * そのため、NROM は基準として使える。NROM のゲームがおかしな動きをするなら、
 * バグはカートリッジではなく本体のエミュレーションにある。
 *
 * 注: 公式の NROM 基板には PRG RAM がなかったが、blargg のテスト ROM（と
 * ファミリーベーシック）は $6000〜$7FFF に RAM があることを前提にしている。
 * そこで、基底クラスは常に RAM を用意する。実機でこれらのテストを動かすときは、
 * RAM を積んだ基板を使う。
 */

import { Mapper } from "../mapper";

export class Nrom extends Mapper {
  reset(): void {
    this.mapPrg16k(0, 0);
    this.mapPrg16k(1, -1); // 32K: bank 1; 16K: wraps back to bank 0 / 32K: バンク 1、16K: 折り返してバンク 0
    this.mapChr8k(0);
  }

  protected writeRegister(_addr: number, _value: number): void {
    // No mapper hardware: writes to $8000+ have no effect.
    // マッパーの回路がないので、$8000 以降に書き込んでも何も起きない。
  }
}
