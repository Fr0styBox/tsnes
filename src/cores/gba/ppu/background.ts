/**
 * The backgrounds: up to four pictures behind each other.
 *
 * == Tiles and maps ==
 *
 * A picture of 256x256 pixels would take 64 KB, and most of it would be
 * repetition: grass, more grass, a wall. So pictures are put together from
 * tiles of 8x8 pixels. A map says which tile goes where, and takes 2 KB.
 *
 *   an entry of the map:   bits 0-9    number of the tile
 *                          bit  10     mirrored horizontally
 *                          bit  11     mirrored vertically
 *                          bits 12-15  palette, for tiles with 16 colors
 *
 * The pixels of a tile are numbers of colors, with 4 bits (one of 16 palettes
 * with 16 colors each) or 8 (one palette of 256). Color 0 is transparent:
 * whatever is behind shows through.
 *
 * == Modes ==
 *
 *   mode   BG0       BG1       BG2       BG3
 *    0     scrolls   scrolls   scrolls   scrolls
 *    1     scrolls   scrolls   rotates
 *    2                         rotates   rotates
 *    3                         bitmap, 240x160, any of 32768 colors
 *    4                         bitmap, 240x160, 256 colors, two of them
 *    5                         bitmap, 160x128, 32768 colors, two of them
 *
 * == Rotation and scaling ==
 *
 * A background that can rotate is drawn pixel by pixel. For each pixel of the
 * screen, the chip knows which point of the background is there. One pixel to
 * the right, that point moves by (PA, PC); one line down, by (PB, PD). With
 * (1, 0) and (0, 1) nothing special happens. With (2, 0), every other pixel is
 * skipped, and the picture looks half as wide. If the steps are at an angle, it
 * turns. All of these numbers have 8 bits behind the binary point.
 *
 * Changing the numbers for every line makes a floor that reaches to the
 * horizon: F-Zero, Mario Kart. The bitmap modes work the same way.
 *
 * Maps are simpler here: 8 bits for each entry, only the number, and all tiles
 * have 256 colors.
 *
 * == When memory is read ==
 *
 * The chip has to share VRAM with the CPU, 16 bits per cycle. So each background
 * has its fixed places in a rhythm of 32 cycles, which is the time for eight
 * pixels, one tile. M is the map, T the pixels:
 *
 *                      cycle  0       8       16      24
 *   scrolls, 16 colors   BG0  M...T...............T...........
 *                        BG1  .M...T...............T..........
 *                        BG2  ..M...T...............T.........
 *                        BG3  ...M...T...............T........
 *   scrolls, 256 colors  BG0  M...T.......T.......T.......T...
 *   rotates              BG2  ..MT..MT..MT..MT..MT..MT..MT..MT
 *                        BG3  MT..MT..MT..MT..MT..MT..MT..MT..
 *   bitmap               BG2  ...T...T...T...T...T...T...T...T
 *
 * That begins at cycle 31 of a line. If a background is scrolled by a part of a
 * tile, it begins earlier by just that part, because there is one more tile to
 * read. In the free places, the CPU gets its turn.
 *
 * This table is from the measurements by the author of NanoBoyAdvance:
 * https://github.com/nba-emu/hw-docs (CC BY 4.0).
 *
 * For backgrounds that rotate and for bitmaps, the first read isn't used. Pixel 0
 * is the second one. This can be seen in the photos that come with the test
 * ROMs mode2 and mode3 in hw-test's archive. They change one address in VRAM
 * while the line is drawn, and each new color begins at a pixel that tells when
 * it was read.
 *
 * 背景。前後に重なる、最大 4 枚の絵。
 *
 * == タイルとマップ ==
 *
 * 256x256 ピクセルの絵は 64 KB になり、そのほとんどは繰り返しである。草、また
 * 草、壁。そこで絵は 8x8 ピクセルのタイルを並べて作る。どこにどのタイルを
 * 置くかはマップが決め、こちらは 2 KB で済む。
 *
 *   マップの 1 項目:  ビット 0〜9    タイルの番号
 *                     ビット 10      左右反転
 *                     ビット 11      上下反転
 *                     ビット 12〜15  パレット（16 色のタイルの場合）
 *
 * タイルのピクセルは色の番号で、4 ビット（16 色のパレット 16 個のうちの 1 つ）
 * か 8 ビット（256 色のパレット 1 個）。色 0 は透明で、後ろにあるものが見える。
 *
 * == モード ==
 *
 *   モード  BG0         BG1         BG2         BG3
 *    0      スクロール  スクロール  スクロール  スクロール
 *    1      スクロール  スクロール  回転
 *    2                              回転        回転
 *    3      BG2 がビットマップ。240x160、32768 色
 *    4      BG2 がビットマップ。240x160、256 色、2 画面分
 *    5      BG2 がビットマップ。160x128、32768 色、2 画面分
 *
 * == 回転と拡大縮小 ==
 *
 * 回転できる背景は、1 ピクセルずつ描かれる。チップは、画面の各ピクセルに
 * 背景のどの点が来るかを知っている。右へ 1 ピクセル進むと、その点は (PA, PC)
 * だけ動く。1 ライン下がると (PB, PD) だけ動く。(1, 0) と (0, 1) なら、普通の
 * 表示になる。(2, 0) なら 1 ピクセルおきに飛ばすので、絵の幅が半分に見える。
 * 斜めに進めば、絵が回る。どの数も、小数点以下が 8 ビットある。
 *
 * ラインごとに数を変えると、地平線まで続く地面になる。F-Zero や
 * マリオカートがそうである。ビットマップのモードも同じ仕組みで動く。
 *
 * こちらのマップは単純で、1 項目は番号だけの 8 ビット。タイルはすべて 256 色。
 *
 * == メモリを読む時刻 ==
 *
 * チップは VRAM を CPU と分け合う。1 サイクルに読めるのは 16 ビット。そこで
 * 各背景には、32 サイクル周期の中で決まった位置が割り当てられている。32
 * サイクルは 8 ピクセル、つまりタイル 1 枚分の時間である。上の表の M がマップ、
 * T がピクセル（scrolls はスクロール、rotates は回転、bitmap はビットマップの
 * 背景）。
 *
 * これはラインのサイクル 31 から始まる。背景がタイルの途中まで
 * スクロールされていると、その分だけ早く始まる。読むタイルが 1
 * 枚増えるためである。空いている位置では、CPU の番になる。
 *
 * この表は、NanoBoyAdvance の作者による測定に基づく:
 * https://github.com/nba-emu/hw-docs（CC BY 4.0）
 *
 * 回転する背景とビットマップでは、最初に読んだものは使われない。ピクセル 0 は 2
 * 回目に読んだものになる。hw-test の archive にあるテスト ROM、mode2 と mode3
 * に付いてくる写真からわかる。この 2 つは、ラインが描かれている間に VRAM の 1
 * つのアドレスを書き換える。新しい色が始まるピクセルの位置から、それがいつ
 * 読まれたかがわかる。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { type PictureMemory, SPRITE_TILES } from "./memory";
import { PIXEL, type Registers, SCREEN_WIDTH } from "./registers";

/** The cycle of a line in which reading begins, if nothing is scrolled.
 *  スクロールしていないときに、読み込みが始まるサイクル。 */
