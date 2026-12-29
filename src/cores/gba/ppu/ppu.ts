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
 * == Catching up ==
 *
 * On the console, the chip draws while the CPU works. Here, it does nothing at
 * first. Nobody can tell whether a pixel has been drawn already, unless
 * something changes that the pixel depends on. So it is enough to draw
 * everything up to the current cycle at these moments:
 *
 *   - before a register, the palette, VRAM or OAM is written
 *   - when the CPU or a DMA wants to use one of these memories, and may have to
 *     wait because the chip is using it in the same cycle
 *   - at the end of a line
 *   - before a savestate is made
 *
 * The parts of the chip all have a function `run(from, to)` for this. It does
 * what the hardware does in those cycles, however many they are: background.ts
 * and sprites.ts read tiles and prepare lines, and compose.ts puts the lines on
 * top of each other. tests/gba-picture.spec.ts checks that the picture is the
 * same as if every cycle was drawn on its own.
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
 *
 * == 追いつく ==
 *
 * 実機のチップは、CPU が動いている間も描き続ける。ここでは、すぐには何もしない。
 * ピクセルがもう描かれたかどうかは、そのピクセルに関わるものが変わらないかぎり
 * 誰にもわからない。そのため、次のときに今のサイクルまでをまとめて描けば十分で
 * ある。
 *
 *   - レジスタ、パレット、VRAM、OAM に書き込む前
 *   - CPU や DMA がこれらのメモリを使おうとするとき。同じサイクルにチップが
 *     使っていれば、待たされるかもしれない
 *   - ラインの終わり
 *   - ステートセーブを作る前
 *
 * そのための関数 `run(from, to)` が、チップの各部分にある。何サイクル分でも、
 * その間にハードウェアがすることをする。background.ts と sprites.ts がタイルを
 * 読んでラインを用意し、compose.ts がそれらを重ね合わせる。1 サイクルずつ
 * 描いた場合と同じ画面になることは、tests/gba-picture.spec.ts で確かめている。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type Dma, Start } from "../dma";
