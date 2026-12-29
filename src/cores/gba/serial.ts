/**
 * The serial port: the socket for the link cable, with nothing plugged in.
 *
 * Apart from power and ground, it has four lines: SO and SI (serial out and in),
 * SC (the clock) and SD (data in both directions). What they mean is up to the
 * program, by way of two registers:
 *
 *   RCNT 15-14   SIOCNT 13-12
 *     0               0         Normal, 8 bits: two consoles exchange a byte. One of
 *                               them gives the clock, and with every tick, each puts
 *                               a bit on SO and takes one from SI.
 *     0               1         Normal, 32 bits
 *     0               2         Multiplayer: up to four consoles. One after the other
 *                               sends 16 bits over SD, and all of them hear it.
 *     0               3         UART: bytes with start and stop bits, without a
 *                               clock, as on a PC's serial port
 *     2                         General purpose: the program sets or reads each line
 *                               itself. (Rumble and other accessories use this.)
 *     3                         JOY Bus: the protocol of a GameCube controller. The
 *                               GameCube asks, and we answer.
 *
 * Here, there is never anybody at the other end. But games look, some of them each
 * time they start, so they have to find what they would on a console without a cable:
 *
 *   - Resistors pull the unconnected inputs up, so SI and SC read as 1, and whatever
 *     is received is nothing but ones.
 *   - A console that gives the clock itself doesn't notice that it is alone. Its
 *     transfer takes as long as usual, and ends with an interrupt.
 *   - One that waits for somebody else's clock waits forever. That includes every
 *     console in multiplayer mode: the cable has two different plugs, and only the
 *     first console's connects SI to ground. That is how a console learns that it is
 *     the one that gives the clock.
 *
 * What UART and JOY Bus need besides the registers is left out: without a partner,
 * nothing would come of it.
 *
 * (Test ROMs: mGBA's "SIO register R/W tests" and "SIO timing tests", and alyosha's
 * Serial/. All of them are made to run without a cable.)
 *
 * シリアルポート。通信ケーブルの差し込み口で、何もつながっていない状態。
 *
 * 電源とグラウンドのほかに、4 本の線がある。SO と SI（シリアル出力と入力）、SC
 * （クロック）、SD（双方向のデータ）。使い方はプログラムが 2 つのレジスタで決める。
 *
 *   RCNT 15-14   SIOCNT 13-12
 *     0               0         ノーマル、8 ビット。2 台が 1 バイトを交換する。片方が
 *                               クロックを出し、その 1 回ごとに、どちらも SO に 1
 *                               ビットを出して、SI から 1 ビットを受け取る。
 *     0               1         ノーマル、32 ビット
 *     0               2         マルチプレイヤー。最大 4 台。1 台ずつ順に SD へ 16
 *                               ビットを送り、全員がそれを受け取る。
 *     0               3         UART。クロックなしで、スタートビットとストップビットの
 *                               付いたバイトを送る。PC のシリアルポートと同じ
 *     2                         汎用。プログラムが各線を直接操作し、読み取る。（振動
 *                               などの周辺機器が使う）
 *     3                         JOY Bus。ゲームキューブのコントローラーのプロトコル。
 *                               ゲームキューブが尋ね、こちらが答える。
 *
 * ここでは、相手がつながることはない。しかし、ゲームは相手を探す。起動するたびに
 * 確かめるものもある。そのときに見えるものは、ケーブルのない実機と同じでなければ
 * ならない。
 *
 *   - つながっていない入力は、抵抗で 1 に引き上げられている。そのため SI と SC は 1 と
 *     読め、受信した値は全ビットが 1 になる。
 *   - 自分でクロックを出す本体は、相手がいないことに気づかない。転送にはいつもどおりの
 *     時間がかかり、割り込みで終わる。
 *   - 相手のクロックを待つ本体は、永久に待つ。マルチプレイヤーモードでは、必ずこう
 *     なる。ケーブルの 2 つのプラグは違うもので、SI をグラウンドにつなぐのは 1 台目の
 *     プラグだけ。クロックを出すのが自分だということを、本体はこれで知る。
 *
 * UART と JOY Bus については、レジスタだけを用意してある。相手がいなければ、それ以上の
 * ことは起きないため。
 *
 * （テスト ROM: mGBA の「SIO register R/W tests」と「SIO timing tests」、alyosha の
 * Serial/。どれも、ケーブルなしで動かすように作られている）
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { Event, type Timeline } from "./events";
import { type Interrupts, Irq } from "./irq";

// SIOCNT, in the two normal modes / SIOCNT。2 つのノーマルモードの場合
/** We give the clock. / クロックを自分が出す。 */
const OWN_CLOCK = 0x0001;
/** 2 MHz instead of 256 kHz. / 256 kHz ではなく 2 MHz。 */
const FAST = 0x0002;
/** What SO is while nothing is transferred. Programs use it to say "I'm ready".
 *  転送していないときの SO。プログラムは「準備ができた」という合図に使う。 */
