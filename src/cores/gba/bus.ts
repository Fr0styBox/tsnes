/**
 * The bus: everything the CPU reads and writes, and all the time it takes.
 *
 * An address has 32 bits, and its top 8 say which chip is meant:
 *
 *   00  BIOS          16 KB   32 lines   1 cycle
 *   02  large RAM    256 KB   16 lines   3 cycles     outside the CPU's chip
 *   03  fast RAM      32 KB   32 lines   1 cycle      inside
 *   04  registers     1 KB    32 lines   1 cycle      (io.ts)
 *   05  colors         1 KB   16 lines   1 cycle      (ppu/ppu.ts, also 06, 07)
 *   06  video RAM     96 KB   16 lines   1 cycle
 *   07  sprites        1 KB   32 lines   1 cycle
 *   08  cartridge     32 MB   16 lines   3-9 cycles   08-0D are three views of the
 *                                                     same ROM, each with its own speed
 *   0E  saves         64 KB    8 lines   3-9 cycles
 *
 * Where there are only 16 lines, 32 bits take two accesses. This is why the same
 * instruction can take 1 cycle in one place and 8 in another, and why the first
 * thing every fast routine does is to have itself copied to 03.
 *
 * == This is where time passes ==
 *
 * The CPU doesn't count cycles, it only calls the methods below in the right
 * order. Each looks up what the access costs, lets that much time go by, which
 * moves all the other chips on, and only then transfers the value. So a program
 * that reads a timer gets the value it has at the end of the access.
 *
 * Before an access, the CPU may have to wait for a DMA (`waitForDma`).
 *
 * == Open bus ==
 *
 * What does a program get from an address where nothing is? The 32 data lines
 * still carry what was sent last, normally the instruction that has just been
 * fetched, and that is what the CPU takes for an answer. Some games have bugs
 * that only work because of it. So we remember what is on the lines
 * (`dataLines`), exactly, including half of it being older when 16 bits come
 * from the fast RAM. (Test ROMs: mGBA's memory suite, alyosha's Bus/.)
 *
 * バス。CPU が読み書きするもののすべてと、それにかかる時間。
 *
 * アドレスは 32 ビットで、上位 8 ビットがどのチップかを示す。
 *
 *   00  BIOS            16 KB   32 本   1 サイクル
 *   02  大容量の RAM   256 KB   16 本   3 サイクル     CPU のチップの外
 *   03  高速 RAM        32 KB   32 本   1 サイクル     チップの中
 *   04  レジスタ         1 KB   32 本   1 サイクル     （io.ts）
 *   05  パレット         1 KB   16 本   1 サイクル     （ppu/ppu.ts。06、07 も）
 *   06  VRAM            96 KB   16 本   1 サイクル
 *   07  OAM              1 KB   32 本   1 サイクル
 *   08  カートリッジ    32 MB   16 本   3〜9 サイクル  08〜0D は同じ ROM の 3 つの
 *                                                      窓口で、速さを別々に決められる
 *   0E  セーブデータ    64 KB    8 本   3〜9 サイクル
 *
 * 線が 16 本しかない場所では、32 ビットに 2 回のアクセスが必要になる。同じ
 * 命令が、ある場所では 1 サイクル、別の場所では 8 サイクルかかるのはこのため。
 * 速さが必要なルーチンが、最初に自分自身を 03 へコピーさせるのも同じ理由。
 *
 * == 時間はここで進む ==
 *
 * CPU はサイクルを数えない。下のメソッドを正しい順に呼ぶだけ。各メソッドは、
 * そのアクセスにかかる時間を調べ、その分だけ時間を進め（これでほかのチップも
 * 全部進む）、それから値を渡す。そのため、タイマーを読むプログラムは、
 * アクセスが終わる時点の値を受け取る。
 *
 * アクセスの前に、CPU が DMA を待つことがある（`waitForDma`）。
 *
 * == オープンバス ==
 *
 * 何もないアドレスを読むと、何が返ってくるか。32 本のデータ線には、最後に
 * 送られたものがまだ残っている。普通は、読み込んだばかりの命令である。CPU
 * はそれを答えとして受け取る。このおかげで、バグがあるのに動いている
 * ゲームもある。そこで、線の上に何があるかを正確に覚えておく（`dataLines`）。
 * 高速 RAM から 16 ビットを読んだときに、残りの半分が古いままになることも
 * 含める。（テスト ROM: mGBA の memory、alyosha の Bus/）
 */

