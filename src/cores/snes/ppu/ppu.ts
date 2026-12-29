/**
 * The S-PPU (a pair of chips, 5C77 and 5C78), the SNES's picture processor.
 *
 * The NES PPU has one background and picks between it and the sprites. The
 * S-PPU combines many more sources. Up to four background layers (2/4/8 bpp,
 * depending on the mode) and a layer of 128 sprites each produce a pixel, and a
 * priority table for each mode decides how they are stacked. Two windows can
 * mask any layer, combined by boolean operations. The result is two screens,
 * "main" and "sub", and color math adds one to the other or subtracts it, pixel
 * by pixel. The console's transparency, glow and shadow effects are made this
 * way. Mode 7 replaces the tile layers with a 1024x1024 map that goes through
 * an affine transformation, as in the floor of racing games.
 *
 * == Rendering model ==
 *
 * One scanline at a time: the bus calls renderLine(v) when a visible line
 * begins, after the HDMA writes of the previous line have arrived. Games are
 * written for this granularity (HDMA gradients, raster scrolls). Register
 * writes in the middle of a line only show on the next line. They are very rare
 * on the SNES, because the CPU is too slow for them.
 *
 * Resolution: 256x224 progressive, which most games use. The hires modes 5/6
 * and interlace are rendered as a 256-wide approximation (see "What is missing"
 * in ../README.md).
 *
 * S-PPU（5C77 と 5C78 の 2 チップ）。SNES（スーパーファミコン）の画像処理
 * チップ。
 *
 * NES の PPU は、1 枚の背景とスプライトのどちらかを選ぶだけだった。S-PPU は
 * もっと多くのものを重ね合わせる。最大 4 枚の背景レイヤー（モードによって 2/4/8
 * bpp）と、128 個のスプライトのレイヤーがそれぞれピクセルを出し、モードごとの
 * 優先順位の表で重なり方が決まる。2 つのウィンドウは、論理演算で組み合わせて、
 * どのレイヤーでも隠せる。結果は「メイン」と「サブ」の 2 枚の画面になり、カラー
 * 演算が 1 ピクセルごとに両者を足したり引いたりする。半透明、光、影の表現はどれ
 * もこの仕組みで作られている。モード 7 では、タイルのレイヤーの代わりに、
 * アフィン変換した 1024x1024 のマップを表示する。レースゲームの路面がその例で
 * ある。
 *
 * == 描画のモデル ==
 *
 * 走査線を 1 本ずつまとめて描く。表示される走査線が始まるたびに、バスが
 * renderLine(v)を呼ぶ。このとき、前の走査線の HDMA の書き込みはもう済んでいる。
 * ゲームはこの単位を前提に作られている（HDMA によるグラデーションや
 * ラスタースクロール）。走査線の途中で書き換えたレジスタは、次の走査線から反映
 * される。SNES の CPU はそうした書き換えをするには遅いので、使われることは非常
 * にまれである。
 *
 * 解像度は 256x224 のプログレッシブで、ほとんどのゲームがこれを使う。高解像度の
 * モード 5/6 とインターレースは、横 256 ピクセルの近似で描く（../README.ja.md
 * の「未対応のもの」を参照）。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";

const W = 256;
const H = 224;

/**
 * Per-mode BG bit depths (0 = layer absent).
 *
 * Bits per pixel decide how many colors a tile can use: 2 bpp gives 4, 4 bpp
 * 16, 8 bpp 256 (color 0 is always transparent). The video memory bandwidth is
 * fixed, so a mode offers either many simple layers or few colorful ones. "opt"
 * is offset-per-tile, where BG3's map gives every column its own scroll;
 * composeBgLayer() doesn't implement that.
 *
 * モードごとの背景のビット数（0 = そのレイヤーはない）。
 *
 * 1 ピクセルのビット数で、1 つのタイルに使える色の数が決まる。2 bpp なら 4 色、
 * 4 bpp なら 16 色、8 bpp なら 256 色（色 0 は常に透明）。ビデオメモリの帯域は
 * 決まっているので、各モードは「単純なレイヤーを多く」か「色数の多いレイヤーを
 * 少なく」のどちらかになる。"opt"はオフセットパータイル（offset-per-tile）で、
 * BG3 のマップが列ごとに別々のスクロール量を与える。composeBgLayer()はこれを
 * 実装していない。
 */
const MODE_BPP: readonly (readonly number[])[] = [
  [2, 2, 2, 2], // mode 0 / モード 0
  [4, 4, 2, 0], // mode 1 / モード 1
  [4, 4, 0, 0], // mode 2 (+opt) / モード 2（+opt）
  [8, 4, 0, 0], // mode 3 / モード 3
  [8, 2, 0, 0], // mode 4 (+opt) / モード 4（+opt）
  [4, 2, 0, 0], // mode 5 (hires) / モード 5（高解像度）
  [4, 0, 0, 0], // mode 6 (hires+opt) / モード 6（高解像度+opt）
  [8, 0, 0, 0], // mode 7 (affine) / モード 7（アフィン変換）
];

/**
 * Sprite size pairs per OBSEL bits 5-7: [small, large] in pixels.
 *
 * All sprites on screen choose between two sizes. The last two entries are
 * undocumented rectangles on hardware (16x32 with 32x64, and 16x32 with
 * 32x32), approximated here by squares.
 *
 * OBSEL のビット 5〜7 で決まるスプライトのサイズの組: [小, 大]、ピクセル単位。
 *
 * 画面上のスプライトは、すべてこの 2 種類のサイズのどちらかになる。最後の 2 つ
 * の組は、ハードウェアでは資料にない長方形になる（16x32 と 32x64、16x32 と
 * 32x32）。ここでは正方形で近似している。
 */
const OBJ_SIZES: readonly (readonly [number, number])[] = [
  [8, 16], [8, 32], [8, 64], [16, 32],
  [16, 64], [32, 64], [16, 32], [16, 32],
];

/** Brightness 0-15 × 5-bit channel → 8-bit output. 0 is fully black on
 *  hardware; 15 is unattenuated.
 *  明るさ 0〜15 × 5 ビットのチャンネル → 8 ビットの出力。ハードウェアでは 0 は
 *  完全な黒、15 は減衰なし。 */
const LEVELS = new Uint8Array(16 * 32);
for (let b = 0; b < 16; b++) {
  for (let c = 0; c < 32; c++) LEVELS[b * 32 + c] = Math.round(c * 8.225 * (b / 15));
}

/**
 * Three memories describe the picture: VRAM holds tiles and tile maps, OAM
 * the 128 sprites, CGRAM the 256 colors. The CPU can only reach them through
 * the registers below.
 *
 * 画面は 3 つのメモリで表される。VRAM はタイルとタイルマップ、OAM は 128 個の
 * スプライト、CGRAM は 256 色を持つ。CPU からは、下のレジスタを通してしか触れ
 * ない。
 */
export class SPpu {
  readonly vram = new Uint16Array(0x8000); // 32K words / 32K ワード
  // 4 bytes per sprite (x, y, tile, attributes), then a small second table
  // with 2 more bits for each: bit 8 of x, and the size.
  // スプライト 1 つにつき 4 バイト（x、y、タイル、属性）。そのあとに、それぞれ
  // 2 ビットを加える小さな 2 つ目の表がある。x のビット 8 とサイズである。
  readonly oam = new Uint8Array(544);
  // 15-bit colors: 5 bits each of blue, green and red, red lowest.
  // Backgrounds use the lower half in most modes, sprites the upper half.
  // 15 ビットの色。青、緑、赤がそれぞれ 5 ビットで、赤が最下位。ほとんどの
  // モードで、背景は前半を、スプライトは後半を使う。
  readonly cgram = new Uint16Array(256);