const SO = 0x0008;
/** Set to begin; the hardware clears it at the end.
 *  1 にすると始まる。終わるとハードウェアが 0 に戻す。 */
const BUSY = 0x0080;
const INTERRUPT = 0x4000;
/** Those that remember what was written. Bits 4 to 6 don't exist in normal mode,
 *  and in the others, they can only be read.
 *  書いた値を覚えるビット。ビット 4〜6 は、ノーマルモードにはなく、ほかのモードでは
 *  読むことしかできない。 */
const CONTROL_BITS = 0x7f8f;

/** The lines, as in RCNT, bits 0-3. / 線の状態。RCNT のビット 0〜3 と同じ並び。 */
const enum Line {
  SC = 1,
  SD = 2,
  SI = 4,
  SO = 8,
}

/** Cycles per bit, slow and fast. / 1 ビットあたりのサイクル数。遅い場合と速い場合。 */
const SLOW_BIT = 64;
const FAST_BIT = 8;
/** And this many more for the whole transfer, whether it is slow or fast, long or
 *  short. The clock begins with the transfer: one that starts a cycle later also ends
 *  a cycle later. A timer, in contrast, uses a clock that is always running, and has
 *  to wait for its next tick. (Test ROMs: SIO timing tests, Serial/serial_time*.)
 *  転送全体では、さらにこれだけかかる。遅くても速くても、長くても短くても同じ。
 *  クロックは転送と同時に動き始めるので、1 サイクル遅く始めれば、終わりも 1
 *  サイクル遅くなる。これに対してタイマーは、常に動いているクロックを使い、次の
 *  区切りを待つ。（テスト ROM: SIO timing tests、Serial/serial_time*） */
const EXTRA = 6;

const enum Mode {
  Normal8,
  Normal32,
  Multiplayer,
  Uart,
  GeneralPurpose,
  JoyBus,
}

export class Serial {
  /** RCNT. */
  private lines = 0;
  /** SIOCNT. */
  private control = 0;
  /** SIODATA8: to be sent, and what came back. In multiplayer mode, 16 bits.
   *  SIODATA8。送る値で、後から受け取った値になる。マルチプレイヤーでは 16
   *  ビット。 */
  private data = 0;
  /** The same for 32 bits, in two halves. / 32 ビットの場合の同じもの。半分ずつ。 */
  private readonly longData = new Uint16Array(2);
  /** JOYCNT and JOYSTAT. */
  private joyControl = 0;
  private joyStatus = 0;
  /** A transfer with our own clock is under way. / 自分のクロックで転送している。 */
  private transferring = false;

  constructor(private readonly time: Timeline, private readonly irq: Interrupts) {
    time.on(Event.SerialDone, () => this.finish());
  }

  private get mode(): Mode {
    if (this.lines & 0x8000) return this.lines & 0x4000 ? Mode.JoyBus : Mode.GeneralPurpose;
    return (this.control >>> 12) & 3;
  }

  // ---- registers / レジスタ --------------------------------------------------------

  /** -1: there is no such register. (UNREADABLE in io.ts)
   *  -1 は、そのレジスタがないことを表す。（io.ts の UNREADABLE） */
  read(address: number): number {
    switch (address) {
      case 0x120: return this.longData[0];
      case 0x122: return this.longData[1];
      // What the third and fourth player have sent. (In multiplayer mode, the
      // first two are in the registers above.)
      // 3 人目と 4 人目が送った値。（マルチプレイヤーモードでは、1 人目と 2 人目の
      // 値が上のレジスタに入る）
      case 0x124:
      case 0x126: return 0;
      case 0x128: return this.readControl();
      // In UART mode, one reads what has been received.
      // UART モードでは、受信したものが読める。
      case 0x12a: return this.mode === Mode.Uart ? 0 : this.data;
      case 0x134: return this.readLines();
      case 0x140: return this.joyControl;
      // What the GameCube has sent, and what it is to get. (The latter can't be
      // read.) / ゲームキューブが送ってきたものと、渡すもの。（後者は読めない）
      case 0x150:
      case 0x152:
      case 0x154:
      case 0x156: return 0;
      case 0x158: return this.joyStatus;
      default: return -1;
    }
  }

