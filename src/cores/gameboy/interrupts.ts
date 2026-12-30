/**
 * Interrupts: how the rest of the chip gets the CPU's attention.
 *
 * Five things can interrupt a program. Each has a bit, in this order, which
 * is also their priority (VBlank wins):
 *
 *   bit 0  VBlank  the picture is finished; video memory is free
 *   bit 1  STAT    something the program chose, such as "line 72 begins"
 *   bit 2  Timer   TIMA has overflowed
 *   bit 3  Serial  a byte has gone through the link cable
 *   bit 4  Joypad  a button went down
 *
 * There are two registers with these bits:
 *
 *   IF ($FF0F)  requested: hardware sets a bit when it happens
 *   IE ($FFFF)  enabled: which of them the program wants to hear about
 *
 * When a bit is set in both, and the CPU's own switch (IME, see cpu.ts) is on,
 * the CPU calls a fixed address, $40 + 8 * bit, and clears the bit in IF.
 *
 * Compared with the NES this is a luxury. There, the CPU has one shared line
 * and the program has to ask around who pulled it.
 *
 * 割り込み。チップのほかの部分が、CPU に知らせるための仕組み。
 *
 * プログラムに割り込めるものは 5 つある。それぞれに 1 ビットが割り当てられてい
 * て、並び順がそのまま優先順位になる（VBlank が最優先）。
 *
 *   ビット 0  VBlank  画面が描き終わり、VRAM が自由に使える
 *   ビット 1  STAT    プログラムが選んだもの。「ライン 72 が始まる」など
 *   ビット 2  Timer   TIMA がオーバーフローした
 *   ビット 3  Serial  通信ケーブルで 1 バイトの転送が終わった
 *   ビット 4  Joypad  ボタンが押された
 *
 * これらのビットを持つレジスタが 2 つある。
 *
 *   IF（$FF0F）  要求。何かが起きると、ハードウェアがビットを 1 にする
 *   IE（$FFFF）  許可。プログラムが、どれを受け付けるかを選ぶ
 *
 * 両方のビットが 1 で、CPU 自身のスイッチ（IME、cpu.ts を参照）もオンなら、CPU
 * は決まったアドレス $40 + 8 * ビット番号を呼び出し、IF のビットを 0 にする。
 *
 * NES と比べると、これはぜいたくな仕組み。NES の CPU には共用の線が 1 本しか
 * なく、プログラムは、どれが割り込んだのかを順に調べなければならない。
 */

import type { StateReader, StateWriter } from "../shared/serialize";

export const Irq = {
  VBlank: 0x01,
  Stat: 0x02,
  Timer: 0x04,
  Serial: 0x08,
  Joypad: 0x10,
} as const;

export class Interrupts {
  /** IF, the lower five bits. The upper three don't exist and read as 1.
   *  IF の下位 5 ビット。上位 3 ビットは存在せず、読むと 1 になる。 */
  requested = 0;
  /** IE. All eight bits can be written and read back, though only five do
   *  anything.
   *  IE。8 ビットすべてを書いて読み戻せるが、意味があるのは 5 ビットだけ。 */
  enabled = 0;

  request(bit: number): void {
    this.requested |= bit;
  }

  /** The ones the CPU should react to. / CPU が応答すべき割り込み。 */
  pending(): number {
    return this.requested & this.enabled & 0x1f;
  }

  saveState(w: StateWriter): void {
    w.u8(this.requested);
    w.u8(this.enabled);
  }

  loadState(r: StateReader): void {
    this.requested = r.u8();
    this.enabled = r.u8();
  }
}