import type { StateReader, StateWriter } from "../shared/serialize";
import type { Cart } from "./cart/cart";
import { Access, type Arm7tdmi, type BusArm7 } from "./cpu/arm7tdmi";
import type { BusDma, Dma } from "./dma";
import type { Timeline } from "./events";
import { type Io, UNREADABLE } from "./io";
import type { Interrupts } from "./irq";
import type { Ppu } from "./ppu/ppu";
import { Prefetch } from "./prefetch";

/** The top 8 bits of an address. / アドレスの上位 8 ビット。 */
const enum Region {
  Bios = 0x0,
  LargeRam = 0x2,
  FastRam = 0x3,
  Registers = 0x4,
  Palette = 0x5,
  Vram = 0x6,
  Oam = 0x7,
  /** The first of six for the ROM: 08 and 09 are "wait state 0", 0A and 0B
   *  1, 0C and 0D 2.
   *  ROM 用の 6 つのうちの最初。08 と 09 が「ウェイトステート 0」、0A と 0B
   *  が 1、0C と 0D が 2。 */
  Rom = 0x8,
  Save = 0xe,
  SaveMirror = 0xf,
}

export const BIOS_SIZE = 0x4000;
const BLOCK = 0x20000;

/** Cycles that WAITCNT adds to an access: to the first of a sequence...
 *  WAITCNT がアクセスに足すサイクル数。連続アクセスの最初の 1 回の分と、 */
const FIRST = [4, 3, 2, 8];
/** ...and to the others, for each of the three views of the ROM.
 *  残りの分。ROM の 3 つの窓口ごとにある。 */
const FOLLOWING = [[2, 1], [4, 1], [8, 1]];

export class Bus implements BusArm7, BusDma {
  readonly bios16: Uint16Array;
  readonly bios32: Int32Array;
  readonly largeRam = new Uint8Array(0x40000);
  private readonly largeRam16 = new Uint16Array(this.largeRam.buffer);
  private readonly largeRam32 = new Int32Array(this.largeRam.buffer);
  readonly fastRam = new Uint8Array(0x8000);
  private readonly fastRam16 = new Uint16Array(this.fastRam.buffer);
  private readonly fastRam32 = new Int32Array(this.fastRam.buffer);

  /** Cycles for an access of up to 16 bits, or of 32, by region. The first 16
   *  are for accesses that begin a sequence, the others for the rest.
   *  16 ビットまでのアクセスと、32 ビットのアクセスにかかるサイクル数。
   *  領域ごと。最初の 16 個は連続の始まり、残りはその続き。 */
  private readonly cycles16 = new Uint8Array(32).fill(1);
  private readonly cycles32 = new Uint8Array(32).fill(1);

  readonly prefetch = new Prefetch();
  /** WAITCNT: how fast the cartridge is. / WAITCNT。カートリッジの速さ。 */
  waitControl = 0;
  /** The register at 04000800, which can do the same for the large RAM.
   *  04000800 のレジスタ。大容量の RAM の速さを同じように決める。 */
  private ramControl = 0x0d000020;

  /** What was last on the data lines, as a whole and in halves. (An array
   *  only because that makes it easy to change one half.)
   *  データ線に最後に乗ったもの。全体と、半分ずつ。（配列にしたのは、
   *  半分だけを書き換えやすいからというだけ） */
  private readonly lines32 = new Int32Array(1);
  private readonly lines16 = new Uint16Array(this.lines32.buffer);
  /** The same for the BIOS, which has its own: see `readBios`.
   *  BIOS 専用の線の分。`readBios` を参照。 */
  private biosLines = 0;
  /** And for the fast RAM. It always puts 32 bits on the lines, but if only 16
   *  were asked for, just that half is new.
   *  高速 RAM の分。線には常に 32 ビットを出すが、16 ビットだけを求められた
   *  場合は、その半分だけが新しくなる。 */
  private readonly ramLines32 = new Int32Array(1);
  private readonly ramLines16 = new Uint16Array(this.ramLines32.buffer);

  /** The CPU was busy with itself, and the cartridge was left alone.
   *  CPU が内部の処理をしていて、カートリッジには触れなかった。 */
  private idled = false;
  /** SWP is between its read and its write. / SWP の読み込みと書き込みの間。 */
  private locked = false;
  /** A DMA has used the bus since the CPU last did.
   *  CPU が最後に使ってから、DMA がバスを使った。 */
  private afterDma = false;
  /** Cycles of that DMA in which the CPU could still do internal work.
   *  その DMA のサイクルのうち、CPU が内部の処理を進められた分。 */
  private headStart = 0;
  /** It was that DMA that put the CPU to sleep.
   *  CPU を眠らせたのは、その DMA だった。 */
  private haltedByDma = false;
  /** The next instruction from the BIOS has been fetched, as far as time is
   *  concerned. See `wakeUp`.
   *  時間の計算の上では、BIOS の次の命令はもう読み終えている。`wakeUp` を
   *  参照。 */
  private fetched = false;

