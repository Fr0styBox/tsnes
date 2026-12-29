/**
 * The Picture Processing Unit (Ricoh 2C02, NTSC).
 *
 * The PPU is fixed-function hardware that draws tiles and sprites. It runs
 * three times as fast as the CPU: for every CPU cycle it advances by 3 "dots".
 * A dot is roughly the time for one pixel. Every frame is the same grid of 341
 * dots x 262 scanlines:
 *
 *   scanlines 0-239    visible: one pixel comes out per dot, on dots 1-256
 *   scanline  240      post-render: idle
 *   scanlines 241-260  vblank: the CPU may access VRAM; NMI on dot 1 of 241
 *   scanline  261      pre-render: the same fetches as on a visible line, but
 *                      no pixels. Clears the status flags at dot 1 and, on
 *                      odd frames with rendering on, skips its last dot.
 *
 * == Scrolling: Loopy's v, t, x and w ==
 *
 * The CPU talks to the PPU through eight registers at $2000-$2007 (mirrored up
 * to $3FFF). Behind them, scrolling and VRAM addressing share the same internal
 * registers. These are known by the names given to them by "loopy", the
 * emulator developer who worked out how they behave:
 *
 *   v (15 bits)  The current VRAM address: yyy NN YYYYY XXXXX (fine Y,
 *                nametable, coarse Y, coarse X). It is both the pointer for
 *                $2007 and the current scroll position.
 *   t (15 bits)  "Temporary": the scroll position the program has prepared
 *                through $2000/$2005/$2006. It is copied into v at fixed dots
 *                (horizontal bits at dot 257, vertical bits during dots
 *                280-304 of the pre-render line).
 *   x (3 bits)   Fine X scroll, the pixel offset within a tile.
 *   w (1 bit)    Whether the next write is the first or the second; shared
 *                by $2005 and $2006.
 *
 * == Background pipeline ==
 *
 * Background pixels come out of shift registers. During dots 1-256 (and
 * 321-336, which prepare the next line) the PPU repeats the same 8 dots for
 * every tile. It fetches the nametable byte, the attribute byte, and the low
 * and high bitplane of the pattern. These feed shift registers (16 bits long
 * for the pattern) that move by one bit per dot. The pixel for any dot is bit
 * (15 - fineX) of them, so scrolling horizontally by part of a tile needs no
 * extra work.
 *
 * Each fetch takes two dots, because the chip has too few pins: the low 8
 * address lines double as the data bus. On odd dots it puts the address out and
 * a latch chip on the board keeps the low half (the ALE signal, "address latch
 * enable"); on even dots those 8 pins carry the data back. The upper 6 lines
 * are never latched, so changing v between the two dots reads from a mix of the
 * old and the new address.
 *
 * == Sprites ==
 *
 * On each scanline the PPU evaluates all 64 OAM entries (dots 65-256) and
 * copies up to 8 of them into "secondary OAM". It fetches the patterns of those
 * sprites during dots 257-320 and draws them on the next scanline. Finding a
 * 9th sprite in range sets the overflow flag, but this part of the search has a
 * bug: it increments the byte index along with the sprite index and so moves
 * diagonally through OAM. The flag can be set without a 9th sprite, or stay
 * clear although there is one, and the sprite_overflow tests (and a few games)
 * depend on that. When an opaque pixel of sprite 0 meets an opaque background
 * pixel, the "hit" flag in $2002 is set. Games use it to find out how far the
 * picture has been drawn.
 *
 * == Turning rendering off and on mid-frame ==
 *
 * Clearing $2001 resets none of the hardware described above. It stops where it
 * is, except for the sprites' X counters, which run on. Switching rendering
 * back on continues from what was left: old contents of the shift registers
 * reach the screen, sprites appear at the wrong place, and OAM rows can get
 * overwritten. That is why the counters and latches are modelled one by one
 * here, instead of in a single "render a sprite" step.
 *
 * Reference: https://www.nesdev.org/wiki/PPU_rendering and related pages.
 *
 * PPU（Picture Processing Unit）。リコーの 2C02、NTSC 版。
 *
 * PPU は、タイルとスプライトを描く固定機能のハードウェア。CPU の 3 倍の速さで
 * 動き、CPU の 1 サイクルごとに 3「ドット」進む。1 ドットは、おおよそ 1
 * ピクセル分の時間に当たる。1 フレームは常に 341 ドット×262 走査線のマス目に
 * なっている。
 *
 *   走査線 0〜239    表示: ドット 1〜256 で 1 ピクセルずつ出力する
 *   走査線 240       ポストレンダー: 何もしない
 *   走査線 241〜260  VBlank: CPU が VRAM に触れてよい。NMI は 241 のドット 1
 *   走査線 261       プリレンダー: 表示ラインと同じ読み込みをするが、ピクセルは
 *                    出さない。ドット 1 でステータスのフラグを消す。描画がオン
 *                    なら、奇数フレームでは最後のドットを飛ばす。
 *
 * == スクロール: loopy の v、t、x、w ==
 *
 * CPU は、$2000〜$2007 にある 8 個のレジスタ（$3FFF までミラーされる）を通して
 * PPU とやり取りする。その裏では、スクロールと VRAM アドレスが同じ内部レジスタ
 * を共有している。動作を解析したエミュレーター開発者"loopy"が付けた、次の名前で
 * 知られている。
 *
 *   v（15 ビット）  現在の VRAM アドレス: yyy NN YYYYY XXXXX
 *                   （順に、細かい縦位置 fine Y、ネームテーブル、粗い縦位置
 *                   coarse Y、粗い横位置 coarse X）。$2007 のポインタと、
 *                   現在のスクロール位置を兼ねる。
 *   t（15 ビット）  一時レジスタ（temporary）。プログラムが $2000/$2005/$2006 で
 *                   用意したスクロール位置が入る。決まったドットで v に
 *                   コピーされる（横方向のビットはドット 257、縦方向のビットは
 *                   プリレンダーラインのドット 280〜304）。
 *   x（3 ビット）   細かい横スクロール（fine X）。タイル内のピクセルのずれ。
 *   w（1 ビット）   次の書き込みが 1 回目か 2 回目か。$2005 と $2006 で共用。
 *
 * == 背景のパイプライン ==
 *
 * 背景のピクセルはシフトレジスタから出てくる。PPU は、ドット 1〜256（と、次の
 * 走査線の準備をするドット 321〜336）の間、タイルごとに同じ 8 ドットの手順を
 * 繰り返す。ネームテーブルのバイト、属性のバイト、パターンの下位
 * ビットプレーン、上位ビットプレーンの順に読む。読んだ値は、1 ドットに 1 ビット
 * ずつ動くシフトレジスタ（パターン用は 16 ビット）に入る。各ドットのピクセル
 * は、そのビット（15 - fineX）を見れば決まる。そのため、タイルの途中までの横
 * スクロールにも余分な処理はいらない。
 *
 * 1 回の読み込みには 2 ドットかかる。チップのピンが足りず、アドレス線の下位 8
 * 本がデータバスを兼ねているため。奇数ドットではアドレスを出し、その下位半分を
 * 基板上のラッチ IC が保持する（ALE 信号、"address latch enable"）。偶数ドット
 * では、同じ 8 本のピンをデータが戻ってくる。上位 6 本はラッチされないので、2
 * つのドットの間に v が変わると、古いアドレスと新しいアドレスが混ざった場所を
 * 読むことになる。
 *
 * == スプライト ==
 *
 * PPU は走査線ごとに OAM の 64 個のエントリをすべて調べ（スプライト評価、ドット
 * 65〜256）、最大 8 個を「セカンダリ OAM」（secondary OAM）に写す。ドット 257〜
 * 320 でそのパターンを読み、次の走査線で描く。範囲内に 9 個目が見つかると
 * オーバーフローフラグが立つ。ただし、この部分の検索には不具合があり、
 * スプライトの番号と一緒にバイト位置も進むため、OAM を斜めにたどってしまう。
 * その結果、9 個目がないのにフラグが立つことも、あるのに立たないこともある。
 * sprite_overflow のテストと一部のゲームは、この動作に依存している。スプライト
 * 0 の不透明なピクセルが背景の不透明なピクセルに重なると、$2002 の「ヒット」
 * フラグが立つ。ゲームはこれを使って、画面がどこまで描かれたかを知る。
 *
 * == フレームの途中で描画を切り替えたとき ==
 *
 * $2001 を 0 にしても、ここまでに説明した回路は何もリセットされない。その場で
 * 止まるだけだが、スプライトの X カウンタだけは動き続ける。描画をオンに戻すと、
 * 残っていた状態から再開する。シフトレジスタの古い中身が画面に出たり、
 * スプライトが違う場所に現れたり、OAM の行が上書きされたりする。そのため、ここ
 * ではカウンタとラッチを 1 つずつ再現しており、「スプライトを描く」という 1 つ
 * の処理にはまとめていない。
 *
 * 参考: https://www.nesdev.org/wiki/PPU_rendering と関連ページ。
 */

import type { Mapper } from "../cart/mapper";
import type { StateReader, StateWriter, Serializable } from "../../shared/serialize";
import { PALETTE_ABGR } from "./palette";

export const SCREEN_W = 256;
export const SCREEN_H = 240;

export const DOTS_PER_LINE = 341;
const LINES_PER_FRAME = 262; // NTSC
const VBLANK_LINE = 241;
const PRERENDER_LINE = 261;

/**
 * How far the PPU is ahead of the CPU at power-on. The real chips start at a
 * random offset to each other; this one makes the dots on which registers are
 * read and written come out as documented.
 *
 * 電源投入時に、PPU が CPU よりどれだけ先に進んでいるか。実機では、2 つのチップ
 * のずれは毎回ばらばらに決まる。この値にすると、レジスタの読み書きが起きる
 * ドットが資料のとおりになる。
 */
export const POWER_ON_DOT = 1;

