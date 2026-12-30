/**
 * The N64's physical memory map, the registers behind it, and what happens
 * when.
 *
 *   0x00000000  RDRAM (4/8MB)
 *   0x03f00000  registers of the RDRAM chips themselves (fixed values)
 *   0x04000000  SP DMEM (4KB) / 0x04001000 SP IMEM (4KB), then the same again
 *   0x04040000  SP registers        0x04100000  DPC registers
 *   0x04300000  MI registers        0x04400000  VI registers
 *   0x04500000  AI registers        0x04600000  PI registers
 *   0x04700000  RI registers        0x04800000  SI registers
 *   0x08000000  cartridge, save memory (PI domain 2, cart.ts)
 *   0x10000000  cartridge, ROM (PI domain 1)
 *   0x13ff0000  ISViewer debug channel (homebrew and nemu64-test logs)
 *   0x1fc00000  PIF ROM / 0x1fc007c0 PIF RAM (64 bytes)
 *
 * All accesses are big-endian.
 *
 * DMA by the PI and SI takes about as long as it did, which decides how long
 * games load. The data moves at the start and only the "done" comes later: a
 * game can't tell, as it isn't supposed to look before. The RSP's own DMA is
 * instantaneous.
 *
 * Everything that happens by itself is an event with a time: the beam
 * reaching the line of the VI interrupt or the end of a field, the end of a
 * DMA or of a piece of sound, RSP slices, the CPU's timer. runUntil()
 * is the event loop: it lets the CPU run blocks up to the next event,
 * handles the event, takes any interrupt, and repeats.
 *
 * N64 の物理メモリマップと、その先にあるレジスタ。そして、いつ何が起きるか。
 *
 *   0x00000000  RDRAM（4/8 MB）
 *   0x03f00000  RDRAM チップ自体のレジスタ（決まった値を返す）
 *   0x04000000  SP DMEM（4 KB） / 0x04001000 SP IMEM（4 KB）。その先は繰り返し
 *   0x04040000  SP レジスタ         0x04100000  DPC レジスタ
 *   0x04300000  MI レジスタ         0x04400000  VI レジスタ
 *   0x04500000  AI レジスタ         0x04600000  PI レジスタ
 *   0x04700000  RI レジスタ         0x04800000  SI レジスタ
 *   0x08000000  カートリッジのセーブ用メモリ（PI ドメイン 2、cart.ts）
 *   0x10000000  カートリッジの ROM（PI ドメイン 1）
 *   0x13ff0000  ISViewer のデバッグ出力（自作ソフトと nemu64-test のログ）
 *   0x1fc00000  PIF ROM / 0x1fc007c0 PIF RAM（64 バイト）
 *
 * アクセスはすべてビッグエンディアン。
 *
 * PI と SI の DMA には、実機とほぼ同じ時間をかける。ゲームのロード時間がこれで
 * 決まるからだ。データは最初に全部移し、「完了」だけを後から知らせる。完了前に
 * 中身を見ないことになっているので、ゲームからは区別がつかない。RSP 自身の DMA
 * は一瞬で終わる。
 *
 * ひとりでに起きることは、すべて時刻の付いたイベントとして扱う。電子ビームが VI
 * 割り込みの走査線やフィールドの終わりに達したとき、DMA や音のブロックが終
 * わったとき、RSP のスライス、CPU のタイマーがそれにあたる。runUntil()が
 * イベントループで、次のイベントまで CPU にブロックを実行させ、イベントを処理
 * し、割り込みがあれば受け付ける。これを繰り返す。
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import { AudioInterface } from "./ai";
import { Cartridge } from "./cart";
import type { VR4300 } from "./cpu/cpu";
import type { Hardware } from "./library";
import { SAVE_BYTES } from "./library";
import { CPU_LEFT, type N64Memory, RDRAM_MASK, RDRAM_SIZE, SPMEM_BASE } from "./memory";
import { formatPak, PAK_BYTES, Pif } from "./pif";
import { Rdp } from "./rdp/rdp";
import type { N64Rom, TvStandard } from "./rom";
import { VI_CURRENT, VI_H_START, VI_H_SYNC, VI_INTR, VI_STATUS, VI_V_SYNC } from "./vi";
import { RdpJit } from "./jit/rdp";
import { RspJit, simdSupported } from "./jit/rsp";
import { Rsp } from "./rsp";
import { Times } from "./times";

// MI interrupt bits (MI_INTR / MI_MASK).
// MI の割り込みビット（MI_INTR と MI_MASK）。
export const MI_SP = 1;
export const MI_SI = 2;
export const MI_AI = 4;
export const MI_VI = 8;
export const MI_PI = 16;
export const MI_DP = 32;

/** CPU cycles per second, and per cycle of the RCP.
 *  CPU の 1 秒あたりのサイクル数と、RCP の 1 サイクルあたりのサイクル数。 */
export const CPU_HZ = 93750000;
const PER_RCP = 1.5;

/** RCP cycles to send 64 bytes to the PIF (measured by the ares project).
 *  PIF に 64 バイトを送るのにかかる RCP サイクル数（ares プロジェクトの測定
 *  による）。 */
const SI_WRITE_TIME = 4065;

/**
 * The first 16 registers of an RDRAM chip, as measured on consoles: what kind
 * it is, delays for reading and writing, how often it needs refreshing. Only
 * the boot code has a use for them, to find out how much memory there is and
 * to set it up.
 *
 * RDRAM チップの最初の 16 個のレジスタ。値は実機で測定されたもの。チップの
 * 種類、読み書きの遅延、リフレッシュの頻度がわかる。使うのはブートコードだけ
 * で、メモリの容量を調べて初期設定をするために読む。
 */
