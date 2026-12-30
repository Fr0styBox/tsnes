/**
 * Video memory and the registers that say what to make of it.
 *
 * == Tiles ==
 *
 * As on the NES, a picture is made of tiles, 8 x 8 dots each. A tile takes up
 * 16 bytes, two for each row. A dot has two bits, so four possible colours;
 * one byte of the pair has the lower bit of all eight dots, the other one the
 * upper bit. The leftmost dot is bit 7.
 *
 *   $8000-$87FF  tiles 0-127 for sprites
 *   $8800-$8FFF  tiles 128-255, for sprites and the background alike
 *   $9000-$97FF  tiles 0-127 for the background, if LCDC bit 4 is 0
 *   $9800-$9BFF  a map of 32 x 32 tile numbers
 *   $9C00-$9FFF  another one
 *
 * With LCDC bit 4 = 1, the background takes its tiles 0-127 from $8000, too.
 * With 0, tile numbers are signed and count from $9000. The two ways overlap
 * in the middle third.
 *
 * Unlike on the NES, all of this is RAM, and it is in the console. The
 * program copies tiles from the cartridge whenever it likes, or makes them up.
 *
 * == Three layers ==
 *
 *   background  one of the maps, 256 x 256 dots, of which the screen shows
 *               160 x 144, starting at SCX, SCY. It wraps around at the edges.
 *   window      the other layer made from a map. It doesn't scroll: it starts
 *               at WX - 7, WY and covers everything right of and below that.
 *               Usually the bar with score and lives.
 *   sprites     40 objects of 8 x 8 or 8 x 16 dots, ten of them per line.
 *               The manual says OBJ, for "object", and so do the registers.
 *
 * == The Game Boy Color ==
 *
 * It has twice as much video memory. The second bank is at the same addresses
 * and has room for 384 more tiles. Behind each tile number in a map there is,
 * in the second bank, a byte with attributes for that place:
 *
 *   bits 0-2 palette   bit 3 tile bank   bit 5 mirrored   bit 6 upside down
 *   bit 7 in front of sprites
 *
 * On the first Game Boy only sprites could be turned around.
 *
 * VRAM と、それをどう使うかを決めるレジスタ。
 *
 * == タイル ==
 *
 * NES と同じように、画面は 8 x 8 ドットのタイルでできている。1 枚は 16 バイト
 * で、1 行に 2 バイト。1 ドットは 2 ビットなので、4 色まで使える。2 バイトの
 * 一方に 8 ドット分の下位ビット、もう一方に上位ビットが入っている。左端のドット
 * がビット 7。
 *
 *   $8000〜$87FF  スプライト用のタイル 0〜127
 *   $8800〜$8FFF  タイル 128〜255。スプライトと背景の両方で使う
 *   $9000〜$97FF  LCDC のビット 4 が 0 のとき、背景用のタイル 0〜127
 *   $9800〜$9BFF  32 x 32 個のタイル番号が入ったマップ
 *   $9C00〜$9FFF  もう 1 つのマップ
 *
 * LCDC のビット 4 が 1 なら、背景もタイル 0〜127 を $8000 から取る。0 なら、
 * タイル番号は符号付きで、$9000 から数える。2 つの方式は、中央の 3 分の 1 で
 * 重なる。
 *
 * NES と違い、これはすべて RAM で、本体の中にある。プログラムは、好きなときに
 * カートリッジからタイルをコピーすることも、自分で作ることもできる。
 *
 * == 3 つの層 ==
 *
 *   背景        マップの 1 つ。256 x 256 ドットのうち、SCX、SCY から始まる
 *               160 x 144 が画面に映る。端まで来ると反対側に続く。
 *   ウィンドウ  マップで作るもう 1 つの層。スクロールはせず、WX - 7、WY から
 *               始まって、その右と下をすべて覆う。たいてい、スコアや残機の表
 *               示に使う。
 *   スプライト  8 x 8 か 8 x 16 ドットのもの 40 個。1 ラインに 10 個まで。
 *               マニュアルでは「object」の略で OBJ といい、レジスタの名前もそ
 *               うなっている。
 *
 * == ゲームボーイカラー ==
 *
 * VRAM が 2 倍ある。2 つ目のバンクは同じアドレスにあり、タイルをさらに 384 枚
 * 置ける。また、マップの各タイル番号と同じ場所には、2 つ目のバンクに、その場所
 * の属性のバイトがある。
 *
 *   ビット 0〜2 パレット   ビット 3 タイルのバンク   ビット 5 左右反転
 *   ビット 6 上下反転      ビット 7 スプライトより手前
 *
 * 初代ゲームボーイで反転できるのは、スプライトだけだった。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

/** LCDC, $FF40: the main switches. / LCDC、$FF40。主なスイッチ。 */
export const Lcdc = {
  /** Background on. On the Color: background and window may cover sprites.
   *  背景をオン。カラーでは、背景とウィンドウがスプライトを隠せるかどうか。 */
  Background: 0x01,
  Objects: 0x02,
  /** Sprites are 16 dots tall, made of two tiles.
   *  スプライトを縦 16 ドットにする。タイル 2 枚でできている。 */
  TallObjects: 0x04,
  /** Background map at $9C00 rather than $9800.
   *  背景のマップを、$9800 ではなく $9C00 にする。 */
  BackgroundMap: 0x08,
  /** Tiles counted from $8000 rather than, with a sign, from $9000.
   *  タイルを、$9000 からの符号付きではなく、$8000 から数える。 */
  Tiles: 0x10,
  Window: 0x20,
  /** Window map at $9C00 rather than $9800.
   *  ウィンドウのマップを、$9800 ではなく $9C00 にする。 */
  WindowMap: 0x40,
  /** The whole LCD. Games switch it off to fill video memory in peace.
   *  LCD 全体。ゲームは、これをオフにして、VRAM に落ち着いて書き込む。 */
  On: 0x80,
} as const;