  private readControl(): number {
    switch (this.mode) {
      // Bit 2: we aren't the first. Bit 3: nobody holds SD down, which would mean
      // "not ready".
      // ビット 2: 1 台目ではない。ビット 3: 「準備ができていない」という意味で SD を
      // 0 にしている者はいない。
      case Mode.Multiplayer: return this.control | 0x000c;
      // Bit 5: nothing has been received. / ビット 5: 何も受信していない。
      case Mode.Uart: return this.control | 0x0020;
      // Bit 2: SI. / ビット 2: SI。
      default: return this.control | Line.SI;
    }
  }

  private readLines(): number {
    let now: number;
    switch (this.mode) {
      case Mode.Normal8:
      case Mode.Normal32: now = Line.SC | Line.SI | (this.control & SO); break;
      case Mode.JoyBus: now = Line.SI | Line.SO; break;
      // Bits 4-7: which lines are outputs, and have the value from bits 0-3.
      // ビット 4〜7 は、どの線が出力か。出力の線は、ビット 0〜3 の値になる。
      case Mode.GeneralPurpose: now = (this.lines | ~(this.lines >>> 4)) & 0xf; break;
      default: now = Line.SC | Line.SD | Line.SI | Line.SO;
    }
    return (this.lines & 0xc1f0) | now;
  }

  write(address: number, value: number, mask: number): void {
    const change = (before: number): number => (before & ~mask) | (value & mask);
    switch (address) {
      case 0x120:
      case 0x122:
        // In multiplayer mode, only the others can write here. For the remaining
        // modes, these registers don't exist.
        // マルチプレイヤーモードでは、ここに書けるのは相手だけ。ほかのモードには、この
        // レジスタはない。
        if (this.mode === Mode.Normal32) this.longData[(address >>> 1) & 1] = change(this.longData[(address >>> 1) & 1]);
        break;
      case 0x128:
        this.control = change(this.control) & CONTROL_BITS;
        this.startOrStop();
        break;
      case 0x12a: if (this.mode !== Mode.Uart) this.data = change(this.data); break;
      case 0x134:
        this.lines = change(this.lines) & 0xc1ff;
        this.startOrStop();
        break;
      case 0x140:
        this.joyControl = change(this.joyControl) & 0x40; // the interrupt / 割り込み
        break;
      case 0x158:
        this.joyStatus = change(this.joyStatus) & 0x30; // for any purpose / 用途は自由
        break;
    }
  }

  // ---- transfers / 転送 ------------------------------------------------------------

  /** After a write to one of the two that decide about it.
   *  転送を左右する 2 つのレジスタのどちらかに書かれた後。 */
  private startOrStop(): void {
    const { mode, control } = this;
    const normal = mode === Mode.Normal8 || mode === Mode.Normal32;
    const wanted = normal && (control & (BUSY | OWN_CLOCK)) === (BUSY | OWN_CLOCK);
    if (wanted === this.transferring) return;
    this.transferring = wanted;
    if (wanted) {
      const bits = mode === Mode.Normal32 ? 32 : 8;
      this.time.schedule(Event.SerialDone, this.time.now + bits * (control & FAST ? FAST_BIT : SLOW_BIT) + EXTRA);
    } else {
      this.time.cancel(Event.SerialDone);
    }
  }

  /** The last bit has gone out. In exchange, as many ones have come in. With 8 bits,
   *  the upper half of the register stays as it was. (Serial/serial_read_data)
   *  最後のビットが出た。代わりに、同じ数の 1 が入ってきた。8 ビットの場合、
   *  レジスタの上位半分はそのまま残る。（Serial/serial_read_data） */
  private finish(): void {
    this.transferring = false;
    this.control &= ~BUSY;
    if (this.mode === Mode.Normal32) this.longData.fill(0xffff);
    else this.data |= 0xff;
    if (this.control & INTERRUPT) this.irq.request(Irq.Serial);
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    w.u16(this.lines);
    w.u16(this.control);
    w.u16(this.data);
    w.u16(this.longData[0]);
    w.u16(this.longData[1]);
    w.u8(this.joyControl);
    w.u8(this.joyStatus);
    w.bool(this.transferring);
  }

  loadState(r: StateReader): void {
    this.lines = r.u16();
    this.control = r.u16();
    this.data = r.u16();
    this.longData[0] = r.u16();
    this.longData[1] = r.u16();
    this.joyControl = r.u8();
    this.joyStatus = r.u8();
    this.transferring = r.bool();
  }
}
