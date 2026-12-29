/**
 * The picture chip: its memory, its registers, and its rhythm.
 *
 * The picture has 240x160 pixels, and is drawn line by line, 59.7 times a
 * second. The chip takes 4 cycles for a pixel and doesn't stop at the edges:
 * it goes on for 68 more pixels after each line, and for 68 more lines after
 * the picture. On a television that was the time the beam needed to travel
 * back. A flat screen has no beam, but the pauses stayed, because programs need
 * them: that is when they can prepare what comes next, without anybody seeing
 * it half done.
 *
 *            0                           960  1007           1232 cycles
 *     line 0 |  240 pixels                |     | H-blank flag |
 *        ... |                            |     |              |
 *   line 159 |                            |     |              |
 *   line 160 |  V-blank: 68 lines without a picture            |
 *        ... |                                                 |
 *   line 227 |                                                 |
 *
 * That makes 228 x 1232 = 280,896 cycles for a frame.
 *
 * Programs follow along with VCOUNT, the number of the current line, and
 * DISPSTAT, which says whether it is one of the pauses, and can request an
 * interrupt at the start of either, or at a line of the program's choice.
 *
 * Not all of that happens in the same cycle. (Test ROM: hw-test's
 * ppu/status-irq-dma.)
 *
 *   cycle    0   VCOUNT counts, the H-blank flag goes off, V-blank changes
 *            1   the flag for the chosen line
 *            1   request for an interrupt: V-blank
 *            2   request for an interrupt: the chosen line
 *         1007   the H-blank flag goes on
 *         1008   request for an interrupt: H-blank
 *
 * 画面用のチップ（PPU）。メモリ、レジスタ、そして動きのリズム。
 *
 * 画面は 240x160 ピクセルで、1 秒に 59.7 回、1 ラインずつ描かれる。チップは 1
 * ピクセルに 4 サイクルかけ、端に来ても止まらない。1 ラインのあとに 68 ピクセル
 * 分、画面のあとに 68 ライン分、そのまま動き続ける。テレビでは、これは電子
 * ビームが戻るための時間だった。平らな液晶画面にビームはないが、この休みは
 * 残っている。プログラムに必要なためである。次に出すものを、途中の状態を
 * 見せずに準備できるのは、この間だけ。
 *
 *              0                           960  1007           1232 サイクル
 *   ライン 0   | 240 ピクセル               |     | HBlank フラグ |
 *          ... |                            |     |               |
 *   ライン 159 |                            |     |               |
 *   ライン 160 | VBlank: 画面のない 68 ライン                     |
 *          ... |                                                  |
 *   ライン 227 |                                                  |
 *
 * 1 フレームは、228 x 1232 = 280,896 サイクルになる。
 *
 * プログラムは 2 つのレジスタで動きを追う。VCOUNT は今のラインの番号。DISPSTAT
 * は休みの間かどうかを示し、どちらかの始まり、またはプログラムが選んだラインで
 * 割り込みを要求できる。
 *
 * すべてが同じサイクルに起きるわけではない。（テスト ROM: hw-test の
 * ppu/status-irq-dma）
 *
 *   サイクル 0   VCOUNT が進み、HBlank のフラグが消え、VBlank が変わる
 *            1   選んだラインのフラグ
 *            1   VBlank の割り込み要求
 *            2   選んだラインの割り込み要求
 *         1007   HBlank のフラグが立つ
 *         1008   HBlank の割り込み要求
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type Dma, Start } from "../dma";
import { Event, type Timeline } from "../events";
import { type Interrupts, Irq } from "../irq";

export const SCREEN_WIDTH = 240;
export const SCREEN_HEIGHT = 160;
const LINES = 228;
const CYCLES_PER_LINE = 1232;
/** When the H-blank flag goes on. That is later than the 960 cycles for 240
 *  pixels, because drawing doesn't start with the line, but some 40 cycles into
 *  it.
 *  HBlank のフラグが立つ時刻。240 ピクセル分の 960 サイクルより遅い。描き
 *  始めが、ラインの始まりから 40 サイクルほど後だから。 */
const HBLANK = 1007;
/** From a flag to the request for its interrupt. IF shows that one cycle later.
 *  フラグから割り込み要求までの時間。IF に見えるのは、さらに 1 サイクルあと。 */
const INTERRUPT_DELAY = 1;
/** The comparison with the chosen line takes a cycle.
 *  選んだラインとの比較に 1 サイクルかかる。 */
const COMPARISON = 1;
export const CYCLES_PER_FRAME = LINES * CYCLES_PER_LINE;

// DISPSTAT.
const IN_VBLANK = 0x01;
const IN_HBLANK = 0x02;
const LINE_REACHED = 0x04;
const VBLANK_INTERRUPT = 0x08;
const HBLANK_INTERRUPT = 0x10;
const LINE_INTERRUPT = 0x20;

/** Which bits of each register can be read back, from 000h to 056h. -1: none,
 *  the register is write-only.
 *  000h〜056h の各レジスタのうち、読めるビット。-1 は読めるビットなし
 *  （書き込み専用）。 */
