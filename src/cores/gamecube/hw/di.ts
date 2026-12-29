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

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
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
 *  error, "done", and "interrupted as you wanted". The last never comes here, and
 *  an error only if there is no disc.
 *  ステータス。「許可」と「発生した」のビットの組が、エラー、完了、要求どおりの
 *  中断という 3 種類の割り込みについてある。3 番目はここでは起きず、エラーが起きる
 *  のはディスクがないときだけ。 */
const FAILED = 0x04;
const DONE = 0x10;
const HAPPENED = 0x54;

/**
 * == How long it takes ==
 *
 * A real drive reads 2 to 3 MB per second. Before that, it moves its head to the
 * right place, which takes a tenth of a second or so. But it does that as rarely
 * as it can. The disc keeps turning, so once it is somewhere, it goes on reading
 * what comes next, although nobody has asked for it yet, and keeps it in a
 * BUFFER. Also, it can't read less than a BLOCK of 32 KB, as the numbers that
 * repair scratches belong to a whole one.
 *
 *            what was asked for
 *              |        |
 *   ---+-------+--------+-----------------------------+------------ the disc
 *      |   in the buffer, or will be soon   -->       |
 *      block                                          at most AHEAD
 *
 * Games depend on that. Melee loads a fight in 300 pieces of 16 KB, nearly all
 * right behind each other: 2 seconds, but 11 if the head moved for each of them.
 * Wind Waker opens 40 archives when it starts, and looks at the first 32 bytes of
 * each four times.
 *
 * We could be faster, but the time for a move is useful: the file with the disc's
 * contents may be slow as well, and we ask it at the start of the command
 * (Disc.prepare). A phone needs 90 ms for a piece of a file. Games know that
 * drives are slow, and do something else meanwhile, so while the emulated drive
 * moves its head, nobody has to wait for the real file. It has to be longer than
 * a field, as whoever runs the machine can only wait for the file between two
 * fields.
 *
 * == 読み込みにかかる時間 ==
 *
 * 実物のドライブは、毎秒 2〜3 MB を読む。その前にヘッドを正しい位置へ動かすのに
 * 0.1 秒ほどかかるが、動かすのは必要なときだけ。ディスクは回り続けているので、
 * 一度読み始めると、頼まれていなくても続きを読み、バッファにためておく。また、
 * 32 KB のブロックより小さい単位では読めない。傷を補うための訂正用のデータが、
 * ブロック全体に対して付いているため。
 *
 *            頼まれた部分
 *              |        |
 *   ---+-------+--------+-----------------------------+------------ ディスク
 *      |   バッファにあるか、もうすぐ入る   -->       |
 *      ブロックの先頭                                 最大で AHEAD
 *
 * ゲームはこれをあてにしている。スマブラ DX は対戦を始めるとき、データを 16 KB
 * ずつ 300 回に分けて読むが、そのほとんどは隣り合っている。これなら 2 秒で済む
 * が、毎回ヘッドを動かすと 11 秒かかる。「風のタクト」は起動時に 40 個の
 * アーカイブを開き、それぞれの先頭 32 バイトを 4 回ずつ読む。
 *
 * もっと速くもできるが、ヘッドの移動時間は役に立つ。ディスクの中身を持つファイル
 * も遅いことがあり、その読み込みはコマンドの開始時に頼んでおく（Disc.prepare）。
 * スマートフォンでは、ファイルの一部を読むのに 90 ms かかる。ゲームは、ドライブ
 * が遅いことを前提に、その間は別の処理をする。エミュレートしたドライブがヘッドを
 * 動かしている間に実際のファイルを読めば、誰も待たされない。ただし、移動時間は 1
 * フィールドより長くする必要がある。本体を動かす側がファイルを待てるのは、
 * フィールドとフィールドの間に限られるため。
 */
const BYTES_PER_SECOND = 3_000_000;
const MOVE = CLOCK * 0.1;
const BLOCK = 0x8000;
/** The buffer, and how far the drive reads ahead of what was asked for.
 *  バッファの大きさと、頼まれた部分よりどれだけ先まで読むか。 */
const BUFFER = 0x100000;
const AHEAD = 0x80000;
/** From the buffer to RAM. An estimate. / バッファから RAM へ。推定値。 */
const BUFFER_BYTES_PER_SECOND = 15_000_000;
/** What the drive answers when it's asked for the error: it has no disc (03), and
 *  the error's number, which is one of those that CD drives for PCs use.
 *  エラーの内容を尋ねられたときの、ドライブの答え。ディスクがないこと（03）と、エ
 *  ラーの番号。番号は、パソコンの CD ドライブと同じもの。 */