  readonly framebuffer: Uint32Array;

  // ---- registers / レジスタ ------------------------------------------------
  forceBlank = true;
  brightness = 0;
  private objSel = 0;
  private oamAddrReload = 0;
  private oamAddr = 0; // byte address 0-543 / バイト単位のアドレス 0〜543
  private oamLatch = 0;
  private bgMode = 0;
  private bg3Priority = false;
  /** Last byte written to $211C, which is the multiplier for $2134-6.
   *  $211C に最後に書かれたバイト。$2134-6 の乗数になる。 */
  private m7bLatest = 0;
  private bigTiles = 0; // BGMODE bits 4-7 / BGMODE のビット 4〜7
  private mosaic = 0;
  private bgSc = new Uint8Array(4); // tilemap base/size / タイルマップの先頭とサイズ
  private bgNba = new Uint8Array(4); // chr base / タイルデータ（chr）の先頭
  private hofs = new Int32Array(4);
  private vofs = new Int32Array(4);
  private scrollPrev = 0;
  private scrollPrev2 = 0;
  // VRAM port: how the address advances, the address, and the word read ahead
  // for the next read.
  // VRAM ポート: アドレスの進め方、アドレス、次の読み込みのために先読みした
  // ワード。
  private vmain = 0;
  private vmaddr = 0;
  private vramPrefetch = 0;
  private m7sel = 0;
  private m7 = new Int32Array(4); // A,B,C,D (16-bit signed 8.8) / A、B、C、D（符号付き 16 ビット、8.8）
  private m7x = 0;
  private m7y = 0;
  private m7Prev = 0;
  private cgAdd = 0;
  private cgLatch = 0;
  private cgLow = 0;
  // Windows: which layers use window 1 and 2 and whether inverted, the four
  // edges, and how to combine the two.
  // ウィンドウ: どのレイヤーがウィンドウ 1 と 2 を使うか、反転するか、4 つの端
  // の位置、2 つをどう組み合わせるか。
  private w12sel = 0;
  private w34sel = 0;
  private wobjsel = 0;
  private wh = new Uint8Array(4);
  private wbglog = 0;
  private wobjlog = 0;
  // Which layers appear on the main screen and the sub screen (bit 4 =
  // sprites), and on which of them the windows mask.
  // どのレイヤーをメイン画面とサブ画面に出すか（ビット 4 = スプライト）、
  // それぞれの画面でどのレイヤーをウィンドウで隠すか。
  private tm = 0;
  private ts = 0;
  private tmw = 0;
  private tsw = 0;
  private cgwsel = 0;
  private cgadsub = 0;
  private fixedColor = 0; // 15-bit BGR / 15 ビット BGR
  private setini = 0;
  /** Sprite range/time overflow flags (STAT77).
   *  スプライトの数とタイル数があふれたことを示すフラグ（STAT77）。 */
  private rangeOver = false;
  private timeOver = false;
  /** H/V latches ($2137 → $213C/D). / H/V のラッチ（$2137 → $213C/D）。 */
  private latchedH = 0;
  private latchedV = 0;
  private hvLatched = false;
  private ophctFlip = false;
  private opvctFlip = false;

  /** MDR for PPU open bus (PPU1). / PPU のオープンバス用の MDR（PPU1）。 */
  private ppu1Mdr = 0;

  // Scanline work buffers (no per-frame allocation).
  // For every pixel of the line, on each screen: the color so far, the
  // priority of the layer that drew it, and which layer that was.
  // 走査線を組み立てるバッファ（フレームごとのメモリ確保をしない）。1 ラインの
  // 全ピクセルについて、画面ごとに、ここまでの色、それを描いたレイヤーの優先
  // 順位、どのレイヤーだったかを持つ。
  private mainColor = new Uint16Array(W);
  private mainPrio = new Uint8Array(W);
  private mainLayer = new Uint8Array(W);
  private subColor = new Uint16Array(W);
  private subPrio = new Uint8Array(W);
  private subLayer = new Uint8Array(W);
  private objColor = new Uint16Array(W);
  private objPrio = new Int8Array(W);
  private objPal = new Uint8Array(W);
  private winBuf = new Uint8Array(W);
  /** For each pixel, whether it is inside the color window. Copied out of
   *  winBuf on every line; like the other scanline buffers it is temporary and
   *  isn't saved.
   *  各ピクセルがカラーウィンドウの中にあるかどうか。ラインごとに winBuf から
   *  写す。他の走査線バッファと同じ一時的なデータなので、保存しない。 */
  private colorWin = new Uint8Array(W);

  /** Current H/V for the latch ($2137), provided by the bus.
   *  ラッチ（$2137）のための現在の H/V。バスが提供する。 */
  getCounters: () => { h: number; v: number } = () => ({ h: 0, v: 0 });

  constructor(framebuffer: Uint32Array) {
    this.framebuffer = framebuffer;
  }

  // ==========================================================================
  // Register interface ($2100-$213F)
  // レジスタの窓口（$2100-$213F）
  // ==========================================================================

  read(addr: number): number {
    switch (addr) {
      case 0x2134: case 0x2135: case 0x2136: {
        // Mode 7 multiply: M7A (16-bit signed) × the last byte written to $211C
        // (8-bit signed). The second operand isn't the assembled 16-bit M7B.
        // After the usual sequence of M7A low, M7A high and one write to M7B,
        // the write-twice latch leaves M7A's high byte in the low byte of M7B,
        // so multiplying by m7[1] would give a wrong result. Games (ALTTP among
        // them) use this as a free 16×8 multiplier for ordinary calculations
        // that have nothing to do with mode 7.
        // モード 7 の乗算: M7A（符号付き 16 ビット）× $211C に最後に書かれた
        // バイト（符号付き 8 ビット）。2 つ目の値は、組み立てた 16 ビットの M7B
        // ではない。M7A の下位、M7A の上位、M7B に 1 回、という普通の順に書く
        // と、2 回書きのラッチのせいで、M7B の下位バイトには M7A の上位バイトが
        // 残る。そのため、m7[1]を掛けると間違った結果になる。神々の
        // トライフォース（ALTTP）などのゲームは、これを余分な負担なしで使える
        // 16×8 の乗算器として、モード 7 とは関係のない普通の計算に使っている。
        const a = (this.m7[0] << 16) >> 16;
        const b = (this.m7bLatest << 24) >> 24;
        const r = (a * b) & 0xffffff;
        this.ppu1Mdr = (r >> ((addr - 0x2134) * 8)) & 0xff;
        return this.ppu1Mdr;
      }
      // The beam moves on between two reads, so both counters are copied at
      // once and the copies are read afterwards.
      // 2 回の読み込みの間にもビームは進む。そこで、2 つのカウンタを同時に写し
      // 取っておき、あとからその写しを読む。
      case 0x2137: { // SLHV: latch the counters / SLHV: カウンタを写し取る
        const { h, v } = this.getCounters();
        this.latchedH = h;
        this.latchedV = v;
        this.hvLatched = true;
        return -1; // open bus / オープンバス
      }
      case 0x2138: { // OAMDATAREAD
        const v = this.oam[this.oamAddr < 544 ? this.oamAddr : this.oamAddr % 544];
        this.oamAddr = (this.oamAddr + 1) % 544;
        this.ppu1Mdr = v;
        return v;
      }
      case 0x2139: { // VMDATALREAD (prefetched) / VMDATALREAD（先読み済み）
        const v = this.vramPrefetch & 0xff;
        if ((this.vmain & 0x80) === 0) this.vramStep(true);
        this.ppu1Mdr = v;
        return v;
      }
      case 0x213a: {
        const v = (this.vramPrefetch >> 8) & 0xff;
        if ((this.vmain & 0x80) !== 0) this.vramStep(true);
        this.ppu1Mdr = v;
        return v;
      }
      case 0x213b: { // CGDATAREAD (15-bit, two reads) / CGDATAREAD（15 ビット、2 回で読む）
        let v: number;
        if (this.cgLatch === 0) {
          v = this.cgram[this.cgAdd] & 0xff;
          this.cgLatch = 1;
        } else {
          v = (this.cgram[this.cgAdd] >> 8) & 0x7f;
          this.cgLatch = 0;
          this.cgAdd = (this.cgAdd + 1) & 0xff;
        }
        return v;
      }
      case 0x213c: { // OPHCT
        const v = this.ophctFlip ? (this.latchedH >> 8) & 1 : this.latchedH & 0xff;
        this.ophctFlip = !this.ophctFlip;
        return v;
      }
      case 0x213d: { // OPVCT
        const v = this.opvctFlip ? (this.latchedV >> 8) & 1 : this.latchedV & 0xff;
        this.opvctFlip = !this.opvctFlip;
        return v;
      }
      case 0x213e: // STAT77
        return (this.timeOver ? 0x80 : 0) | (this.rangeOver ? 0x40 : 0) | 0x01;
      // Reading this also makes the next counter read start at the low byte.
      // これを読むと、カウンタの次の読み込みも下位バイトから始まるようになる。
      case 0x213f: { // STAT78
        const v = (this.hvLatched ? 0x40 : 0) | 0x03;
        this.hvLatched = false;
        this.ophctFlip = false;
        this.opvctFlip = false;
        return v;
      }
      default:
        return -1; // open bus / オープンバス
    }
  }