  /** Since somebody set this to false, something was written, or read from where
   *  another value might be, or another waiting time, a moment later.
   *  (waiting.ts)
   *  これが false にされてから、何かが書き込まれた。または、少し後には値や待ち
   *  時間が変わるかもしれない場所が読まれた。（waiting.ts） */
  disturbed = false;

  private cpu!: Arm7tdmi;

  constructor(
    private readonly time: Timeline,
    private readonly irq: Interrupts,
    private readonly dma: Dma,
    private readonly io: Io,
    private readonly ppu: Ppu,
    private readonly cart: Cart,
    bios: Uint8Array,
  ) {
    const image = new Uint8Array(BIOS_SIZE);
    image.set(bios);
    this.bios16 = new Uint16Array(image.buffer);
    this.bios32 = new Int32Array(image.buffer);
    this.setWaitControl(0);
    this.setRamControl(this.ramControl);
  }

  connect(cpu: Arm7tdmi): void {
    this.cpu = cpu;
  }

  /** The BIOS has just been running, although it hasn't: we skip its start.
   *  実際には動いていないが、直前まで BIOS が動いていたことにする。起動部分を
   *  飛ばすため。 */
  prepare(biosLines: number): void {
    this.biosLines = biosLines;
  }

  get dataLines(): number {
    return this.lines32[0];
  }
  set dataLines(value: number) {
    this.lines32[0] = value;
  }

  // ---- speed / 速さ ----------------------------------------------------------------

  /**
   * WAITCNT, 04000204. Cartridges differ in speed, so the program has to say
   * how long to wait for its own. Bits 0-1 are for the saves; then for each
   * view of the ROM two bits for the first access and one for those that
   * follow. Bit 14 switches on the prefetch.
   *
   * WAITCNT（04000204）。カートリッジの速さは製品によって違うので、自分の
   * カートリッジをどれだけ待つかはプログラムが決める。ビット 0〜1 は
   * セーブデータ用。その上に、ROM の窓口ごとに、最初のアクセス用の 2 ビットと、
   * 続きのアクセス用の 1 ビットがある。ビット 14 はプリフェッチをオンにする。
   */
  setWaitControl(value: number): void {
    this.waitControl = value & 0x5fff;
    this.prefetch.enabled = (value & 0x4000) !== 0;
    for (let view = 0; view < 3; view++) {
      const bits = value >>> (2 + 3 * view);
      const first = 1 + FIRST[bits & 3];
      const following = 1 + FOLLOWING[view][(bits >>> 2) & 1];
      for (const region of [Region.Rom + 2 * view, Region.Rom + 2 * view + 1]) {
        this.cycles16[region] = first;
        this.cycles16[16 + region] = following;
        this.cycles32[region] = first + following;
        this.cycles32[16 + region] = 2 * following;
      }
    }
    for (const region of [Region.Save, Region.SaveMirror]) {
      for (const first of [0, 16]) {
        this.cycles16[first + region] = 1 + FIRST[value & 3];
        this.cycles32[first + region] = 1 + FIRST[value & 3];
      }
    }
  }

  /**
   * 04000800: not in Nintendo's manuals. Bits 24-27 are 15 minus the cycles to
   * wait for the large RAM, normally 2. One less works on most consoles, but
   * not on the Micro.
   *
   * 04000800。任天堂のマニュアルには載っていない。ビット 24〜27 は、15 から
   * 大容量の RAM の待ちサイクル数を引いたもの。通常の待ちは 2。1 つ減らしても、
   * ほとんどの本体で動くが、ミクロでは動かない。
   */
  private setRamControl(value: number): void {
    this.ramControl = value & 0xff00002f;
    const cycles = 16 - ((value >>> 24) & 15);
    for (const first of [0, 16]) {
      this.cycles16[first + Region.LargeRam] = cycles;
      this.cycles32[first + Region.LargeRam] = 2 * cycles;
    }
  }

