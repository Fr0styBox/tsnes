/**
 * The standard NES controller. Inside is a 4021, an 8-bit shift register that
 * loads its bits in parallel and sends them out one at a time over the cable.
 *
 * The CPU's side of it ($4016 write, $4016/$4017 reads) works like this:
 *
 * - Writing bit 0 of $4016 drives the "strobe" line to both ports. While strobe
 *   is high, the shift register keeps reloading from the current state of the
 *   buttons (so reads keep returning the A button).
 * - When strobe goes low, the register keeps the state of that moment, and each
 *   read of $4016 (pad 1) / $4017 (pad 2) shifts out one bit, in this order: A,
 *   B, Select, Start, Up, Down, Left, Right.
 * - After all 8 bits, official controllers return 1 forever (the shift
 *   register's serial input is tied high).
 *
 * Only bit 0 of a read carries pad data. The high bits are CPU open bus, which
 * the Bus fills in. Games that read $4016 with LDA absolute see $40 in those
 * bits (the high byte of the address), and a few games depend on it.
 *
 * Layout of the button byte, used throughout the emulator (and in TAS movies):
 * bit 0=A, 1=B, 2=Select, 3=Start, 4=Up, 5=Down, 6=Left, 7=Right.
 *
 * NES（ファミコン）の標準コントローラー。中身は 4021 という 8 ビットの
 * シフトレジスタで、全ビットを同時に（並列に）取り込み、ケーブルを通して 1
 * ビットずつ（直列に）送り出す。
 *
 * CPU からは次のように使う（$4016 への書き込みと、$4016/$4017 の読み込み）。
 *
 * - $4016 のビット 0 に書くと、両方のポートの「ストローブ」（strobe）線の状態が
 *   変わる。ストローブが High の間、シフトレジスタは今のボタンの状態を取り込み
 *   続ける（だから、何度読んでも A ボタンの状態が返る）。
 * - ストローブが Low になると、その瞬間の状態が保持される。以後、$4016（パッド
 *   1）/$4017（パッド 2）を読むたびに 1 ビットずつ出てくる。順番は、A、B、
 *   Select、Start、上、下、左、右。
 * - 8 ビットをすべて読み終わると、純正のコントローラーはずっと 1 を返す
 *   （シフトレジスタの直列入力が High に固定されているため）。
 *
 * 読んだ値のうち、パッドのデータはビット 0 だけ。上位ビットは CPU の
 * オープンバスで、Bus が補う。$4016 を LDA absolute で読むと、そこには $40
 * （アドレスの上位バイト）が見える。これに依存しているゲームもいくつかある。
 *
 * エミュレーター全体（と TAS ムービー）で使うボタンのバイトの並び: ビット 0=A、
 * 1=B、2=Select、3=Start、4=上、5=下、6=左、7=右。
 */

import type { StateReader, StateWriter, Serializable } from "../shared/serialize";

/** Bit values of the buttons. This is an object that exists at runtime (not a
 *  const enum), so that the plugin API can hand the table to user scripts.
 *  ボタンのビット値。プラグイン API がこの表をユーザーのスクリプトに渡せるよう
 *  に、const enum ではなく、実行時に存在するオブジェクトにしてある。 */
export const Button = {
  A: 0x01,
  B: 0x02,
  Select: 0x04,
  Start: 0x08,
  Up: 0x10,
  Down: 0x20,
  Left: 0x40,
  Right: 0x80,
} as const;
export type Button = (typeof Button)[keyof typeof Button];

export class Controller implements Serializable {
  /** Live button state, set by the frontend (or TAS playback) per frame.
   *  今のボタンの状態。フロントエンド（または TAS の再生）がフレームごとに設定
   *  する。 */
  buttons = 0;

  private strobe = false;
  private shift = 0;

  setStrobe(on: boolean): void {
    if (this.strobe && !on) {
      // Falling edge: latch the snapshot games will serially read out.
      // 立ち下がり: ゲームが 1 ビットずつ読み出す状態を、ここでラッチする。
      this.shift = this.buttons;
    }
    this.strobe = on;
  }

  /** One serial read. It changes the register (by shifting it), and that is why
   *  the double read caused by DMC DMA can make games miss inputs. We reproduce
   *  that in the Bus.
   *  1 ビットの読み出し。読むとレジスタがシフトして、中身が変わる。DMC DMA
   *  による二重読み込みで、ゲームが入力を取りこぼすことがあるのはこのため。その
   *  動作は Bus で再現している。 */
  read(): number {
    if (this.strobe) return this.buttons & 1; // live A while strobed / ストローブ中は今の A の状態
    const bit = this.shift & 1;
    // The serial input is tied high, so ones follow behind the real bits.
    // 直列入力は High に固定されているので、本物のビットの後には 1 が続く。
    this.shift = (this.shift >> 1) | 0x80;
    return bit;
  }

  /** Side-effect-free view for debuggers/tracing.
   *  デバッガとトレース用の、副作用のない読み出し。 */
  peek(): number {
    return this.strobe ? this.buttons & 1 : this.shift & 1;
  }

  saveState(w: StateWriter): void {
    w.u8(this.buttons);
    w.bool(this.strobe);
    w.u8(this.shift);
  }

  loadState(r: StateReader): void {
    this.buttons = r.u8();
    this.strobe = r.bool();
    this.shift = r.u8();
  }
}
