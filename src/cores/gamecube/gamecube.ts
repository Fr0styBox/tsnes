/**
 * The machine as a whole: processor, memory and hardware, and the timing that
 * connects them.
 *
 * == What's in a GameCube ==
 *
 *   Gekko      the processor, a PowerPC at 486 MHz (cpu/, jit/)
 *   Flipper    one chip with everything else: graphics (gx/), sound (sound/),
 *              and the interfaces to whatever is plugged in (hw/)
 *   24 MB      main memory, which both of them use (memory.ts)
 *   16 MB      slow memory, called ARAM, mostly for sounds (hw/dsp.ts)
 *   disc       1.4 GB, read a bit at a time (disc.ts, hw/di.ts)
 *
 * A program controls the hardware by writing to its registers, which have
 * addresses like memory does. hw/machine.ts has the list. Big things, like
 * pictures, sounds and graphics commands, are left in main memory, where the
 * hardware gets them by itself. When something is done, the hardware INTERRUPTS
 * the processor: it stops what it's doing and runs a function of the operating
 * system that deals with it. (Each game brings its own copy of that operating
 * system. The console has none.)
 *
 * To follow a game from the beginning, go on with boot.ts.
 *
 * == Time ==
 *
 * The processor runs until the next event is due (hw/machine.ts), a bit further
 * to a CHECKPOINT (cpu/gekko.ts), then the event happens, and so on. If the
 * processor itself causes something that is due earlier, its time is shortened.
 * Interrupts are looked at in between.
 *
 * None of this depends on how fast the real computer is: the same disc and the
 * same buttons give the same result, down to the last bit.
 *
 * ゲームキューブの本体。プロセッサ、メモリ、ハードウェアと、それらをつなぐ時間
 * の進み方をまとめて扱う。
 *
 * == ゲームキューブの中身 ==
 *
 *   Gekko      プロセッサ。486 MHz の PowerPC（cpu/、jit/）
 *   Flipper    残りすべてを収めた 1 個のチップ。グラフィックス（gx/）、
 *              サウンド（sound/）、接続機器とのインターフェース（hw/）
 *   24 MB      メインメモリ。Gekko と Flipper の両方が使う（memory.ts）
 *   16 MB      ARAM と呼ばれる低速なメモリ。主に音声データ用（hw/dsp.ts）
 *   disc       ディスク。1.4 GB あり、少しずつ読む（disc.ts、hw/di.ts）
 *
 * プログラムは、ハードウェアのレジスタに書き込んで制御する。レジスタにはメモリ
 * と同じようにアドレスがあり、一覧は hw/machine.ts にある。映像、音声、
 * グラフィックスコマンドのような大きなデータはメインメモリに置き、ハードウェア
 * が自分で読みに行く。処理が終わると、ハードウェアはプロセッサに割り込み
 * （interrupt）をかける。プロセッサは実行中の処理を中断し、その割り込みを担当
 * する OS の関数を実行する。（OS は各ゲームが自前のコピーを持っている。本体には
 * 入っていない。）
 *
 * ゲームの動きを最初から追うなら、次は boot.ts を読むとよい。
 *
 * == 時間 ==
 *
 * プロセッサは、次のイベントの時刻（hw/machine.ts）まで実行し、さらに少し先の
 * チェックポイント（checkpoint。cpu/gekko.ts）まで進む。そこでイベントを処理
 * し、また実行に戻る。プロセッサ自身の動作によって、もっと早い時刻のイベントが
 * 生じたときは、実行時間を短くする。割り込みはその合間に調べる。
 *
 * この流れはホストの速さに左右されない。同じディスクと同じボタン操作なら、結果
 * は最後の 1 ビットまで同じになる。
 */

import { readEnvelope, type Serializable, StateReader, StateWriter, writeEnvelope } from "../shared/serialize";
import { type CheatMemory, GameCubeCheats } from "./cheats/cheats";
import { Gekko, type Hardware, MSR_EE, MSR_FP, Vector } from "./cpu/gekko";
import type { Disc } from "./disc";
import { FARTHEST } from "./gx/peek";
import { Parser } from "./gx/parser";
import { Pokes } from "./gx/pokes";
import { AudioInterface } from "./hw/ai";
import { CommandProcessor, PixelEngine } from "./hw/cp";
import { DiscInterface } from "./hw/di";
import { Dsp } from "./hw/dsp";
import { ExternalInterface } from "./hw/exi";
import { type Device, Event, Irq, type Machine, Scheduler } from "./hw/machine";
import { ProcessorInterface } from "./hw/pi";
import { SerialInterface } from "./hw/si";
import { VideoInterface } from "./hw/vi";
import { GameCubeMemory, LEFT, LOCKED_CACHE, LOCKED_CACHE_SIZE, LR, MSR, PENDING, PIPE, PIPE_COUNT, RAM, RAM_BASE, RAM_MASK, RAM_SIZE, RESERVED, SPR } from "./memory";

