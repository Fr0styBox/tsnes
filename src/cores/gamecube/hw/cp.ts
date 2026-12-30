/**
 * CP, the command processor, and PE, the pixel engine: the graphics chip as
 * programs see it. CP reads commands from a ring buffer in RAM and passes
 * them on (../gx/parser.ts). PE tells the processor how far drawing has come:
 *
 *   - "finish": everything before this command has been drawn;
 *   - a "token", a number of the program's choice, has gone by.
 *
 * Commands are executed here as soon as they arrive, so the buffer is always
 * empty, which is allowed: it only means a very fast graphics chip.
 *
 * == The ring buffer ==
 *
 * It's a piece of RAM. PI writes to it (pi.ts), CP reads from it, and both begin
 * again at its start when they come to its end:
 *
 *   start          read            write          end
 *   |    old       |  not read yet  |    old       |
 *                  <-- distance --->
 *
 * So processor and graphics chip needn't wait for each other. CP knows how far
 * PI is because they are LINKED: PI tells it about each 32 bytes. A program can
 * also set a BREAKPOINT, an address where CP stops until it's told to go on.
 *
 * CP（コマンドプロセッサ）と PE（ピクセルエンジン）。プログラムから見た
 * グラフィックスチップにあたる。CP は、RAM にあるリングバッファからコマンドを読
 * んで、先へ渡す（../gx/parser.ts）。PE は、描画がどこまで進んだかをプロセッサ
 * に知らせる。
 *
 * - 「finish」: このコマンドより前のものは、すべて描き終わった。
 * - 「トークン」（token）: プログラムが選んだ番号のところを通過した。
 *
 * ここでは、コマンドが届くとすぐに実行するので、バッファはいつも空になって
 * いる。それで問題はない。非常に速いグラフィックスチップと同じことになる。
 *
 * == リングバッファ ==
 *
 * RAM の一部を使う。PI がそこに書き込み（pi.ts）、CP がそこから読む。どちらも、
 * 終わりまで来ると先頭に戻る。
 *
 *   先頭           読み込み位置     書き込み位置   末尾
 *   |    古い      |    未読        |    古い      |
 *                  <-- distance --->
 *
 * そのため、プロセッサとグラフィックスチップは互いを待たなくてよい。CP が PI の
 * 進み具合を知っているのは、両者がリンクされている（LINKED）ためで、PI は 32
 * バイトごとに CP に知らせる。プログラムはブレークポイント（breakpoint）も設定
 * できる。CP はそのアドレスで止まり、続けるように指示されるまで待つ。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import type { Parser } from "../gx/parser";
import type { Pokes } from "../gx/pokes";
import { type Device, Event, Irq, type Machine } from "./machine";

const STATUS = 0x00;
const CONTROL = 0x02;
const CLEAR = 0x04; // resets warnings that never come here / 警告を消す。その警告はここでは起きない
const RING_START = 0x20; // from here on in pairs, the lower half first / ここから先は 2 個 1 組で、下位が先
const RING_END = 0x24;
const DISTANCE = 0x30;
const RING_WRITE = 0x34;
const RING_READ = 0x38;
const BREAKPOINT = 0x3c;

/** Control. / コントロール。 */
const READ_ALLOWED = 0x01;
const BREAK_ALLOWED = 0x02;
const LINKED = 0x10;
const BREAK_IRQ = 0x20;