  /** Let as much time go by as an access costs. `units` is 2 for 32 bits.
   *  アクセス 1 回にかかる分だけ、時間を進める。`units` は、32 ビットなら 2。 */
  private pass(table: Uint8Array, address: number, access: Access, units: number): void {
    const region = address >>> 24;
    if (region >= Region.Palette && region <= Region.Oam) this.waitForPicture(address, region === Region.Oam ? 1 : units);
    // Above 0FFFFFFF there is nothing, and nothing takes one cycle.
    // 0FFFFFFF より上には何もなく、何もない場所は 1 サイクル。
    else this.time.advance(region < 16 ? table[(access << 4) | region] : 1);
  }

  /** The palette, VRAM and OAM take a cycle for each access, but the picture
   *  chip comes first.
   *  パレット、VRAM、OAM は 1 回のアクセスに 1 サイクル。ただし、画面用の
   *  チップが優先される。 */
  private waitForPicture(address: number, units: number): void {
    const { time } = this;
    const began = time.now;
    this.disturbed = true;
    for (; units > 0; units--) {
      while (this.ppu.busy(address)) time.advance(1);
      time.advance(1);
    }
    time.latest = time.now - began;
  }

  // ---- the CPU and DMA / CPU と DMA ------------------------------------------------

  /**
   * The CPU wants the bus. If a DMA has asked for it, that comes first. After a
   * DMA, the CPU's access is never in sequence: the cartridge has been told
   * other addresses in the meantime, or at least might have been.
   *
   * CPU がバスを使いたい。DMA が先に要求していれば、そちらが先。DMA のあとの
   * CPU のアクセスは、連続とは見なされない。その間に、カートリッジが別の
   * アドレスを受け取ったかもしれないため。
   */
  private waitForDma(access: Access): Access {
    if (this.dma.ready !== 0 && !this.locked) this.runDma();
    if (!this.afterDma) return access;
    this.afterDma = false;
    this.headStart = 0;
    return Access.NonSequential;
  }

  /** Let the DMA work while the CPU stands still.
   *  CPU を止めたまま、DMA を働かせる。 */
  runDma(): void {
    const began = this.time.now;
    // If the CPU is asleep, it already stands still.
    // CPU が眠っているなら、もう止まっている。
    const { halted } = this.irq;
    if (!halted) this.irq.freeze();
    // If another channel wants the bus while it is being given back, the CPU
    // doesn't get in between. (Test ROM: alyosha's DMA/DMA_pause_timing_end_4.)
    // バスを返している間に別のチャンネルがバスを求めると、CPU はその間に
    // 入れない。（テスト ROM: alyosha の DMA/DMA_pause_timing_end_4）
    do this.dma.run();
    while (this.dma.ready !== 0);
    if (!halted) {
      if (this.irq.halted) this.haltedByDma = true;
      else this.irq.thaw();
    }
    this.afterDma = true;
    this.headStart = this.time.now - began;
  }

  /**
   * The CPU goes on after a halt.
   *
   * It didn't stop right after writing to HALTCNT, but one access later. That was
   * the next instruction of the BIOS: only the BIOS can halt. For us it is
   * simpler to stop between two instructions, so we have skipped it, and it
   * doesn't cost anything now.
   *
   * If it was a DMA that wrote to HALTCNT, it is the other way round. The CPU was
   * waiting to make an access, and we have let it, but in truth it only comes
   * now. (Test ROMs: hw-test's haltcnt, alyosha's Interactions/Halt_DMA_IRQ.)
   *
   * Halt のあと、CPU が再開する。
   *
   * 実機の CPU は、HALTCNT への書き込みの直後ではなく、もう 1 回
   * アクセスしてから止まる。そのアクセスは BIOS の次の命令の読み込み（Halt
   * できるのは BIOS だけ）。ここでは命令と命令の間で止めるほうが簡単なので、
   * その読み込みは飛ばしてある。そのため、再開後の最初の読み込みには
   * 時間がかからない。
   *
   * HALTCNT に書いたのが DMA だった場合は逆になる。CPU はアクセスを待っていて、
   * ここではもう済ませたことにしたが、実際にはそのアクセスが今になって
   * 行われる。（テスト ROM: hw-test の haltcnt、alyosha の
   * Interactions/Halt_DMA_IRQ）
   */
  wakeUp(): void {
    this.irq.wakeUp();
    if (this.haltedByDma) this.time.advance(1);
    else this.fetched = true;
    this.haltedByDma = false;
  }