  write(addr: number, v: number): void {
    switch (addr) {
      // Forced blank turns the picture off. VRAM can only be written then or
      // during v-blank, so games use it to load a level.
      // 強制ブランクは画面を消す。VRAM に書けるのは、強制ブランク中か VBlank 中
      // だけなので、ゲームはステージの読み込みに使う。
      case 0x2100:
        this.forceBlank = (v & 0x80) !== 0;
        this.brightness = v & 0x0f;
        break;
      case 0x2101: this.objSel = v; break;
      case 0x2102:
        this.oamAddrReload = (this.oamAddrReload & 0x100) | v;
        this.oamAddr = (this.oamAddrReload << 1) % 544;
        break;
      case 0x2103:
        this.oamAddrReload = (this.oamAddrReload & 0xff) | ((v & 1) << 8);
        this.oamAddr = (this.oamAddrReload << 1) % 544;
        break;
      case 0x2104: // OAMDATA: low table writes are latched in pairs
                   // OAMDATA: 前半の表への書き込みは、2 バイトずつまとめて反映される
        if (this.oamAddr >= 512) {
          this.oam[512 + (this.oamAddr % 32)] = v;
        } else if ((this.oamAddr & 1) === 0) {
          this.oamLatch = v;
        } else {
          this.oam[this.oamAddr - 1] = this.oamLatch;
          this.oam[this.oamAddr] = v;
        }
        this.oamAddr = (this.oamAddr + 1) % 544;
        break;
      case 0x2105:
        this.bgMode = v & 7;
        this.bg3Priority = (v & 0x08) !== 0;
        this.bigTiles = v >> 4;
        break;
      case 0x2106: this.mosaic = v; break;
      case 0x2107: case 0x2108: case 0x2109: case 0x210a:
        this.bgSc[addr - 0x2107] = v;
        break;
      case 0x210b:
        this.bgNba[0] = v & 0x0f;
        this.bgNba[1] = v >> 4;
        break;
      case 0x210c:
        this.bgNba[2] = v & 0x0f;
        this.bgNba[3] = v >> 4;
        break;
      case 0x210d: case 0x210f: case 0x2111: case 0x2113: {
        // BGnHOFS: 10 bits, written twice, through a latch that all scroll
        // registers share.
        // BGnHOFS: 10 ビットで、2 回に分けて書く。すべてのスクロールレジスタが
        // 1 つのラッチを共用している。
        const i = (addr - 0x210d) >> 1;
        this.hofs[i] = ((v << 8) | (this.scrollPrev & ~7) | (this.scrollPrev2 & 7)) & 0x3ff;
        this.scrollPrev = v;
        this.scrollPrev2 = v;
        if (addr === 0x210d) this.m7Write(0x210d, v); // also M7HOFS / M7HOFS も兼ねる
        break;
      }
      case 0x210e: case 0x2110: case 0x2112: case 0x2114: {
        const i = (addr - 0x210e) >> 1;
        this.vofs[i] = ((v << 8) | this.scrollPrev) & 0x3ff;
        this.scrollPrev = v;
        if (addr === 0x210e) this.m7Write(0x210e, v);
        break;
      }
      case 0x2115: this.vmain = v; break;
      case 0x2116:
        this.vmaddr = (this.vmaddr & 0x7f00) | v;
        this.prefetchVram();
        break;
      case 0x2117:
        this.vmaddr = (this.vmaddr & 0x00ff) | ((v & 0x7f) << 8);
        this.prefetchVram();
        break;
      case 0x2118: { // VMDATAL
        const a = this.translateVram(this.vmaddr) & 0x7fff;
        this.vram[a] = (this.vram[a] & 0xff00) | v;
        if ((this.vmain & 0x80) === 0) this.vramStep(false);
        break;
      }
      case 0x2119: { // VMDATAH
        const a = this.translateVram(this.vmaddr) & 0x7fff;
        this.vram[a] = (this.vram[a] & 0x00ff) | (v << 8);
        if ((this.vmain & 0x80) !== 0) this.vramStep(false);
        break;
      }
      case 0x211a: this.m7sel = v; break;
      case 0x211b: case 0x211c: case 0x211d: case 0x211e: {
        const i = addr - 0x211b;
        this.m7[i] = ((v << 8) | this.m7Prev) << 16 >> 16;
        this.m7Prev = v;
        // $211C doubles as the multiplier port: every byte written is
        // the new 8-bit operand for $2134-$2136 (see the read side).
        // $211C は乗算器のポートも兼ねる。書かれたバイトは、そのたびに
        // $2134-$2136 の新しい 8 ビットの値になる（読み込み側を参照）。
        if (addr === 0x211c) this.m7bLatest = v;
        break;
      }
      case 0x211f:
        this.m7x = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
        this.m7Prev = v;
        break;
      case 0x2120:
        this.m7y = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
        this.m7Prev = v;
        break;
      // Palette entries are 15 bits and the bus is 8 wide, so each takes two
      // writes; the pair is stored on the second.
      // パレットの 1 項目は 15 ビットで、バスは 8 ビット幅なので、1 項目につき
      // 2 回書く。2 回目の書き込みで、まとめて記録される。
      case 0x2121:
        this.cgAdd = v;
        this.cgLatch = 0;
        break;
      case 0x2122:
        if (this.cgLatch === 0) {
          this.cgLatch = 1;
          this.cgLow = v;
        } else {
          this.cgram[this.cgAdd] = ((v & 0x7f) << 8) | this.cgLow;
          this.cgLatch = 0;
          this.cgAdd = (this.cgAdd + 1) & 0xff;
        }
        break;
      case 0x2123: this.w12sel = v; break;
      case 0x2124: this.w34sel = v; break;
      case 0x2125: this.wobjsel = v; break;
      case 0x2126: case 0x2127: case 0x2128: case 0x2129:
        this.wh[addr - 0x2126] = v;
        break;
      case 0x212a: this.wbglog = v; break;
      case 0x212b: this.wobjlog = v; break;
      case 0x212c: this.tm = v; break;
      case 0x212d: this.ts = v; break;
      case 0x212e: this.tmw = v; break;
      case 0x212f: this.tsw = v; break;
      case 0x2130: this.cgwsel = v; break;
      case 0x2131: this.cgadsub = v; break;
      case 0x2132: { // COLDATA: intensity into selected channels / COLDATA: 選んだチャンネルの強さを決める
        const intensity = v & 0x1f;
        if (v & 0x20) this.fixedColor = (this.fixedColor & 0x7fe0) | intensity;
        if (v & 0x40) this.fixedColor = (this.fixedColor & 0x7c1f) | (intensity << 5);
        if (v & 0x80) this.fixedColor = (this.fixedColor & 0x03ff) | (intensity << 10);
        break;
      }
      case 0x2133: this.setini = v; break;
    }
  }

