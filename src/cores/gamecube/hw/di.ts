/**
 * DI, the disc interface. A command is three words; the drive answers with
 * one word, or by writing the data it read into RAM by itself (DMA) and
 * interrupting when it's done.
 *
 * To read, a program writes
 *
 *   COMMAND       A8000000
 *   + 4           where on the disc, in words of 4 bytes
 *   + 8           how many bytes
 *   ADDRESS       where to put them in RAM
 *   LENGTH        how many bytes, again
 *   CONTROL       3: start (1), with DMA (2)
 *
 * and does something else until the interrupt.
 *
 * DI（ディスクインターフェース）。コマンドは 3 ワード。ドライブは 1 ワードで
 * 答えるか、読んだデータを自分で RAM に書き込み（DMA）、終わったときに割り込み
 * を起こす。
 *
 * 読み込むとき、プログラムは次のように書き込む。
 *
 *   COMMAND       A8000000
 *   + 4           ディスク上の位置（4 バイトのワード単位）
 *   + 8           バイト数
 *   ADDRESS       RAM のどこに置くか
 *   LENGTH        もう一度バイト数
 *   CONTROL       3: 開始（1）、DMA を使う（2）
 *
 * その後は、割り込みが来るまで別の処理をする。
 */

import type { Disc } from "../disc";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const COVER = 0x04; //   the lid: 0 is closed; 4: it has been opened or closed
                    //   ふた: 0 なら閉、4 なら開閉があった
const COMMAND = 0x08; // three words / 3 ワード
const ADDRESS = 0x14;
const LENGTH = 0x18;
const CONTROL = 0x1c;
const ANSWER = 0x20;

/** Status: pairs of "allowed" and "has happened", for three interrupts: an
 *  error, "done", and "interrupted as you wanted". Only the second comes here.
 *  ステータス。「許可」と「発生した」のビットの組が、エラー、完了、要求どおりの
 *  中断という 3 種類の割り込みについてある。ここで起きるのは 2 番目だけ。 */
const DONE = 0x10;
const HAPPENED = 0x54;

/** A real drive reads 2 to 3 MB per second. Before that, it moves its head to
 *   the right place, which takes a tenth of a second or so, but only if it isn't
 *   there already: the disc keeps turning, so what comes next on it is read
 *   without a break. That matters a lot. Melee loads a fight in 300 pieces of
 *   16 KB, nearly all right behind each other: 2 seconds, but more than 30 if the head
 *   "moved" for each of them.
 *
 *   We could be faster, but the time for a move is useful: the file with the
 *   disc's contents may be slow as well, and we ask it at the start of the
 *   command (Disc.prepare). A phone needs 90 ms for a piece of a file. Games
 *   know that drives are slow, and do something else meanwhile, so while the
 *   emulated drive moves its head, nobody has to wait for the real file. It has
 *   to be longer than a field, as whoever runs the machine can only wait for
 *   the file between two fields.
 *
 *  実物のドライブは、毎秒 2〜3 MB を読む。その前にヘッドを正しい位置へ動かすの
 *  に 0.1 秒ほどかかるが、すでにそこにあれば動かさなくてよい。ディスクは回り続
 *  けているので、続きのデータは途切れずに読める。この差は大きい。スマブラ DX は
 *  対戦を始めるとき、データを 16 KB ずつ 300 回に分けて読むが、そのほとんどは隣
 *  り合っている。これなら 2 秒で済むが、毎回ヘッドを「動かす」と 30 秒以上
 *  かかる。
 *
 *  もっと速くもできるが、ヘッドの移動時間は役に立つ。ディスクの中身を持つ
 *  ファイルも遅いことがあり、その読み込みはコマンドの開始時に頼んでおく
 *  （Disc.prepare）。スマートフォンでは、ファイルの一部を読むのに 90 ms
 *  かかる。ゲームは、ドライブが遅いことを前提に、その間は別の処理をする。
 *  エミュレートしたドライブがヘッドを動かしている間に実際のファイルを読めば、誰
 *  も待たされない。ただし、移動時間は 1 フィールドより長くする必要がある。本体
 *  を動かす側がファイルを待てるのは、フィールドとフィールドの間に限られるため。 */
