/**
 * SI, the serial interface: four sockets for controllers.
 *
 * Programs can send any command and wait for the answer. But for reading the
 * buttons there is a faster way: the hardware asks all controllers by itself
 * a few times per picture, and the last answer is in two registers. In a third
 * one, the program puts what the controllers should do, which the hardware
 * tells them at the same time: rumble.
 *
 * == Registers ==
 *
 *   00, 0C, 18, 24   for each controller: the command to send, then two words
 *                    with its answer (../pad.ts says what is in them)
 *   30  SIPOLL       which controllers to ask, and how often
 *   34  SICOMCSR     for sending any other command: start, length, interrupts
 *   38  SISR         a byte for each controller: 20: there is a new answer that
 *                    nobody has read; the lower 4 bits: errors, 08: no answer
 *   80               128 bytes, where commands are written and answers read
 *
 * SI（シリアルインターフェース）。コントローラーをつなぐ 4 つの端子。
 *
 * プログラムは、どんなコマンドでも送って応答を待てる。ただし、ボタンを読むには
 * もっと速い方法がある。ハードウェアが 1 画面につき数回、自動ですべての
 * コントローラーに問い合わせ、最後の応答を 2 つのレジスタに入れておく。3 つ目の
 * レジスタには、コントローラーにさせたいこと、つまり振動の指示をプログラムが
 * 入れておき、ハードウェアが問い合わせと同時に伝える。
 *
 * == レジスタ ==
 *
 *   00, 0C, 18, 24   コントローラーごとに、送るコマンドと、応答の 2 ワード
 *                    （その中身は ../pad.ts にある）
 *   30  SIPOLL       どのコントローラーに、どのくらいの頻度で問い合わせるか
 *   34  SICOMCSR     ほかのコマンドを送るためのもの: 開始、長さ、割り込み
 *   38  SISR         コントローラーごとに 1 バイト。20: まだ読まれていない
 *                    新しい応答がある。下位 4 ビット: エラー、08: 応答なし
 *   80               128 バイト。コマンドを書き、応答を読む場所
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { UNPLUGGED } from "../pad";
import { CLOCK, type Device, Event, Irq, type Machine } from "./machine";

const POLL = 0x30;
const CONTROL = 0x34;
const STATUS = 0x38;
const BUFFER = 0x80;
/** What the hardware sends when it asks: 0x40, a byte that says in which form to
 *  answer, and one that has the motor in its last two bits: 0 off, 1 on, 2 off
 *  at once, with the brake.
 *  ハードウェアが問い合わせるときに送るもの。0x40、どの形式で答えるかを示す
 *  バイト、下位 2 ビットがモーターを表すバイトの順。モーターは 0: 停止、1:
 *  回転、2: ブレーキをかけてすぐに停止。 */
const MOTOR = 3;
const ON = 1;
/** In the answer: this bit is always on, and where sticks have their middle.
 *  XOR with 80 turns -128...127, as in ../pad.ts, into the 0...255 that is
 *  wanted here.
 *  応答の中で常に 1 のビットと、スティックの中央の値。../pad.ts と同じ -128〜
 *  127 の値を 80 と XOR すると、ここで必要な 0〜255 になる。 */
const FIRST = 0x0080_8080;
const SECOND = 0x8080_0000;

/** Control: a command is done, and may interrupt; it had no answer; there is new
 *  data from the hardware's own asking, and it may interrupt.
 *  コントロール。コマンドの完了と、その割り込みの許可。応答がなかったこと。
 *  ハードウェアの自動問い合わせで新しいデータが来たことと、その割り込みの許可。 */
const DONE = 0x80000000;
const DONE_IRQ = 0x40000000;
const ERROR = 0x20000000;
const DATA = 0x10000000;
const DATA_IRQ = 0x08000000;

export class SerialInterface implements Device, Serializable {
  readonly width = 4;
  private readonly regs = new Uint32Array(64);
  /** What the controllers say (../pad.ts): two numbers for each.
   *  コントローラーの状態（../pad.ts）。1 台につき 2 つの数値。 */
  private readonly pads = Uint32Array.of(0, 0, UNPLUGGED, 0, UNPLUGGED, 0, UNPLUGGED, 0);
  /** Which controllers are shaking, a bit for each.
   *  振動しているコントローラー。1 台につき 1 ビット。 */
  rumble = 0;

  constructor(private readonly m: Machine) {
    m.events.handle(Event.Serial, () => this.finish());
  }

  /** From the page: what a controller says from now on.
   *  ページから: コントローラーの、これからの状態。 */
  setPad(player: number, pad: number, more: number): void {
    this.pads[2 * player] = pad;
    this.pads[2 * player + 1] = more;
  }