// Dots from the end of a CPU cycle that touched a register until it has its
// effect. They vary by a dot with the CPU/PPU offset.
// レジスタに触れた CPU サイクルの終わりから、その効果が現れるまでのドット数。
// CPU と PPU のずれ方によって 1 ドット変わる。
const MASK_DELAY = 2;
const V_COPY_DELAY = 2;
const DATA_DELAY = 4;

/**
 * The MMC3's IRQ counter is clocked when the pattern address line A12 rises,
 * but only after the line has been low for a while (the cartridge filters out
 * short pulses). In PPU dots: the gaps within the fetches of a single tile (4
 * dots) must not count as a new rise, while the gaps between scanlines (dozens
 * of dots) must.
 *
 * MMC3 の IRQ カウンタは、パターンのアドレス線 A12 の立ち上がりで進む。ただし、
 * その前にしばらく Low が続いていた場合に限る（カートリッジ側で短いパルスを取り
 * 除いている）。PPU のドット数でいうと、1 つのタイルを読む間のすき間（4
 * ドット）の後は数えてはならず、走査線単位のすき間（数十ドット）の後は数えなけ
 * ればならない。
 */
const A12_FILTER_DOTS = 10;

/** Bit-reversal table for horizontally flipped sprite patterns.
 *  左右反転したスプライトのパターンに使う、ビットを逆順にする表。 */
const REVERSE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
    v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
    v = ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
    t[i] = v;
  }
  return t;
})();

export class Ppu implements Serializable {
  // ---- timing / タイミング ------------------------------------------------
  /** The dot step() does next, 0-340. / step()が次に処理するドット、0〜340。 */
  dot = POWER_ON_DOT;
  /** Scanline 0-261. / 走査線、0〜261。 */
  scanline = 0;
  frame = 0;
  private oddFrame = false;
  /** Free-running dot counter (A12 filter timestamps).
   *  止まらずに進み続けるドットのカウンタ（A12 フィルタの時刻に使う）。 */
  private dotClock = 0;

  // ---- CPU-visible registers / CPU から見えるレジスタ ---------------------
  /** $2000 PPUCTRL bits, kept in separate fields for speed and clarity.
   *  $2000 PPUCTRL の各ビット。速さと読みやすさのため、別々の変数に分けてある。 */
  private nmiEnable = false; // bit 7
  private sprite8x16 = false; // bit 5
  private bgPatternHi = false; // bit 4: BG pattern table at $1000 / ビット 4: 背景のパターンテーブルが $1000
  private sprPatternHi = false; // bit 3: sprite pattern table at $1000 (8x8)
                                // ビット 3: スプライトのパターンテーブルが $1000（8x8 のとき）
  private vramIncrement32 = false; // bit 2: $2007 steps by 32 (down a row)
                                   // ビット 2: $2007 が 32 ずつ進む（1 行下へ）

  /** $2001 PPUMASK. */
  private grayscale = false;
  private showBgLeft = false;
  private showSprLeft = false;
  private showBg = false;
  private showSpr = false;
  private emphasis = 0; // bits 7-5 (BGR on NTSC) / ビット 7〜5（NTSC では B、G、R の順）

  /** $2002 PPUSTATUS flags. / $2002 PPUSTATUS のフラグ。 */
  private vblankFlag = false;
  private sprite0Hit = false;
  private spriteOverflow = false;

  // ---- Loopy scroll/address state / loopy のスクロールとアドレスの状態 ----
  private v = 0;
  private t = 0;
  private x = 0;
  private w = false; // false = next $2005/$2006 write is the first
                     // false = 次の $2005/$2006 への書き込みが 1 回目

  /** $2007 read buffer: reads outside the palette return the previous fetch.
   *  $2007 の読み出しバッファ。パレット以外を読むと、1 つ前に読み込んだ値が
   *  返る。 */
  private readBuffer = 0;

  // ---- register writes and reads in flight / 効果を待っているレジスタの読み書き ---
  // The CPU and PPU run on different clocks, so what a register access sets in
  // motion happens a few dots after it ends. Each counter holds the dots left,
  // 0 = nothing in flight; `inFlight` says whether to look at all.
  // CPU と PPU は別々のクロックで動くので、レジスタへのアクセスの効果は、
  // アクセスが終わって数ドット後に現れる。各カウンタには残りのドット数が入り、0
  // なら待っているものはない。`inFlight` は、そもそもカウンタを調べる必要がある
  // かどうかを示す。
  private inFlight = false;
  private maskDelay = 0; // $2001 → the rendering switches / $2001 → 描画の各スイッチ
  private maskNext = 0;
  private vCopyDelay = 0; // second $2006 write → v / $2006 への 2 回目の書き込み → v
  /** $2007 read → refill of the read buffer. A read in the very next CPU cycle
   *  starts before this one is through, so, like the chip's chain of latches,
   *  this is a shift register: bit n = refill in n dots.
   *  $2007 の読み出し → 読み出しバッファの補充。すぐ次の CPU サイクルでもう一度
   *  読むと、前の補充が終わらないうちに次が始まる。そのため、チップ内で連なって
   *  いるラッチと同じように、シフトレジスタにしてある。ビット n = n ドット後に
   *  補充。 */
  private dataReads = 0;
  private dataWrites = 0; // the same for a $2007 write → memory / $2007 への書き込み → メモリも同様
  /** $2002 bits 5-6 found this dot; they pass one more latch on their way to
   *  the register.
   *  このドットで見つかった、$2002 のビット 5〜6。レジスタに届くまでに、もう 1
   *  段ラッチを通る。 */
  private flagsNext = 0;
  /** This dot's memory read (also) belongs to a $2007 refill.
   *  このドットのメモリ読み込みが、$2007 のバッファの補充にも（または補充だけ
   *  に）使われる。 */
  private refilling = false;

  /** Rendering is switched on, and this is a line that renders (0-239, 261).
   *  描画がオンで、かつ描画する走査線（0〜239、261）にいる。 */
  private rendering = false;
  /** The previous dot was not rendering. / 直前のドットでは描画していなかった。 */
  private wasBlank = true;
  /** A $2002 read is on the bus right now, holding the VBL flag down.
   *  $2002 の読み出しが今バス上で進んでいて、VBL フラグを 0 に押さえている。 */
  private statusRead = false;
  /** The VBL flag as that read found it. / その読み出しが始まったときの VBL フラグ。 */
  private statusVbl = 0;

  // ---- PPU memory bus / PPU のメモリバス -------------------------------------
  /** The board's latch chip: the low 8 address bits of the current fetch.
   *  基板上のラッチ IC。今の読み込みのアドレスの下位 8 ビット。 */
  private addrLatch = 0;
  /** The byte last seen on the shared address/data pins.
   *  アドレスとデータで共用するピンに、最後に出ていたバイト。 */
  private adData = 0;

  // ---- background pipeline / 背景のパイプライン ----------------------------
  private ntByte = 0;
  private atBits = 0; // 2 attribute bits of the tile being fetched / 読み込み中のタイルの属性 2 ビット
  private ptLowByte = 0;
  private ptHighByte = 0;
  private bgShiftLo = 0; // 16-bit pattern shifters / パターン用の 16 ビットのシフトレジスタ
  private bgShiftHi = 0;
  private atShiftLo = 0; // 8-bit attribute shifters + refill latches
                         // 属性用の 8 ビットのシフトレジスタと、その補充用ラッチ
  private atShiftHi = 0;
  private atLatchLo = 0;
  private atLatchHi = 0;

  // ---- sprite pipeline / スプライトのパイプライン ----------------------------
  /** Object Attribute Memory: 64 sprites x 4 bytes (Y, tile, attr, X).
   *  OAM（Object Attribute Memory）。64 スプライト×4 バイト（Y、タイル、属性、
   *  X）。 */
  readonly oam = new Uint8Array(256);
  private oamAddr = 0;
  /** Room for 8 sprites, refilled by the evaluation on every line.
   *  スプライト 8 個分のバッファ。走査線ごとに、スプライト評価で入れ直される。 */
  private secondaryOam = new Uint8Array(32);

  /** Secondary OAM's own address counter, 0-31.
   *  セカンダリ OAM 専用のアドレスカウンタ、0〜31。 */
  private oam2Addr = 0;
  /** Set when that counter wraps, and it won't move again until its reset at
   *  the end of the line phase. During evaluation this means "8 sprites".
   *  このカウンタが一周すると立つ。その後、走査線内の今の区間が終わってリセット
   *  されるまで、カウンタは動かない。スプライト評価中なら「8 個そろった」という
   *  意味になる。 */
  private oam2Full = false;
  private oam2Reset = false; // that reset is due / そのリセットが予定されている
  /** The byte passing between the OAMs: what $2004 shows while rendering.
   *  2 つの OAM の間を通るバイト。描画中に $2004 を読むと、これが見える。 */
  private oamBuffer = 0;

  // Evaluation state machine (dots 65-256).
  // スプライト評価のステートマシン（ドット 65〜256）。
  private evalCopy = 0; // remaining bytes 1-3 of an in-range sprite
                        // 範囲内のスプライトの、バイト 1〜3 の残り
  private evalDone = false; // all of OAM seen, or overflow found
                            // OAM をすべて見たか、オーバーフローを検出した
  private evalSprite0 = false; // the first sprite examined is in range / 最初に調べたスプライトが範囲内