const FIRST_FETCH = 31;
/** The same for the reads that are used, if it rotates or is a bitmap.
 *  回転する背景とビットマップで、実際に使われる読み込みが始まるサイクル。 */
const FIRST_POINT = FIRST_FETCH + PIXEL;
/** From this one on, nothing is read any more. What is read behind the right
 *  edge of the screen isn't used.
 *  このサイクルからは、もう何も読まない。画面の右端より後ろの分は、読んでも
 *  使われない。 */
const LAST_FETCH = 1006;
/** When the pixels of a tile are read, in cycles after the map.
 *  タイルのピクセルを読む時刻。マップを読んでからのサイクル数。 */
const FETCHES_16_COLORS = [0, 4, 20];
const FETCHES_256_COLORS = [0, 4, 12, 20, 28];
/** The same as bits, one for every four cycles.
 *  同じものをビットで表したもの。4 サイクルごとに 1 ビット。 */
const PATTERN_16_COLORS = 0b00100011;
const PATTERN_256_COLORS = 0b10101011;

// BGxCNT.
const COLORS_256 = 0x80;
export const MOSAIC = 0x40;
/** For those that rotate: outside of the map, it begins again.
 *  回転する背景用。マップの外では、また最初から繰り返す。 */
const REPEAT = 0x2000;