/** What executes instructions: the interpreter (cpu/gekko.ts), or the compiler
 *  (jit/cpu.ts). It runs for so many cycles, and on to the next checkpoint.
 *  命令を実行するもの。インタプリタ（cpu/gekko.ts）か、コンパイラ
 *  （jit/cpu.ts）。指定されたサイクル数だけ実行し、さらに次のチェックポイント
 *  まで進む。 */
export interface Runner {
  run(cycles: number): void;
  /** RAM has other contents: a save state was loaded.
   *  ステートが読み込まれ、RAM の内容が変わったときに呼ぶ。 */
  loaded?(): void;
}

/** Raise this on any change to what a part of the GameCube saves.
 *  ゲームキューブのどの部品でも、保存する内容を変えたら、必ず上げること。 */
const GAMECUBE_STATE_FORMAT = 0x47430001; // "GC", 1
/** The processor's registers and what goes with them: the first part of memory.ts.
 *  プロセッサのレジスタと、それに付随するもの。memory.ts の最初の部分。 */
const STATE_BYTES = 0x2000;
/** Main memory, the sound's memory, and about 4 MB for the rest.
 *  メインメモリ、音声用のメモリ、残りのための約 4 MB。 */
const USUAL_BYTES = RAM_SIZE + 0x1400000;

/** For call(): where functions return to. No program is there.
 *  call()用。関数の戻り先。ここにプログラムはない。 */
const NOWHERE = 0x80000000;
/** And when to give up, if one doesn't: after so many instructions.
 *  戻ってこない関数を諦めるまでの命令数。 */
const MOST_INSTRUCTIONS = 1_000_000;
/** MSR: addresses are translated, for instructions and for data.
 *  MSR のビット。命令とデータのアドレス変換を有効にする。 */
const MSR_TRANSLATE = 0x30;

/** The time base, which programs use as a clock, counts every 12th cycle.
 *  タイムベース（time base）。プログラムが時計として使うカウンタで、12 サイクル
 *  ごとに 1 進む。 */
const TICK = 12;

/** Special registers with something behind them. These are inside the
 *  processor, and have numbers instead of addresses.
 *  値を保持するだけでなく、何かの機能につながっている特殊レジスタ。プロセッサの
 *  内部にあり、アドレスではなく番号で指定する。 */
const DEC = 22; //           the decrementer: counts down, and interrupts below 0
                //           デクリメンタ: 減っていき、0 を下回ると割り込む
const TIME_LOW = 268; //     TBL and TBU, the time base, for reading / TBL と TBU: タイムベースの読み出し用
const TIME_HIGH = 269;
const SET_TIME_LOW = 284; // the same, for writing / 同じもの、書き込み用
const SET_TIME_HIGH = 285;
const VERSION = 287; //      PVR: which processor this is / PVR: プロセッサの種類
const WRITE_PIPE = 921; //   WPAR: where the graphics pipe is (hw/pi.ts)
                        //   WPAR: グラフィックスパイプの場所（hw/pi.ts）
const DMA_HIGH = 922; //     DMAU, DMAL: see lockedCacheDma() / DMAU、DMAL: lockedCacheDma() を参照
const DMA_LOW = 923;
const L2_CONTROL = 1017; //  L2CR: the second cache, which isn't emulated
                         //  L2CR: 2 次キャッシュ。エミュレートしていない
const THERMOMETER_1 = 1020; // THRM1 and THRM2, see thermometer()
const THERMOMETER_2 = 1021; // THRM1 と THRM2。thermometer() を参照
/** Always the same, in degrees Celsius. / いつも同じ温度（℃）。 */
const TEMPERATURE = 45;

/** MI, the memory interface: protects parts of memory from being written, which
 *  finds mistakes in programs. That isn't built, so its registers only keep
 *  what they are given.
 *  MI（メモリインターフェース）。メモリの一部を書き込みから保護し、プログラムの
 *  間違いを見つけるためのもの。ここでは実装していないので、レジスタは書かれた値
 *  を保持するだけ。 */
class Plain implements Device, Serializable {
  readonly width = 2;
  private readonly regs = new Uint16Array(0x800);
  read(reg: number): number {
    return this.regs[(reg & 0xfff) >> 1];
  }
  write(reg: number, v: number): void {
    this.regs[(reg & 0xfff) >> 1] = v;
  }
  saveState(w: StateWriter): void {
    w.array(this.regs);
  }
  loadState(r: StateReader): void {
    r.array(this.regs);
  }
}