  /**
   * A cycle in which the CPU works without the bus, as it does while it
   * multiplies. A DMA can use the bus then, and both happen at the same time.
   * We let the DMA finish first, and then give the CPU as many cycles for free
   * as that took. (Test ROMs: alyosha's Interactions/Internal_Cycle_*.)
   *
   * CPU がバスを使わずに働くサイクル。乗算の途中などにある。DMA はその間に
   * バスを使えるので、両方が同時に進む。ここでは先に DMA を最後まで進め、CPU
   * にはその長さの分だけ、このサイクルをただで与える。（テスト ROM: alyosha の
   * Interactions/Internal_Cycle_*）
   */
  idle(): void {
    if (this.dma.ready !== 0 && !this.locked) this.runDma();
    if (this.headStart > 0) {
      this.irq.passMeanwhile(this.time.now - this.headStart);
      this.headStart--;
    } else {
      this.time.advance(1);
    }
    this.idled = true;
  }

  lock(on: boolean): void {
    this.locked = on;
  }

  // ---- instructions / 命令 ---------------------------------------------------------

  fetch32(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const region = address >>> 24;
    switch (region) {
      case Region.FastRam:
        this.time.advance(1);
        return (this.lines32[0] = this.ramLines32[0] = this.fastRam32[(address & 0x7fff) >>> 2]);
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.fetchFromRom(address, access, 2);
        return (this.lines32[0] = this.cart.fetch32(address));
      case Region.Bios:
        if (this.fetched) {
          this.fetched = false;
          this.irq.passMeanwhile(this.time.now);
        } else {
          this.time.advance(1);
        }
        if (address < BIOS_SIZE) this.biosLines = this.lines32[0] = this.bios32[address >>> 2];
        return this.lines32[0];
      default:
        this.pass(this.cycles32, address, access, 2);
        return (this.lines32[0] = this.get32(address, access));
    }
  }

  fetch16(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const region = address >>> 24;
    let value: number;
    switch (region) {
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.fetchFromRom(address, access, 1);
        value = this.cart.peek16(address);
        break;
      case Region.FastRam:
        this.time.advance(1);
        value = this.fastRam16[(address & 0x7fff) >>> 1];
        this.ramLines16[(address >>> 1) & 1] = value;
        this.lines32[0] = this.ramLines32[0];
        return value;
      case Region.Bios:
        this.time.advance(1);
        if (address < BIOS_SIZE) this.biosLines = this.lines32[0] = this.bios32[address >>> 2];
        return this.lines16[(address >>> 1) & 1];
      case Region.Oam:
        // These two always put 32 bits on the lines.
        // この 2 つは、線にいつも 32 ビットを出す。
        this.waitForPicture(address, 1);
        this.lines32[0] = this.ppu.read32(address);
        return this.lines16[(address >>> 1) & 1];
      default:
        this.pass(this.cycles16, address, access, 1);
        value = this.get16(address, access);
    }
    this.lines32[0] = value | (value << 16);
    return value;
  }

  /** The time it takes to get an instruction from the cartridge. `units` is how
   *  many times 16 bits.
   *  カートリッジから命令を読むのにかかる時間。`units` は 16 ビット単位の
   *  数。 */
  private fetchFromRom(address: number, access: Access, units: number): void {
    if ((address & (BLOCK - 1)) === 0) access = Access.NonSequential;
    // Nobody needed the cartridge during the CPU's internal cycle, and without
    // the prefetch, that ends the sequence. nocash calls it the "prefetch
    // disable bug".
    // CPU の内部サイクルの間、カートリッジは誰にも使われなかった。
    // プリフェッチがオフのときは、それで連続アクセスが途切れる。nocash
    // 氏はこれを"prefetch disable bug"と呼んでいる。
    if (this.idled && !this.prefetch.enabled) access = Access.NonSequential;
    this.idled = false;

    const region = (access << 4) | (address >>> 24);
    let cycles = units === 1 ? this.cycles16[region] : this.cycles32[region];
    if (this.prefetch.enabled) {
      const view = address >>> 24;
      const { now } = this.time;
      const begins = access === Access.NonSequential;
      cycles = this.prefetch.fetch(address, units, now, cycles, this.cycles16[view], this.cycles16[16 + view], begins);
    }
    this.time.advance(cycles);
  }

  // ---- data / データ ---------------------------------------------------------------

  // The CPU's accesses. A DMA that is waiting goes first. LDM and STM, which
  // access several addresses in a row, begin again at a new block.
  // CPU のアクセス。待っている DMA があれば先に通す。複数のアドレスへ続けて
  // アクセスする LDM と STM は、新しいブロックに入るところで連続が切れる。

