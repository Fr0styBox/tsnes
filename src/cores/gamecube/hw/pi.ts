/**
 * PI, the processor interface: collects all interrupts, and takes what the
 * processor writes to the graphics pipe to where it should go.
 *
 * == The pipe ==
 *
 * Graphics commands are written to 0xCC008000, all to the same address. The
 * processor collects 32 bytes and sends them at once; PI writes them to a
 * ring buffer in RAM. CP (cp.ts) reads that at its own pace. While a program
 * makes a display list, PI writes to another buffer, which CP doesn't read.
 *
 * Here the bytes wait in PIPE (../memory.ts) until something needs to know.
 *
 * == Interrupts ==
 *
 * The processor has a single line for all devices. PI's CAUSE register has a
 * bit for each of them, which is 1 as long as that device wants something, and
 * MASK says which ones may interrupt. A handler reads CAUSE to find out who it
 * was, and then the registers of that device.
 *
 * PI（プロセッサインターフェース）。すべての割り込みを集め、プロセッサが
 * グラフィックスパイプに書き込んだものを、行き先へ届ける。
 *
 * == パイプ ==
 *
 * グラフィックスコマンドは、すべて同じアドレス、0xCC008000 に書き込む。
 * プロセッサは 32 バイトたまるとまとめて送り、PI がそれを RAM のリングバッファ
 * に書き込む。CP（cp.ts）は、自分のペースでそれを読む。プログラムが
 * ディスプレイリストを作っている間、PI は別のバッファに書き込み、CP はそれを読
 * まない。
 *
 * ここでは、内容が必要になるまで、バイトを PIPE（../memory.ts）にためておく。
 *
 * == 割り込み ==
 *
 * プロセッサにある割り込み線は、全デバイスで 1 本だけ。PI の CAUSE レジスタに
 * は、デバイスごとに 1 ビットがあり、そのデバイスが割り込みを求めている間は 1
 * になる。どれに割り込みを許すかは、MASK で決める。ハンドラは CAUSE を読んで
 * どのデバイスかを調べ、次にそのデバイスのレジスタを読む。
 */

import type { Serializable, StateReader, StateWriter } from "../../shared/serialize";
import { PENDING, PIPE, PIPE_COUNT, type GameCubeMemory } from "../memory";
import { type Device, Irq } from "./machine";

const CAUSE = 0x00; //      INTSR
const MASK = 0x04; //       INTMR
const RING_START = 0x0c; // the ring buffer: its first line of 32 bytes
                         // リングバッファの最初の 32 バイトのライン
const RING_END = 0x10; //   its last line; RING_WRITE: where the next one is written
                       //   最後のライン。RING_WRITE: 次に書き込むライン
const RING_WRITE = 0x14;
const REVISION = 0x2c; //   which version of the chip this is / このチップの版
/** In CAUSE: the reset button isn't held down.
 *  CAUSE のビット: リセットボタンは押されていない。 */
const NOT_PRESSED = 0x10000;

export class ProcessorInterface implements Device, Serializable {
  readonly width = 4;
  private cause = NOT_PRESSED;
  private mask = 0;
  /** RING_START, RING_END, RING_WRITE. */
  private start = 0;
  private end = 0;
  private at = 0;
  /** For reading the pipe, whose bytes are in big-endian order.
   *  パイプを読むためのもの。パイプのバイトはビッグエンディアンの順に並んで
   *  いる。 */
  private readonly view: DataView;
  /** 32 bytes more have arrived in RAM. / RAM に新しく 32 バイトが届いた。 */
  onBurst: () => void = () => {};
  /** The processor should be interrupted. / プロセッサに割り込みをかける必要がある。 */
  onPending: () => void = () => {};

  constructor(private readonly mem: GameCubeMemory) {
    this.view = new DataView(mem.memory.buffer);
  }