  /** M7HOFS/M7VOFS share $210D/$210E with BG1 scroll (13-bit signed).
   *  M7HOFS/M7VOFS は、BG1 のスクロールと同じ $210D/$210E を使う（符号付き 13
   *  ビット）。 */
  private m7hofs = 0;
  private m7vofs = 0;
  private m7Write(addr: number, v: number): void {
    const val = (((v & 0x1f) << 8) | this.m7Prev) << 19 >> 19;
    if (addr === 0x210d) this.m7hofs = val;
    else this.m7vofs = val;
    this.m7Prev = v;
  }

  /**
   * Move to the next VRAM word: by 1, or by 32 to write a column of a tile
   * map, or by 128. It happens after the low or the high byte, as VMAIN bit 7
   * says.
   *
   * 次の VRAM のワードへ進む。1 ずつか、タイルマップの縦の列を書くために 32
   * ずつか、128 ずつ。VMAIN のビット 7 に従って、下位バイトまたは上位バイトの
   * あとで進む。
   */
  private vramStep(prefetch: boolean): void {
    const steps = [1, 32, 128, 128];
    if (prefetch) this.prefetchVram();
    this.vmaddr = (this.vmaddr + steps[this.vmain & 3]) & 0xffff;
  }

  /**
   * Fill the read buffer from the current address. This happens when the
   * address is set, and on reads before the address moves on (writes leave the
   * buffer alone). So the first word after setting an address arrives twice,
   * and games throw one read away.
   *
   * 現在のアドレスから読み込みバッファを満たす。アドレスを設定したときと、
   * 読み込みでアドレスが進む前に起きる（書き込みではバッファは変わらない）。
   * そのため、アドレスを設定したあとは最初のワードが 2 回読める。ゲームは
   * そのうちの 1 回を捨てる。
   */
  private prefetchVram(): void {
    this.vramPrefetch = this.vram[this.translateVram(this.vmaddr) & 0x7fff];
  }

  /** VMAIN bits 2-3: address remapping (bitmap-friendly layouts).
   *  VMAIN のビット 2〜3: アドレスの並べ替え（ビットマップに向いた配置）。 */
  private translateVram(a: number): number {
    switch ((this.vmain >> 2) & 3) {
      case 1: return (a & 0xff00) | ((a & 0xe0) >> 5) | ((a & 0x1f) << 3);
      case 2: return (a & 0xfe00) | ((a & 0x1c0) >> 6) | ((a & 0x3f) << 3);
      case 3: return (a & 0xfc00) | ((a & 0x380) >> 7) | ((a & 0x7f) << 3);
      default: return a;
    }
  }

  /** Called at the start of each frame (V=0). / 各フレームの始まり（V=0）で呼ばれる。 */
  frameStart(): void {
    this.rangeOver = false;
    this.timeOver = false;
    if (!this.forceBlank) this.oamAddr = (this.oamAddrReload << 1) % 544;
  }

  // ==========================================================================
  // Scanline rendering
  // 走査線の描画
  // ==========================================================================

  renderLine(line: number): void {
    if (line < 1 || line > H) return;
    const y = line - 1; // display line 0 = V counter 1 / 表示のライン 0 = V カウンタの 1
    const fbBase = y * W;

    if (this.forceBlank) {
      this.framebuffer.fill(0xff000000, fbBase, fbBase + W);
      return;
    }

    // Backdrop fills both screens.
    // 背景色で両方の画面を埋める。
    const backdrop = this.cgram[0];
    this.mainColor.fill(backdrop);
    this.mainPrio.fill(0);
    this.mainLayer.fill(5); // 5 = backdrop / 5 = 背景色
    // Sub-screen backdrop is the fixed color (outputLine() falls back to it for
    // empty sub pixels in add-subscreen mode anyway).
    // サブ画面の背景は固定色になる（どのみち outputLine()は、サブ画面を足す
    // モードでサブ画面のピクセルが空なら、これを使う）。
    this.subColor.fill(this.fixedColor);
    this.subPrio.fill(0);
    this.subLayer.fill(5);

    // Layer compositing, lowest priority first so later wins.
    // Every layer compares its priority with what is already there, pixel by
    // pixel. The hardware has all layers' pixels at hand and picks the winner
    // in one step; the result is the same.
    // レイヤーの合成。優先順位の低いものから描き、あとのものが上になる。どの
    // レイヤーも、ピクセルごとに、すでにあるものと優先順位を比べる。
    // ハードウェアには全レイヤーのピクセルが同時にそろっていて、1 回で勝った
    // ものを選ぶ。結果は同じになる。
    this.composeBackgrounds(y);
    this.composeSprites(y);

    // The color window (consulted for every pixel through $2130 bits 4-7).
    // buildWindow returns the shared winBuf, so it is copied out here.
    // カラーウィンドウ（$2130 のビット 4〜7 により、ピクセルごとに調べる）。
    // buildWindow は共用の winBuf を返すので、ここで写しておく。
    this.colorWin.set(this.buildWindow(5));

    // Color math + brightness → RGBA out.
    // カラー演算と明るさ → RGBA で出力する。
    this.outputLine(fbBase);
  }

  // ---- windows / ウィンドウ -------------------------------------------------

  /** Build the window mask for a layer (1 = inside the masking region).
   *  レイヤーのウィンドウのマスクを作る（1 = 隠す領域の中）。 */
  private buildWindow(layer: number): Uint8Array {
    let sel: number;
    let logShift: number;
    if (layer < 4) {
      sel = layer < 2 ? this.w12sel : this.w34sel;
      if (layer & 1) sel >>= 4;
      logShift = layer * 2;
    } else {
      sel = layer === 4 ? this.wobjsel : this.wobjsel >> 4; // OBJ / color / OBJ / カラー
      logShift = layer === 4 ? 0 : 2;
    }
    // Two bits per window: enabled, and inverted (mask outside instead of
    // inside).
    // ウィンドウごとに 2 ビット: 有効かどうかと、反転するか（内側の代わりに外側
    // を隠す）。
    const w1On = (sel & 0x02) !== 0;
    const w1Inv = (sel & 0x01) !== 0;
    const w2On = (sel & 0x08) !== 0;
    const w2Inv = (sel & 0x04) !== 0;
    const log = ((layer < 4 ? this.wbglog : this.wobjlog) >> logShift) & 3;

    const buf = this.winBuf;
    if (!w1On && !w2On) {
      buf.fill(0);
      return buf;
    }
    for (let x = 0; x < W; x++) {
      let a = w1On ? (x >= this.wh[0] && x <= this.wh[1] ? 1 : 0) ^ (w1Inv ? 1 : 0) : -1;
      let b = w2On ? (x >= this.wh[2] && x <= this.wh[3] ? 1 : 0) ^ (w2Inv ? 1 : 0) : -1;
      let r: number;
      if (a < 0) r = b < 0 ? 0 : b;
      else if (b < 0) r = a;
      else {
        // A pixel is in both, one or neither window; these four operators
        // decide what counts as masked: OR, AND, XOR, XNOR.
        // ピクセルが両方、片方、またはどちらのウィンドウにもないとき、何を隠す
        // とみなすかを、4 つの演算（OR、AND、XOR、XNOR）で決める。
        switch (log) {
          case 0: r = a | b; break;
          case 1: r = a & b; break;
          case 2: r = a ^ b; break;
          default: r = (a ^ b) ^ 1; break;
        }
      }
      buf[x] = r;
    }
    return buf;
  }