/** Attributes of a sprite, and on the Color also of a place in a map.
 *  スプライトの属性。カラーでは、マップの各場所の属性でもある。 */
export const Attribute = {
  ColorPalette: 0x07, // Color / カラー
  Bank: 0x08, //         Color / カラー
  Palette: 0x10, //      first Game Boy: OBP0 or OBP1 / 初代ゲームボーイ: OBP0 か OBP1
  FlipX: 0x20,
  FlipY: 0x40,
  /** For a sprite: behind the background, except where that has colour 0.
   *  For a place in a map: in front of sprites.
   *  スプライトでは、背景の後ろになる。ただし、背景が色 0 のところは除く。
   *  マップの場所では、スプライトより手前になる。 */
  Behind: 0x80,
} as const;

export class VideoRegisters {
  /** Both banks. The first Game Boy uses only the first half.
   *  2 つのバンク。初代ゲームボーイは前半だけを使う。 */
  readonly vram = new Uint8Array(0x4000);
  /** "Object attribute memory": Y, X, tile number and attributes for each of
   *  40 sprites. X and Y are 8 and 16 too big, so that 0 is off screen.
   *  「オブジェクト属性メモリ」（object attribute memory）。40 個のスプライトの
   *  Y、X、タイル番号、属性。X は 8、Y は 16 だけ大きくしてあるので、0 なら画面
   *  の外になる。 */
  readonly oam = new Uint8Array(0xa0);
  /** Where in there OAM DMA is writing right now, or -1. The bus sets it.
   *  OAM DMA が今書き込んでいる場所。なければ-1。バスが設定する。 */
  dmaAddress = -1;
  /** The PPU reads OAM two bytes at a time, and these are the last two: Y and X
   *  in mode 2, tile number and attributes in mode 3.
   *  PPU は OAM を 2 バイトずつ読む。これは最後の 2 バイト。モード 2 では Y と
   *  X、モード 3 ではタイル番号と属性。 */
  oamLow = 0;
  oamHigh = 0;

  lcdc = 0;
  scy = 0;
  scx = 0;
  wy = 0;
  wx = 0;
  /** Palettes of the first Game Boy: for each of the four colours in a tile,
   *  two bits that say which shade it gets.
   *  初代ゲームボーイのパレット。タイルの 4 色のそれぞれについて、どの濃さに
   *  するかを 2 ビットで表す。 */
  bgp = 0;
  obp0 = 0;
  obp1 = 0;

  saveState(w: StateWriter): void {
    w.bytes(this.vram);
    w.bytes(this.oam);
    for (const v of [this.lcdc, this.scy, this.scx, this.wy, this.wx, this.bgp, this.obp0, this.obp1]) w.u8(v);
    w.i32(this.dmaAddress);
    w.u8(this.oamLow);
    w.u8(this.oamHigh);
  }

  loadState(r: StateReader): void {
    r.bytes(this.vram);
    r.bytes(this.oam);
    this.lcdc = r.u8();
    this.scy = r.u8();
    this.scx = r.u8();
    this.wy = r.u8();
    this.wx = r.u8();
    this.bgp = r.u8();
    this.obp0 = r.u8();
    this.obp1 = r.u8();
    this.dmaAddress = r.i32();
    this.oamLow = r.u8();
    this.oamHigh = r.u8();
  }
}
