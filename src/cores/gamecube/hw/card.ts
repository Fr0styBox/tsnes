/**
 * A memory card: a flash memory chip on a serial line.
 *
 * Flash memory can't simply be overwritten. Erasing makes all bits 1, but only
 * for a whole SECTOR of 8 KB (games call that a "block"). Programming can then
 * turn ones into zeros, in PAGES of 128 bytes. So to change one byte, a game
 * reads a sector, erases it, and writes 64 pages.
 *
 * Both take much longer than sending the command. The program doesn't wait:
 * it lets go of the card, which starts to work at that moment, and raises an
 * interrupt when it's done.
 *
 * Each command is a byte, then what it needs:
 *
 *   00  what are you?   one byte of nothing, then 4 to read: size in megabits
 *   52  read            address (4 bytes), 4 of nothing, then up to 512 to read
 *   81  interrupts      1 or 0: tell the program when something is done
 *   83  status          one byte of nothing, then 1 to read
 *   85  who made you?   one byte of nothing, then 2 to read
 *   89  clear errors
 *   F1  erase a sector  address (2 bytes)
 *   F2  program a page  address (4 bytes), 128 bytes of data
 *   F4  erase everything
 *
 * Real cards are locked when they get power, and only answer correctly after
 * an exchange of secret numbers, for which games run a small program on the
 * sound processor. A card that says it's UNLOCKED is accepted without it.
 */

import { CLOCK } from "./machine";
import type { SerialDevice } from "./exi";

/** In bytes, like all sizes here. */
export const SECTOR = 0x2000;
const PAGE = 128;
/** What can be read without a new command. */
const SEGMENT = 512;

/** Status. */
const READY = 0x01;
const UNLOCKED = 0x40;
const BUSY = 0x80;

/** In processor cycles. Real cards need several milliseconds for a page, so
 *  that saving takes seconds. Nobody misses that. */
const PROGRAM_TIME = CLOCK * 0.2e-3;
const ERASE_TIME = CLOCK * 2e-3;

export class MemoryCard implements SerialDevice {
  /** Counts up with each change, for whoever stores the contents. */
  changes = 0;
  /** What it was sent since it was selected, without a page's data. */
  private readonly sent = new Uint8Array(5);
  /** How many bytes that were, with the page's data. */
  private count = 0;
  /** Bytes read since the command. */
  private given = 0;
  /** Data for the page that will be programmed. */
  private readonly page = new Uint8Array(PAGE);
  /** The program wants to be told when something is done. */
  private interrupts = false;
  private busy = false;

  /** `data` has the size of a real card: 512 KB, or that doubled up to five
   *  times. `start` is called when it begins something that takes time, and
   *  done() has to be called after that. */
  constructor(readonly data: Uint8Array, private readonly start: (cycles: number) => void) {
    if (!isCardSize(data.length)) throw new Error("no memory card has this size");
  }

  /** What it was told to do is done. True if the program wants to know. */
  done(): boolean {
    this.busy = false;
    return this.interrupts;
  }

  select(): void {
    this.count = this.given = 0;
  }

  /** Of the current command. Addresses come in odd parts: 7 bits of sectors, 8
   *  bits that count units of 512 bytes, 2 bits for a page, and 7 for a byte in
   *  it. */
  private get address(): number {
    const [, a, b, c, d] = this.sent;
    return (((a & 0x7f) << 17) | (b << 9) | ((c & 3) << 7) | (d & 0x7f)) % this.data.length;
  }

  /** The program sends a byte: of the command, its address, or the data. */
  put(b: number): void {
    const i = this.count++;
    if (i < 5) this.sent[i] = b;
    if (i === 1 && this.sent[0] === 0x81) this.interrupts = (b & 1) !== 0;
    // Too many begin again at the start of the page, like on real chips.
    if (i >= 5 && this.sent[0] === 0xf2) this.page[(i - 5) % PAGE] = b;
  }

  /** The program reads a byte of the answer. */
  get(): number {
    const i = this.given++;
    const { data } = this;
    switch (this.sent[0]) {
      case 0x00: return ((data.length >> 17) >>> (24 - 8 * (i & 3))) & 255;
      case 0x52: { // past the end of a segment, it goes on at its beginning
        const at = this.address;
        return data[(at & -SEGMENT) | ((at + i) & (SEGMENT - 1))];
      }
      case 0x83: return (this.busy ? BUSY : READY) | UNLOCKED;
      case 0x85: return i & 1 ? 0x43 : 0xc2; // one of the makers of real ones
    }
    return 0xff;
  }

  /** The program lets go: now the card does what takes time. The data changes at
   *  once, and only the message that it's done comes later. */
  deselect(): void {
    const { data, count } = this;
    this.count = 0;
    if (this.busy || !count) return;
    switch (this.sent[0]) {
      case 0xf1: {
        if (count < 3) return; // not a complete command
        this.sent[3] = this.sent[4] = 0;
        const at = this.address & -SECTOR;
        data.fill(0xff, at, at + SECTOR);
        this.work(ERASE_TIME);
        return;
      }
      case 0xf2: {
        const length = Math.min(count - 5, PAGE);
        if (length <= 0) return;
        const at = this.address;
        // &: programming only turns ones into zeros.
        for (let i = 0; i < length; i++) data[(at & -PAGE) | ((at + i) & (PAGE - 1))] &= this.page[i];
        this.work(PROGRAM_TIME);
        return;
      }
      case 0xf4:
        data.fill(0xff);
        this.work(ERASE_TIME * 10);
    }
  }

  /** Something has changed, and takes so long. */
  private work(cycles: number): void {
    this.changes++;
    this.busy = true;
    this.start(cycles);
  }
}

/** 4 to 128 megabits, which is 59 to 2043 blocks for games. */
export function isCardSize(bytes: number): boolean {
  const megabits = bytes / 0x20000;
  return megabits >= 4 && megabits <= 128 && Number.isInteger(Math.log2(megabits));
}