export class GameCube implements Machine, Hardware {
  readonly mem: GameCubeMemory;
  readonly events = new Scheduler();
  readonly cpu: Gekko;
  /** Replace it by a compiler. / ここをコンパイラに差し替える。 */
  runner: Runner;

  readonly pi: ProcessorInterface;
  readonly vi: VideoInterface;
  readonly si: SerialInterface;
  readonly exi: ExternalInterface;
  readonly di: DiscInterface;
  readonly ai: AudioInterface;
  readonly dsp: Dsp;
  readonly cp: CommandProcessor;
  readonly pe: PixelEngine;
  readonly parser: Parser;
  private readonly pokes: Pokes;
  private readonly plain = new Plain();
  readonly cheats: GameCubeCheats;

  /** Which program was started (boot.ts): a save state of another one is of no use.
   *  起動したプログラム（boot.ts）。別のプログラムのステートは使えない。 */
  program = "";

  /** Told about addresses where there is nothing.
   *  何もないアドレスへのアクセスがあったときに呼ばれる。 */
  onUnknown: (what: string, addr: number) => void = () => {};

  /** `shared`: other threads can see the memory.
   *  `shared`: ほかのスレッドからもメモリが見えるようにする。 */
  constructor(readonly disc: Disc, shared = false) {
    this.mem = new GameCubeMemory(shared);
    this.cpu = new Gekko(this.mem, this);
    this.runner = this.cpu;
    this.pi = new ProcessorInterface(this.mem);
    this.pe = new PixelEngine(this);
    this.parser = new Parser(this.mem, this.pe);
    this.pokes = new Pokes(this.parser);
    this.cp = new CommandProcessor(this, this.parser);
    this.vi = new VideoInterface(this);
    this.si = new SerialInterface(this);
    this.exi = new ExternalInterface(this);
    this.di = new DiscInterface(this, disc);
    this.ai = new AudioInterface(this);
    this.dsp = new Dsp(this, this.ai);
    this.cheats = new GameCubeCheats(this.cheatMemory());
    // What one part causes in another one. They don't know each other.
    // ある部品の動作が、別の部品に引き起こすこと。部品どうしは互いを知らない。
    this.pi.onBurst = () => this.cp.burst();
    this.pi.onPending = () => this.interruptible();
    this.events.onEarlier = () => this.shorten(this.events.next);
    this.events.handle(Event.Decrementer, () => {
      this.mem.i32[PENDING >> 2] |= 2;
    });
    this.vi.onField = () => {
      // The console asks its controllers a few times per field. The page has
      // news from them only once per field.
      // 実機は 1 フィールドの間に数回コントローラーに問い合わせるが、ページから
      // 新しい入力が届くのは 1 フィールドに 1 回だけ。
      this.si.poll();
      this.parser.drawing?.field(this.vi.picture);
      if (this.resetFields && --this.resetFields === 0) this.pi.resetButton(false);
    };
  }

  // ---- time / 時間 ---------------------------------------------------------------

  /** Time at the start of the processor's turn, and how long that is. All
   *  times are in cycles of the processor since power on.
   *  プロセッサの今回の実行区間（turn）の開始時刻と長さ。時刻はすべて、電源投入
   *  からのプロセッサのサイクル数で表す。 */
  private turnStart = 0;
  private turn = 0;
  private running = false;

  /** While the processor runs, LEFT says how much of its turn remains. So the
   *  time is always exact, and nobody has to count it.
   *  プロセッサの実行中は、LEFT が実行区間の残りを示している。そのため時刻は
   *  常に正確で、別に数える必要がない。 */
  get now(): number {
    return this.running ? this.turnStart + this.turn - this.mem.i32[LEFT >> 2] : this.turnStart;
  }

  /** End the processor's turn at `time`, if that is earlier than planned. Both
   *  numbers become smaller by the same amount, so `now` stays the same.
   *  `time` が予定より早ければ、実行区間をそこで終わらせる。2 つの数値が同じ
   *  だけ減るので、`now` は変わらない。 */
  private shorten(time: number): void {
    if (!this.running) return;
    const less = Math.min(this.turnStart + this.turn - time, this.mem.i32[LEFT >> 2]);
    if (less <= 0) return;
    this.turn -= less;
    this.mem.i32[LEFT >> 2] -= less;
  }