  read(reg: number): number {
    const { regs } = this;
    const v = regs[(reg & 0xff) >> 2];
    if (reg < POLL && reg % 12 === 4) { // the first half of the answer: seen / 応答の前半: 読まれた
      regs[STATUS >> 2] &= ~(0x20000000 >>> (8 * Math.floor(reg / 12)));
      this.update();
    }
    return v;
  }

  write(reg: number, v: number): void {
    const { regs } = this;
    const i = (reg & 0xff) >> 2;
    if (reg === CONTROL) {
      // A one takes DONE back. ERROR and DATA can't be written: they follow
      // from what happens.
      // DONE は、1 を書くと消える。ERROR と DATA は書き込めず、実際に起きたこと
      // によって決まる。
      regs[i] = (v & ~(DONE | ERROR | DATA)) | (regs[i] & (DONE | ERROR | DATA) & ~(v & DONE));
      if (v & 1) this.m.events.at(Event.Serial, this.m.now + CLOCK * 0.0001);
      this.update();
    } else if (reg === STATUS) {
      regs[i] &= ~(v & 0x0f0f0f0f); // errors are cleared by writing ones / エラーは 1 を書くと消える
    } else regs[i] = v;
  }

  /** The hardware asks the controllers: those that the program has switched on,
   *  in bits 7 to 4 of POLL. Called once per field (../gamecube.ts).
   *  ハードウェアがコントローラーに問い合わせる。対象は、プログラムが POLL の
   *  ビット 7〜4 で有効にしたもの。1 フィールドに 1 回呼ばれる
   *  （../gamecube.ts）。 */
  poll(): void {
    const { regs, pads } = this;
    this.rumble = 0;
    for (let i = 0; i < 4; i++) {
      if (!(regs[POLL >> 2] & (0x80 >> i))) continue;
      const at = 3 * i;
      if (pads[2 * i] !== UNPLUGGED) {
        if ((regs[at] & MOTOR) === ON) this.rumble |= 1 << i;
        regs[at + 1] = pads[2 * i] ^ FIRST;
        regs[at + 2] = pads[2 * i + 1] ^ SECOND;
        regs[STATUS >> 2] |= 0x20000000 >>> (8 * i);
      } else {
        regs[at + 1] = 0x80000000; // error: no answer / エラー: 応答なし
        regs[at + 2] = 0;
        regs[STATUS >> 2] |= 0x08000000 >>> (8 * i);
      }
    }
    this.update();
  }

  /** A command has been sent, and an answer has come.
   *  コマンドが送られ、応答が返ってきた。 */
  private finish(): void {
    const { regs } = this;
    const channel = (regs[CONTROL >> 2] >>> 1) & 3;
    regs[CONTROL >> 2] = (regs[CONTROL >> 2] & ~(1 | ERROR)) | DONE;
    if (this.pads[2 * channel] === UNPLUGGED) {
      regs[CONTROL >> 2] |= ERROR;
      regs[STATUS >> 2] |= 0x08000000 >>> (8 * channel);
    } else {
      const command = regs[BUFFER >> 2] >>> 24;
      if (command === 0x00 || command === 0xff) regs[BUFFER >> 2] = 0x09000000; // its type: a controller
                                                                                // 種類: コントローラー
      else { // 0x41, 0x42: what the sticks say when nobody touches them
             // 0x41、0x42: 誰も触っていないときのスティックの値
        regs[BUFFER >> 2] = 0x00808080;
        regs[(BUFFER >> 2) + 1] = 0x80800000;
        regs[(BUFFER >> 2) + 2] = 0;
      }
    }
    this.update();
  }

  /** DATA is up while any controller's answer hasn't been read.
   *  まだ読まれていない応答があるコントローラーが 1 台でもあれば、DATA は 1 に
   *  なる。 */
  private update(): void {
    const { regs } = this;
    if (regs[STATUS >> 2] & 0x20202020) regs[CONTROL >> 2] |= DATA;
    else regs[CONTROL >> 2] &= ~DATA;
    const c = regs[CONTROL >> 2];
    this.m.irq(Irq.Serial, ((c & DONE) !== 0 && (c & DONE_IRQ) !== 0) || ((c & DATA) !== 0 && (c & DATA_IRQ) !== 0));
  }

  saveState(w: StateWriter): void {
    w.array(this.regs);
    w.array(this.pads);
    w.u8(this.rumble);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
    r.array(this.pads);
    this.rumble = r.u8();
  }
}