// An entry of a map. / マップの 1 項目。
const MIRROR_X = 0x400;
const MIRROR_Y = 0x800;

/**
 * What a layer shows at a pixel, in 16 bits. 0 is nothing: transparent. Otherwise:
 *
 *   bits 0-8    number of a color in the palette
 *   bits 9-11   number of the layer (`LAYER`)
 *   bit  15     DIRECT: bits 0-14 are a color already, not a number. Only the
 *               bitmaps of background 2 have this, so the layer is known.
 *
 * あるピクセルにレイヤーが出すものを、16 ビットで表す。0 は何もない（透明）。
 * それ以外は次のとおり。
 *
 *   ビット 0〜8    パレットの色の番号
 *   ビット 9〜11   レイヤーの番号（`LAYER`）
 *   ビット 15      DIRECT。ビット 0〜14 は番号ではなく、すでに色になっている。
 *                  これがあるのは背景 2 のビットマップだけなので、レイヤーも
 *                  わかる。
 */
export const LAYER = 9;
export const DIRECT = 0x8000;

/** `layer` is already in its place. / `layer` は、すでに正しい位置にある。 */
function pixelOf(layer: number, color: number): number {
  return color === 0 ? 0 : layer | color;
}

/** Tiles can begin to the left of the screen.
 *  タイルは、画面の左端より左から始まることがある。 */
export const MARGIN = 8;

export class Backgrounds {
  /** The current line of each background, from pixel -8. See `LAYER`.
   *  各背景の今のライン。ピクセル -8 から始まる。`LAYER` を参照。 */
  readonly pixels = [0, 1, 2, 3].map(() => new Uint16Array(MARGIN + SCREEN_WIDTH + 8));

  // A tile that is being read, for each background that scrolls.
  // スクロールする各背景の、読んでいる途中のタイル。
  /** How many of its reads are done. 0: there is none.
   *  読み終えた回数。0 なら、途中のタイルはない。 */
  private readonly fetched = new Uint8Array(4);
  /** The screen's pixel at which it begins.
   *  タイルが始まる、画面のピクセル。 */
  private readonly tileX = new Int16Array(4);
  /** Its entry in the map. / マップの項目。 */
  private readonly entry = new Uint16Array(4);

  // For BG2 and BG3, if they rotate. / 回転する BG2 と BG3 用。
  /** The point that is at the start of this line.
   *  このラインの始まりに来る点。 */
  private readonly lineX = new Int32Array(2);
  private readonly lineY = new Int32Array(2);
  /** The point at the next pixel. / 次のピクセルに来る点。 */
  private readonly pointX = new Int32Array(2);
  private readonly pointY = new Int32Array(2);
  /** The map has been read for the next pixel, but not the tile. -1: no.
   *  次のピクセルのマップは読んだが、タイルはまだ、という状態。-1
   *  ならそうではない。 */
  private readonly early = new Int16Array(2).fill(-1);
  /** The program has written a new starting point, for each a bit.
   *  プログラムが新しい始点を書いた。背景ごとに 1 ビット。 */
  private newPoint = 0;

  constructor(private readonly registers: Registers, private readonly memory: PictureMemory) {}

