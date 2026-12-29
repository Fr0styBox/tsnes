/**
 * The Game Boy Advance (2001): the chips, and how they are connected.
 *
 * Nearly everything is on one piece of silicon: the ARM7TDMI, the picture chip,
 * the sound, four DMA channels and four timers. Next to it are 256 KB of memory,
 * the screen, and the cartridge.
 *
 *            +--------------------------------------------------+
 *            |  CPU ----- bus ------ DMA                        |
 *            |             |                                    |
 *            |   +------+--+---+-------+--------+--------+      |
 *            | BIOS   fast   picture  sound   timers   buttons  |
 *            |        RAM    + its                              |
 *            |               memory                             |
 *            +-------------+------------------+-----------------+
 *                          |                  |
 *                      large RAM          cartridge
 *
 * To read the code, begin with bus.ts: every cycle passes through there. Then
 * events.ts, for how the other chips keep up, and cpu/arm7tdmi.ts.
 *
 * ゲームボーイアドバンス（2001 年）。各チップと、そのつながり。
 *
 * ほぼすべてが 1 つのチップに入っている。ARM7TDMI、画面用のチップ（PPU）、
 * 音声、4 つの DMA チャンネル、4 つのタイマー。その外にあるのは、256 KB の
 * メモリ、液晶画面、カートリッジ。
 *
 *            +--------------------------------------------------+
 *            |  CPU ---- バス ------ DMA                        |
 *            |             |                                    |
 *            |   +------+--+---+-------+--------+--------+      |
 *            | BIOS   高速    PPU     音声   タイマー ボタン    |
 *            |        RAM   とその                              |
 *            |              メモリ                              |
 *            +-------------+------------------+-----------------+
 *                          |                  |
 *                    大容量の RAM       カートリッジ
 *
 * コードは bus.ts から読むとよい。すべてのサイクルがそこを通る。次に、ほかの
 * チップがどう歩調を合わせるかを events.ts で、それから cpu/arm7tdmi.ts を
 * 読む。
 */

import { StateReader, StateWriter } from "../shared/serialize";
import { runBios, start } from "./bios/bios";
import { buildBios, LAST_WORD_OF_START } from "./bios/program";
import { BIOS_SIZE, Bus } from "./bus";
import { Cart, type CartOptions } from "./cart/cart";
import { Arm7tdmi, Vector } from "./cpu/arm7tdmi";
import { Dma } from "./dma";
import { Timeline } from "./events";
import { Io } from "./io";
import { Interrupts } from "./irq";
import { Keypad } from "./keypad";
import { CYCLES_PER_FRAME, Ppu } from "./ppu/ppu";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./ppu/registers";
import { Timers } from "./timers";

/** 2^24 cycles per second. / 1 秒に 2^24 サイクル。 */
export const CLOCK = 16_777_216;

/** "GB", and the version of the layout of our savestates.
 *  「GB」と、ステートセーブの形式の番号。 */
const GBA_STATE_FORMAT = 0x47420001;

/**
 * When the CPU is about to execute a game's first instruction, the BIOS has been
 * running for a while, and the picture chip is somewhere in the middle of a
 * picture: line 126. Programs that count
 * cycles can tell, so with our own BIOS, which begins with the game, we set the
 * clock to where it would be. The picture is a little ahead of the timers'
 * divider, because it was switched on earlier.
 *
 * (Test ROMs: alyosha's ppu/start_up*, irq/IRQ_sub_2 and Interactions/Halt_IRQ
 * for the picture. For the divider, timer/timer: it can only tell where a group
 * of 64 cycles begins, not how many of them have passed.)
 *
 * CPU がゲームの最初の命令を実行しようとするとき、実機では BIOS がしばらく
 * 動いた後で、PPU は画面の途中（走査線 126）を描いている。サイクルを数える
 * プログラムには、この違いがわかる。自作の BIOS はゲームの開始と同時に
 * 始まるので、時計を実機での時刻に合わせておく。画面の方がタイマーの分周器より
 * 少し進んでいるのは、先にオンになったため。
 *
 * （テスト ROM: 画面については alyosha の ppu/start_up*、irq/IRQ_sub_2、
 * Interactions/Halt_IRQ。分周器については timer/timer。後者でわかるのは、64
 * サイクルの区切りがどこにあるかだけで、それまでに何回過ぎたかはわからない）
 */
const START_OF_GAME = 156_056;
const PICTURE_AHEAD = 17;

export interface GbaOptions extends CartOptions {
  /** Nintendo's BIOS, 16 KB. Without it, ours is used (bios/).
   *  任天堂の BIOS（16 KB）。なければ自作のものを使う（bios/）。 */
  bios?: Uint8Array;
}

export class Gba {
  readonly screenWidth = SCREEN_WIDTH;
  readonly screenHeight = SCREEN_HEIGHT;