  /** Run for so many cycles, and the few until the next checkpoint.
   *  指定されたサイクル数と、次のチェックポイントまでの少しの分を実行する。 */
  run(cycles: number): void {
    const end = this.turnStart + cycles;
    const { i32 } = this.mem;
    while (this.turnStart < end) {
      // Rounded up: an event can be due between two cycles, for example when
      // a sample of sound isn't a whole number of them.
      // 切り上げる。イベントの時刻は、サイクルとサイクルの間になることもある。
      // たとえば、音声 1 サンプルの長さがサイクルの整数倍でない場合。
      this.turn = Math.ceil(Math.min(end, this.events.next) - this.turnStart);
      if (this.turn > 0) {
        // A program starts with the address translation off, at the real addresses.
        // Only the other names of the same places can have compiled code.
        // プログラムの最初の部分は、アドレス変換が無効の状態で、物理アドレスで動く。
        // コンパイル済みコードを置けるのは、同じ場所を指すもう一方のアドレスだけ。
        if (this.cpu.pc >>> 0 < RAM_SIZE) this.cpu.pc |= RAM_BASE;
        this.running = true;
        this.runner.run(this.turn);
        this.running = false;
        // LEFT is below 0 if the checkpoint came after the end of the turn.
        // チェックポイントが区間の終わりより後だった場合、LEFT は 0 より
        // 小さい。
        this.turnStart += this.turn - i32[LEFT >> 2];
        this.drain();
      }
      this.events.run(this.turnStart);
      // An interrupt, if the program allows them now. PENDING has two bits. 1:
      // some device wants it. That stays until the program has dealt with the
      // device. 2: the decrementer, which asks only once.
      // プログラムが割り込みを許可していれば、ここで割り込む。PENDING には 2 つ
      // のビットがある。1: いずれかのデバイスが割り込みを求めている。プログラム
      // がそのデバイスに対処するまで消えない。2: デクリメンタ。1 回だけ要求
      // する。
      const pending = i32[PENDING >> 2];
      if (pending && i32[MSR >> 2] & MSR_EE) {
        if (pending & 1) this.cpu.interrupt(Vector.External);
        else {
          i32[PENDING >> 2] &= ~2;
          this.cpu.interrupt(Vector.Decrementer);
        }
      }
    }
  }

  /** Run to the end of the current field: a 60th of a second.
   *  現在のフィールドの終わりまで実行する。1 フィールドは 60 分の 1 秒。 */
  runField(): void {
    const { now } = this;
    const before = this.vi.fields;
    while (this.vi.fields === before) this.run(100_000);
    this.dsp.fillWithSilence(now);
    this.cheats.run();
  }

  /** RAM as cheats see it: byte by byte, at any address. The processor sees it as
   *  well, so if this changes an instruction, compiled code has to go.
   *  チートから見た RAM。どのアドレスでも 1 バイトずつ扱える。プロセッサもこれを読むので、
   *  命令が変わったら、コンパイル済みのコードは捨てなければならない。 */
  private cheatMemory(): CheatMemory {
    const { u8 } = this.mem;
    // 0x80000000 and 0xC0000000 are two names of the same memory.
    // 0x80000000 と 0xC0000000 は、同じメモリの 2 つの名前。
    const find = (address: number, size: number): number => {
      const at = (address & ~0x40000000) - RAM_BASE;
      return at >= 0 && at + size <= RAM_SIZE ? RAM + at : -1;
    };
    return {
      read(address, size) {
        const at = find(address, size);
        let value = 0;
        for (let i = 0; at >= 0 && i < size; i++) value = value * 256 + u8[(at + i) ^ 3];
        return value;
      },
      write: (address, size, value) => {
        const at = find(address, size);
        let different = false;
        for (let i = 0; at >= 0 && i < size; i++) {
          const byte = (value >>> (8 * (size - 1 - i))) & 0xff;
          different ||= u8[(at + i) ^ 3] !== byte;
          u8[(at + i) ^ 3] = byte;
        }
        if (different) this.cpu.onCodeChange((RAM_BASE + at - RAM) >>> 0, size);
      },
      call: (address) => this.call(address),
    };
  }

  /**
   * Run a function in memory until it returns, for cheats that contain one. The game
   * doesn't notice: its registers are put back afterwards, interrupts wait, and no
   * time passes. The interpreter does it, as it can stop at any address.
   *
   * メモリにある関数を、戻ってくるまで実行する。関数を含むチートのためのもの。ゲームは気づ
   * かない。レジスタは後で元に戻り、割り込みは待たされ、時間も進まないからだ。どのアドレス
   * でも止まれるインタプリタで実行する。
   */
  private call(address: number): void {
    const { u8, i32 } = this.mem;
    const before = u8.slice(0, RESERVED);
    i32[MSR >> 2] = (i32[MSR >> 2] & ~MSR_EE) | MSR_FP | MSR_TRANSLATE;
    i32[LR >> 2] = NOWHERE;
    i32[LEFT >> 2] = MOST_INSTRUCTIONS;
    this.cpu.pc = address;
    try {
      while (this.cpu.pc !== NOWHERE) {
        // Waiting makes no sense, as no time passes. A loop that does it sets LEFT to 0.
        // 時間が進まないので、待っても意味がない。待つだけのループは LEFT を 0 にする。
        if (i32[LEFT >> 2] <= 0) throw new Error("its instructions don't come to an end");
        this.cpu.runBlock(1 << 16);
      }
    } finally {
      u8.set(before);
    }
  }