import { Event, type Timeline } from "../events";
import { type Interrupts, Irq } from "../irq";
import { Backgrounds } from "./background";
import { Compositor } from "./compose";
import { PictureMemory, SPRITE_TILES, SPRITE_TILES_BITMAP } from "./memory";
import { LATCH, LINES, Registers, SCREEN_HEIGHT } from "./registers";
import { LINE_SWITCH, Sprites } from "./sprites";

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
  private readonly registers = new Registers();
  readonly memory = new PictureMemory();
  private readonly backgrounds = new Backgrounds(this.registers, this.memory);
  private readonly sprites = new Sprites(this.registers, this.memory);
  private readonly compositor = new Compositor(this.registers, this.memory, this.backgrounds, this.sprites);
  /** The picture. / 画面。 */
  readonly framebuffer = this.compositor.framebuffer;

  /** When the current line began. / 今のラインが始まった時刻。 */
  private lineStart = 0;
  private inHblank = false;
  /** Up to which cycle of the line everything has been drawn.
   *  ラインのどのサイクルまで描き終えたか。 */
  private drawn = 0;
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
   *  cycles before that, and the BIOS had just handed over to the game.
   *  本体が時刻 0（または、その `ahead` サイクル前）から描き続けていて、BIOS が
   *  ちょうどゲームに処理を渡したところから始める。 */
  startWithGame(ahead: number): void {
    const { now } = this.time;
    const cycle = (now + ahead) % CYCLES_PER_FRAME;
    this.registers.prepare(Math.floor(cycle / CYCLES_PER_LINE));
    this.drawn = cycle % CYCLES_PER_LINE;
    this.lineStart = now - this.drawn;
    this.inHblank = this.drawn >= HBLANK;
    this.time.schedule(Event.Line, this.lineStart + (this.inHblank ? CYCLES_PER_LINE : HBLANK));
  }

  private beginLine(): void {
    const { registers } = this;
    this.drawUntil(CYCLES_PER_LINE);
    this.drawn = 0;
    this.lineStart = this.time.now;
    this.inHblank = false;
    registers.beginLine(registers.line === LINES - 1 ? 0 : registers.line + 1);
    this.compositor.beginLine();
    this.time.schedule(Event.Line, this.lineStart + HBLANK);

    const { line } = registers;
    if (line === SCREEN_HEIGHT) {
      this.frame++;
      this.interruptIf(VBLANK_INTERRUPT, Event.VBlankInterrupt, INTERRUPT_DELAY);
      this.dma.signal(Start.VBlank);
    }
    if (line === registers.raw[2] >>> 8) this.reachLine(0);
    this.dma.signalLine(line);
  }

  private beginHblank(): void {
    this.inHblank = true;
    this.time.schedule(Event.Line, this.lineStart + CYCLES_PER_LINE);
    // The interrupt also comes during V-blank, but the DMA doesn't: there is
    // no line to prepare for.
    // 割り込みは VBlank の間にも来るが、DMA は来ない。準備する
    // ラインがないため。
    this.interruptIf(HBLANK_INTERRUPT, Event.HBlankInterrupt, INTERRUPT_DELAY);
    if (this.registers.line < SCREEN_HEIGHT) this.dma.signal(Start.HBlank);
  }

  /** The line that the program has chosen is being drawn, as of `delay` cycles
   *  from now.
   *  プログラムが選んだラインを、今から `delay` サイクル後に描いている。 */
  private reachLine(delay: number): void {
    this.interruptIf(LINE_INTERRUPT, Event.LineInterrupt, delay + COMPARISON + INTERRUPT_DELAY);
  }

  private interruptIf(enabled: number, event: Event, delay: number): void {
    if (this.registers.raw[2] & enabled) this.time.schedule(event, this.time.now + delay);
  }

  // ---- drawing / 描画 --------------------------------------------------------------

  /** Draw everything up to this moment. / 今の時点まで、すべて描く。 */
  private catchUp(): void {
    this.drawUntil(this.time.now - this.lineStart);
  }

  private drawUntil(cycle: number): void {
    let from = this.drawn;
    if (cycle <= from) return;
    this.drawn = cycle;
    if (from < LATCH && cycle >= LATCH) {
      this.draw(from, LATCH);
      this.registers.latch();
      from = LATCH;
    }
    if (from < LINE_SWITCH && cycle >= LINE_SWITCH) {
      this.draw(from, LINE_SWITCH);
      if (this.drawsSprites) this.sprites.beginLine();
      from = LINE_SWITCH;
    }
    this.draw(from, cycle);
  }

  private draw(from: number, to: number): void {
    if (from === to) return;
    if (this.registers.line < SCREEN_HEIGHT) {
      this.backgrounds.run(from, to);
      this.compositor.run(from, to);
    }
    if (this.drawsSprites) this.sprites.run(from, to);
  }

  /** Sprites are drawn a line ahead, so also in the last line of the pause. And
   *  the line after the picture has the rest of what began in the line before.
   *  スプライトは 1 ライン先に描くので、休みの最後のラインでも描く。画面の
   *  次のラインには、前のラインで始めた分の残りがある。 */
  private get drawsSprites(): boolean {
    const { line } = this.registers;
    return line <= SCREEN_HEIGHT || line === LINES - 1;
  }

  /**
   * Is the chip using the memory at this address in this cycle, so that the CPU
   * (or a DMA) has to wait? `address` is in the palette, VRAM or OAM.
   *
   * VRAM consists of separate pieces for backgrounds and sprites. So the CPU
   * can write a new tile for a sprite while a background is being read.
   *
   * チップがこのサイクルに、このアドレスのメモリを使っているか。使っていれば、
   * CPU（または DMA）は待つ。`address` はパレット、VRAM、OAM のどれかの中。
   *
   * VRAM は、背景用とスプライト用の別々の部品でできている。そのため、背景が
   * 読まれている間でも、CPU はスプライトの新しいタイルを書き込める。
   *
   * (When backgrounds are read is a fixed pattern. For the other two, it depends on
   * what has been drawn so far, so they have to catch up first. But they only read
   * in even cycles.)
   * （背景を読むサイクルは決まったパターンになる。ほかの 2 つは、そこまでに何を
   * 描いたかで変わるので、先に追いつく必要がある。ただし、読むのは偶数サイクル
   * だけ）
   */
  busy(address: number): boolean {
    if (!this.drawsSprites) return false;
    const { line, mode } = this.registers;
    const cycle = this.time.now - this.lineStart;
    const region = address >>> 24;
    if (region === 6 && (address & 0x1ffff) < (mode >= 3 ? SPRITE_TILES_BITMAP : SPRITE_TILES)) {
      if (this.drawn < LATCH && cycle >= LATCH) this.drawUntil(LATCH);
      return line < SCREEN_HEIGHT && this.backgrounds.reads(cycle);
    }
    if (cycle & 1) return false;
    this.drawUntil(cycle);
    if (region === 5) return line < SCREEN_HEIGHT && this.compositor.reads(cycle);
    return region === 6 ? this.sprites.readsVram(cycle) : this.sprites.readsOam(cycle);
  }

  // ---- registers / レジスタ --------------------------------------------------------

  /** -1: this one can't be read. / -1 なら読めない。 */
  read(address: number): number {
    const { raw, line } = this.registers;
    const i = address >>> 1;
    const readable = READABLE[i];
    if (readable === undefined || readable < 0) return -1;
    if (address === 0x04) return raw[2] | this.status;
    if (address === 0x06) return line;
    return raw[i] & readable;
  }

  private get status(): number {
    const { raw, line } = this.registers;
    let status = 0;
    // The last line already counts as part of the next picture.
    // 最後のラインは、もう次の画面に数える。
    if (line >= SCREEN_HEIGHT && line !== LINES - 1) status |= IN_VBLANK;
    if (this.inHblank) status |= IN_HBLANK;
    // For one cycle, it still shows the result for the line before.
    // 1 サイクルの間、まだ前のラインの結果が見える。
    const compared = this.time.now - this.lineStart >= COMPARISON;
    if ((compared ? line : (line + LINES - 1) % LINES) === raw[2] >>> 8) status |= LINE_REACHED;
    return status;
  }

  write(address: number, value: number, mask: number): void {
    if (address === 0x06 || address >= 2 * READABLE.length) return;
    const { raw, line } = this.registers;
    const i = address >>> 1;
    // The lowest three bits of DISPSTAT only show what is going on.
    // DISPSTAT の下位 3 ビットは、今の状態を示すだけ。
    if (address === 0x04) mask &= 0xff38;
    else this.catchUp();
    const before = raw[i];
    raw[i] = (before & ~mask) | (value & mask);
    if (address >= 0x28 && address < 0x30) this.backgrounds.writePoint(2);
    if (address >= 0x38 && address < 0x40) this.backgrounds.writePoint(3);
    // Choosing the line that is being drawn counts as reaching it. Like many
    // registers, this one takes a cycle to pass on what was written. (Test ROM:
    // hw-test's ppu/vmatch-irq-timing.)
    // 今描いているラインを選んだ場合も、それに達したことになる。ほかの多くの
    // レジスタと同じように、書いた値が伝わるまで 1 サイクルかかる。（テスト
    // ROM: hw-test の ppu/vmatch-irq-timing）
    if (address === 0x04 && raw[2] & LINE_INTERRUPT) {
      const now = raw[2] >>> 8;
      if (now === line && now !== before >>> 8) this.reachLine(1);
    }
  }

  // ---- memory / メモリ -------------------------------------------------------------

  /**
   * VRAM is 96 KB, in a space of 128. The last 32 KB are there twice, except for
   * what a bitmap takes of them: -1 means that there is nothing. (Test ROM:
   * hw-test's ppu/vram-mirror.)
   *
   * VRAM は 96 KB で、128 KB の空間にある。最後の 32 KB は 2 回現れる。ただし、
   * そのうちビットマップが使う分は現れない。-1 は、そこに何もないことを表す。
   * （テスト ROM: hw-test の ppu/vram-mirror）
   */
  private vramOffset(address: number): number {
    const offset = address & 0x1ffff;
    if (offset < 0x18000) return offset;
    if (offset < 0x1c000 && this.registers.mode >= 3) return -1;
    return offset - 0x8000;
  }

  read32(address: number): number {
    const { memory } = this;
    switch (address >>> 24) {
      case 5: return memory.palette32[(address & 0x3ff) >>> 2];
      case 6: {
        const offset = this.vramOffset(address);
        return offset < 0 ? 0 : memory.vram32[offset >>> 2];
      }
      default: return memory.oam32[(address & 0x3ff) >>> 2];
    }
  }

  read16(address: number): number {
    return (this.read32(address) >>> (8 * (address & 2))) & 0xffff;
  }

  write32(address: number, value: number): void {
    const { memory } = this;
    this.catchUp();
    switch (address >>> 24) {
      case 5: memory.palette32[(address & 0x3ff) >>> 2] = value; break;
      case 6: {
        const offset = this.vramOffset(address);
        if (offset >= 0) memory.vram32[offset >>> 2] = value;
        break;
      }
      default: memory.oam32[(address & 0x3ff) >>> 2] = value; break;
    }
  }

  write16(address: number, value: number): void {
    const { memory } = this;
    this.catchUp();
    switch (address >>> 24) {
      case 5: memory.palette16[(address & 0x3ff) >>> 1] = value; break;
      case 6: {
        const offset = this.vramOffset(address);
        if (offset >= 0) memory.vram16[offset >>> 1] = value;
        break;
      }
      default: memory.oam16[(address & 0x3ff) >>> 1] = value; break;
    }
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
  write8(address: number, value: number): void {
    const twice = (value & 0xff) * 0x0101;
    // In the bitmap modes, sprites have less room, and backgrounds more.
    // ビットマップモードでは、スプライトの場所が狭く、背景の場所が広い。
    const sprites = this.registers.mode >= 3 ? SPRITE_TILES_BITMAP : SPRITE_TILES;
    if (address >>> 24 === 7) return;
    if (address >>> 24 === 6 && (address & 0x1ffff) >= sprites) return;
    this.write16(address, twice);
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    this.catchUp();
    w.bytes(this.memory.palette);
    w.bytes(this.memory.vram);
    w.bytes(this.memory.oam);
    this.registers.saveState(w);
    this.backgrounds.saveState(w);
    this.sprites.saveState(w);
    this.compositor.saveState(w);
    w.f64(this.lineStart);
    w.bool(this.inHblank);
    w.u32(this.drawn);
    w.u32(this.frame);
  }

  loadState(r: StateReader): void {
    r.bytes(this.memory.palette);
    r.bytes(this.memory.vram);
    r.bytes(this.memory.oam);
    this.registers.loadState(r);
    this.backgrounds.loadState(r);
    this.sprites.loadState(r);
    this.compositor.loadState(r);
    this.lineStart = r.f64();
    this.inHblank = r.bool();
    this.drawn = r.u32();
    this.frame = r.u32();
  }
}