const READABLE = [
  // DISPCNT, green swap, DISPSTAT, VCOUNT
  // DISPCNT、グリーンスワップ、DISPSTAT、VCOUNT
  0xffff, 0x0001, 0xffff, 0xffff,
  0xdfff, 0xdfff, 0xffff, 0xffff, // BG0CNT-BG3CNT
  -1, -1, -1, -1, -1, -1, -1, -1, // scrolling / スクロール
  -1, -1, -1, -1, -1, -1, -1, -1, // rotation of BG2 / BG2 の回転
  -1, -1, -1, -1, -1, -1, -1, -1, // and BG3
  -1, -1, -1, -1, 0x3f3f, 0x3f3f, -1, -1, // WIN0H-WIN1V, WININ, WINOUT, MOSAIC
  0x3fff, 0x1f1f, -1, -1, // BLDCNT, BLDALPHA, BLDY
];

export class Ppu {
  // Three memories of its own, which the program can reach as well. `16` and
  // `32` are the same bytes, seen in larger units.
  // チップ専用の 3 つのメモリ。プログラムからも触れられる。`16` と `32` は、
  // 同じバイトを大きい単位で見たもの。
  /** Colors: 256 for the backgrounds, 256 for the sprites.
   *  色。背景用に 256 色、スプライト用に 256 色。 */
  readonly palette = new Uint8Array(0x400);
  readonly palette16 = new Uint16Array(this.palette.buffer);
  readonly palette32 = new Int32Array(this.palette.buffer);
  /** Tiles, maps and bitmaps, 96 KB. / タイル、マップ、ビットマップ。96 KB。 */
  readonly vram = new Uint8Array(0x18000);
  readonly vram16 = new Uint16Array(this.vram.buffer);
  readonly vram32 = new Int32Array(this.vram.buffer);
  /** Object attribute memory: where the 128 sprites are.
   *  OAM（object attribute memory）。128 個のスプライトの位置など。 */
  readonly oam = new Uint8Array(0x400);
  readonly oam16 = new Uint16Array(this.oam.buffer);
  readonly oam32 = new Int32Array(this.oam.buffer);

  /** The registers from 000h to 056h, as written.
   *  000h〜056h のレジスタに書かれた値。 */
  private readonly registers = new Uint16Array(READABLE.length);
  /** The current line, VCOUNT. / 今のライン（VCOUNT）。 */
  line = 0;
  /** When it began. / それが始まった時刻。 */
  private lineStart = 0;
  private inHblank = false;
  /** Pictures finished since power-on. / 電源投入から描き終えた画面の数。 */
  frame = 0;

  constructor(
    private readonly time: Timeline,
    irq: Interrupts,
    private readonly dma: Dma,
  ) {
    time.on(Event.Line, () => (this.inHblank ? this.beginLine() : this.beginHblank()));
    time.on(Event.VBlankInterrupt, () => irq.request(Irq.VBlank));
    time.on(Event.HBlankInterrupt, () => irq.request(Irq.HBlank));
    time.on(Event.LineInterrupt, () => irq.request(Irq.Line));
    time.schedule(Event.Line, HBLANK);
  }

  // ---- the rhythm / リズム ---------------------------------------------------------

  /** Continue as if the console had been drawing since time 0, or `ahead`
   *  cycles before that.
   *  本体が時刻 0（または、その `ahead` サイクル前）から描き
   *  続けていたものとして動き始める。 */
  catchUpWithClock(ahead: number): void {
    const { now } = this.time;
    const cycle = (now + ahead) % CYCLES_PER_FRAME;
    this.line = Math.floor(cycle / CYCLES_PER_LINE);
    this.lineStart = now - (cycle % CYCLES_PER_LINE);
    this.inHblank = now - this.lineStart >= HBLANK;
    this.time.schedule(Event.Line, this.lineStart + (this.inHblank ? CYCLES_PER_LINE : HBLANK));
  }

  private beginLine(): void {
    this.lineStart = this.time.now;
    this.inHblank = false;
    this.line = this.line === LINES - 1 ? 0 : this.line + 1;
    this.time.schedule(Event.Line, this.lineStart + HBLANK);

    if (this.line === SCREEN_HEIGHT) {
      this.frame++;
      this.interruptIf(VBLANK_INTERRUPT, Event.VBlankInterrupt, INTERRUPT_DELAY);
      this.dma.signal(Start.VBlank);
    }
    if (this.line === this.registers[2] >>> 8) this.reachLine(0);
    this.dma.signalLine(this.line);
  }

  private beginHblank(): void {
    this.inHblank = true;
    this.time.schedule(Event.Line, this.lineStart + CYCLES_PER_LINE);
    // The interrupt also comes during V-blank, but the DMA doesn't: there is
    // no line to prepare for.
    // 割り込みは VBlank の間にも来るが、DMA は来ない。準備する
    // ラインがないため。
    this.interruptIf(HBLANK_INTERRUPT, Event.HBlankInterrupt, INTERRUPT_DELAY);
    if (this.line < SCREEN_HEIGHT) this.dma.signal(Start.HBlank);
  }