const NO_DISC = 0x03023a00;
/** Commands that don't read. / 読み込み以外のコマンド。 */
const SHORT = CLOCK * 0.0002;

export class DiscInterface implements Device, Serializable {
  readonly width = 4;
  private readonly regs = new Uint32Array(16);
  /** Bytes read so far. / これまでに読んだバイト数。 */
  total = 0;
  /** The buffer has the disc from `from` on. It was empty at the time `since`,
   *  and has been filling up since then, but not beyond `limit`.
   *  バッファには、ディスクの `from` から先が入っている。時刻 `since` には空で、
   *  そこから `limit` まで順にたまっていく。 */
  private from = 0;
  private limit = 0;
  private since = 0;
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
      // DMA goes to RAM only, in lines of 32 bytes: there are no other bits.
      // DMA の相手は RAM だけで、単位は 32 バイトのライン。ほかのビットは存在しない。
      regs[i] = reg === ADDRESS || reg === LENGTH ? v & 0x3ffffe0 : v;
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
    if (reads && this.disc.present) {
      const offset = this.offset();
      this.disc.prepare(offset, bytes);
      time = this.timeFor(offset, bytes);
      this.due = this.m.now + time;
    }
    this.m.events.at(Event.Disc, this.m.now + time);
  }

  /** How long does it take to read this from now on?
   *  今からこれを読むのに、どれだけ時間がかかるか。 */
  private timeFor(offset: number, bytes: number): number {
    const { now } = this.m;
    const end = offset + bytes;
    /** Bytes that the head passes in a time, and the other way round.
     *  ある時間にヘッドが通り過ぎるバイト数と、その逆。 */
    const speed = BYTES_PER_SECOND / CLOCK;
    const reached = Math.min(this.from + Math.max(now - this.since, 0) * speed, this.limit);
    // Is it in the buffer, or will the head be there soon? The oldest part is
    // overwritten when the buffer is full.
    // バッファにあるか、ヘッドがもうすぐ着くか。バッファがいっぱいになると、最
    // も古い部分から上書きされる。
    if (offset >= Math.max(this.from, reached - BUFFER) && offset <= reached + BLOCK) {
      if (reached === this.limit) { // it had stopped, and goes on now / 止まっていたのが、ここからまた動き出す
        this.from = Math.max(this.from, reached - BUFFER);
        this.since = now - (reached - this.from) / speed;
      }
      this.limit = Math.max(this.limit, end + AHEAD);
      return Math.max((bytes / BUFFER_BYTES_PER_SECOND) * CLOCK, (end - reached) / speed);
    }
    this.from = offset - (offset % BLOCK);
    this.since = now + MOVE;
    this.limit = end + AHEAD;
    return MOVE + (end - this.from) / speed;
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
    const command = regs[COMMAND >> 2] >>> 24;
    regs[CONTROL >> 2] &= ~1; // not busy any more / もう処理中ではない
    // Reading and seeking need a disc. / 読み込みとシークには、ディスクが要る。
    if (!this.disc.present && (command === 0xa8 || command === 0xab)) {
      regs[STATUS >> 2] |= FAILED;
      this.update();
      return;
    }
    switch (command) {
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
      case 0xe0: // what was the error? / エラーの内容は？
        regs[ANSWER >> 2] = this.disc.present ? 0 : NO_DISC;
        break;
      // Seek, and playing music straight from the disc, which is always at its end
      // here.
      // シークと、ディスクから直接流す音楽。音楽は、ここではいつも終わりまで来て
      // いることにする。
      default: regs[ANSWER >> 2] = 0;
    }
    regs[LENGTH >> 2] = 0; // it counts down to nothing / 0 まで減っていく
    regs[STATUS >> 2] |= DONE;
    this.update();
  }

  private update(): void {
    const s = this.regs[STATUS >> 2];
    this.m.irq(Irq.Disc, (s & (s << 1) & HAPPENED) !== 0);
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    for (const v of [this.total, this.from, this.limit, this.since, this.due]) w.f64(v);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    this.total = r.f64();
    this.from = r.f64();
    this.limit = r.f64();
    this.since = r.f64();
    this.due = r.f64();
    // In the middle of a read: its data has to be fetched once more.
    // 読み込みの途中だった場合、そのデータをもう一度取り寄せる必要がある。
    if (this.due !== Infinity) this.disc.prepare(this.offset(), this.regs[LENGTH >> 2]);
  }
}