  /** Fields until the reset button is released again.
   *  リセットボタンが離されるまでのフィールド数。 */
  private resetFields = 0;
  /** Press it. Games look at it once per picture, so not too briefly.
   *  リセットボタンを押す。ゲームがボタンを見るのは 1 フレームに 1 回なので、
   *  押す時間が短すぎてはいけない。 */
  pressReset(): void {
    this.resetFields = 6;
    this.pi.resetButton(true);
  }

  irq(line: Irq, on: boolean): void {
    this.pi.irq(line, on);
  }
  /** An interrupt is waiting. If it's allowed, the processor's turn is over.
   *  割り込みが待っている。許可されていれば、プロセッサの実行区間をここで
   *  終える。 */
  interruptible(): void {
    if (this.mem.i32[MSR >> 2] & MSR_EE) this.shorten(-Infinity);
  }

  /** Bring graphics commands to where they have to go: from the pipe to the
   *  ring buffer in RAM (PI), and from there to the graphics chip (CP).
   *  グラフィックスコマンドを行き先へ送る。パイプから RAM のリングバッファへ
   *  （PI）、そこからグラフィックスチップへ（CP）。 */
  drain(): void {
    this.pi.drain();
    if (!this.cp.waiting) return;
    const start = this.clock?.() ?? 0;
    this.pokes.flush();
    this.cp.run();
    this.graphicsTime += (this.clock?.() ?? 0) - start;
  }
  /** For measurements: milliseconds spent on graphics commands. The core has
   *  no clock of the real world, so whoever wants to know has to give it one.
   *  計測用。グラフィックスコマンドの処理にかかったミリ秒。コアは現実の時計を持
   *  たないので、知りたい側が時計を渡す必要がある。 */
  graphicsTime = 0;
  clock: (() => number) | null = null;

  // ---- special registers / 特殊レジスタ --------------------------------------------

  // Clocks that count all the time aren't counted here. It's enough to
  // remember what was written to them, and when; the rest follows from `now`.
  // 常に進み続ける時計は、ここでは数えない。書き込まれた値とその時刻を覚えてお
  // けば、あとは `now` から求められる。

  /** The time base is 64 bits: what the cycles say, plus this, in halves.
   *  タイムベースは 64 ビット。サイクル数から求めた値に、これを足したものに
   *  なる。上位と下位に分けて持つ。 */
  private timeLow = 0;
  private timeHigh = 0;
  /** What was written to it, and at which time.
   *  デクリメンタに書き込まれた値と、その時刻。 */
  private decrementer = { value: 0xffffffff, since: 0 };

  /** One half of the time base. JavaScript's integer operations have 32 bits,
   *  so the carry from the lower half to the upper one is added by hand.
   *  タイムベースの上位または下位を返す。JavaScript の整数演算は 32 ビット
   *  なので、下位から上位へのキャリーは自分で足す必要がある。 */
  private timeBase(high: boolean): number {
    const ticks = Math.floor(this.now / TICK);
    const low = (ticks >>> 0) + this.timeLow;
    return high ? (Math.floor(ticks / 2 ** 32) + this.timeHigh + (low > 0xffffffff ? 1 : 0)) | 0 : low | 0;
  }

  /** From the processor: read a special register. undefined: there is nothing
   *  behind it, and it has the value that was written to it.
   *  プロセッサから: 特殊レジスタを読む。undefined なら、つながっている機能は
   *  なく、書き込まれた値がそのまま読める。 */
  readSpr(n: number): number | undefined {
    switch (n) {
      case TIME_LOW: return this.timeBase(false);
      case TIME_HIGH: return this.timeBase(true);
      case DEC: return (this.decrementer.value - Math.floor((this.now - this.decrementer.since) / TICK)) | 0;
      case VERSION: return 0x00083214;
      case WRITE_PIPE: return this.mem.i32[(SPR >> 2) + n] & ~1; // nothing is waiting
                                                                 // 待っているデータはない
      case L2_CONTROL: return this.mem.i32[(SPR >> 2) + n] & ~1; // not busy / 処理中ではない
      case THERMOMETER_1: case THERMOMETER_2: return this.thermometer(this.mem.i32[(SPR >> 2) + n]);
    }
    return undefined;
  }

