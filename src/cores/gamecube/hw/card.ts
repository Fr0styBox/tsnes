/**
 * A memory card: a flash memory chip on a serial line.
 *
 * Flash memory can't be overwritten directly. Erasing makes all bits 1, but
 * only for a whole SECTOR of 8 KB (games call that a "block"). Programming can
 * then turn ones into zeros, in PAGES of 128 bytes. So to change one byte, a
 * game reads a sector, erases it, and writes 64 pages.
 *
 * Both take much longer than sending the command. The program doesn't wait: it
 * lets go of the card, which starts to work at that moment, and raises an
 * interrupt when it's done.
 *
 * Each command is a byte, then what it needs:
 *
 *   00  identify        one byte of nothing, then 4 to read: size in megabits
 *   52  read            address (4 bytes), 4 of nothing, then up to 512 to read
 *   81  interrupts      1 or 0: tell the program when something is done
 *   83  status          one byte of nothing, then 1 to read
 *   85  manufacturer    one byte of nothing, then 2 to read
 *   89  clear errors
 *   F1  erase a sector  address (2 bytes)
 *   F2  program a page  address (4 bytes), 128 bytes of data
 *   F4  erase everything
 *
 * Real cards are locked when they get power, and only answer correctly after an
 * exchange of secret numbers, for which games run a small program on the sound
 * processor. A card that says it's UNLOCKED is accepted without it.
 *
 * メモリーカード。シリアル線の先につながったフラッシュメモリのチップ。
 *
 * フラッシュメモリは、直接上書きできない。消去するとすべてのビットが 1 になる
 * が、消去は 8 KB のセクタ（sector。ゲームでは「ブロック」と呼ぶ）全体でしか
 * できない。その後の書き込み（program）では、128 バイトのページ（page）単位で、
 * 1 を 0 に変えられる。そのため、ゲームが 1 バイトを変えるには、セクタを読み、
 * 消去してから、64 ページを書き込む。
 *
 * 消去にも書き込みにも、コマンドを送るよりずっと長い時間がかかる。プログラムは
 * 待たずに、カードの選択を解除する。カードはその時点で作業を始め、終わると
 * 割り込みを起こす。
 *
 * コマンドは 1 バイトで、その後に必要なものが続く。
 *
 *   00  識別              空 1 バイト、4 バイト読む: 容量（メガビット）
 *   52  読み込み          アドレス 4 バイト、空 4 バイト、最大 512 バイト読む
 *   81  割り込み          1 か 0: 完了をプログラムに知らせるかどうか
 *   83  ステータス        空 1 バイト、1 バイト読む
 *   85  メーカー          空 1 バイト、2 バイト読む
 *   89  エラーを消す
 *   F1  セクタの消去      アドレス 2 バイト
 *   F2  ページの書き込み  アドレス 4 バイト、データ 128 バイト
 *   F4  全体の消去
 *
 * 実物のカードは、電源が入った時点ではロックされていて、秘密の数値をやり取り
 * するまで正しく応答しない。ゲームはそのために、サウンドプロセッサで小さな
 * プログラムを動かす。UNLOCKED（ロック解除済み）と答えるカードなら、この手順
 * なしで受け入れられる。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { CLOCK } from "./machine";
import type { SerialDevice } from "./exi";

/** In bytes, like all sizes here. / 単位はバイト。ここのサイズはすべて同じ。 */
export const SECTOR = 0x2000;
const PAGE = 128;
/** What can be read without a new command. / 新しいコマンドなしで読める範囲。 */
const SEGMENT = 512;

/** Status. / ステータス。 */
const READY = 0x01;
const UNLOCKED = 0x40;
const BUSY = 0x80;

/** In processor cycles. Real cards need several milliseconds for a page, so
 *  saving takes seconds with them. It's faster here.
 *  単位はプロセッサのサイクル。実物のカードは 1 ページに数ミリ秒かかるので、
 *  セーブに何秒もかかる。ここではそれより速い。 */
const PROGRAM_TIME = CLOCK * 0.2e-3;
const ERASE_TIME = CLOCK * 2e-3;

export class MemoryCard implements SerialDevice, Serializable {
  /** Counts up with each change, for whoever stores the contents.
   *  変更のたびに増える。中身を保存する側のためのもの。 */
  changes = 0;
  /** What it was sent since it was selected, without a page's data.
   *  選択されてから送られてきたバイト。ページのデータは含まない。 */
  private readonly sent = new Uint8Array(5);
  /** How many bytes that were, with the page's data. / その数。ページのデータも含む。 */
  private count = 0;
  /** Bytes read since the command. / コマンドの後に読み出されたバイト数。 */
  private given = 0;
  /** Data for the page that will be programmed. / これから書き込むページのデータ。 */
  private readonly page = new Uint8Array(PAGE);
  /** The program wants to be told when something is done.
   *  プログラムが、完了の知らせを求めている。 */
  private interrupts = false;
  private busy = false;