  /**
   * The eight sprite output units. Each has an X counter and two pattern
   * shifters, and is in one of two states: counting down to its X position, or
   * active, which means that its shifters move and their top bits reach the
   * screen. Dot 339 sets all of them counting. When a counter reaches 0 its
   * unit becomes active, and it stays so for the rest of the line, even when
   * its shifters have long run empty.
   *
   * Instead of decrementing eight counters per dot, `sprWait` counts down to
   * whichever unit is due next; `sprSpan` is where it started.
   *
   * 8 個のスプライト出力ユニット。それぞれ X カウンタ 1 つとパターン用の
   * シフトレジスタ 2 つを持ち、2 つの状態のどちらかにある。カウント中は、X 位置
   * に着くまでカウンタを減らす。動作中は、シフトレジスタが動き、その最上位
   * ビットが画面に出る。ドット 339 で全ユニットがカウント中になり、カウンタが 0
   * になったユニットから動作中に変わる。その後は、シフトレジスタが空になって
   * も、走査線の終わりまで動作中のまま。
   *
   * ドットごとに 8 個のカウンタを減らす代わりに、`sprWait` で、次に動き出す
   * ユニットまでの残りを数える。`sprSpan` はその開始値。
   */
  private sprLo = new Uint8Array(8);
  private sprHi = new Uint8Array(8);
  private sprAttr = new Uint8Array(8);
  private sprX = new Int32Array(8);
  private sprCounting = 0; // bit per unit / 1 ユニットに 1 ビット
  private sprLive = 0; // bit per unit: active, with something left to show
                       // 1 ユニットに 1 ビット: 動作中で、まだ表示するものがある
  private sprWait = 0;
  private sprSpan = 0;
  private sprStartDelay = 0; // dot 339's signal on its way to the units
                             // ドット 339 の信号がユニットに届くまで
  private sprite0InLine = false; // unit 0 holds "sprite zero" / ユニット 0 に「スプライト 0」が入っている

  // The sprite being fetched (dots 257-320).
  // 読み込み中のスプライト（ドット 257〜320）。
  private fetchY = 0;
  private fetchTile = 0;

  /**
   * Palette RAM: 32 bytes at $3F00-$3F1F. Entries $10/$14/$18/$1C mirror
   * $00/$04/$08/$0C, so the "transparent" colors of the sprites share their
   * storage with the backdrop. Games write $3F10 and expect that to change the
   * backdrop. The initial values are the ones a real 2C02 powers up with
   * (blargg's power_up_palette test reads them back).
   *
   * パレット RAM。$3F00〜$3F1F の 32 バイト。$10/$14/$18/$1C は $00/$04/$08/$0C
   * のミラーで、スプライトの「透明色」は背景色（backdrop）と同じ記憶場所を
   * 使う。$3F10 に書いて背景色を変えるゲームがある。初期値は、実機の 2C02 で
   * 電源投入時に入っている値（blargg の power_up_palette テストが読み出して
   * 確かめる）。
   */
  // prettier-ignore
  private paletteRam = new Uint8Array([
    0x09, 0x01, 0x00, 0x01, 0x00, 0x02, 0x02, 0x0d,
    0x08, 0x10, 0x08, 0x24, 0x00, 0x00, 0x04, 0x2c,
    0x09, 0x01, 0x34, 0x03, 0x00, 0x04, 0x00, 0x14,
    0x08, 0x3a, 0x00, 0x02, 0x00, 0x20, 0x2c, 0x08,
  ]);

  /**
   * The latch on the PPU's I/O bus ("open bus"). The 8-bit data bus between CPU
   * and PPU keeps the last value driven onto it. Reads of write-only registers
   * return that value, and even $2002 only drives bits 7-5. The charge leaks
   * away in roughly 600 ms, bit by bit: a bit only stays fresh if something
   * drives it again. We keep a timestamp per bit (in dots) and clear old bits
   * on read. The ppu_open_bus test measures both which bits get refreshed and
   * how they decay to zero.
   *
   * PPU の I/O バスのラッチ（オープンバス）。CPU と PPU の間の 8 ビットの
   * データバスには、最後に出力された値が残る。書き込み専用レジスタを読むとこの
   * 値が返る。$2002 でさえ、出力するのはビット 7〜5 だけ。電荷は約 600 ms で
   * 抜ける。これはビットごとに起き、もう一度出力されたビットだけが新しい状態に
   * 戻る。ここではビットごとに時刻（ドット単位）を記録し、読み出すときに古い
   * ビットを 0 にする。ppu_open_bus のテストは、どのビットが更新されるかと、0
   * に戻るまでの減衰の両方を測る。
   */
  private ioBus = 0;
  private ioBusStamp = new Float64Array(8);

  /** ~600 ms of PPU dots. / 約 600 ms に当たる PPU のドット数。 */
  private static readonly IO_DECAY_DOTS = 0.6 * 5369318;

  /** Drive the masked bits of the I/O bus with fresh charge.
   *  I/O バスのうち、マスクで選んだビットに値を出力し、電荷を新しくする。 */
  private ioBusDrive(mask: number, value: number): void {
    this.ioBus = (this.ioBus & ~mask) | (value & mask);
    for (let b = 0; b < 8; b++) {
      if (mask & (1 << b)) this.ioBusStamp[b] = this.dotClock;
    }
  }

  /** Read the latch, decaying bits nothing has driven lately.
   *  ラッチを読む。しばらく出力のなかったビットは 0 にする。 */
  private ioBusRead(): number {
    let v = this.ioBus;
    for (let b = 0; b < 8; b++) {
      if (this.dotClock - this.ioBusStamp[b] > Ppu.IO_DECAY_DOTS) {
        v &= ~(1 << b);
      }
    }
    this.ioBus = v;
    return v;
  }

  // ---- A12 watcher (MMC3 IRQ clocking) / A12 の監視（MMC3 の IRQ 用クロック） ---
  private prevA12 = 0;
  private a12FellAt = 0;

  /** Output: one ABGR32 pixel per dot 1-256 of visible lines.
   *  出力。表示ラインのドット 1〜256 ごとに、ABGR32 のピクセルが 1 つ。 */
  readonly framebuffer = new Uint32Array(SCREEN_W * SCREEN_H);

  constructor(private mapper: Mapper) {}

  // ==========================================================================
  // One dot. The Bus calls this 3 times per CPU cycle, which makes it the hot
  // loop of the core.
  // 1 ドット分の処理。Bus が CPU の 1 サイクルにつき 3 回呼ぶので、このコアで
  // 最もよく実行される。
  // ==========================================================================

  step(): void {
    const line = this.scanline;
    const dot = this.dot;
    this.dotClock++;

    if (this.inFlight) this.landRegisterEffects();

    if (this.rendering) {
      this.renderDot(line, dot);
      if (this.refilling) {
        // A $2007 refill during rendering doesn't get a memory access of its
        // own: it copies whatever the picture was fetching.
        // 描画中の $2007 の補充には、専用のメモリアクセスがない。描画のために
        // ちょうど読んでいた値を、そのまま写し取る。
        this.refilling = false;
        this.readBuffer = this.adData;
        this.incrementV();
      }
    } else {
      this.wasBlank = true;
      if (dot >= 1 && dot <= 256) {
        if (line < 240) {
          // Forced blank: the screen shows the backdrop. If v happens to point
          // into palette space, it shows that color instead (the "background
          // palette hack", which games use to draw raw colors).
          // 描画がオフの状態（forced blank）。画面には背景色が出る。ただし、v
          // がパレットの領域を指していれば、代わりにその色が出る（"background
          // palette hack"と呼ばれ、色を直接画面に出すのに使うゲームがある）。
          this.framebuffer[line * SCREEN_W + (dot - 1)] = this.blankPixel();
        }
        // The X counters run whether or not rendering is on.
        // X カウンタは、描画がオンでもオフでも動く。
        if (this.sprCounting !== 0) this.countSprites();
      }
    }
    if (this.sprStartDelay !== 0) this.startSpritesSoon(dot);

    if (dot === 1 && line >= VBLANK_LINE) {
      if (line === VBLANK_LINE) {
        // Vertical blank begins. If a $2002 read is holding the flag down at
        // this very moment, the flag is never set in this frame, and there is
        // no NMI either.
        // VBlank の始まり。ちょうどこのときに $2002 の読み出しがフラグを 0 に
        // 押さえていると、このフレームではフラグが立たず、NMI も起きない。
        if (!this.statusRead) this.vblankFlag = true;
      } else if (line === PRERENDER_LINE) {
        // The pre-render line clears the flags for the new frame.
        // プリレンダーラインで、新しいフレームのためにフラグを消す。
        this.vblankFlag = false;
        this.sprite0Hit = false;
        this.spriteOverflow = false;
      }
    }

    // -- advance the dot clock / ドットを 1 つ進める ---
    this.dot++;
    if (dot === 339 && line === PRERENDER_LINE && this.oddFrame) {
      // Odd frames are one dot shorter when rendering: the pre-render
      // line jumps from dot 339 straight to (0,0), keeping the picture
      // phase-aligned with the NTSC colorburst. This gate sees a $2001 write
      // at once, without the extra dot it takes to reach the counters
      // (tuned to blargg's 10-even_odd_timing).
      // 描画がオンのとき、奇数フレームは 1 ドット短い。プリレンダーラインの
      // ドット 339 から直接（0,0）に移り、画像と NTSC のカラーバーストの位相を
      // そろえる。この判定には、$2001 への書き込みがすぐに効く。カウンタに届く
      // までの余分な 1 ドットはかからない（blargg の 10-even_odd_timing に
      // 合わせて調整した値）。
      const on =
        this.maskDelay !== 0
          ? (this.maskNext & 0x18) !== 0
          : this.showBg || this.showSpr;
      if (on) this.dot = DOTS_PER_LINE;
    }
    if (this.dot === DOTS_PER_LINE) {
      this.dot = 0;
      this.scanline++;
      if (this.scanline === LINES_PER_FRAME) {
        this.scanline = 0;
        this.frame++;
        this.oddFrame = !this.oddFrame;
      }
    } else if (dot === 0) {
      this.updateRendering();
    }
  }

  /**
   * The blanking signal follows the line counter with a delay: it changes
   * after dot 0 of lines 240 and 261, so dot 0 still belongs to the line
   * before. (MMC3 would otherwise see that dot's pattern address and count a
   * scanline 5 dots early.)
   *
   * 描画を止める信号は、走査線カウンタより遅れて変わる。変わるのは走査線 240 と
   * 261 のドット 0 の後なので、ドット 0 はまだ前の走査線の扱いになる（そう
   * しないと、MMC3 がこのドットのパターンのアドレスを見て、走査線を 5 ドット
   * 早く数えてしまう）。
   */
  private updateRendering(): void {
    const line = this.scanline;
    const blanked =
      this.dot === 0
        ? line > 240 && line <= PRERENDER_LINE
        : line >= 240 && line < PRERENDER_LINE;
    this.rendering = (this.showBg || this.showSpr) && !blanked;
  }