  /** The processor's thermometer can only compare. A program writes a temperature
   *  (bits 23-29, in degrees Celsius) and which way to compare (bit 2, set: is it
   *  colder?), and then waits for bit 30, "the answer is there". Bit 31 is the answer.
   *  To get a number, it has to try several.
   *  プロセッサの温度計は、比較しかできない。プログラムは、温度（ビット 23〜29、単位
   *  は℃）と比較の向き（ビット 2 が 1 なら「それより低いか」）を書き込み、「答えが出
   *  た」を表すビット 30 を待つ。答えはビット 31。温度の数値を知るには、何度か試す。 */
  private thermometer(v: number): number {
    const limit = (v >>> 23) & 0x7f;
    const yes = v & 4 ? TEMPERATURE < limit : TEMPERATURE > limit;
    return (v & 0x3fffffff) | 0x40000000 | (yes ? 0x80000000 : 0);
  }

  /** From the processor: a special register was written.
   *  プロセッサから: 特殊レジスタに書き込まれた。 */
  writeSpr(n: number, v: number): void {
    const { now } = this;
    switch (n) {
      case SET_TIME_LOW: case SET_TIME_HIGH: {
        // What both halves should be now: one is new, the other stays as it is.
        // 上位と下位が今どういう値になるべきか。片方は新しい値で、もう片方は今
        // のまま。
        const low = n === SET_TIME_LOW ? v : this.timeBase(false);
        const high = n === SET_TIME_HIGH ? v : this.timeBase(true);
        // Keep the difference to what the cycles say. The upper half depends on
        // the lower one, by the carry, so it's always worked out again.
        // サイクル数から求めた値との差を保存する。上位はキャリーを通じて下位の
        // 影響を受けるので、毎回計算し直す。
        const ticks = Math.floor(now / TICK);
        this.timeLow = (low - ticks) >>> 0;
        const carry = (ticks >>> 0) + this.timeLow > 0xffffffff ? 1 : 0;
        this.timeHigh = (high - Math.floor(ticks / 2 ** 32) - carry) | 0;
        return;
      }
      case DEC: // interrupts when it goes from 0 to -1 / 0 から -1 になったときに割り込む
        this.decrementer = { value: v >>> 0, since: now };
        if (v >= 0) this.events.at(Event.Decrementer, now + (v + 1) * TICK);
        else this.events.cancel(Event.Decrementer);
        return;
      case DMA_LOW: if (v & 2) this.lockedCacheDma(this.mem.i32[(SPR >> 2) + DMA_HIGH], v);
    }
  }

  /**
   * Copy lines of 32 bytes between RAM and the locked cache, 16 KB of very fast
   * memory that games use for calculations.
   *
   *   DMAU   address in RAM; its lowest 5 bits: number of lines, upper part
   *   DMAL   address in the cache; bits 2 and 3: number of lines, lower part;
   *          0x10: from RAM to the cache; 0x2: start
   *
   * 7 bits can't say 128, so that's what 0 means. It's done at once here.
   *
   * RAM とロックドキャッシュ（locked cache）の間で、32 バイトのラインをコピー
   * する。ロックドキャッシュは、ゲームが計算に使う 16 KB の非常に速いメモリ。
   *
   *   DMAU   RAM のアドレス。下位 5 ビットは、ライン数の上位部分
   *   DMAL   キャッシュのアドレス。ビット 2 と 3 は、ライン数の下位部分。
   *          0x10: RAM からキャッシュへ、0x2: 開始
   *
   * 7 ビットでは 128 を表せないので、0 が 128 を意味する。ここでは一瞬で
   * 終わる。
   */
  private lockedCacheDma(high: number, low: number): void {
    const lines = ((high & 31) << 2) | ((low >> 2) & 3) || 128;
    const { u8 } = this.mem;
    const ram = RAM + (high & RAM_MASK & ~31);
    const cache = LOCKED_CACHE + (low & (LOCKED_CACHE_SIZE - 1) & ~31);
    if (low & 0x10) u8.copyWithin(cache, ram, ram + 32 * lines);
    else u8.copyWithin(ram, cache, cache + 32 * lines);
    this.mem.i32[(SPR >> 2) + DMA_LOW] &= ~2;
  }

  // ---- registers in memory / メモリ上のレジスタ --------------------------------------