  // ---- background layers / 背景レイヤー ------------------------------------------

  private composeBackgrounds(y: number): void {
    if (this.bgMode === 7) {
      this.composeMode7(y);
      return;
    }
    const bpps = MODE_BPP[this.bgMode];
    for (let bg = 3; bg >= 0; bg--) {
      if (bpps[bg] === 0) continue;
      this.composeBgLayer(bg, bpps[bg], y);
    }
  }

  /**
   * Priority score for a BG pixel. Sprites score 3/6/9/12 (OBJ0-3), and the
   * scores of the BGs fit in between so that the order is the hardware's
   * (fullsnes "Priority" table, front to back):
   *
   *   modes 0/1: OBJ3 BG1h BG2h OBJ2 BG1l BG2l OBJ1 BG3h BG4h OBJ0 BG3l BG4l
   *   modes 2-6: OBJ3 BG1h OBJ2 BG2h OBJ1 BG1l OBJ0 BG2l
   *
   * Mode 1's BG3-priority bit ($2105.3) moves the high-priority tiles of BG3 to
   * the very front, even above OBJ3. Games often use it to draw a HUD on BG3
   * (ALTTP's hearts and rupees, Secret of Mana's menus), where the status bar
   * has to cover every sprite that passes under it.
   *
   * BG のピクセルの優先順位を表す点数。スプライトは 3/6/9/12（OBJ0〜3）で、BG
   * の点数はその間に入り、順序がハードウェアと同じになる（fullsnes の"Priority"
   * の表。手前から奥へ）:
   *
   *   モード 0/1: OBJ3 BG1h BG2h OBJ2 BG1l BG2l OBJ1 BG3h BG4h OBJ0 BG3l BG4l
   *   モード 2-6: OBJ3 BG1h OBJ2 BG2h OBJ1 BG1l OBJ0 BG2l
   *
   * モード 1 の BG3 優先ビット（$2105.3）を立てると、BG3 の優先タイルがいちばん
   * 手前、OBJ3 よりも上に来る。HUD を BG3 に描くために、ゲームでよく使われる
   * （神々のトライフォース（ALTTP）のハートやルピー、聖剣伝説 2 のメニュー）。
   * ステータスバーは、下を通るスプライトすべてより手前に表示しなければならない
   * からである。
   */
  private bgPriority(bg: number, tilePrio: boolean): number {
    if (this.bgMode === 1 && bg === 2 && this.bg3Priority && tilePrio) {
      return 13; // in front of OBJ3's 12 / OBJ3 の 12 より手前
    }
    if (this.bgMode <= 1) {
      return (bg < 2 ? 8 - bg : 4 - bg) + (tilePrio ? 3 : 0);
    }
    return (bg === 0 ? 5 : 2) + (tilePrio ? 6 : 0);
  }

  private composeBgLayer(bg: number, bpp: number, y: number): void {
    const onMain = (this.tm & (1 << bg)) !== 0;
    const onSub = (this.ts & (1 << bg)) !== 0;
    if (!onMain && !onSub) return;

    const win = this.buildWindow(bg);
    const maskMain = (this.tmw & (1 << bg)) !== 0;
    const maskSub = (this.tsw & (1 << bg)) !== 0;

    const mosaicOn = (this.mosaic & (1 << bg)) !== 0;
    // Mosaic repeats one line for a block of lines, which makes the picture
    // coarse. Only the vertical half is done here.
    // モザイクは、1 本のラインを何ラインか繰り返して画像を粗くする。ここで処理
    // するのは縦方向だけ。
    const mosaicSize = (this.mosaic >> 4) + 1;
    const effY = mosaicOn ? y - (y % mosaicSize) : y;

    const tile16 = (this.bigTiles & (1 << bg)) !== 0;
    const tileSize = tile16 ? 16 : 8;
    // The tile map (which tile goes where) and the tiles' pixels can be
    // anywhere in VRAM. A map is 32x32 tiles; one, two or four of them make a
    // background.
    // タイルマップ（どこにどのタイルを置くか）とタイルの画像データは、VRAM の
    // どこにでも置ける。1 枚のマップは 32x32 タイルで、1 枚、2 枚、または 4 枚
    // で 1 つの背景になる。
    const scBase = (this.bgSc[bg] & 0xfc) << 8; // word address / ワード単位のアドレス
    const scSize = this.bgSc[bg] & 3;
    const chrBase = this.bgNba[bg] << 12;

    const hoff = this.hofs[bg];
    const voff = this.vofs[bg];
    const vpix = effY + voff;

    // Everything about a tile (map entry, palette, priority, bitplane rows) is
    // the same for its 8 pixels, so this works one tile at a time, like the
    // fetch unit of the hardware.
    // タイルの情報（マップの項目、パレット、優先順位、ビットプレーンの行）は 8
    // ピクセルの間変わらないので、ハードウェアの読み込み回路と同じように、
    // タイル単位で処理する。
    const vram = this.vram;
    const cgram = this.cgram;
    const { mainColor, mainPrio, mainLayer, subColor, subPrio, subLayer } = this;
    const wordsPerTile = bpp * 4;
    // Mode 0 gives each BG its own 32-color palette region.
    // モード 0 では、BG ごとに 32 色のパレット領域がある。
    const palBase = this.bgMode === 0 ? bg * 32 : 0;
    const prioLow = this.bgPriority(bg, false);
    const prioHigh = this.bgPriority(bg, true);

    const tileShift = tile16 ? 4 : 3;
    const ty = vpix >> tileShift;
    // Tilemap screen selection (32x32 quadrants).
    // タイルマップの画面の選択（32x32 の四分割）。
    let rowBase = scBase + ((ty & 31) << 5);
    if ((ty >> 5) & 1) rowBase += scSize === 2 ? 0x400 : scSize === 3 ? 0x800 : 0;
    const rightScreen = scSize & 1 ? 0x400 : 0;
    const tileY = vpix & (tileSize - 1);

    // x is where the current 8-pixel column starts; the first one hangs
    // off the left edge by the fine scroll.
    // x は、今の 8 ピクセルの列が始まる位置。最初の列は、細かいスクロールの分
    // だけ左端からはみ出す。
    for (let x = -(hoff & 7); x < W; x += 8) {
      const hpix = x + hoff;
      const tx = hpix >> tileShift;
      // A map entry: v and h flip (bits 15, 14), priority (13), palette
      // (12-10), tile number (9-0).
      // マップの項目: 縦と横の反転（ビット 15、14）、優先順位（13）、パレット
      // （12〜10）、タイル番号（9〜0）。
      const entry =
        vram[(rowBase + ((tx >> 5) & 1 ? rightScreen : 0) + (tx & 31)) & 0x7fff];
      const hflip = (entry & 0x4000) !== 0;
      let py = (entry & 0x8000) !== 0 ? tileSize - 1 - tileY : tileY;
      let charNum = entry & 0x3ff;
      if (tile16) {
        if (((hpix & 8) !== 0) !== hflip) charNum += 1;
        if (py >= 8) { charNum += 16; py -= 8; }
        charNum &= 0x3ff;
      }

      // Bitplanes come in pairs, one pair per word.
      // ビットプレーンは 2 枚で 1 組になり、1 ワードに 1 組が入る。
      const at = chrBase + charNum * wordsPerTile + py;
      // A tile's pixels are stored as bitplanes: one byte has bit 0 of eight
      // neighbouring pixels, the next byte bit 1, and so on. A pixel's color
      // number is put together from one bit of each. The NES stores its tiles
      // in the same way, with two planes.
      // タイルのピクセルは、ビットプレーンに分けて記録されている。あるバイトに
      // は並んだ 8 ピクセルのビット 0 が、次のバイトにはビット 1 が入り、以下
      // 同じように続く。ピクセルの色番号は、それぞれから 1 ビットずつ取って
      // 組み立てる。NES のタイルも同じ方式で、プレーンは 2 枚。
      const row0 = vram[at & 0x7fff];
      const row1 = bpp >= 4 ? vram[(at + 8) & 0x7fff] : 0;
      const row2 = bpp === 8 ? vram[(at + 16) & 0x7fff] : 0;
      const row3 = bpp === 8 ? vram[(at + 24) & 0x7fff] : 0;
      if ((row0 | row1 | row2 | row3) === 0) continue; // fully transparent / すべて透明

      const pal = (entry >> 10) & 7;
      const cgBase = bpp === 2 ? palBase + pal * 4 : bpp === 4 ? pal * 16 : 0;
      const prio = (entry & 0x2000) !== 0 ? prioHigh : prioLow;

      const from = x < 0 ? -x : 0;
      const to = x > W - 8 ? W - x : 8;
      for (let i = from; i < to; i++) {
        // The leftmost pixel is the top bit. The right-hand shifts move each
        // plane's bit straight to its place in the color number.
        // 左端のピクセルが最上位ビット。右側のシフトで、各プレーンのビットを色
        // 番号の中の位置へ直接移す。
        const shift = hflip ? i : 7 - i;
        const pair0 = row0 >> shift;
        let colorIdx = (pair0 & 1) | ((pair0 >> 7) & 2);
        if (bpp >= 4) {
          const pair1 = row1 >> shift;
          colorIdx |= ((pair1 & 1) << 2) | ((pair1 >> 5) & 8);
          if (bpp === 8) {
            const pair2 = row2 >> shift;
            const pair3 = row3 >> shift;
            colorIdx |=
              ((pair2 & 1) << 4) | ((pair2 >> 3) & 0x20) |
              ((pair3 & 1) << 6) | ((pair3 >> 1) & 0x80);
          }
        }
        if (colorIdx === 0) continue;

        const px = x + i;
        if (onMain && prio > mainPrio[px] && !(maskMain && win[px])) {
          mainColor[px] = cgram[(cgBase + colorIdx) & 0xff];
          mainPrio[px] = prio;
          mainLayer[px] = bg;
        }
        if (onSub && prio > subPrio[px] && !(maskSub && win[px])) {
          subColor[px] = cgram[(cgBase + colorIdx) & 0xff];
          subPrio[px] = prio;
          subLayer[px] = bg;
        }
      }
    }
  }

