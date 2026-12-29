/**
 * The cartridge: its ROM, and what it keeps saves in.
 *
 * The connector has only 24 lines to share between addresses and data. To read
 * from the ROM, the GBA first puts the address on them, and the cartridge
 * remembers it. Then the lines are free for the data, 16 bits at a time. After
 * each unit, the cartridge adds one to its address by itself, so a program that
 * reads on doesn't have to send a new one. That is why accesses "in sequence"
 * are so much faster than others.
 *
 * It can only count to the end of a block of 128 KB, though, because its counter
 * has 16 bits (and counts units of two bytes). So the GBA sends a new address at
 * the beginning of each block, even in the middle of a sequence.
 *
 * The counter is real, and there is a way to see it. When a DMA writes to the
 * cartridge and reads from it in turns, all of it counts as one sequence, and
 * the addresses that the DMA has in mind don't matter any more: it gets
 * whatever the counter points at. (Test ROM: hw-test's dma/burst-into-tears.)
 *
 * The first 192 bytes are a header: a jump to the program, Nintendo's logo,
 * which the BIOS compares with its own copy, and the title.
 *
 * カートリッジ。ROM と、セーブデータを保存する部品。
 *
 * コネクタには、アドレスとデータの両方に使う線が 24 本しかない。ROM を
 * 読むとき、GBA はまずアドレスを線に出し、カートリッジがそれを覚える。すると
 * 線が空くので、データを 16 ビットずつ送れる。カートリッジは 1 単位ごとに自分で
 * アドレスを 1 つ進めるため、続きを読むだけなら新しいアドレスを送る必要がない。
 * 「連続」アクセスがほかよりずっと速いのは、このため。
 *
 * ただし、数えられるのは 128 KB のブロックの終わりまで。カウンタが 16 ビット（2
 * バイト単位で数える）しかないためである。そこで GBA は、連続の途中でも、
 * ブロックの先頭では新しいアドレスを送る。
 *
 * このカウンタが実際にあることは、プログラムから確かめられる。DMA が
 * カートリッジへの書き込みと読み込みを交互に行うと、全体で 1 つの連続
 * アクセスになる。DMA 側のアドレスには意味がなくなり、カウンタが指している
 * 場所のデータが返ってくる。（テスト ROM: hw-test の dma/burst-into-tears）
 *
 * 最初の 192 バイトはヘッダーで、プログラムへのジャンプ、任天堂のロゴ（BIOS が
 * 自分の持つものと見比べる）、タイトルなどが入っている。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { Sram } from "./sram";

const MAX_ROM = 32 * 1024 * 1024;

export class Cart {
  readonly rom16: Uint16Array;
  readonly rom32: Int32Array;
  readonly title: string;
  /** Four letters. The last stands for the region.
   *  4 文字。最後の文字は地域を表す。 */
  readonly code: string;
  readonly save = new Sram();
  /** The counter: address of the unit that comes next in the sequence.
   *  カウンタ。連続アクセスで次に来る単位のアドレス。 */
  private counter = 0;

  constructor(image: Uint8Array) {
    if (image.length < 0xc0 || image.length > MAX_ROM) throw new Error("this isn't a GBA cartridge");
    // A copy, because the 32-bit view needs a length that is a multiple of 4.
    // コピーを作る。32 ビットで読むには、長さが 4 の
    // 倍数でなければならないため。
    const rom = new Uint8Array((image.length + 3) & ~3);
    rom.set(image);
    this.rom16 = new Uint16Array(rom.buffer);
    this.rom32 = new Int32Array(rom.buffer);
    this.title = text(rom.subarray(0xa0, 0xac));
    this.code = text(rom.subarray(0xac, 0xb0));
  }

  /** What is at an address, without anybody noticing.
   *  誰にも気づかれずに、あるアドレスの中身を読む。 */
  peek16(address: number): number {
    const offset = address & 0x01ffffff;
    const i = offset >>> 1;
    // Nobody answers behind the end of the ROM. The lines still have the
    // address on them, which is counted in units of two bytes.
    // ROM の終わりより後ろでは、誰も答えない。線にはアドレスが残っていて、
    // それは 2 バイト単位で数えたもの。
    return i < this.rom16.length ? this.rom16[i] : i & 0xffff;
  }

  /** An instruction, or two halves of one. Always from the address it should
   *  be from, so there is no need to look at the counter.
   *  1 つの命令、または半分ずつ 2 つ。必ず本来のアドレスから読むので、
   *  カウンタを見る必要はない。 */
  fetch32(address: number): number {
    const i = (address & 0x01ffffff) >>> 2;
    if (i < this.rom32.length) return this.rom32[i];
    return this.peek16(address) | (this.peek16(address + 2) << 16);
  }

  /** `restart`: the access isn't in sequence, and the address is sent.
   *  `restart`: 連続アクセスではなく、アドレスを送る。 */
  read16(address: number, restart: boolean): number {
    if (restart) this.counter = address;
    const value = this.peek16(this.counter);
    this.count();
    return value;
  }

  read32(address: number, restart: boolean): number {
    const low = this.read16(address, restart);
    return low | (this.read16(address + 2, false) << 16);
  }

  /** ROM can't be written to, but the counter doesn't know.
   *  ROM には書き込めないが、カウンタはそのことを知らない。 */
  write16(address: number, _value: number, restart: boolean): void {
    if (restart) this.counter = address;
    this.count();
  }

  write32(address: number, value: number, restart: boolean): void {
    this.write16(address, value & 0xffff, restart);
    this.write16(address + 2, value >>> 16, false);
  }

  private count(): void {
    this.counter = (this.counter & ~0x1ffff) | ((this.counter + 2) & 0x1ffff);
  }

  saveState(w: StateWriter): void {
    w.u32(this.counter);
    this.save.saveState(w);
  }

  loadState(r: StateReader): void {
    this.counter = r.u32();
    this.save.loadState(r);
  }
}

function text(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes).replace(/\0.*$/s, "").trim();
}