  /** From a device: its line goes up or down.
   *  デバイスから: 割り込み線がアサートされた、または取り下げられた。 */
  irq(line: Irq, on: boolean): void {
    this.cause = on ? this.cause | (1 << line) : this.cause & ~(1 << line);
    this.update();
  }

  /** The button on the console. It doesn't reset anything: it only asks for an
   *  interrupt, and the game is expected to start itself again.
   *  本体にあるボタン。何かをリセットするわけではなく、割り込みを要求するだけ。
   *  ゲームが自分で最初からやり直すことになっている。 */
  resetButton(down: boolean): void {
    this.cause = down ? this.cause & ~NOT_PRESSED : this.cause | NOT_PRESSED;
    if (down) this.irq(Irq.Reset, true); // until the program has seen it / プログラムが確認するまで
  }

  /** Tell the processor whether anything wants to interrupt it. PENDING is in
   *  memory, where compiled code can see it, too.
   *  割り込みを求めているものがあるかどうかを、プロセッサに伝える。PENDING は
   *  メモリ上にあり、コンパイルされたコードからも見える。 */
  private update(): void {
    const pending = this.cause & this.mask & 0x3fff ? 1 : 0;
    const at = PENDING >> 2;
    const { i32 } = this.mem;
    const before = i32[at];
    i32[at] = (before & ~1) | pending; // bit 1 is the decrementer's / ビット 1 はデクリメンタのもの
    if (pending && !(before & 1)) this.onPending();
  }

  read(reg: number): number {
    switch (reg) {
      case CAUSE: return this.cause;
      case MASK: return this.mask;
      case RING_START: return this.start;
      case RING_END: return this.end;
      case RING_WRITE: return this.at;
      case REVISION: return 0x246500b1;
    }
    return 0;
  }

  write(reg: number, v: number): void {
    switch (reg) {
      // Writing ones only clears the two lowest bits (an error, and the reset
      // button). The others go away at their source.
      // 1 を書いて消せるのは、下位 2 ビット（エラーとリセットボタン）だけ。ほか
      // は、発生元のほうで消える。
      case CAUSE: this.cause &= ~(v & 3); break;
      case MASK: this.mask = v; break;
      // Addresses of lines of 32 bytes.
      // 32 バイトのラインのアドレス。
      case RING_START: this.start = v & 0x3ffffe0; return;
      case RING_END: this.end = v & 0x3ffffe0; return;
      case RING_WRITE: this.at = v & 0x3ffffe0; return; // (a 1 on top: it went around)
                                                        // （最上位の 1 は、一周したという印）
      default: return;
    }
    this.update();
  }

  /** Move what is in the pipe to RAM, as far as it makes up 32 bytes. The rest
   *  has to wait, as on the real machine. That's why programs write zeros
   *  after their last command: they mean "nothing", and push it out.
   *  パイプの中身を、32 バイトそろった分だけ RAM に移す。残りは、実機と同じよう
   *  に待つ。そのためプログラムは、最後のコマンドの後に 0 を書き込む。0 は「何
   *  もしない」という意味で、残っているコマンドを押し出す。 */
  drain(): void {
    const { u32, u8 } = this.mem;
    const count = u32[PIPE_COUNT >> 2];
    const whole = count & ~31;
    if (!whole) return;
    for (let i = 0; i < whole; i += 32) {
      for (let k = 0; k < 32; k += 4) this.mem.writePhysical(this.at + k, this.view.getUint32(PIPE + i + k));
      this.at = this.at === this.end ? this.start : this.at + 32;
      this.onBurst();
    }
    u8.copyWithin(PIPE, PIPE + whole, PIPE + count);
    u32[PIPE_COUNT >> 2] = count - whole;
  }

  saveState(w: StateWriter): void {
    for (const v of [this.cause, this.mask, this.start, this.end, this.at]) w.u32(v);
  }
  loadState(r: StateReader): void {
    this.cause = r.u32();
    this.mask = r.u32();
    this.start = r.u32();
    this.end = r.u32();
    this.at = r.u32();
  }
}