  // ---- mode 7 / モード 7 -----------------------------------------------------------

  /**
   * Mode 7: for each pixel of the screen, a 2x2 matrix computes which point of
   * a 1024x1024 picture to show, so that picture can be turned and scaled:
   *
   *   [mx]   [A B]   [x + hofs - cx]   [cx]
   *   [my] = [C D] * [y + vofs - cy] + [cy]
   *
   * A-D have 8 fraction bits, and (cx, cy) is the point it turns around. Within
   * one line that is a straight walk through the picture. Floors in perspective
   * are made by changing the matrix on every line with HDMA: smaller steps near
   * the bottom, larger ones towards the horizon.
   *
   * モード 7 では、画面のピクセルごとに、2x2 の行列で 1024x1024 の画像のどの点
   * を表示するかを計算する。これで画像を回転、拡大、縮小できる:
   *
   *   [mx]   [A B]   [x + hofs - cx]   [cx]
   *   [my] = [C D] * [y + vofs - cy] + [cy]
   *
   * A〜D の小数部は 8 ビットで、(cx, cy)が回転の中心になる。1 本のラインの中
   * では、画像の上をまっすぐ進むだけである。遠近感のある路面は、HDMA でライン
   * ごとに行列を変えて作る。手前では歩幅を小さく、地平線に近づくほど大きく
   * する。
   */
  private composeMode7(y: number): void {
    const onMain = (this.tm & 1) !== 0;
    const onSub = (this.ts & 1) !== 0;
    if (!onMain && !onSub) return;
    const win = this.buildWindow(0);
    const maskMain = (this.tmw & 1) !== 0;
    const maskSub = (this.tsw & 1) !== 0;

    const xflip = (this.m7sel & 1) !== 0;
    const yflip = (this.m7sel & 2) !== 0;
    const wrap = (this.m7sel & 0x80) === 0;
    const fillZero = (this.m7sel & 0x40) === 0;

    const clip = (v: number) => ((v & 0x2000) !== 0 ? v | ~0x3ff : v & 0x3ff);
    const hofs = this.m7hofs;
    const vofs = this.m7vofs;
    const cx = this.m7x;
    const cy = this.m7y;

    const sy = yflip ? 255 - (y + 1) : y + 1; // V counter line / V カウンタのライン
    const dy = clip(vofs - cy) + sy - 0; // hardware adds line later / ハードウェアはラインをあとで足す

    for (let x = 0; x < W; x++) {
      const sx = xflip ? 255 - x : x;
      const dx = clip(hofs - cx) + sx;

      let mx = ((this.m7[0] * dx) + (this.m7[1] * dy) >> 8) + cx;
      let my = ((this.m7[2] * dx) + (this.m7[3] * dy) >> 8) + cy;

      let colorIdx = 0;
      const tx = mx >> 3;
      const ty = my >> 3;
      if (wrap || (mx >= 0 && mx < 1024 && my >= 0 && my < 1024)) {
        // The low bytes of VRAM hold the map and the high bytes the pixels,
        // so the chip can fetch both at once from its two 8-bit memories.
        // VRAM の下位バイトにはマップが、上位バイトにはピクセルが入っている。
        // そのため、2 つの 8 ビットメモリから両方を同時に読み出せる。
        const tile = this.vram[(((ty & 127) << 7) | (tx & 127)) & 0x7fff] & 0xff;
        colorIdx = this.vram[((tile << 6) | ((my & 7) << 3) | (mx & 7)) & 0x7fff] >> 8;
      } else if (!fillZero) {
        const tile = 0;
        colorIdx = this.vram[((tile << 6) | ((my & 7) << 3) | (mx & 7)) & 0x7fff] >> 8;
      }
      if (colorIdx === 0) continue;
      const color = this.cgram[colorIdx];
      // Mode 7's single BG is between OBJ1 and OBJ0, so only sprites of
      // priority 0 go behind it.
      // モード 7 の 1 枚だけの BG は OBJ1 と OBJ0 の間にあるので、その後ろに
      // 隠れるのは優先順位 0 のスプライトだけ。
      const prio = 5;
      if (onMain && !(maskMain && win[x]) && prio > this.mainPrio[x]) {
        this.mainColor[x] = color;
        this.mainPrio[x] = prio;
        this.mainLayer[x] = 0;
      }
      if (onSub && !(maskSub && win[x]) && prio > this.subPrio[x]) {
        this.subColor[x] = color;
        this.subPrio[x] = prio;
        this.subLayer[x] = 0;
      }
    }
  }