  /** Read what has to be read in the cycles from `from` up to `to` (without
   *  `to`) of this line.
   *  このラインの `from` から `to` の前までのサイクルに読むものを読む。 */
  run(from: number, to: number): void {
    if (from === 0) this.beginLine();
    if (to <= FIRST_FETCH - 7 * PIXEL || from >= LAST_FETCH) return;
    to = Math.min(to, LAST_FETCH);

    const { mode, shown } = this.registers;
    if (mode <= 1) {
      const count = mode === 0 ? 4 : 2;
      for (let n = 0; n < count; n++) if ((shown >>> n) & 1) this.scrolling(n, from, to);
    }
    if (mode === 1 || mode === 2) this.rotating(2, (shown & 4) !== 0, from, to);
    if (mode === 2) this.rotating(3, (shown & 8) !== 0, from, to);
    if (mode >= 3) this.bitmap(mode, (shown & 4) !== 0, from, to);
  }

  /** Is VRAM read in this cycle? `run` must have been called up to here.
   *  このサイクルに VRAM を読むか。先に `run` をここまで呼んでおくこと。 */
  reads(cycle: number): boolean {
    if (cycle >= LAST_FETCH) return false;
    const { registers } = this;
    const { mode, shown } = registers;
    const since = cycle - FIRST_FETCH;
    const slot = since & 3;
    if (mode === 0 || (mode === 1 && slot < 2)) {
      if (((shown >>> slot) & 1) === 0) return false;
      const step = (since >> 2) + (registers.scrollX(slot) & 7);
      if (step < 0) return false;
      const pattern = registers.control(slot) & COLORS_256 ? PATTERN_256_COLORS : PATTERN_16_COLORS;
      return ((pattern >>> (step & 7)) & 1) !== 0;
    }
    if (since < 0) return false;
    if (mode <= 2) return (shown & (slot < 2 ? 8 : 4)) !== 0;
    return slot === 3 && mode <= 5 && (shown & 4) !== 0;
  }

  private beginLine(): void {
    for (const line of this.pixels) line.fill(0);
    this.fetched.fill(0);
    this.early.fill(-1);
    this.moveDown(0);
    this.moveDown(1);
  }

  // ---- backgrounds that scroll / スクロールする背景 --------------------------------

  private scrolling(n: number, from: number, to: number): void {
    const { registers } = this;
    const first = FIRST_FETCH + n;
    const control = registers.control(n);
    let line = registers.line + registers.scrollY(n);
    if (control & MOSAIC) line -= registers.mosaicLine;
    // The next tile begins where the screen's position plus the scrolling is a
    // multiple of 8.
    // 次のタイルは、画面の位置とスクロールの和が 8 の倍数になるところから
    // 始まる。
    const scroll = registers.scrollX(n);
    let x = Math.max((from - first + PIXEL - 1) >> 2, -(scroll & 7));
    x += -(x + scroll) & 7;
    // If the program changes the scrolling in the middle of a tile, the next one
    // can begin before this one is finished. We assume that the rest isn't read
    // then. No test ROM shows it.
    // タイルの途中でプログラムがスクロールを変えると、読み終わる前に次の
    // タイルが始まることがある。その場合、残りは読まれないものとしている。
    // これを確かめるテスト ROM はない。
    if (this.fetched[n] > 0) this.tile(n, control, line, scroll, Math.min(to, first + PIXEL * x));
    for (; x < SCREEN_WIDTH && first + PIXEL * x < to; x += 8) {
      this.fetched[n] = 0;
      this.tileX[n] = x;
      this.tile(n, control, line, scroll, to);
    }
  }

