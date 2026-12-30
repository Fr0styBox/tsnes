/**
 * The buttons, all in one register: P1, also called JOYP, at $FF00.
 *
 *            bit 3   bit 2   bit 1   bit 0
 *   bit 5=0  Start   Select  B       A
 *   bit 4=0  Down    Up      Left    Right
 *
 * Eight buttons share four wires. A program pulls one of two lines low by
 * writing a 0 there, and then sees that row, where 0 means "pressed". It does
 * so twice, once for each row. With both selected, a wire is low if either of
 * its buttons is down.
 *
 * When one of the four wires goes from 1 to 0, an interrupt is requested. Few
 * games use that, but it is also what wakes the console from STOP.
 *
 * ボタン。すべてが 1 つのレジスタに入っている。$FF00 の P1（JOYP とも
 * 呼ばれる）。
 *
 *               ビット 3  ビット 2  ビット 1  ビット 0
 *   ビット 5=0  Start     Select    B         A
 *   ビット 4=0  下        上        左        右
 *
 * 8 個のボタンが 4 本の線を共用する。プログラムは、2 本ある選択線のどちらかに 0
 * を書いて Low にし、その行のボタンを読む。0 が「押されている」という意味。これ
 * を行ごとに、合わせて 2 回行う。両方を選ぶと、その線につながった 2 つのボタン
 * のどちらかが押されていれば Low になる。
 *
 * 4 本の線のどれかが 1 から 0 になると、割り込みが要求される。使うゲームは
 * 少ないが、STOP から復帰するのもこの信号による。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { type Interrupts, Irq } from "./interrupts";

/** The bits of a pad word, in the order of the table above.
 *  パッドの値の各ビット。上の表の順番。 */
export const GameBoyButton = {
  A: 0x01,
  B: 0x02,
  Select: 0x04,
  Start: 0x08,
  Right: 0x10,
  Left: 0x20,
  Up: 0x40,
  Down: 0x80,
} as const;

export class Joypad {
  private held = 0;
  /** Bits 4 and 5 as written. / 書き込まれたビット 4 と 5。 */
  private selected = 0;

  constructor(private readonly irq: Interrupts) {}

  get buttons(): number {
    return this.held;
  }

  setButtons(buttons: number): void {
    this.change(() => (this.held = buttons & 0xff));
  }

  /** Without a row, there are no buttons to be seen in P1.
   *  行が選ばれていなければ、P1 を読んでもボタンの状態は見えない。 */
  get rowSelected(): boolean {
    return this.selected !== 0x30;
  }

  /** The four wires: 0 where something is pressed in a selected row.
   *  4 本の線。選ばれた行で押されているところが 0。 */
  wires(): number {
    let low = 0;
    if (!(this.selected & 0x20)) low |= this.held & 0xf;
    if (!(this.selected & 0x10)) low |= this.held >> 4;
    return ~low & 0xf;
  }

  read(): number {
    return 0xc0 | this.selected | this.wires();
  }

  write(value: number): void {
    this.change(() => (this.selected = value & 0x30));
  }

  private change(action: () => void): void {
    const before = this.wires();
    action();
    if (before & ~this.wires()) this.irq.request(Irq.Joypad);
  }

  saveState(w: StateWriter): void {
    w.u8(this.held);
    w.u8(this.selected);
  }

  loadState(r: StateReader): void {
    this.held = r.u8();
    this.selected = r.u8();
  }
}