const RDRAM_REGISTERS = [0xb4190010, 0, 0x2b3b1a0b, 0, 0, 0, 0x101c0a04, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** What is left of MI_MODE to read: the repeat count and two test modes.
 *  MI_MODE のうち読み出せる部分。リピートの長さと、2 つのテストモード。 */
const MI_MODE_KEPT = 0x37f;

export class N64Bus {
  /** Controllers and EEPROM. / コントローラーと EEPROM。 */
  readonly pif: Pif;
  get pifRam(): Uint8Array {
    return this.pif.ram;
  }
  /** ROM and the other kinds of save memory.
   *  ROM と、そのほかの種類のセーブ用メモリ。 */
  readonly cart: Cartridge;
  /** Everything that outlives the console being switched off: what is on the
   *  cartridge, then four Controller Paks.
   *  本体の電源を切っても残るものすべて。先にカートリッジの分、続いて
   *  コントローラパック 4 個分。 */
  readonly saves: Uint8Array;
  readonly ai: AudioInterface;
  /** The Video Interface's registers as written; vi.ts makes the picture.
   *  ビデオインターフェースのレジスタ。書き込まれた値のまま持つ。映像は vi.ts
   *  が作る。 */
  readonly vi = new Uint32Array(16);

  // MI (MIPS Interface): collects the interrupts, and is the CPU's way to
  // RDRAM.
  // MI（MIPS Interface）。割り込みを 1 つにまとめる。CPU が RDRAM にアクセス
  // する経路でもある。
  private miMode = 0;
  /**
   * Repeat mode is on: see repeat(). For the CPU, which has to do its next
   * uncached store with it. As compiled code writes to RDRAM by itself, all
   * code is interpreted until then (jit/cpu.ts).
   *
   * リピートモードがオン。repeat()を参照。CPU はこれを見て、キャッシュを通さ
   * ないストアが次に来たら、リピートモードで実行する。コンパイル済みのコードは
   * RDRAM に直接書き込むので、そのストアが済むまで、コードはすべてインタプリタ
   * で実行する（jit/cpu.ts）。
   */
  repeating = false;
  /**
   * MI_INTR: a bit for each source that wants attention. MI_MASK has the ones
   * the game cares about, and the CPU has a single line for all of it.
   *
   * MI_INTR: 処理を求めている要因ごとに 1 ビット。MI_MASK はゲームが受け取り
   * たい要因を示す。CPU 側の線は、全部まとめて 1 本しかない。
   */
  miIntr = 0;
  miMask = 0;
  /** Wired to the CPU's IP2 line by the machine.
   *  N64 クラスが CPU の IP2 線につなぐ。 */
  onIrqChange: (pending: boolean) => void = () => {};
  /** Packed controller word per port (see packPad in n64.ts).
   *  ポートごとの、パックされたコントローラーのワード（n64.ts の packPad を
   *  参照）。 */
  readPad: (port: number) => number = () => 0;

  // Peripheral Interface. A cartridge is slow, so nothing is read from it
  // directly if it can be helped: the game asks for a block to be copied to
  // RDRAM and gets an interrupt when it's there.
  // PI（Peripheral Interface）。カートリッジは遅いので、できるだけ直接は読ま
  // ない。ゲームはブロック単位で RDRAM へのコピーを頼み、届いたら割り込みを
  // 受け取る。
  piDramAddr = 0;
  piCartAddr = 0;
  /** How fast the cartridge is, for ROM and for save memory: latency, pulse
   *  width, page size, release. The first are in the ROM's header.
   *  カートリッジの速さ。ROM 用とセーブ用メモリ用があり、それぞれレイテンシ、
   *  パルス幅、ページサイズ、リリース時間からなる。ROM 用の値は ROM のヘッダに
   *  ある。 */
  private readonly piTiming = new Uint8Array(8);
  /** The cycle when the DMA in progress ends. / 実行中の DMA が終わるサイクル。 */
  private piDone = Infinity;
  private piError = 0;

  // Serial Interface: moves PIF RAM's 64 bytes to and from RDRAM.
  // SI（Serial Interface）。PIF RAM の 64 バイトを RDRAM との間で移す。
  siDramAddr = 0;
  private siDone = Infinity;
  /** It is a transfer from the PIF: RDRAM still has to be written.
   *  PIF からの転送で、RDRAM への書き込みがまだ残っている。 */
  private siReading = false;

  /**
   * ISViewer: a development cartridge with a debug channel. A program puts
   * text in the buffer at +0x20 and its length in +0x14. Homebrew first
   * checks if there is one, by reading back what it has written. Consoles
   * people have at home don't, so that only works if `isviewer` is set: a
   * game that finds one could start to talk, and behave differently.
   *
   * ISViewer。デバッグ出力の付いた開発用カートリッジ。プログラムは+0x20 の
   * バッファに文字列を、+0x14 にその長さを書く。自作ソフトは、書いた値を読み
   * 返して、ISViewer があるかを先に調べる。家庭にある本体には付いていないので、
   * この確認が通るのは `isviewer` を設定したときだけにしてある。ISViewer を見
   * つけたゲームが出力を始め、動作が変わるおそれがあるため。
   */
  isviewer = false;
  private readonly isviewerBuf = new Uint8Array(0x1000);
  isviewerText = "";

  /** The absolute cycle the CPU may run to before coming back here. On the way
   *  there it counts CPU_LEFT down to 0.
   *  CPU がここに戻ってくるまでに進んでよいサイクル（絶対値）。CPU はそこに向
   *  かって CPU_LEFT を 0 まで減らしていく。 */
  private deadline = 0;
  /** The current time, which follows from these two: PCLK cycles since
   *  power-on, exact even in mid-block.
   *  現在の時刻。上の 2 つから求まる。電源投入からの PCLK サイクル数で、
   *  ブロックの途中でも正確。 */
  get cycles(): number {
    return this.deadline - this.mem.i32[CPU_LEFT >> 2];
  }
  /** The field being drawn: one pass of the beam, 60 or 50 a second. This is
   *  what the machine calls a frame. When it began, how long it takes, how
   *  many half lines it has, and whether it is an odd one.
   *  描画中のフィールド。電子ビームが画面を 1 回走査する間のことで、1 秒に 60
   *  回か 50 回ある。N64 クラスがフレームと呼ぶのはこれ。始まった時刻、かかる
   *  時間、半ラインの数、奇数フィールドかどうかを持つ。 */
  private fieldStart = 0;
  cyclesPerFrame = 0;
  private halflines = 0;
  field = 0;
  get fieldEnd(): number {
    return this.fieldStart + this.cyclesPerFrame;
  }
  /** Next cycle at which a scheduled event fires.
   *  予定されたイベントが次に起きるサイクル。 */
  private nextEvent = Infinity;
  /** The CPU's Count/Compare match. / CPU の Count と Compare が一致する時刻。 */
  private timerCycle = Infinity;
  onTimer: () => void = () => {};
  /** When the RSP runs its next slice, or finishes a BREAK.
   *  RSP が次のスライスを実行する時刻、または BREAK を終える時刻。 */
  private rspCycle = Infinity;
  /** Absolute cycle of the next VI interrupt. / 次の VI 割り込みのサイクル（絶対値）。 */
  private nextViCycle = 0;

  /** The RSP lives behind the SP registers; it executes in bounded
   *  slices from the event loop while un-halted.
   *  RSP は SP レジスタの先にある。停止していない間、イベントループから長さの決
   *  まったスライスごとに実行される。 */
  readonly rsp: Rsp;
  /** The RDP consumes DPC command buffers and draws into RDRAM.
   *  RDP は DPC のコマンドバッファを読み取り、RDRAM に描画する。 */
  readonly rdp: Rdp;
  /** For measuring. / 計測用。 */
  readonly times = new Times();

  /** Pages of RDRAM with compiled code made from them (jit/cpu.ts). A
   *  write to one has to be reported.
   *  RDRAM のページのうち、そこからコンパイルしたコードがあるもの
   *  （jit/cpu.ts）。書き込みがあったら知らせなければならない。 */
  readonly codePages = new Uint8Array(RDRAM_SIZE >>> 12);
  onCodeWrite: (addr: number, length: number) => void = () => {};

  /** RDRAM was changed by something other than a CPU store.
   *  CPU のストア以外の何かが RDRAM を書き換えた。 */
  ramWritten(addr: number, length: number): void {
    const last = Math.min(addr + length, RDRAM_SIZE) - 1;
    for (let p = addr >>> 12; p <= last >>> 12; p++) {
      if (!this.codePages[p]) continue;
      this.onCodeWrite(addr, last + 1 - addr);
      return;
    }
  }

  readonly tv: TvStandard;

  constructor(readonly mem: N64Memory, rom: N64Rom, hardware: Hardware) {
    this.tv = rom.tv;
    const onCart = SAVE_BYTES[hardware.save];
    const eeprom = hardware.save.startsWith("eeprom");
    this.saves = new Uint8Array(onCart + 4 * PAK_BYTES);
    // Never written: EEPROM and flash memory read as all ones, SRAM as
    // whatever it woke up with.
    // 一度も書き込まれていない状態。EEPROM とフラッシュメモリはすべてのビットが
    // 1、SRAM は電源投入時にたまたま入っていた値になる。
    if (hardware.save !== "sram" && hardware.save !== "sram96k") this.saves.fill(0xff, 0, onCart);
    for (let port = 0; port < 4; port++) formatPak(this.saves.subarray(onCart + port * PAK_BYTES));
    this.cart = new Cartridge(rom.data, hardware.save, this.saves.subarray(0, eeprom ? 0 : onCart));
    this.pif = new Pif(
      this.saves.subarray(0, eeprom ? onCart : 0),
      this.saves.subarray(onCart),
      hardware.paks,
      rom.cic.name === "6105",
      (port) => this.readPad(port),
    );
    this.ai = new AudioInterface(mem, rom.tv, () => this.raise(MI_AI));
    this.rsp = new Rsp(this);
    this.rdp = new Rdp(this);
    if (simdSupported()) {
      this.rsp.jit = new RspJit(this.rsp, this.mem);
      this.rdp.jit = new RdpJit(this.mem, this.rdp.modes);
      this.rsp.jit.times = this.rdp.jit.times = this.times;
    }
    const speed = rom.data; // the header's first word, 80371240 for all games
                            // ヘッダの最初のワード。どのゲームでも 80371240
    this.piTiming.set([speed[3], speed[2], speed[1] & 15, speed[1] >> 4]);
    this.startField(0);
  }

  /**
   * What the boot code does to the rest of the console, however it was found.
   * Matters for the reset button, which only the CPU notices by itself.
   *
   * ブートコードが CPU 以外の部分にする初期化。直前の状態に関係なく同じ結果に
   * なる。リセットボタンのときに必要になる。リセットに自分で気づくのは CPU だけ
   * だからだ。
   */
  reset(): void {
    this.rsp.statusWrite(0xaaaaae); // halted, everything else off / 停止。ほかはすべてオフ
    this.dpcWrite(3, 0x15); // RAM, not frozen / RAM を使い、フリーズしない
    this.vi.fill(0);
    this.vi[VI_INTR] = 1023; // never / 割り込みなし
    this.vi[VI_H_START] = 0; // black / 黒
    this.ai.reset();
    this.piDone = this.siDone = Infinity;
    this.pif.rumble = 0;
    this.miIntr = this.miMask = 0;
    this.repeating = false;
    this.rdp.busy = false;
    this.onIrqChange(false);
    this.armVi(false);
  }

  /** Instructions per RSP slice. Shorter slices would follow the real overlap
   *  of CPU and RSP more closely, longer ones are faster.
   *  RSP の 1 スライスあたりの命令数。短いほど CPU と RSP が並行して動く実機の
   *  様子に近づき、長いほど速い。 */
  private static readonly RSP_SLICE = 2048;

  /** SP_STATUS cleared halt: the first slice runs from the event loop,
   *  as soon as the CPU's current block ends.
   *  SP_STATUS への書き込みで停止が解除された。最初のスライスは、CPU が実行中の
   *  ブロックを終えたらすぐに、イベントループから実行される。 */
  rspWoke(): void {
    if (this.rspCycle === Infinity) this.rspCycle = this.cycles;
    this.scheduleEvents();
  }

  dpcRead(reg: number): number {
    return this.rdp.regRead(reg);
  }

  /** The RDP does its work in here: when a write says that there are new
   *  commands, it draws them all before returning.
   *  RDP の処理はすべてこの中で行われる。新しいコマンドがあることを知らせる書き
   *  込みが来ると、全部を描き終えてから戻る。 */
  dpcWrite(reg: number, v: number): void {
    const { times } = this;
    const start = times.now();
    this.rdp.regWrite(reg, v);
    times.rdp += times.now() - start;
  }

  // ---- the event loop / イベントループ ------------------------------------------

  /** Run the CPU, and everything it shares time with, up to a cycle.
   *  Ends on a block boundary, so usually a few cycles past it.
   *  CPU と、時間を分け合うすべてのものを、指定のサイクルまで進める。ブロックの
   *  境目で終わるので、普通は数サイクル行き過ぎる。 */
  runUntil(end: number, cpu: VR4300): void {
    const { i32 } = this.mem;
    const LEFT = CPU_LEFT >> 2;
    for (;;) {
      if (cpu.irqPending) cpu.takeInterrupt();
      const now = this.cycles;
      if (now >= end) return;
      if (now >= this.nextEvent) {
        this.runEvents();
        continue;
      }
      this.deadline = Math.min(this.nextEvent, end);
      i32[LEFT] = this.deadline - now;
      cpu.run();
    }
  }

  /** Let time pass without executing anything (tests).
   *  何も実行せずに時間だけを進める（テスト用）。 */
  tick(n: number): void {
    const target = this.cycles + n;
    this.mem.i32[CPU_LEFT >> 2] = 0;
    while (this.nextEvent <= target) {
      this.deadline = Math.max(this.nextEvent, this.deadline);
      this.runEvents();
    }
    this.deadline = target;
  }

  /** Up to the end of the field the beam is in.
   *  電子ビームが今いるフィールドの終わりまで進める。 */
  runField(cpu: VR4300): void {
    if (this.cycles >= this.fieldEnd) this.runEvents(); // the last one's end / 前のフィールドの終わり
    this.runUntil(this.fieldEnd, cpu);
  }

  /** Make the CPU return to runUntil() when its current block ends.
   *  実行中のブロックが終わったら、CPU が runUntil()に戻るようにする。 */
  stop(): void {
    this.deadline = this.cycles;
    this.mem.i32[CPU_LEFT >> 2] = 0;
  }

  setTimer(cycle: number): void {
    this.timerCycle = cycle;
    this.scheduleEvents();
  }

  /** See BusVR4300. "Infinity" means "until the next event": nothing
   *  but the event loop changes memory or raises interrupts.
   *  BusVR4300 を参照。Infinity は「次のイベントまで」という意味。メモリを
   *  書き換えたり割り込みを起こしたりするのは、イベントループだけなので。 */
  constantUntil(paddr: number, since: number): number {
    if (paddr < 0x04040000) return Infinity; // RDRAM, SP memory / RDRAM、SP のメモリ
    switch (paddr) {
      case 0x04400010: { // VI_CURRENT: until the beam moves two half-lines
                         // VI_CURRENT: ビームが 2 半ライン進むまで
        const line = this.halfline() & ~1;
        // The beam may have moved between the caller's load and now.
        // 呼び出し元がロードしてから今までの間に、ビームが動いたかもしれない。
        if (since < this.cycleOf(line)) return 0;
        return this.cycleOf(line + 2);
      }
      case 0x04040010: // SP_STATUS
      case 0x04040014: // SP_DMA_FULL
      case 0x04040018: // SP_DMA_BUSY
      case 0x0410000c: // DPC_STATUS
      case 0x04300008: // MI_INTR
      case 0x0450000c: // AI_STATUS
      case 0x04800018: // SI_STATUS
        return Infinity;
      case 0x04600010: { // PI_STATUS: "busy" also stands for the CPU's writes
                         // PI_STATUS: 「ビジー」は CPU の書き込み中も表す
        const { busyUntil } = this.cart;
        if (busyUntil <= since) return Infinity;
        return busyUntil > this.cycles ? busyUntil : 0;
      }
    }
    return 0; // clocks, semaphores (reading takes them), anything else
              // 時計、セマフォ（読むと取得される）、そのほか
  }

  // ---- interrupts / 割り込み ---------------------------------------------------

  /**
   * An RCP device wants attention. The CPU is interrupted if the game has
   * enabled that source.
   *
   * RCP の中の装置が処理を求めている。ゲームがその要因を許可していれば、CPU に
   * 割り込む。
   */
  raise(bit: number): void {
    this.miIntr |= bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  /** Acknowledged: each device has its own register for that.
   *  割り込みが確認された。そのためのレジスタは装置ごとにある。 */
  lower(bit: number): void {
    this.miIntr &= ~bit;
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- MI repeat mode / MI のリピートモード --------------------------------------

  /**
   * MI_MODE, written: a length for repeat mode, and pairs of bits that turn
   * things off and on. Both at once change nothing.
   *
   * MI_MODE への書き込み。リピートモードの長さと、機能をオフ・オンにするビット
   * の組からなる。両方のビットを立てると何も変わらない。
   */
  private writeMode(v: number): void {
    const repeat = (v >>> 7) & 3;
    if (repeat === 1) this.repeating = false;
    if (repeat === 2) {
      this.repeating = true;
      this.miMode = (this.miMode & ~0x7f) | (v & 0x7f);
      this.stop(); // compiled code can't do the next store
                   // 次のストアは、コンパイル済みのコードでは処理できない
    }
    // Two modes for testing RDRAM, which do nothing here.
    // RDRAM をテストするための 2 つのモード。ここでは何もしない。
    if (v & 0x200) this.miMode &= ~0x100;
    if (v & 0x400) this.miMode |= 0x100;
    if (v & 0x1000) this.miMode &= ~0x200;
    if (v & 0x2000) this.miMode |= 0x200;
    if (v & 0x800) this.lower(MI_DP); // clear DP interrupt / DP 割り込みを取り下げる
  }

  /**
   * A store in repeat mode. RDRAM is slow to start a transfer but quick once
   * it runs, so here is a way to fill up to 128 bytes with one instruction:
   * the 8 bytes that the CPU sends go to RDRAM again and again.
   *
   * The length counts from the start of the 8 bytes that the address is in,
   * not from the address, and transfers stay within one 2KB row of the chip.
   * One store ends the mode, even if that was to RDRAM's registers (which
   * nothing happens to here).
   *
   * リピートモードでのストア。RDRAM は転送を始めるまでが遅く、始まれば速い。
   * そこで、1 命令で最大 128 バイトを埋める方法が用意されている。CPU が送った 8
   * バイトが、RDRAM に繰り返し書き込まれる。
   *
   * 長さは、アドレスそのものからではなく、アドレスを含む 8 バイトの先頭から
   * 数える。転送は、チップの 2 KB の行（ロウ）1 つの中に収まる。ストアを 1 回
   * するとモードは終わる。書き込み先が RDRAM のレジスタでも同じ（ここではその
   * 書き込みは何もしない）。
   */
  repeat(paddr: number, high: number, low: number): void {
    this.repeating = false;
    if (paddr >= RDRAM_SIZE) return;
    const row = paddr & ~0x7ff;
    const from = paddr & 0x7f8;
    for (let i = paddr & 7; i <= (this.miMode & 0x7f); i++) {
      this.mem.u8[(row | ((from + i) & 0x7ff)) ^ 3] = (i & 4 ? low : high) >>> (24 - ((i & 3) << 3));
    }
    this.ramWritten(row, 0x800);
  }

  // ---- event scheduling / イベントの予定 -----------------------------------------

  /**
   * The beam starts over at the top. A TV expects 60 or 50 of these a second,
   * but it is the game that programs the VI, and it can be a little off: an
   * ordinary NTSC picture has half a line too much, at 59.83 Hz.
   *
   * 電子ビームが一番上に戻る。テレビは 1 秒に 60 回か 50 回を期待しているが、VI
   * を設定するのはゲームなので、少しずれることがある。普通の NTSC の映像でも半
   * ライン多く、59.83 Hz になる。
   */
  startField(at = this.fieldEnd): void {
    const { tv, vi } = this;
    this.fieldStart = at;
    this.field ^= 1;
    this.halflines = (vi[VI_V_SYNC] & 0x3ff) + 1;
    let line = (vi[VI_H_SYNC] & 0xfff) + 1;
    // Not set up yet, or nothing that a TV could show.
    // まだ設定されていないか、テレビに映せない値。
    if (this.halflines < 400 || line < 2000) {
      this.halflines = tv.vSync + 1;
      line = tv.hSync + 1;
    }
    this.cyclesPerFrame = Math.round(((this.halflines / 2) * line * CPU_HZ) / tv.clock);
    this.armVi(true);
  }

  /** The cycle when the beam reaches a half line of this field.
   *  電子ビームが、このフィールドの指定の半ラインに達するサイクル。 */
  private cycleOf(halfline: number): number {
    return this.fieldStart + Math.ceil((halfline * this.cyclesPerFrame) / this.halflines);
  }

  /**
   * Where the beam is, in half lines from the top of the field. Nothing moves
   * it: it follows from the time.
   *
   * 電子ビームの位置。フィールドの一番上から数えた半ラインの数。何かが動かして
   * いるわけではなく、時刻から求まる。
   */
  private halfline(): number {
    return Math.floor(((this.cycles - this.fieldStart) * this.halflines) / this.cyclesPerFrame);
  }

  /** The VI interrupt comes when the beam reaches the line in VI_INTR, once
   *  per field. If that is changed too late, not in this one.
   *  VI 割り込みは、電子ビームが VI_INTR の走査線に達したときに、フィールドごと
   *  に 1 回起きる。VI_INTR を変えるのが遅すぎた場合、このフィールドでは起き
   *  ない。 */
  private armVi(newField: boolean): void {
    const line = this.vi[VI_INTR] & 0x3ff;
    const at = line < this.halflines ? this.cycleOf(line) : Infinity;
    this.nextViCycle = newField || at > this.cycles ? at : Infinity;
    this.scheduleEvents();
  }

  /**
   * When is the next thing due? Rather than asking every device after every
   * instruction, the CPU runs freely until the earliest event. Whatever
   * changes a device's schedule calls this.
   *
   * 次の予定はいつか。命令ごとにすべての装置に尋ねる代わりに、CPU は一番早い
   * イベントまで自由に進む。装置の予定を変えたら、必ずこれを呼ぶ。
   */
  private scheduleEvents(): void {
    this.nextEvent = Math.min(
      this.nextViCycle,
      this.timerCycle,
      this.rspCycle,
      this.ai.nextEvent,
      this.piDone,
      this.siDone,
      this.fieldEnd,
    );
    // Registers are written mid-run, so the CPU may be headed for a
    // later deadline than this: pull it in.
    // レジスタへの書き込みは CPU の実行中に起きるので、CPU がこれより遅い期限に
    // 向かって進んでいることがある。その場合は期限を早める。
    if (this.nextEvent < this.deadline) {
      const now = this.cycles;
      this.deadline = Math.max(this.nextEvent, now);
      this.mem.i32[CPU_LEFT >> 2] = this.deadline - now;
    }
  }

  /** Handle everything that has come due. / 時刻が来たものをすべて処理する。 */
  private runEvents(): void {
    const now = this.cycles;
    if (now >= this.timerCycle) this.onTimer();
    if (now >= this.ai.nextEvent) this.ai.finish();
    if (now >= this.piDone) {
      this.piDone = Infinity;
      this.raise(MI_PI);
    }
    if (now >= this.siDone) this.finishSi();
    // In this order: the interrupt may be on a field's last line.
    // この順番で処理する。割り込みがフィールドの最後の走査線で起きることもある
    // ため。
    if (now >= this.nextViCycle) {
      this.nextViCycle = Infinity;
      this.raise(MI_VI);
    }
    if (now >= this.fieldEnd) this.startField();
    if (now >= this.rspCycle) this.runRsp();
    this.scheduleEvents();
  }

  /**
   * The RSP's turn. It runs ahead by one slice, then waits until the CPU has
   * caught up with the time that took.
   *
   * RSP の番。1 スライス分だけ先に進み、その分の時間に CPU が追いつくまで待つ。
   */
  private runRsp(): void {
    const { rsp } = this;
    if (rsp.breakPending) rsp.finishBreak();
    if (rsp.halted) {
      this.rspCycle = Infinity;
      return;
    }
    const { times } = this;
    const [start, drawing] = [times.now(), times.rdp];
    const n = rsp.run(N64Bus.RSP_SLICE);
    times.rsp += times.now() - start - (times.rdp - drawing);
    // One instruction per 62.5 MHz RCP clock = 1.5 PCLK. A BREAK in this
    // slice takes effect when that time has passed.
    // 62.5 MHz の RCP クロック 1 つにつき 1 命令、つまり 1.5 PCLK。このスライス
    // の中の BREAK は、その時間が過ぎてから効果を現す。
    this.rspCycle += Math.ceil(n * 1.5);
  }

  // ---- PI: the cartridge / PI: カートリッジ ---------------------------------------

  /** "Write" as RDRAM sees it: from the cartridge.
   *  RDRAM から見た「書き込み」。カートリッジから読んでくる。 */
  private piWrite(length: number): void {
    const { cart, mem } = this;
    const to = this.piDramAddr & RDRAM_MASK;
    const from = this.piCartAddr;
    if ((to & 7) === 0) {
      // Short runs can be odd, longer ones are rounded up.
      // 短い転送は奇数の長さでもよい。長いものは偶数に切り上げられる。
      const n = length < 127 ? length : (length + 1) & ~1;
      if (to + n <= RDRAM_SIZE) {
        cart.copyOut(mem, to, from, n, this.cycles);
        this.ramWritten(to, n);
      }
      this.piDramAddr = (to + n + 7) & 0xfffff8;
    } else {
      this.piWriteCrooked(to, from, length);
    }
    this.finishPi(from, length);
  }

  /**
   * The PI collects 128 bytes at a time before it writes to RDRAM, and gets
   * confused if the address there isn't a multiple of 8: the first load is
   * shorter, but it still counts as if it weren't, and the last few bytes of
   * it are lost. Games stay clear of this.
   *
   * PI は 128 バイトずつためてから RDRAM に書き込む。RDRAM 側のアドレスが 8 の
   * 倍数でないと、動作がおかしくなる。最初の 1 回分は短くなるのに、短くなってい
   * ないものとして数えられ、最後の数バイトが失われる。ゲームはこの状況を避けて
   * いる。
   */
  private piWriteCrooked(to: number, from: number, length: number): void {
    const crooked = to & 7;
    let most = 128;
    for (let left = length, first = true; left > 0; first = false) {
      const missing = first ? crooked : 0;
      const row = 0x800 - (to & 0x7ff); // RDRAM's rows have 2KB / RDRAM の 1 行は 2 KB
      const load = Math.min(left, most - missing, row);
      const n = (first && load < 127 - missing ? load : (load + 1) & ~1) - missing;
      if (n > 0) {
        this.cart.copyOut(this.mem, to, from, n, this.cycles);
        this.ramWritten(to, n);
      }
      to = (to + Math.max(n, 0) + 7) & 0x7ffff8;
      from += (load + 1) & ~1;
      left -= load;
      // If the first load was cut off by the end of a row before it got past
      // the missing bytes, they are missing once more.
      // 最初の 1 回分が、欠けるバイトを通り過ぎる前に行の終わりで切られると、
      // 同じ分がもう一度欠ける。
      most = row < 8 ? 128 - crooked : 128;
    }
    this.piDramAddr = to;
  }

  /** The other direction: to save memory. / 逆方向。セーブ用メモリへ書き込む。 */
  private piRead(length: number): void {
    const from = this.piDramAddr & RDRAM_MASK & ~1;
    const n = (length + 1) & ~1;
    this.cart.copyIn(this.mem, from, this.piCartAddr, Math.min(n, RDRAM_SIZE - from));
    this.piDramAddr = (from + n + 7) & 0xfffff8;
    this.finishPi(this.piCartAddr, length);
  }

  /**
   * When is it done? The cartridge gets an address and some time to find it
   * (latency), then every halfword takes a pulse and a pause (release). At
   * the end of each page the address has to be sent again. With the usual
   * settings that is about 5 MB a second.
   *
   * DMA がいつ終わるか。カートリッジはアドレスを受け取り、その場所を見つける
   * までに時間がかかる（レイテンシ）。その後は、ハーフワードごとにパルスと休み
   * （リリース）が 1 回ずつある。ページの終わりごとに、アドレスを送り直す必要が
   * ある。普通の設定では 1 秒に約 5 MB になる。
   */
  private finishPi(from: number, length: number): void {
    const saves = from >= 0x08000000 && from < 0x10000000;
    const [latency, pulse, pageBits, release] = this.piTiming.subarray(saves ? 4 : 0);
    const halves = (length + 1) >> 1;
    const page = pageBits + 2;
    const pages = ((from + 2 * halves - 2) >>> page) - (from >>> page) + 1;
    // RDRAM is written 128 bytes at a time.
    // RDRAM への書き込みは 128 バイト単位。
    const time = pages * (latency + 15) + halves * (pulse + release + 2) + (halves * 28) / 64;
    this.piCartAddr = (from + 2 * halves) >>> 0;
    this.piDone = this.cycles + Math.ceil(time * PER_RCP);
    this.scheduleEvents();
  }

  // ---- SI: the PIF / SI: PIF との通信 ------------------------------------------------

  private startSi(reading: boolean): void {
    let time = SI_WRITE_TIME;
    if (reading) {
      // The controllers are asked now, and the answer arrives later.
      // コントローラーへの問い合わせは今すぐに済ませ、答えは後から届いたことに
      // する。
      time = this.pif.run();
    } else {
      const from = this.siDramAddr & RDRAM_MASK;
      for (let b = 0; b < 64; b++) this.pif.ram[b] = this.mem.u8[((from + b) & RDRAM_MASK) ^ 3];
      this.pif.written();
    }
    this.siReading = reading;
    this.siDone = this.cycles + Math.ceil(time * PER_RCP);
    this.scheduleEvents();
  }

  private finishSi(): void {
    this.siDone = Infinity;
    if (this.siReading) {
      const to = this.siDramAddr & RDRAM_MASK;
      for (let b = 0; b < 64; b++) this.mem.u8[((to + b) & RDRAM_MASK) ^ 3] = this.pif.ram[b];
      this.ramWritten(to, 64);
    }
    this.raise(MI_SI);
  }

  // ---- 32-bit access (the CPU's native width) / 32 ビットアクセス（CPU 本来の幅） ---

  /**
   * Where an address leads. RDRAM comes first because it is what nearly
   * everything asks for. Registers are decoded by their top bits, as the chip
   * does; unmapped addresses read 0 here.
   *
   * アドレスがどこにつながるか。ほとんどのアクセスは RDRAM なので、最初に
   * 調べる。レジスタは、チップと同じように上位ビットで見分ける。割り当てのない
   * アドレスを読むと、ここでは 0 になる。
   */
  read32(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u32[a >> 2];
    if (a >= 0x04000000 && a < 0x04040000) {
      return this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2];
    }
    switch (a & 0xfff00000) {
      case 0x03f00000: return RDRAM_REGISTERS[(a >>> 2) & 15]; // of any chip / どのチップでも同じ
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0: return this.miMode | (this.repeating ? 0x80 : 0);
          case 0x4: return 0x02020102; // MI_VERSION
          case 0x8: return this.miIntr >>> 0;
          case 0xc: return this.miMask >>> 0;
        }
        return 0;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          // While interlacing, bit 0 tells the two fields apart.
          // インターレースのときは、ビット 0 で 2 つのフィールドを区別できる。
          const field = this.vi[VI_STATUS] & 0x40 ? this.field : 0;
          return ((this.halfline() & ~1) | field) >>> 0;
        }
        return this.vi[idx] >>> 0;
      }
      case 0x04500000: // AI
        return this.ai.read((a >>> 2) & 7, this.cycles);
      case 0x04600000: // PI
        switch (a & 0x3f) {
          case 0x00: return this.piDramAddr >>> 0;
          case 0x04: return this.piCartAddr >>> 0;
          case 0x08: case 0x0c: return 0x7f; // what is left after a DMA / DMA の後に残っている値
          case 0x10: // PI_STATUS: busy with DMA or a write, error, interrupt
                     // PI_STATUS: DMA 中か書き込み中か、エラー、割り込み
            return (this.piDone !== Infinity ? 1 : 0) | (this.cycles < this.cart.busyUntil ? 2 : 0) |
              (this.piError << 2) | (this.miIntr & MI_PI ? 8 : 0);
          default: return this.piTiming[((a & 0x3f) - 0x14) >> 2] ?? 0;
        }
      case 0x04700000: // RI: a nonzero RI_SELECT means that RDRAM is initialized
                       // RI: RI_SELECT が 0 以外なら RDRAM は初期化済み
        if ((a & 0x1f) === 0x0c) return 0x14;
        return 0;
      case 0x04800000: // SI
        if ((a & 0x1f) === 0x18) { // SI_STATUS: busy, interrupt / SI_STATUS: ビジー、割り込み
          return (this.siDone !== Infinity ? 1 : 0) | (this.miIntr & MI_SI ? 0x1000 : 0);
        }
        return 0;
      case 0x04000000: // SP registers → the RSP / SP レジスタ → RSP
        return this.rsp.cpuRead(a);
      case 0x04100000: // DPC registers / DPC レジスタ
        return this.dpcRead((a >>> 2) & 7);
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    if (this.isviewer && a >= 0x13ff0020 && a < 0x13ff0020 + this.isviewerBuf.length) {
      const m = this.isviewerBuf;
      const o = a - 0x13ff0020;
      return ((m[o] << 24) | (m[o + 1] << 16) | (m[o + 2] << 8) | m[o + 3]) >>> 0;
    }
    if (a >= 0x08000000 && a < 0x1fc00000) return this.cart.read32(a, this.cycles);
    return 0;
  }

  /**
   * The same for stores. Many registers do something when written rather than
   * keep the value: start a DMA, acknowledge an interrupt.
   *
   * ストアの場合。書き込まれた値を保持するのではなく、DMA を始めたり割り込みを
   * 取り下げたりするレジスタが多い。
   */
  write32(paddr: number, value: number): void {
    const a = paddr >>> 0;
    const v = value >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u32[a >> 2] = v;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 4);
      return;
    }
    if (a >= 0x04000000 && a < 0x04040000) {
      this.mem.u32[(SPMEM_BASE + (a & 0x1fff)) >> 2] = v;
      if (a & 0x1000) this.rsp.imemDirty = true;
      return;
    }
    switch (a & 0xfff00000) {
      case 0x04000000: // SP registers → the RSP / SP レジスタ → RSP
        this.rsp.cpuWrite(a, v);
        return;
      case 0x04100000: // DPC registers / DPC レジスタ
        this.dpcWrite((a >>> 2) & 7, v);
        return;
      case 0x04300000: // MI
        switch (a & 0xf) {
          case 0x0: this.writeMode(v); return;
          case 0xc: {
            // MI_MASK write: bit pairs (clear, set) per source.
            // MI_MASK への書き込み。要因ごとに 2 ビットの組（クリア、セット）が
            // ある。
            for (let b = 0; b < 6; b++) {
              if (v & (1 << (b * 2))) this.miMask &= ~(1 << b);
              if (v & (2 << (b * 2))) this.miMask |= 1 << b;
            }
            this.onIrqChange((this.miIntr & this.miMask) !== 0);
            return;
          }
        }
        return;
      case 0x04400000: { // VI
        const idx = (a >>> 2) & 15;
        if (idx === VI_CURRENT) {
          this.lower(MI_VI); // writing VI_CURRENT acks the interrupt
                             // VI_CURRENT に書くと割り込みが取り下げられる
          return;
        }
        this.vi[idx] = v;
        if (idx === VI_INTR) this.armVi(false);
        return;
      }
      case 0x04500000: // AI
        if ((a & 0x1f) === 0x0c) { // AI_STATUS write = ack / AI_STATUS への書き込みで割り込みを取り下げる
          this.lower(MI_AI);
          return;
        }
        this.ai.write((a >>> 2) & 7, v, this.cycles);
        this.scheduleEvents();
        return;
      case 0x04600000: { // PI
        const reg = a & 0x3f;
        if (reg === 0x10) { // PI_STATUS write: bit 0 reset, bit 1 clear interrupt
                            // PI_STATUS への書き込み: ビット 0 でリセット、ビット 1 で割り込みの取り下げ
          if (v & 1) {
            this.piDone = Infinity;
            this.piError = 0;
          }
          if (v & 2) this.lower(MI_PI);
          return;
        }
        // One DMA at a time: until it is done, nothing else gets in.
        // DMA は一度に 1 つだけ。終わるまで、ほかの書き込みは受け付けない。
        if (this.piDone !== Infinity) {
          this.piError = 1;
          return;
        }
        switch (reg) {
          case 0x00: this.piDramAddr = v & 0xfffffe; return;
          case 0x04: this.piCartAddr = (v & ~1) >>> 0; return;
          // Writing a length starts the transfer.
          // 長さを書き込むと転送が始まる。
          case 0x08: this.piRead((v & 0xffffff) + 1); return;
          case 0x0c: this.piWrite((v & 0xffffff) + 1); return;
          default: if (reg >= 0x14 && reg < 0x34) this.piTiming[(reg - 0x14) >> 2] = v;
        }
        return;
      }
      case 0x04800000: // SI
        switch (a & 0x1f) {
          case 0x00: this.siDramAddr = v & 0xfffff8; return;
          case 0x04: this.startSi(true); return; //  64 bytes from the PIF / PIF から 64 バイト
          case 0x10: this.startSi(false); return; // 64 bytes to it / PIF へ 64 バイト
          case 0x18: this.lower(MI_SI); return; //   SI_STATUS write = ack / SI_STATUS への書き込みで取り下げ
        }
        return;
      case 0x13f00000: // ISViewer
        if (a === 0x13ff0014) {
          const n = Math.min(v, this.isviewerBuf.length);
          let s = "";
          for (let b = 0; b < n; b++) s += String.fromCharCode(this.isviewerBuf[b]);
          this.isviewerText += s;
          if (this.isviewerText.length > 65536) this.isviewerText = this.isviewerText.slice(-65536);
          return;
        }
        if (a >= 0x13ff0020 && a < 0x13ff0020 + this.isviewerBuf.length) {
          const o = a - 0x13ff0020;
          this.isviewerBuf[o] = v >>> 24;
          this.isviewerBuf[o + 1] = (v >>> 16) & 0xff;
          this.isviewerBuf[o + 2] = (v >>> 8) & 0xff;
          this.isviewerBuf[o + 3] = v & 0xff;
          return;
        }
        return;
    }
    if (a >= 0x1fc007c0 && a < 0x1fc00800) {
      const m = this.pifRam;
      const o = a - 0x1fc007c0;
      m[o] = v >>> 24;
      m[o + 1] = (v >>> 16) & 0xff;
      m[o + 2] = (v >>> 8) & 0xff;
      m[o + 3] = v & 0xff;
      if (o === 60) {
        const run = (v & 1) !== 0;
        this.pif.written();
        if (run) this.pif.run(); // for programs that don't use SI DMA / SI DMA を使わないプログラムのため
      }
      return;
    }
    // Everything from here to the PIF is the PI's. The rest is nobody's.
    // ここから PIF までは、すべて PI の担当。残りはどこにもつながっていない。
    if (a >= 0x05000000 && a < 0x1fc00000) this.cart.write32(a, v, this.cycles);
  }

  // ---- savestates / ステートセーブ ------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    this.pif.saveState(w);
    this.cart.saveState(w);
    this.ai.saveState(w);
    for (let i = 0; i < 16; i++) w.u32(this.vi[i]);
    w.u32(this.miMode | (this.repeating ? 0x10000 : 0));
    w.u32(this.miIntr);
    w.u32(this.miMask);
    w.u32(this.piDramAddr);
    w.u32(this.piCartAddr);
    w.bytes(this.piTiming);
    w.f64(this.piDone);
    w.u8(this.piError);
    w.u32(this.siDramAddr);
    w.f64(this.siDone);
    w.bool(this.siReading);
    w.f64(this.cycles);
    w.f64(this.fieldStart);
    w.f64(this.cyclesPerFrame);
    w.u32(this.halflines);
    w.u8(this.field);
    w.f64(this.nextViCycle);
    w.f64(this.rspCycle);
    w.f64(this.timerCycle);
    this.rsp.saveState(w);
    this.rdp.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.mem.u8.subarray(SPMEM_BASE, SPMEM_BASE + 0x2000));
    this.pif.loadState(r);
    this.cart.loadState(r);
    this.ai.loadState(r);
    for (let i = 0; i < 16; i++) this.vi[i] = r.u32();
    const mode = r.u32();
    this.miMode = mode & MI_MODE_KEPT;
    this.repeating = (mode & 0x10000) !== 0;
    this.miIntr = r.u32();
    this.miMask = r.u32();
    this.piDramAddr = r.u32();
    this.piCartAddr = r.u32();
    r.bytes(this.piTiming);
    this.piDone = r.f64();
    this.piError = r.u8();
    this.siDramAddr = r.u32();
    this.siDone = r.f64();
    this.siReading = r.bool();
    this.deadline = r.f64();
    this.mem.i32[CPU_LEFT >> 2] = 0;
    this.fieldStart = r.f64();
    this.cyclesPerFrame = r.f64();
    this.halflines = r.u32();
    this.field = r.u8();
    this.nextViCycle = r.f64();
    this.rspCycle = r.f64();
    this.timerCycle = r.f64();
    this.rsp.loadState(r);
    this.rdp.loadState(r);
    this.ai.restart(this.cycles);
    this.scheduleEvents();
    this.onIrqChange((this.miIntr & this.miMask) !== 0);
  }

  // ---- other widths / そのほかの幅 --------------------------------------------
  // RDRAM can do them all. The RCP's own registers and memories, and the
  // cartridge, take only whole words: they ignore the information that just
  // a part of it is meant. Reading still works, as the CPU picks out what it
  // needs. But a store of a byte replaces the word, with the register shifted
  // to where the byte should go; and of a 64-bit store only the first half
  // arrives.
  // RDRAM はどの幅にも対応している。RCP 自身のレジスタとメモリ、そして
  // カートリッジが受け付けるのはワード全体だけで、その一部だけが対象だという
  // 情報を無視する。それでも、読み出しは問題ない。CPU が必要な部分を取り出す
  // からだ。しかし、バイトのストアはワード全体を置き換えてしまう。書き込まれる
  // のは、そのバイトが入るはずの位置に合わせてシフトされたレジスタの値になる。
  // 64 ビットのストアは、前半しか届かない。

  write64(paddr: number, high: number, low: number): void {
    this.write32(paddr, high);
    if (paddr >>> 0 < RDRAM_SIZE) this.write32(paddr + 4, low);
  }

  private writePart(a: number, value: number, bytes: number): void {
    this.write32((a & ~3) >>> 0, value << ((4 - bytes - (a & 3)) << 3));
  }

  private readPart(a: number, bytes: number): number {
    // The PI has a flaw: asked for the second half of a word, it gives the
    // first half of the next.
    // PI には欠陥があり、ワードの後半を求めると、次のワードの前半を返す。
    if (a >= 0x05000000 && a < 0x1fc00000) a += a & 2;
    return this.read32((a & ~3) >>> 0) >>> ((4 - bytes - (a & 3)) << 3);
  }

  read8(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u8[a ^ 3];
    if (a >= 0x04000000 && a < 0x04040000) return this.mem.u8[(SPMEM_BASE + (a & 0x1fff)) ^ 3];
    return this.readPart(a, 1) & 0xff;
  }

  write8(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u8[a ^ 3] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 1);
      return;
    }
    this.writePart(a, value, 1);
  }

  read16(paddr: number): number {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) return this.mem.u16[(a ^ 2) >> 1];
    if (a >= 0x04000000 && a < 0x04040000) {
      return this.mem.u16[((SPMEM_BASE + (a & 0x1fff)) ^ 2) >> 1];
    }
    return this.readPart(a, 2) & 0xffff;
  }

  write16(paddr: number, value: number): void {
    const a = paddr >>> 0;
    if (a < RDRAM_SIZE) {
      this.mem.u16[(a ^ 2) >> 1] = value;
      if (this.codePages[a >>> 12]) this.onCodeWrite(a, 2);
      return;
    }
    this.writePart(a, value, 2);
  }
}