  /** Read a tile, or go on with one, as far as possible before cycle `to`. `line`
   *  is counted from the top of the background.
   *  サイクル `to` の前まで、できるだけタイルを読む。途中のタイルがあれば、その
   *  続きから。`line` は、背景の上端から数えたライン。 */
  private tile(n: number, control: number, line: number, scroll: number, to: number): void {
    const { vram16, vram32 } = this.memory;
    const x = this.tileX[n];
    const begin = FIRST_FETCH + n + PIXEL * x;

    let done = this.fetched[n];
    if (done === 0) {
      this.entry[n] = this.mapEntry(control, (x + scroll) >> 3, line >> 3);
      done = 1;
    }
    const entry = this.entry[n];
    const row = entry & MIRROR_Y ? 7 - (line & 7) : line & 7;
    const pixels = this.pixels[n];
    const layer = n << LAYER;
    const at = MARGIN + x;
    const tiles = (control & 0x0c) << 12; // 16 KB each / それぞれ 16 KB

    if (control & COLORS_256) {
      const address = tiles + 64 * (entry & 0x3ff) + 8 * row;
      const mirror = entry & MIRROR_X ? 7 : 0;
      for (; done < 5 && begin + FETCHES_256_COLORS[done] < to; done++) {
        const i = 2 * (done - 1);
        if (address >= SPRITE_TILES) continue; // the sprites' part is out of reach / スプライトの領域には届かない
        const pair = vram16[(address + (i ^ mirror)) >>> 1];
        const left = i ^ (mirror & 1);
        pixels[at + left] = pixelOf(layer, pair & 0xff);
        pixels[at + (left ^ 1)] = pixelOf(layer, pair >>> 8);
      }
      this.fetched[n] = done === 5 ? 0 : done;
      return;
    }

    const address = tiles + 32 * (entry & 0x3ff) + 4 * row;
    const palette = layer | ((entry >>> 8) & 0xf0);
    if (address >= SPRITE_TILES) {
      this.fetched[n] = 0;
    } else if (done === 1 && begin + FETCHES_16_COLORS[2] < to) {
      // By far the most common case: the whole tile at once.
      // 圧倒的に多い場合。タイル全体を一度に読む。
      this.fetched[n] = 0;
      let eight = vram32[address >>> 2];
      if (eight === 0) return;
      const mirror = entry & MIRROR_X ? 7 : 0;
      for (let i = 0; i < 8; i++) {
        const color = eight & 15;
        if (color !== 0) pixels[at + (i ^ mirror)] = palette | color;
        eight >>>= 4;
      }
    } else {
      const mirror = entry & MIRROR_X ? 3 : 0;
      for (; done < 3 && begin + FETCHES_16_COLORS[done] < to; done++) {
        const half = done - 1;
        let four = vram16[(address >>> 1) + (mirror ? 1 - half : half)];
        for (let i = 0; i < 4; i++) {
          const color = four & 15;
          if (color !== 0) pixels[at + 4 * half + (i ^ mirror)] = palette | color;
          four >>>= 4;
        }
      }
      this.fetched[n] = done === 3 ? 0 : done;
    }
  }

  /**
   * A map has 32x32 entries. A background can have up to four of them, for
   * 512 pixels in either direction or in both:
   *
   *   size 0:  0      1:  0 1      2:  0      3:  0 1
   *                                    1          2 3
   *
   * マップは 32x32 項目。背景は最大 4 枚のマップを持てる。横か縦のどちらか、
   * または両方を 512 ピクセルにできる。並びは上のとおり（size は大きさの
   * 設定）。
   */
  private mapEntry(control: number, column: number, row: number): number {
    const size = control >>> 14;
    let map = (control >>> 8) & 31; // 2 KB each / それぞれ 2 KB
    if (size & 1 && column & 32) map += 1;
    if (size & 2 && row & 32) map += size === 3 ? 2 : 1;
    if (map > 31) return 0;
    return this.memory.vram16[map * 0x400 + (row & 31) * 32 + (column & 31)];
  }

  // ---- backgrounds that rotate / 回転する背景 --------------------------------------

  /** The program writes to one of the registers for the starting point.
   *  プログラムが、始点のレジスタの 1 つに書き込んだ。 */
  writePoint(background: number): void {
    this.newPoint |= 1 << (background - 2);
  }