  readonly time = new Timeline();
  readonly irq = new Interrupts(this.time);
  readonly dma = new Dma(this.time, this.irq);
  readonly timers = new Timers(this.time, this.irq);
  readonly keypad = new Keypad(this.irq);
  readonly ppu = new Ppu(this.time, this.irq, this.dma);
  readonly io = new Io(this.ppu, this.dma, this.timers, this.keypad, this.irq);
  readonly cart: Cart;
  readonly bus: Bus;
  readonly cpu: Arm7tdmi;
  /** Which BIOS this is: the sum of its words, or 0 for ours. A program may be in
   *  the middle of it when a savestate is made, so the state only fits the same
   *  one.
   *  どの BIOS か。全ワードの合計で表し、自作のものは 0。ステートセーブを作る
   *  とき、プログラムが BIOS の途中にいることもあるので、同じ BIOS でしか
   *  読み込めない。 */
  readonly biosSum: number;

  constructor(rom: Uint8Array, options: GbaOptions = {}) {
    if (options.bios && options.bios.length !== BIOS_SIZE) throw new Error("a GBA BIOS has 16 KB");
    this.biosSum = options.bios ? sumOfWords(options.bios) : 0;
    this.cart = new Cart(rom, this.time, options);
    this.bus = new Bus(this.time, this.irq, this.dma, this.io, this.ppu, this.cart, options.bios ?? buildBios());
    this.cpu = new Arm7tdmi(this.bus);
    this.bus.connect(this.cpu);
    this.dma.connect(this.bus);
    this.io.connect(this.bus);

    if (options.bios) {
      this.cpu.jump(Vector.Reset);
    } else {
      this.cpu.onTrap = (trap) => runBios(this.cpu, trap);
      this.bus.prepare(LAST_WORD_OF_START);
      this.io.started = 1;
      start(this.cpu);
      this.time.now = START_OF_GAME;
      this.ppu.startWithGame(PICTURE_AHEAD);
    }
  }

  get framebuffer(): Uint32Array {
    return this.ppu.framebuffer;
  }

  frameCount(): number {
    return this.ppu.frame;
  }

  nominalFps(): number {
    return CLOCK / CYCLES_PER_FRAME; // 59.7275
  }

  /** Until the picture is complete. The last instruction may take a little
   *  longer than that. What it uses is missing in the next frame.
   *  1 画面が完成するまで。最後の命令は少しはみ出すことがある。その分だけ、
   *  次のフレームが短くなる。 */
  runFrame(): void {
    const { ppu } = this;
    const { frame } = ppu;
    while (ppu.frame === frame) this.step();
  }

  /** One instruction, or a piece of sleep.
   *  1 命令、または眠っている時間の一区切り。 */
  step(): void {
    const { cpu, irq } = this;
    if (irq.halted) {
      this.sleep();
      return;
    }
    // Nearly always, `active` is false. / ほとんどの場合、`active` は false。
    if (irq.active && irq.arrived() && cpu.acceptsInterrupts) cpu.interrupt();
    else cpu.step();
  }

  /** The CPU is halted. DMA and everything else go on.
   *  CPU は止まっている。DMA やほかの部品は動き続ける。 */
  private sleep(): void {
    if (this.dma.ready !== 0) this.bus.runDma();
    else if (!this.irq.pending) this.time.skip();
    else {
      this.time.advance(Math.max(this.irq.wakeUpTime - this.time.now, 0));
      this.bus.wakeUp();
    }
  }

  peek(address: number): number {
    return this.bus.peek(address);
  }

  saveState(): Uint8Array {
    const w = new StateWriter();
    w.u32(GBA_STATE_FORMAT);
    w.u32(this.biosSum);
    this.time.saveState(w);
    this.irq.saveState(w);
    this.dma.saveState(w);
    this.timers.saveState(w);
    this.keypad.saveState(w);
    this.ppu.saveState(w);
    this.io.saveState(w);
    this.cart.saveState(w);
    this.bus.saveState(w);
    this.cpu.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    if (r.u32() !== GBA_STATE_FORMAT) throw new Error("this savestate is from another version");
    if (r.u32() !== this.biosSum) throw new Error("this savestate was made with another BIOS");
    this.time.loadState(r);
    this.irq.loadState(r);
    this.dma.loadState(r);
    this.timers.loadState(r);
    this.keypad.loadState(r);
    this.ppu.loadState(r);
    this.io.loadState(r);
    this.cart.loadState(r);
    this.bus.loadState(r);
    this.cpu.loadState(r);
    r.expectEnd();
  }
}

/** What the BIOS itself calculates with SWI 0Dh. For a GBA's it is BAAE187Fh.
 *  BIOS 自身が SWI 0Dh で計算するのと同じもの。GBA の BIOS なら BAAE187Fh に
 *  なる。 */
function sumOfWords(bios: Uint8Array): number {
  const view = new DataView(bios.buffer, bios.byteOffset, bios.length);
  let sum = 0;
  for (let i = 0; i < bios.length; i += 4) sum = (sum + view.getUint32(i, true)) >>> 0;
  return sum;
}