  /** Count down the register effects under way and apply what is due.
   *  待っているレジスタの効果をカウントダウンし、時間が来たものを反映する。 */
  private landRegisterEffects(): void {
    if (this.flagsNext !== 0) {
      if ((this.flagsNext & 0x40) !== 0) this.sprite0Hit = true;
      if ((this.flagsNext & 0x20) !== 0) this.spriteOverflow = true;
      this.flagsNext = 0;
    }
    if (this.maskDelay !== 0 && --this.maskDelay === 0) {
      const m = this.maskNext;
      this.grayscale = (m & 0x01) !== 0;
      this.showBgLeft = (m & 0x02) !== 0;
      this.showSprLeft = (m & 0x04) !== 0;
      this.showBg = (m & 0x08) !== 0;
      this.showSpr = (m & 0x10) !== 0;
      this.emphasis = (m >> 5) & 7;
      this.updateRendering();
    }
    if (this.vCopyDelay !== 0 && --this.vCopyDelay === 0) {
      this.v = this.t;
      this.watchA12(this.v & 0x3fff); // the new address appears on the bus / 新しいアドレスがバスに出る
    }
    if (this.dataReads !== 0 && ((this.dataReads >>= 1) & 1) !== 0) {
      if (this.rendering) {
        this.refilling = true; // step() completes it after this dot's fetch
                               // このドットの読み込みの後で、step()が仕上げる
      } else {
        // Palette RAM sits inside the PPU, so for a palette address the
        // memory bus still reads the nametable byte "underneath".
        // パレット RAM は PPU の中にある。そのため、パレットのアドレスでも、
        // メモリバスはその「下に隠れた」ネームテーブルのバイトを読む。
        const addr = this.v & 0x3fff;
        this.watchA12(addr);
        this.readBuffer = this.busRead(addr >= 0x3f00 ? addr & 0x2fff : addr);
        this.incrementV();
        // After the access, the idle PPU address bus shows the new v, so the
        // increment itself can be the rise of A12 (mmc3 3-A12_clocking checks
        // that "$0FFF +1 → $1000" clocks the counter).
        // アクセスの後、使われていない PPU のアドレスバスには新しい v が出る。
        // そのため、加算そのものが A12 の立ち上がりになることがある（mmc3 の
        // 3-A12_clocking は、「$0FFF + 1 → $1000」でカウンタが進むことを
        // 確かめる）。
        this.watchA12(this.v & 0x3fff);
      }
    }
    if (this.dataWrites !== 0 && ((this.dataWrites >>= 1) & 1) !== 0) {
      // The byte comes from the I/O latch. If the CPU has written to a
      // register again by now (INC $2007 writes twice in a row), both writes
      // store the newer one.
      // 書き込むバイトは I/O ラッチから取る。この時点までに CPU がもう一度
      // レジスタに書いていると（INC $2007 は続けて 2 回書く）、2 回とも新しい方
      // の値が書き込まれる。
      const addr = this.v & 0x3fff;
      this.watchA12(addr);
      if (addr >= 0x3f00) {
        this.writePalette(addr, this.ioBus);
      } else {
        this.busWrite(addr, this.ioBus);
      }
      this.incrementV();
      this.watchA12(this.v & 0x3fff); // the bus shows the incremented v / バスには加算後の v が出る
    }
    this.inFlight =
      (this.maskDelay | this.vCopyDelay | this.dataReads | this.dataWrites) !== 0;
  }

  /** All per-dot work for a rendering-enabled visible/pre-render line.
   *  描画がオンのときに、表示ラインとプリレンダーラインで 1 ドットごとにする
   *  処理のすべて。 */
  private renderDot(line: number, dot: number): void {
    const visible = line < 240;
    if (this.wasBlank) this.resumeRendering(visible, dot);

    if (dot <= 256) {
      if (dot === 0) {
        this.latchAddress(this.bgPatternAddr());
        return;
      }
      if (visible) this.emitPixel(line, dot - 1);
      if (this.sprCounting !== 0) this.countSprites();
      this.backgroundDot(dot);
      if (dot === 256) this.incY();

      // ---- secondary OAM: clear, then evaluate / セカンダリ OAM: 消去してから評価 ---
      if (dot <= 64) {
        // The clear is an ordinary copy whose source reads as $FF.
        // 消去は普通のコピーと同じ動作で、読み出し元の値が $FF になっている
        // だけ。
        this.oamBuffer = 0xff;
        if ((dot & 1) === 0) {
          this.secondaryOam[this.oam2Addr] = 0xff;
          this.stepOam2();
        }
        if (dot === 64) this.oam2Reset = true;
        if (dot === 1) {
          this.evalCopy = 0;
          this.evalDone = false;
        }
      } else if (visible) {
        this.evaluateSpritesDot(line, dot);
      } else {
        this.oamBuffer = this.secondaryOam[this.oam2Addr];
        if (dot === 66) this.evalSprite0 = false;
      }
      // Secondary OAM's counter restarts for each phase of the line, but only
      // if rendering was on one dot before the phase ends.
      // セカンダリ OAM のカウンタは、走査線の区間ごとに 0 から数え直す。
      // ただし、区間が終わる 1 ドット前に描画がオンだった場合に限る。
      if (dot === 255) this.oam2Reset = true;
      else if (this.oam2Reset && (dot === 64 || dot === 256)) this.resetOam2();
    } else if (dot <= 320) {
      this.spriteFetchDot(line, dot);
      if (dot === 257) {
        // Copy horizontal scroll bits t→v for the next line's fetches.
        // 次の走査線の読み込みのために、横スクロールのビットを t から v に
        // コピーする。
        this.v = (this.v & ~0x041f) | (this.t & 0x041f);
      } else if (!visible && dot >= 280 && dot <= 304) {
        // Copy vertical scroll bits t→v, over and over (idempotent).
        // 縦スクロールのビットを t から v にコピーする。何度も繰り返すが、結果
        // は変わらない。
        this.v = (this.v & ~0x7be0) | (this.t & 0x7be0);
      }
    } else {
      if (dot <= 336) {
        if (dot === 321) this.oamBuffer = this.secondaryOam[this.oam2Addr];
        this.backgroundDot(dot);
      } else if ((dot & 1) !== 0) {
        // The line ends with two nametable fetches whose results aren't used.
        // (The MMC3 sees them on its A12 watcher, and some cartridges rely on
        // this pattern of accesses.)
        // 走査線の最後に、結果を使わないネームテーブルの読み込みが 2 回ある
        // （A12 を監視する MMC3 からも見える。このアクセスの並びを当てにする
        // カートリッジもある）。
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        if (dot === 339) {
          this.sprStartDelay = 3;
          this.resetOam2();
        }
      } else {
        this.fetch(0x2000 | (this.v & 0x0fff));
      }
    }
  }

  /** One dot of the 8-dot background sequence: shift, then fetch.
   *  背景の 8 ドットの手順のうち、1 ドット分。シフトしてから読み込む。 */
  private backgroundDot(dot: number): void {
    // The pixel was sampled before the shift. The low plane shifts in 0s and
    // the high plane 1s. That only shows if the reload below is skipped, which
    // happens when rendering is switched off at the right dot.
    // ピクセルはシフトの前に取り出してある。空いたビットには、下位プレーンでは
    // 0、上位プレーンでは 1 が入る。それが画面に出るのは、下の再読み込みが飛ば
    // されたときだけ。特定のドットで描画をオフにすると、そうなる。
    this.bgShiftLo = (this.bgShiftLo << 1) & 0xffff;
    this.bgShiftHi = ((this.bgShiftHi << 1) | 1) & 0xffff;
    this.atShiftLo = ((this.atShiftLo << 1) | this.atLatchLo) & 0xff;
    this.atShiftHi = ((this.atShiftHi << 1) | this.atLatchHi) & 0xff;

    switch (dot & 7) {
      case 1:
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 2:
        this.ntByte = this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      case 3:
        this.latchAddress(this.attributeAddr());
        break;
      case 4: {
        // Attribute byte: one byte covers a 32x32px area; pick the
        // 2-bit quadrant for the tile v points at.
        // 属性の 1 バイトは 32x32 ピクセルの範囲を受け持つ。その 4 分の 1 ずつ
        // に 2 ビットが割り当てられているので、v が指すタイルの分を選ぶ。
        const at = this.fetch(this.attributeAddr());
        const quad = ((this.v >> 4) & 4) | (this.v & 2);
        this.atBits = (at >> quad) & 3;
        break;
      }
      case 5:
        this.latchAddress(this.bgPatternAddr());
        break;
      case 6:
        this.ptLowByte = this.fetch(this.bgPatternAddr());
        break;
      case 7:
        this.latchAddress(this.bgPatternAddr() + 8);
        break;
      case 0:
        this.ptHighByte = this.fetch(this.bgPatternAddr() + 8);
        // Tile boundary: reload shifter low halves & step coarse X.
        // タイルの境目。シフトレジスタの下位半分を入れ直し、coarse X を 1 つ
        // 進める。
        this.bgShiftLo = (this.bgShiftLo & 0xff00) | this.ptLowByte;
        this.bgShiftHi = (this.bgShiftHi & 0xff00) | this.ptHighByte;
        this.atLatchLo = this.atBits & 1;
        this.atLatchHi = (this.atBits >> 1) & 1;
        this.incCoarseX();
        break;
    }
  }

  // ==========================================================================
  // Secondary OAM's address counter
  // セカンダリ OAM のアドレスカウンタ
  // ==========================================================================

  private stepOam2(): void {
    if (this.oam2Full) return;
    this.oam2Addr = (this.oam2Addr + 1) & 31;
    if (this.oam2Addr === 0) this.oam2Full = true;
  }

  private resetOam2(): void {
    this.oam2Reset = false;
    this.oam2Addr = 0;
    this.oam2Full = false;
  }