  // ---- sprites / スプライト ---------------------------------------------------------

  private composeSprites(y: number): void {
    const onMain = (this.tm & 0x10) !== 0;
    const onSub = (this.ts & 0x10) !== 0;
    if (!onMain && !onSub) return;

    this.objColor.fill(0);
    this.objPrio.fill(-1);

    const sizes = OBJ_SIZES[(this.objSel >> 5) & 7];
    const nameBase = (this.objSel & 7) << 13;
    const nameSelect = ((this.objSel >> 3) & 3) + 1;

    // Go through all 128 sprites. The chip can only handle 32 on a line; the
    // rest disappear, which is why crowded scenes flicker. (A second limit,
    // 34 tiles a line, isn't modeled.)
    // 128 個のスプライトをすべて調べる。チップが 1 ラインで扱えるのは 32 個まで
    // で、残りは消える。混み合った場面でちらつくのはこのため。（1 ラインに 34
    // タイルまでという 2 つ目の制限もあるが、ここでは再現していない。）
    let found = 0;
    for (let i = 0; i < 128; i++) {
      const o = i << 2;
      const yPos = this.oam[o + 1];
      const high = (this.oam[512 + (i >> 2)] >> ((i & 3) * 2)) & 3;
      const large = (high & 2) !== 0;
      const size = sizes[large ? 1 : 0];

      // Y wraps through 256; sprites appear one line below their Y.
      // Y は 256 で折り返す。スプライトは、Y の値より 1 ライン下に表示される。
      const row = (y - yPos) & 0xff;
      if (row >= size) continue;
      if (++found > 32) {
        this.rangeOver = true;
        break;
      }

      let xPos = this.oam[o];
      if (high & 1) xPos -= 256; // 9-bit signed X / 符号付き 9 ビットの X
      const tile = this.oam[o + 2];
      const attr = this.oam[o + 3];
      const pal = (attr >> 1) & 7;
      const prio = (attr >> 4) & 3;
      const hflip = (attr & 0x40) !== 0;
      const vflip = (attr & 0x80) !== 0;

      let py = vflip ? size - 1 - row : row;
      const tileBase =
        nameBase + ((attr & 1) !== 0 ? nameSelect << 12 : 0);

      const tileRow = (((tile >> 4) + (py >> 3)) & 0x0f) << 4;
      for (let col = 0; col < size; col += 8) {
        const left = xPos + col;
        if (left <= -8 || left >= W) continue;
        const tileX = (tile + ((hflip ? size - 8 - col : col) >> 3)) & 0x0f;
        const charAddr = tileBase + (tileRow | tileX) * 16 + (py & 7);
        const row0 = this.vram[charAddr & 0x7fff];
        const row1 = this.vram[(charAddr + 8) & 0x7fff];
        if ((row0 | row1) === 0) continue;

        for (let i = 0; i < 8; i++) {
          const x = left + i;
          if (x < 0 || x >= W) continue;
          // Between sprites only the order in OAM matters. The priority bits
          // place the winner among the backgrounds.
          // スプライトどうしでは、OAM での順番だけが重なり方を決める。優先順位
          // のビットは、勝ったスプライトを背景の間のどこに置くかを決める。
          if (this.objPrio[x] >= 0) continue; // first sprite wins per pixel
                                              // ピクセルごとに、最初のスプライトが勝つ
          const shift = hflip ? i : 7 - i;
          const color =
            ((row0 >> shift) & 1) |
            (((row0 >> (8 + shift)) & 1) << 1) |
            (((row1 >> shift) & 1) << 2) |
            (((row1 >> (8 + shift)) & 1) << 3);
          if (color === 0) continue;

          this.objColor[x] = this.cgram[128 + pal * 16 + color];
          this.objPrio[x] = prio;
          this.objPal[x] = pal;
        }
      }
    }

    // Merge the sprite line over the BG buffers. OBJ priorities 0-3 lie between
    // the BG priorities; this mapping keeps their order and gives the
    // documented result for the supported modes.
    // スプライトのラインを BG のバッファに重ねる。OBJ の優先順位 0〜3 は、BG の
    // 優先順位の間に入る。この対応づけは大小の順序を変えず、対応しているモード
    // で、資料のとおりの重なり順になる。
    const win = this.buildWindow(4);
    const maskMain = (this.tmw & 0x10) !== 0;
    const maskSub = (this.tsw & 0x10) !== 0;
    for (let x = 0; x < W; x++) {
      const p = this.objPrio[x];
      if (p < 0) continue;
      const prio = 3 + p * 3; // 3,6,9,12 vs BG 1..12 / 3,6,9,12 に対し、BG は 1〜12
      const color = this.objColor[x];
      if (onMain && !(maskMain && win[x]) && prio > this.mainPrio[x]) {
        this.mainColor[x] = color;
        this.mainPrio[x] = prio;
        this.mainLayer[x] = 4;
      }
      if (onSub && !(maskSub && win[x]) && prio > this.subPrio[x]) {
        this.subColor[x] = color;
        this.subPrio[x] = prio;
        this.subLayer[x] = 4;
      }
    }
  }

  // ---- color math / カラー演算 -----------------------------------------------------------

