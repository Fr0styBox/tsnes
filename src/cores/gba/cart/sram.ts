/**
 * What the eight data lines at 0E000000 lead to, and the simplest case of it:
 * SRAM, 32 KB of ordinary memory, with a battery that keeps it alive while the
 * console is off.
 *
 * These lines are separate from the ROM's. The GBA doesn't split a larger access
 * into several, as it does for the ROM: a program that reads 16 or 32 bits gets
 * the same byte two or four times.
 *
 * アドレス 0E000000 の 8 本のデータ線の先にあるものと、その最も単純な例である
 * SRAM。32 KB の普通のメモリで、本体の電源が切れていても、電池で内容を保つ。
 *
 * この線は ROM の線とは別になっている。ROM のときと違い、GBA は大きな
 * アクセスを分割しない。16 ビットや 32 ビットで読むと、同じバイトが 2 つまたは
 * 4 つ並んで返ってくる。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** Memory for saves. What it keeps while the console is off belongs to the
 *  cartridge (cart.ts), and is saved there. The rest is up to the chip.
 *  セーブ用のメモリ。電源を切っても残る内容は、カートリッジ（cart.ts）が
 *  持っていて、保存もそちらでする。それ以外の状態は、各チップが保存する。 */
export interface SaveChip {
  read(address: number): number;
  write(address: number, value: number): void;
  saveState?(w: StateWriter): void;
  loadState?(r: StateReader): void;
}

export const SRAM_SIZE = 0x8000;

export class Sram implements SaveChip {
  constructor(private readonly data: Uint8Array) {}

  read(address: number): number {
    return this.data[address & (SRAM_SIZE - 1)];
  }

  write(address: number, value: number): void {
    this.data[address & (SRAM_SIZE - 1)] = value;
  }
}

/** Nothing is connected. The lines are pulled up, so every bit is 1. (Test ROM:
 *  alyosha's save/none.)
 *  何もつながっていない。線は電源側へ引き上げられているので、全ビットが 1 に
 *  なる。（テスト ROM: alyosha の save/none） */
export const NO_CHIP: SaveChip = {
  read: () => 0xff,
  write: () => {},
};