  /**
   * The first dot after a blank, where OAM corruption can happen.
   *
   * OAM is a grid of 32 rows with 9 bytes each: 8 of primary OAM and 1 of
   * secondary. An access puts the contents of a whole row on the column wires.
   * While blank, the chip keeps reading the row OAMADDR points at. If rendering
   * resumes on a dot that uses secondary OAM, the row changes in the middle of
   * an access, and the column wires, still charged with the old row, overwrite
   * the new one. Normally both addresses are 0 by then, and row 0 is copied
   * onto itself.
   *
   * 描画が再開して最初のドット。ここで OAM の内容が壊れることがある（OAM
   * corruption）。
   *
   * OAM は 32 行×9 バイトの格子で、9 バイトのうち 8 バイトがプライマリ OAM、1
   * バイトがセカンダリ OAM に当たる。アクセスすると、1 行分の内容がすべて列の
   * 配線に出る。描画が止まっている間、チップは OAMADDR の指す行を読み続けて
   * いる。セカンダリ OAM を使うドットで描画が再開すると、アクセスの途中で行が
   * 切り替わる。列の配線には前の行の電荷が残っているので、それが新しい行を
   * 上書きしてしまう。普通はこの時点でどちらのアドレスも 0 になっていて、行 0
   * が自分自身に上書きされるだけで済む。
   */
  private resumeRendering(visible: boolean, dot: number): void {
    this.wasBlank = false;
    const readsPrimary = visible && dot >= 65 && dot <= 256 && (dot & 1) !== 0;
    if (readsPrimary) return;
    const from = this.oamAddr >> 3;
    const to = this.oam2Addr;
    if (from !== to) {
      this.oam.copyWithin(to << 3, from << 3, (from << 3) + 8);
      this.secondaryOam[to] = this.secondaryOam[from];
    }
    this.oamBuffer = this.secondaryOam[to];
  }

  // ==========================================================================
  // Sprite output units
  // スプライト出力ユニット
  // ==========================================================================

  /**
   * Dot 339 tells the units to start counting, and the signal takes two more
   * dots to arrive: normally dot 0, just in time. After the odd-frame skip it
   * arrives a dot late, so a unit that was still active shows its first pixel
   * at x=0. (Lines before 0 have no sprites to show, except under the
   * circumstances in AccuracyCoin's "Sprites On Scanline 0".)
   *
   * ドット 339 で、ユニットにカウント開始の信号が出る。届くまでにあと 2 ドット
   * かかるので、普通はドット 0 になり、ちょうど間に合う。奇数フレームでドットを
   * 飛ばした後は 1 ドット遅れて届くため、まだ動作中だったユニットは最初の
   * ピクセルを x=0 に出す（走査線 0 より前には、表示するスプライトがない。例外
   * は、AccuracyCoin の"Sprites On Scanline 0"にあるような状況）。
   */
  private startSpritesSoon(dot: number): void {
    if (--this.sprStartDelay !== 0) return;
    this.settleSprites();
    this.sprCounting = 0xff;
    this.scheduleSprites();
    // Arriving late, on dot 1, it still catches that dot's count.
    // 遅れてドット 1 に届いた場合も、そのドットのカウントには間に合う。
    if (dot === 1 && this.sprCounting !== 0) this.countSprites();
  }

  /** One dot off every X counter that is counting.
   *  カウント中の X カウンタを、すべて 1 ドット分減らす。 */
  private countSprites(): void {
    if (--this.sprWait === 0) {
      this.settleSprites();
      this.scheduleSprites();
    }
  }

  /** Bring sprX up to date with the dots counted since scheduleSprites().
   *  scheduleSprites()の後に数えたドットを、sprX に反映する。 */
  private settleSprites(): void {
    const passed = this.sprSpan - this.sprWait;
    if (passed === 0) return;
    for (let u = 0; u < 8; u++) {
      if ((this.sprCounting & (1 << u)) !== 0) this.sprX[u] -= passed;
    }
    this.sprSpan = this.sprWait;
  }

  /** Activate the units that reached 0 and find the next one due.
   *  0 になったユニットを動作中にし、次に動き出すユニットを探す。 */
  private scheduleSprites(): void {
    let next = 256;
    for (let u = 0; u < 8; u++) {
      const bit = 1 << u;
      if ((this.sprCounting & bit) === 0) continue;
      if (this.sprX[u] === 0) this.sprCounting &= ~bit;
      else if (this.sprX[u] < next) next = this.sprX[u];
    }
    this.sprWait = this.sprSpan = this.sprCounting === 0 ? 0 : next;
    this.updateLiveSprites();
  }

  private updateLiveSprites(): void {
    let live = 0;
    for (let u = 0; u < 8; u++) {
      if ((this.sprLo[u] | this.sprHi[u]) !== 0) live |= 1 << u;
    }
    this.sprLive = live & ~this.sprCounting;
  }

  // ==========================================================================
  // Pixel composition
  // ピクセルの合成
  // ==========================================================================

  private emitPixel(line: number, x: number): void {
    // Background pixel from the shifters: bit 15-fineX, before this dot's
    // shift.
    // シフトレジスタから取り出す背景のピクセル。このドットのシフトをする前の、
    // ビット 15-fineX。
    let bgPix = 0;
    let bgPal = 0;
    if (this.showBg && (x >= 8 || this.showBgLeft)) {
      const shift = 15 - this.x;
      bgPix =
        ((this.bgShiftLo >> shift) & 1) | (((this.bgShiftHi >> shift) & 1) << 1);
      if (bgPix !== 0) {
        const aShift = 7 - this.x;
        bgPal =
          ((this.atShiftLo >> aShift) & 1) |
          (((this.atShiftHi >> aShift) & 1) << 1);
      }
    }

    // First opaque sprite pixel wins (units are in OAM priority order), but
    // every active unit shifts.
    // 最初に見つかった不透明なスプライトのピクセルを使う（ユニットは OAM の優先
    // 順位の順に並んでいる）。ただし、シフトは動作中のすべてのユニットで
    // 起きる。
    let sprPix = 0;
    let sprPal = 0;
    let sprBehind = false;
    let sprZero = false;
    if (this.sprLive !== 0) {
      const shown = this.showSpr && (x >= 8 || this.showSprLeft);
      for (let u = 0; u < 8; u++) {
        if ((this.sprLive & (1 << u)) === 0) continue;
        const lo = this.sprLo[u];
        const hi = this.sprHi[u];
        const p = (lo >> 7) | ((hi >> 7) << 1);
        this.sprLo[u] = lo << 1;
        this.sprHi[u] = hi << 1;
        if (((lo | hi) & 0x7f) === 0) this.sprLive &= ~(1 << u);
        if (p === 0 || sprPix !== 0 || !shown) continue;
        sprPix = p;
        sprPal = this.sprAttr[u] & 3;
        sprBehind = (this.sprAttr[u] & 0x20) !== 0;
        sprZero = u === 0 && this.sprite0InLine;
      }
    }

    // Sprite 0 hit: an opaque pixel of sprite 0 over an opaque background
    // pixel. It never happens at x=255 (a quirk of the pipeline) or in a left
    // column that is clipped, and the flag is set once per frame.
    // スプライト 0 ヒット。スプライト 0 の不透明なピクセルが、背景の不透明な
    // ピクセルに重なると起きる。x=255（パイプラインの癖）と、クリップされた左端
    // の列では起きない。フラグが立つのは 1 フレームに 1 回。
    if (sprZero && bgPix !== 0 && x !== 255 && !this.sprite0Hit) {
      this.flagsNext |= 0x40;
      this.inFlight = true;
    }

    let palAddr: number;
    if (bgPix === 0 && sprPix === 0) palAddr = 0;
    else if (bgPix === 0) palAddr = 0x10 | (sprPal << 2) | sprPix;
    else if (sprPix === 0) palAddr = (bgPal << 2) | bgPix;
    else if (sprBehind) palAddr = (bgPal << 2) | bgPix;
    else palAddr = 0x10 | (sprPal << 2) | sprPix;

    const color = this.paletteRam[palAddr] & (this.grayscale ? 0x30 : 0x3f);
    this.framebuffer[line * SCREEN_W + x] =
      PALETTE_ABGR[(this.emphasis << 6) | color];
  }

  private blankPixel(): number {
    // Background palette hack: with rendering off and v in $3F00-$3FFF, the
    // backdrop shows the color v points at.
    // background palette hack。描画がオフで、v が $3F00〜$3FFF を指していると、
    // 背景色の代わりに v が指す色が出る。
    const addr = this.v & 0x3fff;
    let idx = 0;
    if (addr >= 0x3f00) {
      idx = addr & 0x1f;
      if ((idx & 0x13) === 0x10) idx &= ~0x10;
    }
    const color = this.paletteRam[idx] & (this.grayscale ? 0x30 : 0x3f);
    return PALETTE_ABGR[(this.emphasis << 6) | color];
  }

  // ==========================================================================
  // Sprite evaluation (dots 65-256): the state machine, including its bug.
  // スプライト評価（ドット 65〜256）のステートマシン。不具合も再現する。
  // ==========================================================================

  private spriteHeight(): number {
    return this.sprite8x16 ? 16 : 8;
  }

  /** Is `y` a sprite's Y position that puts it on the line after this one?
   *  `y` は、この次の走査線にかかるスプライトの Y 位置か。 */
  private inRange(line: number, y: number): boolean {
    // The comparator only gets 8 bits of the line number, so the pre-render
    // line (261) counts as line 5.
    // 比較回路には走査線番号の 8 ビットしか入らないので、プリレンダーライン
    // （261）は走査線 5 として扱われる。
    const row = (line & 0xff) - y;
    return row >= 0 && row < this.spriteHeight();
  }

  private readOam(): number {
    const v = this.oam[this.oamAddr];
    // The attribute byte's unimplemented bits (2-4) read back as 0.
    // 属性バイトのうち、実装されていないビット（2〜4）は 0 と読める。
    return (this.oamAddr & 3) === 2 ? v & 0xe3 : v;
  }