  read32(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    if (access === Access.Sequential && (address & (BLOCK - 1)) < 4) access = Access.NonSequential;
    return (this.lines32[0] = this.load32(address, access));
  }

  read16(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    const value = this.load16(address, access);
    this.leaveOnLines(address, value);
    return value;
  }

  read8(address: number, access: Access): number {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.stopPrefetch(address);
    this.pass(this.cycles16, address, access, 1);
    const value = this.get8(address, access);
    this.leaveOnLines(address, value * 0x0101);
    return value;
  }

  /**
   * What the lines carry after the CPU has read 16 bits. Its next fetch replaces
   * that, so only a DMA that starts in between can find it. (Test ROMs:
   * alyosha's Bus/. What a byte leaves behind isn't tested.)
   *
   * CPU が 16 ビットを読んだあと、線に残るもの。次の命令の読み込みで
   * 消えるので、その間に始まる DMA だけが見ることができる。（テスト ROM:
   * alyosha の Bus/。1 バイトの読み込みのあとに何が残るかは、テストがない）
   */
  private leaveOnLines(address: number, value: number): void {
    switch (address >>> 24) {
      case Region.FastRam: this.lines32[0] = this.ramLines32[0]; break;
      case Region.Oam: this.lines32[0] = this.ppu.read32(address); break;
      case Region.LargeRam:
      case Region.Palette:
      case Region.Vram:
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.lines32[0] = value | (value << 16);
        break;
    }
  }

  write32(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    if (access === Access.Sequential && (address & (BLOCK - 1)) < 4) access = Access.NonSequential;
    this.store32(address, value, access);
  }

  write16(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.store16(address, value, access);
  }

  write8(address: number, value: number, access: Access): void {
    if (this.dma.ready !== 0 || this.afterDma) access = this.waitForDma(access);
    this.stopPrefetch(address);
    this.pass(this.cycles16, address, access, 1);
    this.put8(address, value, access);
  }

  // The same for a DMA, which already has the bus.
  // DMA 用の同じもの。DMA はすでにバスを持っている。

  load32(address: number, access: Access): number {
    this.stopPrefetch(address);
    this.pass(this.cycles32, address, access, 2);
    return this.get32(address, access);
  }

  load16(address: number, access: Access): number {
    this.stopPrefetch(address);
    this.pass(this.cycles16, address, access, 1);
    return this.get16(address, access);
  }

  store32(address: number, value: number, access: Access): void {
    this.stopPrefetch(address);
    this.pass(this.cycles32, address, access, 2);
    this.put32(address, value, access);
  }

  store16(address: number, value: number, access: Access): void {
    this.stopPrefetch(address);
    this.pass(this.cycles16, address, access, 1);
    this.put16(address, value, access);
  }

  /** Data from the cartridge gets in the way of the prefetch.
   *  カートリッジのデータを読むと、プリフェッチが邪魔される。 */
  private stopPrefetch(address: number): void {
    if (address >>> 27 !== 1) return; // not 08-0F / 08〜0F ではない
    const wait = this.prefetch.stop(this.time.now);
    if (wait > 0) this.time.advance(wait);
  }

  // ---- what is where: reading / どこに何があるか: 読み込み -------------------------

  private get32(address: number, access: Access): number {
    if (address >>> 24 > Region.FastRam) this.noticeRead(address);
    switch (address >>> 24) {
      case Region.Bios: return this.readBios(address);
      case Region.LargeRam: return this.largeRam32[(address & 0x3ffff) >>> 2];
      case Region.FastRam: return (this.ramLines32[0] = this.fastRam32[(address & 0x7fff) >>> 2]);
      case Region.Registers: {
        const low = this.readRegister(address & ~3);
        return (low & 0xffff) | (this.readRegister(address | 2) << 16);
      }
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: return this.ppu.read32(address);
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return this.cart.read32(address & ~3, access === Access.NonSequential);
      case Region.Save:
      case Region.SaveMirror: return (this.cart.save.read(address) * 0x01010101) | 0;
      default: return this.lines32[0];
    }
  }

  private get16(address: number, access: Access): number {
    if (address >>> 24 > Region.FastRam) this.noticeRead(address);
    switch (address >>> 24) {
      case Region.Bios: return (this.readBios(address) >>> (8 * (address & 2))) & 0xffff;
      case Region.LargeRam: return this.largeRam16[(address & 0x3ffff) >>> 1];
      case Region.FastRam: return (this.ramLines16[(address >>> 1) & 1] = this.fastRam16[(address & 0x7fff) >>> 1]);
      case Region.Registers: return this.readRegister(address & ~1);
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: return this.ppu.read16(address);
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return this.cart.read16(address & ~1, access === Access.NonSequential);
      case Region.Save:
      case Region.SaveMirror: return this.cart.save.read(address) * 0x0101;
      default: return this.lines16[(address >>> 1) & 1];
    }
  }