export class CommandProcessor implements Device, Serializable {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x40);
  /** It has stopped at the breakpoint. / ブレークポイントで止まっている。 */
  private atBreak = false;

  constructor(private readonly m: Machine, private readonly parser: Parser) {}

  private wide(reg: number): number { // low half first, unlike the others / 下位が先。ほかのデバイスとは逆
    return ((this.regs[(reg >> 1) + 1] << 16) | this.regs[reg >> 1]) >>> 0;
  }
  private setWide(reg: number, v: number): void {
    this.regs[reg >> 1] = v;
    this.regs[(reg >> 1) + 1] = v >>> 16;
  }

  read(reg: number): number {
    // Idle, twice: reading, and executing. And the buffer is nearly empty.
    // 待機中のビットが 2 つ。読み込みと実行の両方とも待機中。それと、バッファは
    // ほとんど空。
    if (reg === STATUS) return 0x0c | (this.wide(DISTANCE) === 0 ? 2 : 0) | (this.atBreak ? 0x10 : 0);
    return this.regs[(reg & 0x7f) >> 1];
  }

  write(reg: number, v: number): void {
    if (reg === STATUS || reg === CLEAR) return;
    // Addresses in the ring buffer are those of lines of 32 bytes. What is
    // below that doesn't exist: programs give the end as that of the last word.
    // リングバッファのアドレスは、32 バイトのライン単位で指定する。それより下の
    // ビットは存在しない。プログラムは、末尾として最後のワードのアドレスを渡し
    // てくる。
    this.regs[(reg & 0x7f) >> 1] = reg >= RING_START && !(reg & 2) ? v & ~31 : v;
    if (reg === CONTROL) {
      // Switching the breakpoint off is how a program lets CP go on.
      // プログラムは、ブレークポイントを無効にすることで、CP を先へ進ませる。
      if (!(v & BREAK_ALLOWED)) this.atBreak = false;
      this.update();
      this.run();
    }
  }

  /** PI has written 32 bytes. / PI が 32 バイトを書き込んだ。 */
  burst(): void {
    // Not linked: the program is making a display list somewhere else.
    // リンクされていない場合、プログラムは別の場所でディスプレイリストを作って
    // いる。
    if (!(this.regs[CONTROL >> 1] & LINKED)) return;
    const at = this.wide(RING_WRITE);
    this.setWide(RING_WRITE, at === this.wide(RING_END) ? this.wide(RING_START) : at + 32);
    this.setWide(DISTANCE, this.wide(DISTANCE) + 32);
    this.waiting = true;
  }
  /** Something new has arrived. / 新しいデータが届いている。 */
  waiting = false;

  /** Read and execute what is there. / 届いている分を読んで実行する。 */
  run(): void {
    const control = this.regs[CONTROL >> 1];
    if (!(control & READ_ALLOWED)) return;
    this.waiting = false;
    let distance = this.wide(DISTANCE);
    let at = this.wide(RING_READ);
    const end = this.wide(RING_END) + 32; // (the register has the last line)
                                          // （レジスタにあるのは最後のライン）
    while (distance >= 32 && !this.atBreak) {
      // As much as possible in one piece: to the last that was written, the end
      // of the buffer, the breakpoint, or what the parser takes at once.
      // できるだけまとめて渡す。区切りになるのは、書き込まれた分の終わり、
      // バッファの末尾、ブレークポイント、パーサーが一度に受け取れる量のどれ
      // か。
      let count = Math.min(distance, end - at, 0x8000);
      if (count <= 0) break;
      const stop = this.wide(BREAKPOINT);
      if (control & BREAK_ALLOWED && stop >= at && stop < at + count) {
        count = stop - at;
        this.atBreak = true;
      }
      if (count) this.parser.feed(at, count);
      distance -= count;
      at += count;
      if (at === end) at = this.wide(RING_START);
    }
    this.setWide(DISTANCE, distance);
    this.setWide(RING_READ, at);
    this.update();
  }
  private update(): void {
    this.m.irq(Irq.Command, this.atBreak && (this.regs[CONTROL >> 1] & BREAK_IRQ) !== 0);
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    w.bool(this.atBreak);
    w.bool(this.waiting);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    this.atBreak = r.bool();
    this.waiting = r.bool();
  }
}

/** Bits 0 and 1: token and finish may interrupt. 2 and 3: they have happened.
 *  ビット 0 と 1: トークンと finish の割り込みを許可する。2 と 3: それぞれが
 *  発生した。 */
const PE_STATUS = 0x0a;
const PE_TOKEN = 0x0e;
/** How long after the command the interrupt comes, in cycles. Not at once, as
 *  the real chip would still be drawing.
 *  コマンドから割り込みまでの時間（サイクル）。実物のチップならまだ描画している
 *  はずなので、すぐには起こさない。 */