  private evaluateSpritesDot(line: number, dot: number): void {
    if ((dot & 1) === 1) {
      // Odd dots read from primary OAM at the current address.
      // 奇数ドットでは、プライマリ OAM の現在のアドレスを読む。
      this.oamBuffer = this.readOam();
      return;
    }
    // Even dots write to secondary OAM. Once that is full or the search is
    // over, the writes turn into reads from it, so nothing is overwritten.
    // 偶数ドットではセカンダリ OAM に書き込む。満杯になるか検索が終わると、
    // 書き込みは読み出しに変わるので、何も上書きされない。
    const byte = this.oamBuffer;
    const inRange = this.inRange(line, byte);
    const wasFull = this.oam2Full;
    if (wasFull || this.evalDone) {
      this.oamBuffer = this.secondaryOam[this.oam2Addr];
    } else {
      this.secondaryOam[this.oam2Addr] = byte;
    }

    // Whichever sprite comes first counts as "sprite zero". That is OAM's
    // first one, unless the game moved OAMADDR since dot 320.
    // 最初に来たスプライトが「スプライト 0」として扱われる。ドット 320 の後に
    // ゲームが OAMADDR を動かしていない限り、OAM の先頭のスプライトになる。
    if (dot === 66) this.evalSprite0 = inRange;

    const at = this.oamAddr;
    if (this.evalCopy > 0) {
      // Copying bytes 1-3 of a sprite that matched. (After an overflow only
      // the addresses advance.)
      // 範囲内だったスプライトのバイト 1〜3 をコピーする（オーバーフローの後
      // は、アドレスが進むだけ）。
      if (!this.evalDone) this.stepOam2();
      this.oamAddr = (at + 1) & 0xff;
      if (at === 0xff) this.evalDone = true;
      // The comparator looks at the X byte too. If that is not "in range",
      // the address is rounded down to a whole sprite, which only makes a
      // difference if OAMADDR started out misaligned.
      // 比較回路は X のバイトも見ている。それが「範囲内」でなければ、アドレスは
      // スプライトの先頭に切り下げられる。結果が変わるのは、OAMADDR が最初から
      // スプライトの先頭とずれていた場合だけ。
      if (--this.evalCopy === 0 && !inRange) this.oamAddr &= 0xfc;
    } else if (this.evalDone) {
      // Nothing left to do. The address still moves through OAM, without
      // effect.
      // やることは残っていない。アドレスは OAM の中を進み続けるが、何も起き
      // ない。
      this.oamAddr = (at + 4) & 0xfc;
    } else if (inRange) {
      if (wasFull) {
        this.flagsNext |= 0x20; // the 9th sprite on the line / この走査線の 9 個目のスプライト
        this.inFlight = true;
        this.evalDone = true;
      } else {
        this.stepOam2();
        if (at === 0xff) this.evalDone = true;
      }
      this.evalCopy = 3;
      this.oamAddr = (at + 1) & 0xff;
    } else {
      if (wasFull) {
        // The overflow scan. A correct chip would go from sprite to sprite and
        // test the Y bytes. The real one also increments the byte index when a
        // test fails, so it moves diagonally through OAM and tests tile,
        // attribute and X bytes as if they were Y coordinates.
        // オーバーフローの検索。正しいチップなら、スプライトを 1 つずつ進んで Y
        // のバイトを調べるはず。実際のチップは、範囲外だったときにバイト位置も
        // 1 つ進めるので、OAM を斜めにたどり、タイル、属性、X のバイトを Y 座標
        // とみなして調べてしまう。
        this.oamAddr = ((at + 4) & 0xfc) | ((at + 1) & 3);
      } else {
        this.oamAddr = (at + 4) & 0xfc;
      }
      if (at >= 0xfc) this.evalDone = true; // that was the last sprite / 今のが最後のスプライト
    }
  }

  // ==========================================================================
  // Sprite fetches (dots 257-320: 8 units x 8 dots)
  // スプライトの読み込み（ドット 257〜320: 8 ユニット×8 ドット）
  // ==========================================================================

  private spriteFetchDot(line: number, dot: number): void {
    const unit = (dot - 257) >> 3;
    const phase = (dot - 257) & 7;

    // OAMADDR is forced to 0 throughout the sprite fetches. So it is normally 0
    // when a game starts its OAM DMA in vblank, and the copy begins at sprite
    // 0. If rendering was off, nothing has reset it, which is why games write 0
    // to $2003 before $4014 anyway.
    // スプライトの読み込みの間、OAMADDR はずっと 0 にされる。そのため、ゲームが
    // VBlank 中に OAM DMA を始めるときは普通 0 になっていて、コピーはスプライト
    // 0 から始まる。描画がオフだった場合は 0 に戻す回路が働いていないので、
    // ゲームは念のため、$4014 の前に $2003 に 0 を書く。
    this.oamAddr = 0;
    if (dot === 257) this.sprite0InLine = this.evalSprite0;

    // The sprite's four bytes leave secondary OAM one per dot, during the
    // first half of the slot.
    // スプライトの 4 バイトは、割り当てられた時間の前半に、1 ドットに 1 バイト
    // ずつセカンダリ OAM から出てくる。
    const byte = (this.oamBuffer = this.secondaryOam[this.oam2Addr]);
    if (phase < 3 || phase === 7) this.stepOam2();

    switch (phase) {
      // Nametable fetches whose results aren't used. They do appear on the bus,
      // and the MMC3 sees them.
      // 結果を使わないネームテーブルの読み込み。それでもバスには出るので、MMC3
      // からは見える。
      case 0:
        this.fetchY = byte;
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 1:
        this.fetchTile = byte;
        this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      case 2:
        this.sprAttr[unit] = byte;
        this.latchAddress(0x2000 | (this.v & 0x0fff));
        break;
      case 3:
        this.settleSprites();
        this.sprX[unit] = byte;
        if (this.sprCounting !== 0) this.scheduleSprites();
        this.fetch(0x2000 | (this.v & 0x0fff));
        break;
      // The first unit's pattern address goes out on dot 261: the moment
      // an MMC3 counts its scanline if sprites use the $1000 table.
      // 最初のユニットのパターンのアドレスは、ドット 261 で出る。スプライトが
      // $1000 のテーブルを使っていれば、MMC3 はこの瞬間に走査線を数える。
      case 4:
        this.latchAddress(this.spritePatternAddr(line, unit));
        break;
      case 5:
        this.sprLo[unit] = this.fetchSpritePattern(line, unit, 0);
        break;
      case 6:
        this.latchAddress(this.spritePatternAddr(line, unit) + 8);
        break;
      case 7:
        this.sprHi[unit] = this.fetchSpritePattern(line, unit, 8);
        this.updateLiveSprites();
        break;
    }
  }

  /**
   * The pattern address for one row of a sprite, with size and flips applied.
   * The read always happens, even for empty units (which fetch tile $FF),
   * because these address changes drive the MMC3's IRQ counter.
   *
   * スプライトの 1 行分のパターンのアドレス。サイズと反転を反映する。空の
   * ユニットでも必ず読み込む（その場合はタイル $FF）。このアドレスの変化が、
   * MMC3 の IRQ カウンタを動かすため。
   */
  private spritePatternAddr(line: number, unit: number): number {
    const tile = this.fetchTile;
    const h = this.spriteHeight();
    let row = ((line & 0xff) - this.fetchY) & (h - 1); // meaningless if empty / 空なら意味のない値
    if ((this.sprAttr[unit] & 0x80) !== 0) row = h - 1 - row; // vertical flip / 上下反転
    if (this.sprite8x16) {
      // 8x16: bit 0 of the tile index selects the pattern table; the
      // index proper is the even pair, bottom half = index+1.
      // 8x16: タイル番号のビット 0 でパターンテーブルを選ぶ。タイル自体は偶数
      // 番号から始まる 2 枚 1 組で、下半分は番号+1。
      return (
        ((tile & 1) << 12) | ((tile & 0xfe) << 4) | ((row & 8) << 1) | (row & 7)
      );
    }
    return (this.sprPatternHi ? 0x1000 : 0) | (tile << 4) | row;
  }

  private fetchSpritePattern(line: number, unit: number, plane: number): number {
    const pat = this.fetch(this.spritePatternAddr(line, unit) + plane);
    // Whether there is a sprite here at all is decided now, by comparing Y
    // once more: secondary OAM doesn't record how many it holds.
    // ここにスプライトがあるかどうかは、もう一度 Y を比べて今決める。セカンダリ
    // OAM には、何個入っているかの記録がない。
    if (!this.inRange(line, this.fetchY)) return 0;
    return (this.sprAttr[unit] & 0x40) !== 0 ? REVERSE[pat] : pat;
  }

  private attributeAddr(): number {
    return (
      0x23c0 |
      (this.v & 0x0c00) |
      ((this.v >> 4) & 0x38) |
      ((this.v >> 2) & 0x07)
    );
  }

  private bgPatternAddr(): number {
    return (
      (this.bgPatternHi ? 0x1000 : 0) | (this.ntByte << 4) | ((this.v >> 12) & 7)
    );
  }

  // ==========================================================================
  // Loopy increments
  // loopy の加算処理
  // ==========================================================================

  /** Step coarse X, wrapping into the neighboring nametable.
   *  coarse X を 1 つ進める。右端の次は、隣のネームテーブルに移る。 */
  private incCoarseX(): void {
    if ((this.v & 0x001f) === 31) {
      this.v = (this.v & ~0x001f) ^ 0x0400; // wrap + flip horizontal NT
                                            // 0 に戻し、横のネームテーブルを切り替える
    } else {
      this.v++;
    }
  }