  /**
   * Go on to the next line.
   *
   * The program says which point belongs to the top left corner of the screen.
   * The chip works with a copy, to which it adds (PB, PD) with every line. If
   * the program writes a new point while the picture is being drawn, that is
   * taken over at the start of the next line. (Test ROMs: hw-test's ppu/bgx and
   * ppu/bgpd. They show that it happens in the first cycle of the line.)
   *
   * If the background isn't there, the copy stays where it is.
   *
   * 次のラインへ進む。
   *
   * プログラムは、画面の左上の角に来る点を指定する。チップはその写しを使い、1
   * ラインごとに (PB, PD) を足していく。画面を描いている間にプログラムが新しい
   * 点を書くと、次のラインの始まりで取り込まれる。（テスト ROM: hw-test の
   * ppu/bgx と ppu/bgpd。ラインの最初のサイクルに起きることがわかる）
   *
   * 背景が表示されていなければ、写しはそのまま変わらない。
   */
  private moveDown(i: number): void {
    const { registers } = this;
    const { raw, line } = registers;
    const first = 0x20 / 2 + 8 * i; // PA, PB, PC, PD, X (2), Y (2)
    if (line === 0 || (this.newPoint >>> i) & 1) {
      // 28 bits, with a sign. / 符号付きの 28 ビット。
      this.lineX[i] = ((raw[first + 4] | (raw[first + 5] << 16)) << 4) >> 4;
      this.lineY[i] = ((raw[first + 6] | (raw[first + 7] << 16)) << 4) >> 4;
      this.newPoint &= ~(1 << i);
    } else if ((registers.shown >>> (2 + i)) & 1) {
      // With the mosaic, all lines of a block show the first one.
      // モザイクでは、ブロックのすべてのラインが最初のラインと同じになる。
      let lines = 1;
      if (registers.control(2 + i) & MOSAIC) {
        lines = registers.mosaicLine === 0 ? ((raw[0x4c / 2] >>> 4) & 15) + 1 : 0;
      }
      this.lineX[i] += lines * signed16(raw[first + 1]);
      this.lineY[i] += lines * signed16(raw[first + 3]);
    }
    this.pointX[i] = this.lineX[i];
    this.pointY[i] = this.lineY[i];
  }

  private rotating(n: number, on: boolean, from: number, to: number): void {
    const { registers, early } = this;
    const i = n - 2;
    const mapCycle = n === 3 ? FIRST_POINT : FIRST_POINT + 2;
    // The pixels whose tile is read before `to`.
    // `to` より前にタイルを読むピクセル。
    const tileCycle = mapCycle + 1;
    const begin = Math.max((from - tileCycle + PIXEL - 1) >> 2, 0);
    const end = Math.min((to - tileCycle + PIXEL - 1) >> 2, SCREEN_WIDTH);
    const control = registers.control(n);

    if (begin < end) {
      const { raw } = registers;
      const stepX = signed16(raw[0x20 / 2 + 8 * i]);
      const stepY = signed16(raw[0x24 / 2 + 8 * i]);
      let x = this.pointX[i];
      let y = this.pointY[i];
      if (on) {
        const { vram } = this.memory;
        const pixels = this.pixels[n];
        const layer = n << LAYER;
        const tiles = (control & 0x0c) << 12;
        for (let at = MARGIN + begin; at < MARGIN + end; at++) {
          const tile = early[i] >= 0 ? early[i] : this.mapByte(control, x, y);
          early[i] = -1;
          if (tile !== OUTSIDE) {
            pixels[at] = pixelOf(layer, vram[tiles + 64 * tile + ((y >> 5) & 0x38) + ((x >> 8) & 7)]);
          }
          x += stepX;
          y += stepY;
        }
      } else {
        x += (end - begin) * stepX;
        y += (end - begin) * stepY;
      }
      this.pointX[i] = x;
      this.pointY[i] = y;
    }

    // Does `to` fall between the reads of a pixel?
    // `to` は、1 ピクセルの 2 回の読み込みの間に来るか。
    if (on && (to - tileCycle) % PIXEL === 0 && to > mapCycle && early[i] < 0) {
      early[i] = this.mapByte(control, this.pointX[i], this.pointY[i]);
    }
  }