  /** The line that the program has chosen is being drawn, as of `delay` cycles
   *  from now.
   *  プログラムが選んだラインを、今から `delay` サイクル後に描いている。 */
  private reachLine(delay: number): void {
    this.interruptIf(LINE_INTERRUPT, Event.LineInterrupt, delay + COMPARISON + INTERRUPT_DELAY);
  }

  private interruptIf(enabled: number, event: Event, delay: number): void {
    if (this.registers[2] & enabled) this.time.schedule(event, this.time.now + delay);
  }

  // ---- registers / レジスタ --------------------------------------------------------

  /** -1: this one can't be read. / -1 なら読めない。 */
  read(address: number): number {
    const i = address >>> 1;
    const readable = READABLE[i];
    if (readable === undefined || readable < 0) return -1;
    if (address === 0x04) return this.registers[2] | this.status;
    if (address === 0x06) return this.line;
    return this.registers[i] & readable;
  }

  private get status(): number {
    let status = 0;
    // The last line already counts as part of the next picture.
    // 最後のラインは、もう次の画面に数える。
    if (this.line >= SCREEN_HEIGHT && this.line !== LINES - 1) status |= IN_VBLANK;
    if (this.inHblank) status |= IN_HBLANK;
    // For one cycle, it still shows the result for the line before.
    // 1 サイクルの間、まだ前のラインの結果が見える。
    const compared = this.time.now - this.lineStart >= COMPARISON;
    const line = compared ? this.line : (this.line + LINES - 1) % LINES;
    if (line === this.registers[2] >>> 8) status |= LINE_REACHED;
    return status;
  }

  write(address: number, value: number, mask: number): void {
    if (address === 0x06 || address >= 2 * READABLE.length) return;
    const i = address >>> 1;
    // The lowest three bits of DISPSTAT only show what is going on.
    // DISPSTAT の下位 3 ビットは、今の状態を示すだけ。
    if (address === 0x04) mask &= 0xff38;
    const before = this.registers[i];
    this.registers[i] = (before & ~mask) | (value & mask);
    // Choosing the line that is being drawn counts as reaching it. Like many
    // registers, this one takes a cycle to pass on what was written. (Test ROM:
    // hw-test's ppu/vmatch-irq-timing.)
    // 今描いているラインを選んだ場合も、それに達したことになる。ほかの多くの
    // レジスタと同じように、書いた値が伝わるまで 1 サイクルかかる。（テスト
    // ROM: hw-test の ppu/vmatch-irq-timing）
    if (address === 0x04 && this.registers[2] & LINE_INTERRUPT) {
      const now = this.registers[2] >>> 8;
      if (now === this.line && now !== before >>> 8) this.reachLine(1);
    }
  }

  // ---- memory / メモリ -------------------------------------------------------------

  /** VRAM is 96 KB, in a space of 128. The last 32 KB are there twice.
   *  VRAM は 128 KB の範囲に 96 KB。最後の 32 KB は 2 回現れる。 */
  vramOffset(address: number): number {
    const offset = address & 0x1ffff;
    return offset < 0x18000 ? offset : offset - 0x8000;
  }

  /**
   * The memories of the picture chip have no lines for writing single bytes.
   * What happens instead depends on the place: palette and backgrounds get the
   * byte twice, in both halves of the 16-bit unit. Sprites and OAM ignore it.
   *
   * 画面用チップのメモリには、1 バイトだけ書くための線がない。代わりに何が
   * 起きるかは場所で決まる。パレットと背景では、16 ビットの両方の半分に同じ
   * バイトが入る。スプライトの領域と OAM では無視される。
   */
  writeByte(address: number, value: number): void {
    value &= 0xff;
    const twice = value | (value << 8);
    switch (address >>> 24) {
      case 5:
        this.palette16[(address & 0x3ff) >>> 1] = twice;
        break;
      case 6: {
        const offset = this.vramOffset(address);
        // In the bitmap modes, sprites have less room, and backgrounds more.
        // ビットマップモードでは、スプライトの場所が狭く、背景の場所が広い。
        const sprites = (this.registers[0] & 7) >= 3 ? 0x14000 : 0x10000;
        if (offset < sprites) this.vram16[offset >>> 1] = twice;
        break;
      }
    }
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    w.bytes(this.palette);
    w.bytes(this.vram);
    w.bytes(this.oam);
    for (const register of this.registers) w.u16(register);
    w.u8(this.line);
    w.f64(this.lineStart);
    w.bool(this.inHblank);
    w.u32(this.frame);
  }

  loadState(r: StateReader): void {
    r.bytes(this.palette);
    r.bytes(this.vram);
    r.bytes(this.oam);
    for (let i = 0; i < this.registers.length; i++) this.registers[i] = r.u16();
    this.line = r.u8();
    this.lineStart = r.f64();
    this.inHblank = r.bool();
    this.frame = r.u32();
  }
}