  /** `data` has the size of a real card: 512 KB, or that doubled up to five
   *  times. `start` is called when it begins something that takes time, and
   *  done() has to be called after that.
   *  `data` の大きさは実物のカードと同じで、512 KB か、それを 2 倍、4 倍と最大
   *  5 回まで倍にしたもの。`start` は、時間のかかる処理を始めるときに呼ばれる。
   *  その時間が過ぎたら、done() を呼ばなければならない。 */
  constructor(readonly data: Uint8Array, private readonly start: (cycles: number) => void) {
    if (!isCardSize(data.length)) throw new Error("no memory card has this size");
  }

  /** What it was told to do is done. True if the program wants to know.
   *  指示された処理が終わった。プログラムが知らせを求めていれば true。 */
  done(): boolean {
    this.busy = false;
    return this.interrupts;
  }

  select(): void {
    this.count = this.given = 0;
  }

  /** Of the current command. Addresses come in odd parts: 7 bits that count
   *  units of 128 KB, 8 bits for units of 512 bytes, 2 bits for a page of 128
   *  bytes, and 7 for a byte in it.
   *  現在のコマンドのアドレス。変わった区切り方で送られてくる。128 KB 単位を
   *  数える 7 ビット、512 バイト単位を数える 8 ビット、128 バイトのページを選ぶ
   *  2 ビット、その中のバイトを選ぶ 7 ビット。 */
  private get address(): number {
    const [, a, b, c, d] = this.sent;
    return (((a & 0x7f) << 17) | (b << 9) | ((c & 3) << 7) | (d & 0x7f)) % this.data.length;
  }

  /** The program sends a byte: of the command, its address, or the data.
   *  プログラムが 1 バイトを送る。コマンドか、アドレスか、データ。 */
  put(b: number): void {
    const i = this.count++;
    if (i < 5) this.sent[i] = b;
    if (i === 1 && this.sent[0] === 0x81) this.interrupts = (b & 1) !== 0;
    // Too many begin again at the start of the page, like on real chips.
    // 多すぎる分は、実物のチップと同じように、ページの先頭からまた入れる。
    if (i >= 5 && this.sent[0] === 0xf2) this.page[(i - 5) % PAGE] = b;
  }

  /** The program reads a byte of the answer. / プログラムが応答を 1 バイト読む。 */
  get(): number {
    const i = this.given++;
    const { data } = this;
    switch (this.sent[0]) {
      case 0x00: return ((data.length >> 17) >>> (24 - 8 * (i & 3))) & 255;
      case 0x52: { // past the end of a segment, it goes on at its beginning
                   // セグメントの終わりを越えると、その先頭に戻る
        const at = this.address;
        return data[(at & -SEGMENT) | ((at + i) & (SEGMENT - 1))];
      }
      case 0x83: return (this.busy ? BUSY : READY) | UNLOCKED;
      case 0x85: return i & 1 ? 0x43 : 0xc2; // one of the makers of real ones / 実物のメーカーの 1 つ
    }
    return 0xff;
  }

  /** The program lets go: now the card does what takes time. The data changes at
   *  once, and only the message that it's done comes later.
   *  プログラムが選択を解除した。時間のかかる処理は、ここで始まる。データはすぐ
   *  に変わり、完了の知らせだけが後で届く。 */
  deselect(): void {
    const { data, count } = this;
    this.count = 0;
    if (this.busy || !count) return;
    switch (this.sent[0]) {
      case 0xf1: {
        if (count < 3) return; // not a complete command / コマンドが最後まで届いていない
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
        // & を使うのは、書き込みでは 1 を 0 にしかできないため。
        for (let i = 0; i < length; i++) data[(at & -PAGE) | ((at + i) & (PAGE - 1))] &= this.page[i];
        this.work(PROGRAM_TIME);
        return;
      }
      case 0xf4:
        data.fill(0xff);
        this.work(ERASE_TIME * 10);
    }
  }

  /** Something has changed, and takes so long.
   *  何かが変わり、それに指定された時間がかかる。 */
  private work(cycles: number): void {
    this.changes++;
    this.busy = true;
    this.start(cycles);
  }

  /** With all that is stored on it: the game has read some of that already, and what it
   *  remembers has to fit.
   *  記録されている内容もすべて含める。ゲームはその一部をすでに読んでいて、覚えている
   *  内容と合っていなければならない。 */
  saveState(w: StateWriter): void {
    w.bytes(this.data);
    w.bytes(this.sent);
    w.bytes(this.page);
    w.f64(this.count);
    w.f64(this.given);
    w.bool(this.interrupts);
    w.bool(this.busy);
  }
  loadState(r: StateReader): void {
    r.bytes(this.data);
    r.bytes(this.sent);
    r.bytes(this.page);
    this.count = r.f64();
    this.given = r.f64();
    this.interrupts = r.bool();
    this.busy = r.bool();
    this.changes++;
  }
}

/** 4 to 128 megabits, which is 59 to 2043 blocks for games.
 *  4〜128 メガビット。ゲームから見ると 59〜2043 ブロック。 */
export function isCardSize(bytes: number): boolean {
  const megabits = bytes / 0x20000;
  return megabits >= 4 && megabits <= 128 && Number.isInteger(Math.log2(megabits));
}
