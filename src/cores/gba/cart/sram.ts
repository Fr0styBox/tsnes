/**
 * Saves in SRAM: 32 KB of ordinary memory, with a battery that keeps it alive
 * while the console is off.
 *
 * It has eight data lines, so it is read byte by byte. The GBA doesn't split a
 * larger access into several, as it does for the ROM: a program that reads 16
 * or 32 bits gets the same byte two or four times.
 *
 * SRAM によるセーブ。32 KB の普通のメモリで、本体の電源が切れていても、電池で
 * 内容を保つ。
 *
 * データ線が 8 本なので、1 バイトずつ読む。ROM のときと違い、GBA は大きな
 * アクセスを分割しない。16 ビットや 32 ビットで読むと、同じバイトが 2 つまたは
 * 4 つ並んで返ってくる。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

const SIZE = 0x8000;

export class Sram {
  readonly data = new Uint8Array(SIZE).fill(0xff);

  read(address: number): number {
    return this.data[address & (SIZE - 1)];
  }

  write(address: number, value: number): void {
    this.data[address & (SIZE - 1)] = value;
  }

  saveState(w: StateWriter): void {
    w.bytes(this.data);
  }

  loadState(r: StateReader): void {
    r.bytes(this.data);
  }
}