  /**
   * Step fine Y, carrying into coarse Y. Row 29 is the last real tile row (30
   * rows x 8 = 240 lines); wrapping there flips the vertical nametable. Rows
   * 30/31 (the attribute area, reachable by writing v directly) wrap without
   * the flip, as on hardware.
   *
   * fine Y を 1 つ進め、桁上がりは coarse Y に入れる。実際のタイルの行は行 29
   * が最後で（30 行×8 = 240 ライン）、そこで折り返すと縦のネームテーブルが
   * 切り替わる。行 30/31（属性の領域。v に直接書けば届く）は、実機と同じよう
   * に、切り替えなしで折り返す。
   */
  private incY(): void {
    if ((this.v & 0x7000) !== 0x7000) {
      this.v += 0x1000;
    } else {
      this.v &= ~0x7000;
      let y = (this.v >> 5) & 0x1f;
      if (y === 29) {
        y = 0;
        this.v ^= 0x0800;
      } else if (y === 31) {
        y = 0;
      } else {
        y++;
      }
      this.v = (this.v & ~0x03e0) | (y << 5);
    }
  }

  /** Soft reset (RESET button): the control, mask and scroll latches are
   *  cleared, but VRAM, OAM, palettes and even v survive. Some screens shown
   *  after a warm boot rely on what is left in video memory.
   *  ソフトリセット（RESET ボタン）。コントロール、マスク、スクロールのラッチは
   *  消えるが、VRAM、OAM、パレット、それに v も残る。リセット後の画面には、
   *  ビデオメモリに残った内容を利用するものがある。 */
  reset(): void {
    this.nmiEnable = false;
    this.sprite8x16 = false;
    this.bgPatternHi = false;
    this.sprPatternHi = false;
    this.vramIncrement32 = false;
    this.grayscale = false;
    this.showBgLeft = false;
    this.showSprLeft = false;
    this.showBg = false;
    this.showSpr = false;
    this.emphasis = 0;
    this.inFlight = false;
    this.flagsNext = this.maskDelay = this.vCopyDelay = this.dataReads = this.dataWrites = 0;
    this.rendering = false;
    this.w = false;
    this.t = 0;
    this.x = 0;
    this.readBuffer = 0;
    this.oddFrame = false;
    this.dot = POWER_ON_DOT;
    this.scanline = 0;
  }

  /** Level of the NMI output pin: the VBL flag AND the enable bit. The CPU
   *  looks for its edge every cycle.
   *  NMI 出力ピンのレベル。VBL フラグと許可ビットの AND。CPU は毎サイクル、その
   *  エッジを調べる。 */
  nmiLine(): boolean {
    return this.nmiEnable && this.vblankFlag;
  }

  // ==========================================================================
  // PPU bus with A12 watching
  // PPU のバスと A12 の監視
  // ==========================================================================

  /**
   * First dot of a fetch: the address goes out, and the latch keeps its low
   * half. The cart can watch address line A12 here (MMC3's scanline counter).
   *
   * 読み込みの 1 ドット目。アドレスが出て、その下位半分をラッチが保持する。
   * カートリッジは、ここでアドレス線 A12 を監視できる（MMC3 の走査線
   * カウンタ）。
   */
  private latchAddress(addr: number): void {
    this.watchA12(addr);
    if (this.refilling) {
      // A $2007 refill reads on this same dot, so the shared pins carry data
      // while the latch is open, and the latch keeps that instead of the
      // address. (On the chip the two influence each other; this is the outcome
      // when the data settles.) The rest of this fetch then reads from the
      // wrong address.
      // $2007 の補充も、この同じドットで読み込む。ラッチが開いている間、共用の
      // ピンにはデータが出ているので、ラッチはアドレスではなくデータを保持する
      // （チップ上では両者が互いに影響し合う。ここで使うのは、データが落ち着い
      // たときの結果）。そのため、この読み込みの残りは誤ったアドレスから読む。
      this.addrLatch = this.adData;
      this.adData = this.busRead((addr & 0x3f00) | this.addrLatch);
    } else {
      this.addrLatch = addr & 0xff;
    }
  }

  /** Second dot: read. Only the upper address lines are still `addr`'s.
   *  2 ドット目: 読み込む。`addr` の値が残っているのは、上位のアドレス線だけ。 */
  private fetch(addr: number): number {
    return (this.adData = this.busRead((addr & 0x3f00) | this.addrLatch));
  }

  private watchA12(addr: number): void {
    const a12 = (addr >> 12) & 1;
    if (a12 === 1 && this.prevA12 === 0) {
      if (this.dotClock - this.a12FellAt >= A12_FILTER_DOTS) {
        this.mapper.notifyA12Rise();
      }
    } else if (a12 === 0 && this.prevA12 === 1) {
      this.a12FellAt = this.dotClock;
    }
    this.prevA12 = a12;
  }

  private busRead(addr: number): number {
    // $3000-$3EFF mirrors $2000-$2EFF.
    // $3000〜$3EFF は $2000〜$2EFF のミラー。
    return this.mapper.ppuRead(addr < 0x3000 ? addr : addr & 0x2fff);
  }

  private busWrite(addr: number, value: number): void {
    this.mapper.ppuWrite(addr < 0x3000 ? addr : addr & 0x2fff, value);
  }

  private readPalette(addr: number): number {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10; // $3F10/14/18/1C → $3F00/04/08/0C
    const vRaw = this.paletteRam[i];
    return this.grayscale ? vRaw & 0x30 : vRaw;
  }

  private writePalette(addr: number, value: number): void {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10;
    this.paletteRam[i] = value & 0x3f;
  }

  // ==========================================================================
  // Register interface ($2000-$2007, index = addr & 7)
  // レジスタの読み書き（$2000〜$2007、番号 = addr & 7）
  // ==========================================================================

  /**
   * A $2002 read starts. The VBL flag is sampled now and cleared; the other
   * bits are read when the cycle ends, a dot later (readRegister). In between
   * the flag can't be set, which is how a read just before v-blank makes the
   * game miss it.
   *
   * $2002 の読み出しの始まり。VBL フラグはここで取り込んで消す。ほかのビット
   * は、1 ドット後、サイクルの終わりに読む（readRegister）。その間はフラグが立
   * たない。VBlank の直前に $2002 を読んだゲームが VBlank を見逃すのは、この
   * ため。
   */
  beginStatusRead(): void {
    this.statusVbl = this.vblankFlag ? 0x80 : 0;
    this.vblankFlag = false;
    this.statusRead = true;
  }

  readRegister(reg: number): number {
    switch (reg) {
      case 2: {
        // PPUSTATUS. Besides clearing the VBL flag, reading resets the
        // $2005/$2006 write toggle.
        // PPUSTATUS。読むと VBL フラグが消えるほか、$2005/$2006 の書き込みの
        // 順番（w）も 1 回目に戻る。
        const flags =
          this.statusVbl |
          (this.sprite0Hit ? 0x40 : 0) |
          (this.spriteOverflow ? 0x20 : 0);
        this.statusRead = false;
        this.w = false;
        // Only bits 7-5 are driven; bits 4-0 come from the (decaying) open bus.
        // 出力されるのはビット 7〜5 だけ。ビット 4〜0 には、（減衰していく）
        // オープンバスの値が見える。
        this.ioBusDrive(0xe0, flags);
        return flags | (this.ioBusRead() & 0x1f);
      }
      case 4: {
        // OAMDATA. While rendering, OAM is busy, and the read shows whatever
        // byte is passing through.
        // OAMDATA。描画中は OAM が使われているので、そのとき通っているバイトが
        // 見える。
        const v = this.rendering ? this.oamBuffer : this.readOam();
        this.ioBusDrive(0xff, v);
        return v;
      }
      case 7: {
        // PPUDATA. VRAM is too slow to answer within the same cycle, so the PPU
        // returns the buffered result of the previous access and then refills
        // the buffer. Palette RAM is the exception: it sits inside the PPU and
        // answers immediately. The buffer is refilled then too, with the
        // nametable byte that has the same address on the bus (the $2Fxx
        // "underneath"). The refill follows a few dots after the read:
        // landRegisterEffects().
        // PPUDATA。VRAM は遅く、同じサイクルのうちに値を返せない。そこで PPU
        // は、前回のアクセスの結果をバッファから返し、その後でバッファを補充
        // する。例外はパレット RAM で、PPU の中にあるため、すぐに値が返る。その
        // ときもバッファは補充され、バス上で同じアドレスにあるネームテーブルの
        // バイト（「下に隠れた」$2Fxx）が入る。補充は読み出しの数ドット後に
        // 起きる（landRegisterEffects()）。
        const addr = this.v & 0x3fff;
        let value: number;
        if (addr >= 0x3f00 && !this.rendering) {
          // Palette entries are 6 bits: only 5-0 are driven, 7-6 float.
          // パレットの値は 6 ビット。出力されるのはビット 5〜0 だけで、7〜6 は
          // オープンバスの値になる。
          value = this.readPalette(addr) | (this.ioBusRead() & 0xc0);
          this.ioBusDrive(0x3f, value);
        } else {
          value = this.readBuffer;
          this.ioBusDrive(0xff, value);
        }
        this.dataReads |= 1 << DATA_DELAY;
        this.inFlight = true;
        return value;
      }
      default:
        // Write-only registers: the CPU sees whatever charge remains.
        // 書き込み専用のレジスタ。CPU には、バスに残っている電荷がそのまま
        // 見える。
        return this.ioBusRead();
    }
  }