  /** A read from outside of RAM. ROM is always the same, except at the addresses
   *  at which a clock or an EEPROM answers.
   *  RAM の外からの読み込み。ROM の中身はいつも同じ。ただし、時計や EEPROM が
   *  応答するアドレスは別。 */
  private noticeRead(address: number): void {
    const region = address >>> 24;
    if (region < Region.Rom || region > 0xc || (address & 0x01ffff00) === 0) this.disturbed = true;
  }

  private get8(address: number, access: Access): number {
    switch (address >>> 24) {
      case Region.LargeRam: return this.largeRam[address & 0x3ffff];
      case Region.FastRam: return this.fastRam[address & 0x7fff];
      case Region.Save:
      case Region.SaveMirror:
        this.disturbed = true;
        return this.cart.save.read(address);
      default: return (this.get16(address, access) >>> (8 * (address & 1))) & 0xff;
    }
  }

  /**
   * The BIOS only shows itself to itself. If the program that is running isn't
   * inside, reading from there gives the last instruction that was fetched from
   * the BIOS, whatever the address. It was a protection against copying.
   *
   * BIOS は自分自身にしか中身を見せない。BIOS の外で動いているプログラムが
   * 読むと、どのアドレスでも、BIOS から最後に読まれた命令が返ってくる。コピーを
   * 防ぐための仕組みだった。
   */
  private readBios(address: number): number {
    if (address >= BIOS_SIZE) return this.lines32[0];
    return this.inBios ? this.bios32[address >>> 2] : this.biosLines;
  }

  /** Is the CPU executing the BIOS? / CPU が BIOS を実行しているか。 */
  get inBios(): boolean {
    return this.cpu.r[15] >>> 0 < BIOS_SIZE;
  }

  /** 16 bits of the registers. / レジスタの 16 ビット。 */
  private readRegister(address: number): number {
    const register = address & 0x00ffffff;
    if (register < 0x400) {
      const value = this.io.read(register);
      if (value !== UNREADABLE) return value;
      // Registers come in pairs of 32 bits. If the other one can be read, this
      // half of the lines is 0; if neither can, nobody drives them at all.
      // レジスタは 32 ビットの組になっている。もう一方が読めるなら、この半分は
      // 0。どちらも読めないなら、線は誰にも駆動されない。
      if (this.io.read(register ^ 2) !== UNREADABLE) return 0;
    } else if ((register & 0xfffc) === 0x800) {
      return register & 2 ? this.ramControl >>> 16 : this.ramControl & 0xffff;
    }
    return this.lines16[(address >>> 1) & 1];
  }

  // ---- what is where: writing / どこに何があるか: 書き込み -------------------------