const DELAY = 500;

/** What a processor that reads a pixel gets as its alpha: 0 always 0, 1 always 255, 2 what
 *  is there.
 *  プロセッサがピクセルを読んだときの、アルファの値。0 なら常に 0、1 なら常に 255、2
 *  なら実際の値。 */
const PE_ALPHA_READ = 0x08;

/** And how those are written that the processor draws by itself (../gx/pokes.ts): how to
 *  mix them with the screen, the alpha to write, and which are left out because of theirs.
 *  プロセッサが自分で描くピクセル（../gx/pokes.ts）の書き方。画面の色との混ぜ方、書き
 *  込むアルファ、そしてアルファによってどのピクセルを描かないか。 */
const PE_BLEND = 0x02;
const PE_ALPHA = 0x04;
const PE_ALPHA_TEST = 0x06;

export class PixelEngine implements Device, Serializable {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x80);
  /** The token that comes with the next interrupt. / 次の割り込みで渡すトークン。 */
  private nextToken = 0;
  /** Pictures sent to the screen. / 画面に送った画像の枚数。 */
  pictures = 0;

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Finish, () => {
      this.regs[PE_STATUS >> 1] |= 8;
      this.update();
    });
    m.events.handle(Event.Token, () => {
      this.regs[PE_TOKEN >> 1] = this.nextToken;
      this.regs[PE_STATUS >> 1] |= 4;
      this.update();
    });
  }

  read(reg: number): number {
    return this.regs[(reg & 0xff) >> 1];
  }
  write(reg: number, v: number): void {
    const i = (reg & 0xff) >> 1;
    if (reg === PE_STATUS) {
      this.regs[i] = (v & 3) | (this.regs[i] & 12 & ~v);
      this.update();
    } else if (reg !== PE_TOKEN) this.regs[i] = v;
  }

  /** The colour of a pixel as the processor sees it. / プロセッサから見た、ピクセルの色。 */
  seenAlpha(colour: number): number {
    const how = this.regs[PE_ALPHA_READ >> 1] & 3;
    return (how & 2 ? colour : (colour & 0xffffff) | (how ? 0xff000000 : 0)) >>> 0;
  }

  /** The processor writes a pixel. / プロセッサがピクセルを書き込む。 */
  poke(pokes: Pokes, x: number, y: number, colour: number): void {
    const { regs } = this;
    pokes.add(x, y, colour, regs[PE_BLEND >> 1], regs[PE_ALPHA >> 1], regs[PE_ALPHA_TEST >> 1]);
  }

  /** From the parser: a pixel register was written. These aren't those above:
   *  they are set by graphics commands (BP, see ../gx/parser.ts), so this comes
   *  when all commands before it are done.
   *  パーサーから: ピクセル用のレジスタに書き込まれた。上にあるレジスタとは別の
   *  もので、グラフィックスコマンドで設定する（BP。../gx/parser.ts を参照）。
   *  そのため、これが呼ばれるのは、それより前のコマンドがすべて終わったときに
   *  なる。 */
  pixel(reg: number, value: number): void {
    if (reg === 0x45 && value & 2) this.m.events.at(Event.Finish, this.m.now + DELAY);
    else if (reg === 0x47) this.regs[PE_TOKEN >> 1] = value; // a token without interrupt
                                                             // 割り込みなしのトークン
    else if (reg === 0x48) {
      this.nextToken = value & 0xffff;
      this.m.events.at(Event.Token, this.m.now + DELAY);
    } else if (reg === 0x52 && value & 0x4000) this.pictures++; // copy it to the frame buffer
                                                                // 画像をフレームバッファにコピーする
  }

  private update(): void {
    const s = this.regs[PE_STATUS >> 1];
    this.m.irq(Irq.Token, (s & 5) === 5);
    this.m.irq(Irq.Finish, (s & 10) === 10);
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    w.u16(this.nextToken);
    w.f64(this.pictures);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    this.nextToken = r.u16();
    this.pictures = r.f64();
  }
}