  /** Each device has 4 KB of addresses, except for four that share a block, with
   *  1 KB for each.
   *  各デバイスには 4 KB 分のアドレスがある。例外は 1 つのブロックを共有する 4
   *  つのデバイスで、1 KB ずつ使う。 */
  private deviceAt(addr: number): Device | null {
    if (addr >>> 16 !== 0xcc00) return null;
    switch ((addr >> 12) & 15) {
      case 0: return this.cp;
      case 1: return this.pe;
      case 2: return this.vi;
      case 3: return this.pi;
      case 4: return this.plain;
      case 5: return this.dsp;
      case 6: return addr & 0x800 ? (addr & 0x400 ? this.ai : this.exi) : addr & 0x400 ? this.si : this.di;
    }
    return null;
  }
  /** The register's number: the address within its device's block.
   *  レジスタの番号。デバイスのブロック内でのアドレス。 */
  private regOf(addr: number): number {
    return addr & (((addr >> 12) & 15) === 6 ? 0x3ff : 0xfff);
  }

  /** From the processor: read 1, 2 or 4 bytes that aren't RAM. Devices only
   *  know their registers as a whole. So a part of one is cut out here, and
   *  two of 16 bits are put together. The GameCube is big-endian: what comes
   *  first is the upper part.
   *  プロセッサから: RAM 以外の場所を 1、2、4 バイト単位で読む。デバイスは
   *  レジスタを丸ごとしか扱えないので、一部だけの読み出しはここで切り出し、16
   *  ビットのレジスタ 2 個はここでつなげる。ゲームキューブはビッグエンディアン
   *  なので、先にあるほうが上位になる。 */
  read(addr: number, size: number): number {
    const device = this.deviceAt(addr);
    if (!device) {
      // The graphics chip's own memory with the unfinished picture, and bit 22: how
      // far away each pixel is. See gx/peek.ts. If nobody draws, it's empty.
      // グラフィックスチップ自身のメモリにある、描きかけの画像。ビット 22 が 1
      // なら、各ピクセルの深度になる。gx/peek.ts を参照。描画する側がなけれ
      // ば、何も描かれていない。
      if ((addr >>> 23) === (0xc8000000 >>> 23)) {
        if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
        this.pokes.flush();
        const { drawing } = this.parser;
        const [x, y] = [(addr >> 2) & 0x3ff, (addr >> 12) & 0x3ff];
        return addr & 0x400000 ? drawing?.depthAt(x, y) ?? FARTHEST : this.pe.seenAlpha(drawing?.colourAt(x, y) ?? 0);
      }
      // Without address translation, 0c003000 is what is cc003000 otherwise.
      // アドレス変換がなければ、いつもの cc003000 は 0c003000 になる。
      if (addr >>> 27 === 1) return this.read((addr | 0xc0000000) >>> 0, size);
      this.onUnknown("read", addr);
      // Nobody answers there. The chip reports that, and some programs find out in
      // this way that they aren't on a Wii, which has memory there.
      // そこには何もない。チップはそれをエラーとして知らせる。これを利用して、同じ
      // アドレスにメモリがある Wii ではないことを確かめるプログラムもある。
      this.pi.irq(Irq.Error, true);
      return 0;
    }
    // Graphics commands that were written earlier must have arrived by now, as
    // the register may say how far they are.
    // レジスタの値がグラフィックスコマンドの進み具合を示すこともあるので、それ
    // までに書き込まれたコマンドを先に届けておく。
    if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
    const reg = this.regOf(addr);
    if (device.width === 4) {
      const v = device.read(reg & ~3);
      return size === 4 ? v : (v >>> (8 * (4 - size - (reg & 3)))) & (size === 2 ? 0xffff : 0xff);
    }
    if (size === 4) return (device.read(reg) << 16) | device.read(reg + 2);
    return size === 2 ? device.read(reg) : (device.read(reg & ~1) >> (reg & 1 ? 0 : 8)) & 0xff;
  }

  /** From the processor: write 1, 2 or 4 bytes to something that isn't RAM.
   *  プロセッサから: RAM 以外の場所に 1、2、4 バイトを書き込む。 */
  write(addr: number, size: number, v: number): void {
    if (addr >>> 12 === 0xcc008) { // the graphics pipe / グラフィックスパイプ
      if (this.mem.pushPipe(size, v)) this.drain();
      return;
    }
    const device = this.deviceAt(addr);
    if (!device) {
      if (addr >>> 27 === 1) {
        this.write((addr | 0xc0000000) >>> 0, size, v);
        return;
      }
      if (addr >>> 23 === 0xc8000000 >>> 23) { // the chip's screen: see gx/pokes.ts
                                               // チップの画面。gx/pokes.ts を参照
        if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
        if (!(addr & 0x400000) && size === 4 && this.parser.drawing) this.pe.poke(this.pokes, (addr >> 2) & 0x3ff, (addr >> 12) & 0x3ff, v >>> 0);
        return;
      }
      this.onUnknown("write", addr);
      this.pi.irq(Irq.Error, true);
      return;
    }
    if (this.mem.u32[PIPE_COUNT >> 2]) this.drain();
    const reg = this.regOf(addr);
    if (device.width === 4) {
      if (size === 4) device.write(reg, v >>> 0);
      else { // a part of a register: the rest keeps its value / レジスタの一部だけ: 残りの値は変えない
        const shift = 8 * (4 - size - (reg & 3));
        const mask = (size === 2 ? 0xffff : 0xff) << shift;
        device.write(reg & ~3, ((device.read(reg & ~3) & ~mask) | ((v << shift) & mask)) >>> 0);
      }
    } else if (size === 4) {
      device.write(reg, v >>> 16);
      device.write(reg + 2, v & 0xffff);
    } else device.write(reg & ~1, v & 0xffff); // (a single byte is taken for all 16 bits)
                                               // （1 バイトの書き込みは、16 ビット全体の値として扱う）
  }