  private put32(address: number, value: number, access: Access): void {
    this.disturbed = true;
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam32[(address & 0x3ffff) >>> 2] = value; break;
      case Region.FastRam: this.fastRam32[(address & 0x7fff) >>> 2] = this.ramLines32[0] = value; break;
      case Region.Registers:
        this.writeRegister(address & ~3, value & 0xffff, 0xffff);
        this.writeRegister(address | 2, value >>> 16, 0xffff);
        break;
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: this.ppu.write32(address, value); break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write32(address & ~3, value, access === Access.NonSequential);
        break;
      // Eight lines: only the byte that belongs to the address arrives.
      // 8 本の線しかないので、そのアドレスのバイトだけが届く。
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, (value >>> (8 * (address & 3))) & 0xff); break;
    }
  }

  private put16(address: number, value: number, access: Access): void {
    this.disturbed = true;
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam16[(address & 0x3ffff) >>> 1] = value; break;
      case Region.FastRam: this.fastRam16[(address & 0x7fff) >>> 1] = this.ramLines16[(address >>> 1) & 1] = value; break;
      case Region.Registers: this.writeRegister(address & ~1, value & 0xffff, 0xffff); break;
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: this.ppu.write16(address, value); break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write16(address & ~1, value & 0xffff, access === Access.NonSequential);
        break;
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, (value >>> (8 * (address & 1))) & 0xff); break;
    }
  }

  private put8(address: number, value: number, access: Access): void {
    this.disturbed = true;
    switch (address >>> 24) {
      case Region.LargeRam: this.largeRam[address & 0x3ffff] = value; break;
      case Region.FastRam: this.fastRam[address & 0x7fff] = value; break;
      case Region.Registers: {
        const shift = 8 * (address & 1);
        this.writeRegister(address & ~1, (value & 0xff) << shift, 0xff << shift);
        break;
      }
      case Region.Palette:
      case Region.Vram:
      case Region.Oam: this.ppu.write8(address, value); break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        this.cart.write16(address & ~1, (value & 0xff) * 0x0101, access === Access.NonSequential);
        break;
      case Region.Save:
      case Region.SaveMirror: this.cart.save.write(address, value & 0xff); break;
    }
  }

  private writeRegister(address: number, value: number, mask: number): void {
    const register = address & 0x00ffffff;
    if (register < 0x400) {
      this.io.write(register, value, mask);
    } else if ((register & 0xfffc) === 0x800) {
      const shift = 8 * (register & 2);
      this.setRamControl((this.ramControl & ~(mask << shift)) | ((value & mask) << shift));
    }
  }

  // ---- for debuggers and plugins / デバッガとプラグイン向け ------------------------

  /** A byte, without using up time or disturbing anything.
   *  1 バイト読む。時間を使わず、何にも影響を与えない。 */
  peek(address: number): number {
    const shift = 8 * (address & 1);
    switch (address >>> 24) {
      case Region.Bios: return address < BIOS_SIZE ? (this.bios16[address >>> 1] >>> shift) & 0xff : 0;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd:
        return (this.cart.peek16(address) >>> shift) & 0xff;
      default: return this.get8(address >>> 0, Access.NonSequential);
    }
  }

  /** A write by a cheat device, between two pictures. It takes no time, and only
   *  reaches RAM, registers and the picture chip's memories.
   *  チート機器が、フレームとフレームの間に行う書き込み。時間はかからず、届くのは
   *  RAM、レジスタ、画面用チップのメモリだけ。 */
  poke(address: number, value: number, size: 1 | 2 | 4): void {
    const region = address >>> 24;
    if (region < Region.LargeRam || region > Region.Oam) return;
    if (size === 1) this.put8(address, value, Access.NonSequential);
    else if (size === 2) this.put16(address, value, Access.NonSequential);
    else this.put32(address, value, Access.NonSequential);
  }

  // ---- for waiting.ts / waiting.ts 用 -----------------------------------------------

  /** Write down everything on which the next access depends, apart from what is
   *  in memory. Returns the position behind it.
   *  メモリの中身のほかに、次のアクセスを決めるものをすべて書き出す。戻り値は、
   *  その次の位置。 */
  describe(into: Float64Array, i: number): number {
    into[i++] = this.time.latest;
    into[i++] = this.dma.ready;
    into[i++] = this.lines32[0];
    into[i++] = this.ramLines32[0];
    into[i++] = this.biosLines;
    into[i++] = this.idled ? 1 : 0;
    into[i++] = this.afterDma ? 1 : 0;
    into[i++] = this.headStart;
    into[i++] = this.fetched ? 1 : 0;
    return this.prefetch.describe(into, i, this.time.now);
  }

  /** The CPU goes on doing what it did, for this many cycles. No alarm may ring in
   *  that time.
   *  CPU が、このサイクル数だけ同じことを続ける。その間に目覚ましが鳴っては
   *  ならない。 */
  repeat(cycles: number): void {
    this.time.now += cycles;
    this.prefetch.repeat(cycles);
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.largeRam);
    w.bytes(this.fastRam);
    w.u16(this.waitControl);
    w.i32(this.ramControl);
    w.i32(this.lines32[0]);
    w.i32(this.biosLines);
    w.i32(this.ramLines32[0]);
    w.bool(this.idled);
    w.bool(this.afterDma);
    w.u32(this.headStart);
    w.bool(this.haltedByDma);
    w.bool(this.fetched);
    this.prefetch.saveState(w);
  }

  loadState(r: StateReader): void {
    r.bytes(this.largeRam);
    r.bytes(this.fastRam);
    this.setWaitControl(r.u16());
    this.setRamControl(r.i32());
    this.lines32[0] = r.i32();
    this.biosLines = r.i32();
    this.ramLines32[0] = r.i32();
    this.idled = r.bool();
    this.afterDma = r.bool();
    this.headStart = r.u32();
    this.haltedByDma = r.bool();
    this.fetched = r.bool();
    this.locked = false; // only during an instruction / 命令の実行中だけ使う
    this.prefetch.loadState(r);
  }
}
