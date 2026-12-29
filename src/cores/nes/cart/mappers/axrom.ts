/**
 * Mapper 7: AxROM (Battletoads, Marble Madness, Wizards & Warriors and other
 * games by Rare).
 *
 * Switches the whole 32 KiB PRG window at once. No bank is fixed, so the game
 * must have a copy of its vectors and trampoline code in every bank. Instead of
 * H/V mirroring it uses single-screen mirroring: bit 4 selects which of the two
 * 1 KiB halves of CIRAM is shown. Battletoads does its fast full-screen
 * scrolling by flipping between these two pages.
 *
 * マッパー 7: AxROM（「バトルトード」、「マーブルマッドネス」、「伝説の騎士
 * エルロンド」（Wizards & Warriors）など、レア社のゲーム）。
 *
 * PRG の 32 KiB の窓全体を一度に切り替える。固定されたバンクがないので、ゲーム
 * はベクタとバンク間の移動用コード（trampoline）のコピーを、すべてのバンクに
 * 入れておく必要がある。ミラーリングは水平/垂直ではなく 1 画面ミラーリングで、
 * CIRAM の 2 つの 1 KiB のうちどちらを表示するかをビット 4 で選ぶ。
 * 「バトルトード」の速い全画面スクロールは、この 2 つのページを切り替えて実現し
 * ている。
 */

import { Mapper, MirrorMode } from "../mapper";

export class Axrom extends Mapper {
  reset(): void {
    this.mapPrg32k(0);
    this.mapChr8k(0);
    this.mirror = MirrorMode.SingleA;
  }

  protected writeRegister(_addr: number, value: number): void {
    this.mapPrg32k(value & 0x07);
    this.mirror = value & 0x10 ? MirrorMode.SingleB : MirrorMode.SingleA;
  }
}