  // ---- save states / ステートセーブ --------------------------------------------------

  private get parts(): readonly Serializable[] {
    const { events, pi, vi, si, exi, di, ai, dsp, cp, pe, plain, parser } = this;
    return [events, pi, vi, si, exi, di, ai, dsp, cp, pe, plain, parser];
  }

  /**
   * Everything that can change, to go on from there later. Between two calls of run().
   *
   * It's about 42 MB, nearly all of it memory. What isn't there: compiled code, as the
   * instructions that it was made from are in RAM, and pictures that the graphics chip
   * has made from others. The machine itself never sees those, but whoever shows the
   * game needs them, and has to save them as well (src/web/gamecube/renderer.ts).
   *
   * 変化しうるものをすべて保存し、後でそこから続けられるようにする。run()の呼び出しの
   * 合間に使うこと。
   *
   * 大きさは約 42 MB で、そのほとんどがメモリの内容。含まれないものが 2 つある。1 つは
   * コンパイル済みのコードで、元になった命令が RAM にあるので要らない。もう 1 つは、
   * グラフィックスチップが画面から作った画像。本体自身がそれを見ることはないが、ゲーム
   * を表示する側には必要なので、そちらでも保存しなければならない
   * （src/web/gamecube/renderer.ts）。
   */
  saveState(): Uint8Array {
    this.pokes.flush();
    const w = new StateWriter(USUAL_BYTES);
    writeEnvelope(w);
    w.u32(GAMECUBE_STATE_FORMAT);
    w.text(this.program);
    const { u8, u32 } = this.mem;
    w.bytes(u8.subarray(0, STATE_BYTES));
    w.bytes(u8.subarray(RAM, RAM + RAM_SIZE));
    w.bytes(u8.subarray(LOCKED_CACHE, LOCKED_CACHE + LOCKED_CACHE_SIZE));
    w.bytes(u8.subarray(PIPE, PIPE + u32[PIPE_COUNT >> 2]));
    w.f64(this.turnStart);
    w.u32(this.resetFields);
    w.u32(this.timeLow);
    w.i32(this.timeHigh);
    w.f64(this.decrementer.value);
    w.f64(this.decrementer.since);
    for (const part of this.parts) part.saveState(w);
    this.cheats.saveState(w);
    const { drawing } = this.parser;
    w.bool(drawing !== null);
    drawing?.saveState(w);
    return w.finish();
  }

  loadState(data: Uint8Array): void {
    const r = new StateReader(data);
    readEnvelope(r);
    if (r.u32() !== GAMECUBE_STATE_FORMAT) throw new Error("this GameCube savestate was made by a different version of the emulator");
    const program = r.text();
    if (program !== this.program) throw new Error(`this savestate is from another game (${program})`);
    const { u8, u32 } = this.mem;
    r.bytes(u8.subarray(0, STATE_BYTES));
    r.bytes(u8.subarray(RAM, RAM + RAM_SIZE));
    r.bytes(u8.subarray(LOCKED_CACHE, LOCKED_CACHE + LOCKED_CACHE_SIZE));
    r.bytes(u8.subarray(PIPE, PIPE + u32[PIPE_COUNT >> 2]));
    this.pokes.clear();
    this.turnStart = r.f64();
    this.resetFields = r.u32();
    this.timeLow = r.u32();
    this.timeHigh = r.i32();
    this.decrementer = { value: r.f64(), since: r.f64() };
    for (const part of this.parts) part.loadState(r);
    this.cheats.loadState(r);
    const { drawing } = this.parser;
    if (r.bool() !== (drawing !== null)) throw new Error("this savestate was made without pictures, or needs somebody who draws");
    drawing?.loadState(r);
    r.expectEnd();
    this.runner.loaded?.();
  }
}