const BYTES_PER_SECOND = 3_000_000;
const MOVE = CLOCK * 0.1;
/** Commands that don't read. / 読み込み以外のコマンド。 */
const SHORT = CLOCK * 0.0002;

export class DiscInterface implements Device {
  readonly width = 4;
  private readonly regs = new Uint32Array(16);
  /** Bytes read so far. / これまでに読んだバイト数。 */
  total = 0;
  /** Where the drive's head is: behind what it read last.
   *  ドライブのヘッドの位置。最後に読んだ部分のすぐ後ろ。 */
  private head = -1;
  /** When the current read ends, and needs its data.
   *  今の読み込みが終わり、そのデータが必要になる時刻。 */
  due = Infinity;

  constructor(private readonly m: Machine, private readonly disc: Disc) {
    m.events.handle(Event.Disc, () => this.finish());
  }

  read(reg: number): number {
    return this.regs[(reg & 0x3f) >> 2];
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = (reg & 0x3f) >> 2;
    if (reg === STATUS) {
      // Writing a one to "has happened" clears it.
      // 「発生した」のビットは、1 を書くと消える。
      regs[i] = (v & 0x2b) | (regs[i] & HAPPENED & ~v);
      this.update();
    } else if (reg === COVER) regs[i] = (v & 2) | (regs[i] & 4 & ~v);
    else {
      regs[i] = v;
      if (reg === CONTROL && v & 1) this.start();
    }
  }

  /** A command begins. What it does is all done at its end, in finish(): a
   *  program can't look at the data before that.
   *  コマンドの開始。処理の中身は、すべて最後に finish() で実行する。プログラム
   *  は、それより前にはデータを見られない。 */
  private start(): void {
    const { regs } = this;
    const reads = regs[COMMAND >> 2] >>> 24 === 0xa8;
    const bytes = regs[LENGTH >> 2];
    let time = SHORT;
    if (reads) {
      const offset = this.offset();
      this.disc.prepare(offset, bytes);
      time = (offset === this.head ? 0 : MOVE) + (bytes / BYTES_PER_SECOND) * CLOCK;
      this.head = offset + bytes;
      this.due = this.m.now + time;
    }
    this.m.events.at(Event.Disc, this.m.now + time);
  }

  /** Where to read. The register counts in words, for discs of up to 16 GB.
   *  With bit 6 in the command, it's the disc's header.
   *  どこを読むか。レジスタはワード単位なので、16 GB までのディスクを扱える。
   *  コマンドのビット 6 が 1 なら、ディスクのヘッダ。 */
  private offset(): number {
    return this.regs[COMMAND >> 2] & 0x40 ? 0 : 4 * this.regs[(COMMAND >> 2) + 1];
  }

  /** The time is up: carry out the command, and say so.
   *  時間が来たので、コマンドを実行し、終わったことを知らせる。 */
  private finish(): void {
    const { regs } = this;
    const { mem } = this.m;
    const command = regs[COMMAND >> 2];
    switch (command >>> 24) {
      case 0x12: { // identify: the drive's type and date / 識別: ドライブの種類と日付
        mem.store(regs[ADDRESS >> 2], new Uint8Array(32));
        mem.writePhysical(regs[ADDRESS >> 2] + 4, 0x20020402);
        mem.writePhysical(regs[ADDRESS >> 2] + 8, 0x61000000);
        break;
      }
      case 0xa8: { // read / 読み込み
        const length = regs[LENGTH >> 2];
        mem.store(regs[ADDRESS >> 2], this.disc.read(this.offset(), length));
        this.total += length;
        this.due = Infinity;
        break;
      }
      // Seek, error (none), and playing music straight from the disc, which
      // is always at its end here.
      // シーク、エラー（なし）、ディスクから直接流す音楽。音楽は、ここでは
      // いつも終わりまで来ていることにする。
      default: regs[ANSWER >> 2] = 0;
    }
    regs[LENGTH >> 2] = 0; // it counts down to nothing / 0 まで減っていく
    regs[CONTROL >> 2] &= ~1; // not busy any more / もう処理中ではない
    regs[STATUS >> 2] |= DONE;
    this.update();
  }

  private update(): void {
    const s = this.regs[STATUS >> 2];
    this.m.irq(Irq.Disc, (s & (s << 1) & HAPPENED) !== 0);
  }
}