  writeRegister(reg: number, value: number): void {
    this.ioBusDrive(0xff, value);
    switch (reg) {
      case 0: {
        // PPUCTRL. Bits 0-1 select the nametable. They go into t, which holds
        // the prepared scroll position, and not directly into v.
        //
        // About the NMI: enabling bit 7 while the VBL flag is already set
        // raises the NMI line immediately, and disabling it close to the moment
        // the flag is set suppresses the NMI. This needs no special code,
        // because the CPU samples nmiLine() every cycle and detects the edge.
        //
        // PPUCTRL。ビット 0〜1 でネームテーブルを選ぶ。この値は直接 v には入ら
        // ず、次のスクロール位置を用意しておく t に入る。
        //
        // NMI について。VBL フラグが立っているときにビット 7 を 1 にすると、NMI
        // 線はすぐにアサートされる。フラグが立つ瞬間の近くで 0 にすると、NMI は
        // 起きない。CPU が毎サイクル nmiLine()を調べてエッジを検出するので、
        // 特別なコードはいらない。
        this.nmiEnable = (value & 0x80) !== 0;
        this.sprite8x16 = (value & 0x20) !== 0;
        this.bgPatternHi = (value & 0x10) !== 0;
        this.sprPatternHi = (value & 0x08) !== 0;
        this.vramIncrement32 = (value & 0x04) !== 0;
        this.t = (this.t & ~0x0c00) | ((value & 3) << 10);
        break;
      }
      case 1:
        this.maskNext = value;
        this.maskDelay = MASK_DELAY;
        this.inFlight = true;
        break;
      case 3:
        this.oamAddr = value;
        break;
      case 4:
        // OAMDATA write. While rendering, OAM is busy: the byte is lost and
        // OAMADDR moves on to the next sprite.
        // OAMDATA への書き込み。描画中は OAM が使われているので、バイトは失
        // われ、OAMADDR は次のスプライトに進む。
        if (this.rendering) {
          this.oamAddr = (this.oamAddr + 4) & 0xfc;
        } else {
          this.oam[this.oamAddr] = value;
          this.oamAddr = (this.oamAddr + 1) & 0xff;
        }
        break;
      case 5:
        // PPUSCROLL: two writes, told apart by the shared w toggle.
        // PPUSCROLL。2 回に分けて書き込む。何回目かは、共用の w で見分ける。
        if (!this.w) {
          // First: coarse X into t, fine X into x.
          // 1 回目: coarse X を t に、fine X を x に入れる。
          this.t = (this.t & ~0x001f) | (value >> 3);
          this.x = value & 7;
        } else {
          // Second: fine Y (bits 12-14) and coarse Y (bits 5-9).
          // 2 回目: fine Y（ビット 12〜14）と coarse Y（ビット 5〜9）。
          this.t =
            (this.t & ~0x73e0) | ((value & 7) << 12) | ((value & 0xf8) << 2);
        }
        this.w = !this.w;
        break;
      case 6:
        // PPUADDR: the high byte, then the low byte. The high write clears bit
        // 14 (the address has 14 bits on the bus). The low write copies t into
        // v, which is also why writing $2006 mid-frame moves the scroll.
        // PPUADDR。上位バイト、下位バイトの順に書く。上位の書き込みはビット 14
        // を消す（バス上のアドレスは 14 ビット）。下位の書き込みで t が v に
        // コピーされる。フレームの途中で $2006 に書くとスクロール位置が動くの
        // も、このため。
        if (!this.w) {
          this.t = (this.t & 0x00ff) | ((value & 0x3f) << 8);
        } else {
          this.t = (this.t & 0x7f00) | value;
          this.vCopyDelay = V_COPY_DELAY;
          this.inFlight = true;
        }
        this.w = !this.w;
        break;
      case 7:
        this.dataWrites |= 1 << DATA_DELAY;
        this.inFlight = true;
        break;
    }
  }

  /**
   * Step v after a $2007 access: +1 (across) or +32 (down). While rendering is
   * active, the access triggers both loopy increments at once instead, because
   * it goes through the address logic that rendering uses. This is a glitch of
   * the hardware, and a few games use it for raster effects.
   *
   * $2007 へのアクセスの後に v を進める。+1（右へ）か+32（下へ）。描画中は、
   * 代わりに loopy の 2 つの加算（X と Y）が同時に起きる。描画用のアドレス回路
   * をそのまま通るために起きるハードウェアの不具合で、ラスター効果に利用する
   * ゲームも少しある。
   */
  private incrementV(): void {
    if (this.rendering) {
      this.incCoarseX();
      this.incY();
    } else {
      this.v = (this.v + (this.vramIncrement32 ? 32 : 1)) & 0x7fff;
    }
  }

  // ==========================================================================
  // Savestate
  // ステートセーブ
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.u16(this.dot);
    w.u16(this.scanline);
    w.u32(this.frame);
    w.bool(this.oddFrame);
    w.f64(this.dotClock);
    w.u8(
      (this.nmiEnable ? 0x80 : 0) |
        (this.sprite8x16 ? 0x20 : 0) |
        (this.bgPatternHi ? 0x10 : 0) |
        (this.sprPatternHi ? 0x08 : 0) |
        (this.vramIncrement32 ? 0x04 : 0),
    );
    w.u8(
      (this.emphasis << 5) |
        (this.showSpr ? 0x10 : 0) |
        (this.showBg ? 0x08 : 0) |
        (this.showSprLeft ? 0x04 : 0) |
        (this.showBgLeft ? 0x02 : 0) |
        (this.grayscale ? 0x01 : 0),
    );
    w.u8(
      (this.vblankFlag ? 0x80 : 0) |
        (this.sprite0Hit ? 0x40 : 0) |
        (this.spriteOverflow ? 0x20 : 0),
    );
    w.u16(this.v);
    w.u16(this.t);
    w.u8(this.x);
    w.bool(this.w);
    w.u8(this.readBuffer);
    w.u8(this.ntByte);
    w.u8(this.atBits);
    w.u8(this.ptLowByte);
    w.u8(this.ptHighByte);
    w.u16(this.bgShiftLo);
    w.u16(this.bgShiftHi);
    w.u8(this.atShiftLo);
    w.u8(this.atShiftHi);
    w.u8(this.atLatchLo);
    w.u8(this.atLatchHi);
    w.bytes(this.oam);
    w.u8(this.oamAddr);
    w.bytes(this.secondaryOam);
    w.u8(this.flagsNext);
    w.u8(this.maskDelay);
    w.u8(this.maskNext);
    w.u8(this.vCopyDelay);
    w.u8(this.dataReads);
    w.u8(this.dataWrites);
    w.bool(this.wasBlank);
    w.u8(this.addrLatch);
    w.u8(this.adData);
    w.u8(this.oam2Addr);
    w.bool(this.oam2Full);
    w.bool(this.oam2Reset);
    w.u8(this.oamBuffer);
    w.u8(this.evalCopy);
    w.bool(this.evalDone);
    w.bool(this.evalSprite0);
    w.bytes(this.sprLo);
    w.bytes(this.sprHi);
    w.bytes(this.sprAttr);
    w.i32s(this.sprX);
    w.u8(this.sprCounting);
    w.u8(this.sprLive);
    w.u16(this.sprWait);
    w.u16(this.sprSpan);
    w.u8(this.sprStartDelay);
    w.bool(this.sprite0InLine);
    w.u8(this.fetchY);
    w.u8(this.fetchTile);
    w.bytes(this.paletteRam);
    w.u8(this.ioBus);
    for (let b = 0; b < 8; b++) w.f64(this.ioBusStamp[b]);
    w.u8(this.prevA12);
    w.f64(this.a12FellAt);
  }

  loadState(r: StateReader): void {
    this.dot = r.u16();
    this.scanline = r.u16();
    this.frame = r.u32();
    this.oddFrame = r.bool();
    this.dotClock = r.f64();
    const ctrl = r.u8();
    this.nmiEnable = (ctrl & 0x80) !== 0;
    this.sprite8x16 = (ctrl & 0x20) !== 0;
    this.bgPatternHi = (ctrl & 0x10) !== 0;
    this.sprPatternHi = (ctrl & 0x08) !== 0;
    this.vramIncrement32 = (ctrl & 0x04) !== 0;
    const mask = r.u8();
    this.emphasis = mask >> 5;
    this.showSpr = (mask & 0x10) !== 0;
    this.showBg = (mask & 0x08) !== 0;
    this.showSprLeft = (mask & 0x04) !== 0;
    this.showBgLeft = (mask & 0x02) !== 0;
    this.grayscale = (mask & 0x01) !== 0;
    const status = r.u8();
    this.vblankFlag = (status & 0x80) !== 0;
    this.sprite0Hit = (status & 0x40) !== 0;
    this.spriteOverflow = (status & 0x20) !== 0;
    this.v = r.u16();
    this.t = r.u16();
    this.x = r.u8();
    this.w = r.bool();
    this.readBuffer = r.u8();
    this.ntByte = r.u8();
    this.atBits = r.u8();
    this.ptLowByte = r.u8();
    this.ptHighByte = r.u8();
    this.bgShiftLo = r.u16();
    this.bgShiftHi = r.u16();
    this.atShiftLo = r.u8();
    this.atShiftHi = r.u8();
    this.atLatchLo = r.u8();
    this.atLatchHi = r.u8();
    r.bytes(this.oam);
    this.oamAddr = r.u8();
    r.bytes(this.secondaryOam);
    this.flagsNext = r.u8();
    this.maskDelay = r.u8();
    this.maskNext = r.u8();
    this.vCopyDelay = r.u8();
    this.dataReads = r.u8();
    this.dataWrites = r.u8();
    this.wasBlank = r.bool();
    this.addrLatch = r.u8();
    this.adData = r.u8();
    this.oam2Addr = r.u8();
    this.oam2Full = r.bool();
    this.oam2Reset = r.bool();
    this.oamBuffer = r.u8();
    this.evalCopy = r.u8();
    this.evalDone = r.bool();
    this.evalSprite0 = r.bool();
    r.bytes(this.sprLo);
    r.bytes(this.sprHi);
    r.bytes(this.sprAttr);
    r.i32s(this.sprX);
    this.sprCounting = r.u8();
    this.sprLive = r.u8();
    this.sprWait = r.u16();
    this.sprSpan = r.u16();
    this.sprStartDelay = r.u8();
    this.sprite0InLine = r.bool();
    this.fetchY = r.u8();
    this.fetchTile = r.u8();
    this.inFlight =
      (this.flagsNext |
        this.maskDelay |
        this.vCopyDelay |
        this.dataReads |
        this.dataWrites) !==
      0;
    this.updateRendering();
    r.bytes(this.paletteRam);
    this.ioBus = r.u8();
    for (let b = 0; b < 8; b++) this.ioBusStamp[b] = r.f64();
    this.prevA12 = r.u8();
    this.a12FellAt = r.f64();
  }
}