  /** The number of the tile at a point. The map is square, with 16, 32, 64 or 128
   *  tiles on each side.
   *  ある点にあるタイルの番号。マップは正方形で、1 辺は 16、32、64、128
   *  タイルのいずれか。 */
  private mapByte(control: number, x: number, y: number): number {
    const size = control >>> 14;
    const outside = -128 << size;
    let column = x >> 11; // 8 bits behind the point, 3 within the tile / 小数点以下が 8 ビット、タイルの中が 3 ビット
    let row = y >> 11;
    if (((column | row) & (outside >> 3)) !== 0) {
      if ((control & REPEAT) === 0) return OUTSIDE;
      column &= ~(outside >> 3);
      row &= ~(outside >> 3);
    }
    return this.memory.vram[((control & 0x1f00) << 3) + (row << (4 + size)) + column];
  }

  // ---- bitmaps / ビットマップ ------------------------------------------------------

  private bitmap(mode: number, on: boolean, from: number, to: number): void {
    const begin = Math.max((from - BITMAP_FETCH + PIXEL - 1) >> 2, 0);
    const end = Math.min((to - BITMAP_FETCH + PIXEL - 1) >> 2, SCREEN_WIDTH);
    if (begin >= end) return;

    const { raw, secondBitmap } = this.registers;
    const stepX = signed16(raw[0x20 / 2]);
    const stepY = signed16(raw[0x24 / 2]);
    let x = this.pointX[0];
    let y = this.pointY[0];
    if (on && mode <= 5) {
      const { vram, vram16 } = this.memory;
      const pixels = this.pixels[2];
      const width = mode === 5 ? 160 : 240;
      const height = mode === 5 ? 128 : 160;
      const start = secondBitmap && mode !== 3 ? 0xa000 : 0;
      for (let at = MARGIN + begin; at < MARGIN + end; at++) {
        const column = x >> 8;
        const row = y >> 8;
        if (column >= 0 && column < width && row >= 0 && row < height) {
          const i = row * width + column;
          pixels[at] = mode === 4 ? pixelOf(2 << LAYER, vram[start + i]) : DIRECT | vram16[(start >>> 1) + i];
        }
        x += stepX;
        y += stepY;
      }
    } else {
      x += (end - begin) * stepX;
      y += (end - begin) * stepY;
    }
    this.pointX[0] = x;
    this.pointY[0] = y;
  }

  // ---- savestates / ステートセーブ -------------------------------------------------

  saveState(w: StateWriter): void {
    for (const line of this.pixels) for (const pixel of line) w.u16(pixel);
    for (let n = 0; n < 4; n++) {
      w.u8(this.fetched[n]);
      w.i32(this.tileX[n]);
      w.u16(this.entry[n]);
    }
    for (let i = 0; i < 2; i++) {
      w.i32(this.lineX[i]);
      w.i32(this.lineY[i]);
      w.i32(this.pointX[i]);
      w.i32(this.pointY[i]);
      w.i32(this.early[i]);
    }
    w.u8(this.newPoint);
  }

  loadState(r: StateReader): void {
    for (const line of this.pixels) for (let x = 0; x < line.length; x++) line[x] = r.u16();
    for (let n = 0; n < 4; n++) {
      this.fetched[n] = r.u8();
      this.tileX[n] = r.i32();
      this.entry[n] = r.u16();
    }
    for (let i = 0; i < 2; i++) {
      this.lineX[i] = r.i32();
      this.lineY[i] = r.i32();
      this.pointX[i] = r.i32();
      this.pointY[i] = r.i32();
      this.early[i] = r.i32();
    }
    this.newPoint = r.u8();
  }
}

const BITMAP_FETCH = FIRST_POINT + 3;

/** Instead of a tile's number: there is no map here.
 *  タイルの番号の代わり。ここにマップはない、という意味。 */
const OUTSIDE = 0x100;

function signed16(value: number): number {
  return (value << 16) >> 16;
}