  /** Resolve main/sub/window into final colors for one line.
   *  メイン、サブ、ウィンドウから、1 ライン分の最終的な色を決める。 */
  private outputLine(fbBase: number): void {
    const fb = this.framebuffer;
    const { mainColor, mainLayer, subColor, subLayer, objPal, colorWin } = this;
    // One brightness row: 5-bit channel → attenuated 8-bit.
    // 明るさ 1 段階分の行: 5 ビットのチャンネル → 減衰後の 8 ビット。
    const level = LEVELS.subarray(this.brightness * 32, this.brightness * 32 + 32);

    // CGWSEL $2130 bits 4-7 limit everything by the color window. The values of
    // the two fields run in opposite directions. ALTTP's spotlight wipe settles
    // which way round they are: it plays with $2130=$82, so value 2 for
    // force-black has to mean "inside".
    //
    //   bits 7-6 force main black: 0=never 1=outside 2=inside 3=always
    //   bits 5-4 math enable:      0=always 1=inside 2=outside 3=never
    //
    // Reduced here to a yes/no for each side of the window.
    //
    // CGWSEL $2130 のビット 4〜7 は、カラーウィンドウによってすべての効果の範囲
    // を決める。2 つのフィールドでは、値の並びが逆向きになる。どちら向きかは、
    // 神々のトライフォース（ALTTP）のスポットライトの演出で確かめられる。
    // $2130=$82 で動くので、メインを黒にするフィールドの 2 は「内側」でなければ
    // ならない。
    //
    //   ビット 7-6 メインを黒にする: 0=しない 1=外側 2=内側 3=常に
    //   ビット 5-4 演算を有効にする: 0=常に 1=内側 2=外側 3=しない
    //
    // ここでは、ウィンドウの内側と外側それぞれについて、するかしないかに直して
    // いる。
    const black = (this.cgwsel >> 6) & 3;
    const blackIn = black >= 2;
    const blackOut = (black & 1) !== 0;
    const math = (this.cgwsel >> 4) & 3;
    const mathIn = math <= 1;
    const mathOut = (math & 1) === 0;

    // Which layers participate ($2131 bits; bit 5 = backdrop, which is
    // also our layer number for it).
    // どのレイヤーが演算に加わるか（$2131 の各ビット。ビット 5 は背景色で、この
    // コアでのレイヤー番号も 5）。
    const layers = this.cgadsub & 0x3f;
    const subtract = (this.cgadsub & 0x80) !== 0;
    // Halving turns addition into an average, the usual 50% transparency.
    // 半分にすると足し算が平均になり、よくある 50% の半透明になる。
    const half = (this.cgadsub & 0x40) !== 0;
    // "Add subscreen" vs fixed color:
    // サブ画面を足すか、固定色を足すか:
    const useSub = (this.cgwsel & 0x02) !== 0;
    const fixed = this.fixedColor;

    for (let x = 0; x < W; x++) {
      const inside = colorWin[x] !== 0;
      // Force-black replaces the main pixel before the math, so a layer with
      // math enabled still adds the sub screen to black. That is how spotlights
      // and fades work: it is black outside the circle, and cross-fades keep
      // working.
      // メインを黒にする処理は演算の前に行われる。そのため、演算が有効な
      // レイヤーでは、黒の上にサブ画面が足される。スポットライトやフェードは
      // この仕組みで動く。円の外側は黒く、クロスフェードも正しく動く。
      const c = (inside ? blackIn : blackOut) ? 0 : mainColor[x];
      let r = c & 0x1f;
      let g = (c >> 5) & 0x1f;
      let b = (c >> 10) & 0x1f;

      const layer = mainLayer[x];
      if (
        ((layers >> layer) & 1) !== 0 &&
        (inside ? mathIn : mathOut) &&
        // Sprites with palettes 0-3 never participate.
        // パレット 0〜3 のスプライトは、演算に加わらない。
        !(layer === 4 && objPal[x] < 4)
      ) {
        // An empty sub pixel falls back to the fixed color, never halved.
        // サブのピクセルが空なら固定色を使い、半分にはしない。
        const subEmpty = subLayer[x] === 5;
        const operand = useSub && !subEmpty ? subColor[x] : fixed;
        const shift = half && !(useSub && subEmpty) ? 1 : 0;
        const or = operand & 0x1f;
        const og = (operand >> 5) & 0x1f;
        const ob = (operand >> 10) & 0x1f;
        if (subtract) {
          r = r > or ? (r - or) >> shift : 0;
          g = g > og ? (g - og) >> shift : 0;
          b = b > ob ? (b - ob) >> shift : 0;
        } else {
          r = (r + or) >> shift;
          g = (g + og) >> shift;
          b = (b + ob) >> shift;
          // Each channel stops at full brightness instead of overflowing into
          // the next.
          // 各チャンネルは、次のチャンネルにあふれないように最大の明るさで
          // 止まる。
          if (r > 31) r = 31;
          if (g > 31) g = 31;
          if (b > 31) b = 31;
        }
      }
      fb[fbBase + x] = 0xff000000 | (level[b] << 16) | (level[g] << 8) | level[r];
    }
  }

  // ==========================================================================
  // Savestate
  // ステートセーブ
  // ==========================================================================

  saveState(w: StateWriter): void {
    w.bytes(new Uint8Array(this.vram.buffer, 0, this.vram.byteLength));
    w.bytes(this.oam);
    w.bytes(new Uint8Array(this.cgram.buffer, 0, this.cgram.byteLength));
    w.bool(this.forceBlank);
    w.u8(this.brightness);
    w.u8(this.objSel);
    w.u16(this.oamAddrReload);
    w.u16(this.oamAddr);
    w.u8(this.oamLatch);
    w.u8(this.bgMode);
    w.bool(this.bg3Priority);
    w.u8(this.bigTiles);
    w.u8(this.mosaic);
    w.bytes(this.bgSc);
    w.bytes(this.bgNba);
    this.hofs.forEach((v) => w.i32(v));
    this.vofs.forEach((v) => w.i32(v));
    w.u8(this.scrollPrev);
    w.u8(this.scrollPrev2);
    w.u8(this.vmain);
    w.u16(this.vmaddr);
    w.u16(this.vramPrefetch);
    w.u8(this.m7sel);
    this.m7.forEach((v) => w.i32(v));
    w.i32(this.m7x);
    w.i32(this.m7y);
    w.u8(this.m7Prev);
    w.u8(this.m7bLatest);
    w.i32(this.m7hofs);
    w.i32(this.m7vofs);
    w.u8(this.cgAdd);
    w.u8(this.cgLatch);
    w.u8(this.cgLow);
    w.u8(this.w12sel);
    w.u8(this.w34sel);
    w.u8(this.wobjsel);
    w.bytes(this.wh);
    w.u8(this.wbglog);
    w.u8(this.wobjlog);
    w.u8(this.tm);
    w.u8(this.ts);
    w.u8(this.tmw);
    w.u8(this.tsw);
    w.u8(this.cgwsel);
    w.u8(this.cgadsub);
    w.u16(this.fixedColor);
    w.u8(this.setini);
    w.bool(this.rangeOver);
    w.bool(this.timeOver);
    w.u16(this.latchedH);
    w.u16(this.latchedV);
    w.bool(this.hvLatched);
    w.bool(this.ophctFlip);
    w.bool(this.opvctFlip);
    w.u8(this.ppu1Mdr);
  }

  loadState(r: StateReader): void {
    r.bytes(new Uint8Array(this.vram.buffer, 0, this.vram.byteLength));
    r.bytes(this.oam);
    r.bytes(new Uint8Array(this.cgram.buffer, 0, this.cgram.byteLength));
    this.forceBlank = r.bool();
    this.brightness = r.u8();
    this.objSel = r.u8();
    this.oamAddrReload = r.u16();
    this.oamAddr = r.u16();
    this.oamLatch = r.u8();
    this.bgMode = r.u8();
    this.bg3Priority = r.bool();
    this.bigTiles = r.u8();
    this.mosaic = r.u8();
    r.bytes(this.bgSc);
    r.bytes(this.bgNba);
    for (let i = 0; i < 4; i++) this.hofs[i] = r.i32();
    for (let i = 0; i < 4; i++) this.vofs[i] = r.i32();
    this.scrollPrev = r.u8();
    this.scrollPrev2 = r.u8();
    this.vmain = r.u8();
    this.vmaddr = r.u16();
    this.vramPrefetch = r.u16();
    this.m7sel = r.u8();
    for (let i = 0; i < 4; i++) this.m7[i] = r.i32();
    this.m7x = r.i32();
    this.m7y = r.i32();
    this.m7Prev = r.u8();
    this.m7bLatest = r.u8();
    this.m7hofs = r.i32();
    this.m7vofs = r.i32();
    this.cgAdd = r.u8();
    this.cgLatch = r.u8();
    this.cgLow = r.u8();
    this.w12sel = r.u8();
    this.w34sel = r.u8();
    this.wobjsel = r.u8();
    r.bytes(this.wh);
    this.wbglog = r.u8();
    this.wobjlog = r.u8();
    this.tm = r.u8();
    this.ts = r.u8();
    this.tmw = r.u8();
    this.tsw = r.u8();
    this.cgwsel = r.u8();
    this.cgadsub = r.u8();
    this.fixedColor = r.u16();
    this.setini = r.u8();
    this.rangeOver = r.bool();
    this.timeOver = r.bool();
    this.latchedH = r.u16();
    this.latchedV = r.u16();
    this.hvLatched = r.bool();
    this.ophctFlip = r.bool();
    this.opvctFlip = r.bool();
    this.ppu1Mdr = r.u8();
  }
}
