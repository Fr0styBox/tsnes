/**
 * Loading texture memory: LOAD_TILE, LOAD_BLOCK and LOAD_TLUT.
 *
 * TMEM is 4 KB in 512 words of 64 bits. Every texel the RDP samples comes from
 * here, never from RDRAM. Three things about its layout matter:
 *
 * - Odd rows are stored with the two 32-bit halves of each word swapped.
 *   Filtering needs texels from two rows at once, and this puts them in
 *   different memory banks. The sampler undoes it.
 * - 32-bit RGBA texels are split: red/green in the lower 2 KB, blue/alpha at
 *   the same place in the upper 2 KB. YUV likewise: chroma low, luma high.
 * - Palettes live in the upper 2 KB, each color stored four times over so that
 *   four texels can be looked up at once.
 *
 * All three loads move 64 bits per step from RDRAM. How far a step moves in
 * texture coordinates follows from the image's pixel size; where it lands in
 * TMEM follows from the tile's. The two are normally the same. When they
 * aren't, words are skipped or written twice, as in the loops below.
 *
 * テクスチャメモリへの読み込み: LOAD_TILE、LOAD_BLOCK、LOAD_TLUT。
 *
 * TMEM は 4 KB で、64 ビットのワードが 512 個ある。RDP が参照するテクセルは
 * すべてここから読まれ、RDRAM から直接読まれることはない。配置で重要な点は 3 つ
 * ある。
 *
 * - 奇数行では、各ワードの 32 ビットの前半と後半を入れ替えて格納する。
 *   フィルタリングでは 2 つの行のテクセルが同時に必要で、こうすると別々の
 *   メモリバンクに入る。テクセルを読むときに元へ戻す。
 * - 32 ビットの RGBA テクセルは分けて置く。赤と緑は下位 2 KB、青とアルファは
 *   上位 2 KB の同じ位置。YUV も同様で、色差が下位、輝度が上位。
 * - パレットは上位 2 KB に置く。各色を 4 回ずつ格納し、4 テクセル分を同時に
 *   引けるようにする。
 *
 * 3 つの読み込みはどれも、1 ステップで RDRAM から 64 ビットを移す。1 ステップで
 * テクスチャ座標がどれだけ進むかは、イメージのピクセルサイズで決まる。TMEM の
 * どこに入るかは、タイルのピクセルサイズで決まる。普通は両者が同じ。違う場合
 * は、下のループのとおり、ワードが飛ばされたり二度書かれたりする。
 */

import { type N64Memory, RDRAM_MASK, TMEM_BASE } from "../memory";
import { RGBA_FORMAT, T_ADDR, T_FORMAT, T_SH, T_SL, T_STRIDE, T_TH, T_TL, YUV_FORMAT } from "./setup";

/** SET_TEXTURE_IMAGE: where in RDRAM loads read from.
 *  SET_TEXTURE_IMAGE: 読み込み元になる RDRAM の場所。 */
export interface TextureImage {
  addr: number;
  width: number;
  size: number;
}

/** 16 bits at any byte address. / 任意のバイトアドレスから 16 ビットを読む。 */
function read16(mem: N64Memory, addr: number): number {
  const a = addr & RDRAM_MASK;
  if (!(a & 1)) return mem.u16[(a ^ 2) >> 1];
  return (mem.u8[a ^ 3] << 8) | mem.u8[((a + 1) & RDRAM_MASK) ^ 3];
}

/** One 64-bit step of a load, as halfwords.
 *  読み込みの 1 ステップ分の 64 ビット。ハーフワード単位で持つ。 */
const step = new Uint16Array(4);

/**
 * Write `step` to TMEM. `texel` is how far along the row it goes and `row`
 * which row, both relative to the tile.
 *
 * `step` を TMEM に書く。`texel` は行の中での位置、`row` は行の番号で、どちらも
 * タイルからの相対値。
 */
function store(mem: N64Memory, tile: number, texel: number, row: number): void {
  const { i32, u16 } = mem;
  const format = i32[tile + T_FORMAT] >> 2;
  const size = i32[tile + T_FORMAT] & 3;
  const yuv = format === YUV_FORMAT;
  // Counted in halfwords from here on.
  // ここから先はハーフワード単位で数える。
  const along = yuv ? texel >> 1 : (texel << Math.min(size, 2)) >> 2;
  const word = ((i32[tile + T_ADDR] + i32[tile + T_STRIDE] * row) >> 1) + (along & ~3);
  const swap = (row & 1) << 1;
  // TMEM has four banks a halfword wide. If a step starts at an odd one
  // (only when image and tile disagree on size), bank 0 wraps around to
  // the next word.
  // TMEM には、ハーフワード幅のバンクが 4 つある。ステップが奇数のバンクから
  // 始まる場合（イメージとタイルのサイズが違うときだけ起きる）、バンク 0 は次の
  // ワードに回り込む。
  const place = (i: number): number => (word + i + (i < (along & 1) ? 4 : 0)) ^ swap;

  if (yuv || (format === RGBA_FORMAT && size === 3)) {
    // Two halfwords to each half of TMEM.
    // TMEM の上位と下位の半分に、ハーフワードを 2 つずつ。
    for (let i = 0; i < 2; i++) {
      const to = place((along & 2) + i) & 0x3ff;
      const a = step[2 * i];
      const b = step[2 * i + 1];
      u16[(TMEM_BASE >> 1) + (to ^ 1)] = yuv ? (a & 0xff00) | (b >> 8) : a;
      u16[(TMEM_BASE >> 1) + ((to | 0x400) ^ 1)] = yuv ? ((a & 0xff) << 8) | (b & 0xff) : b;
    }
    return;
  }
  const half = word & 0x400;
  for (let i = 0; i < 4; i++) {
    u16[(TMEM_BASE >> 1) + (((place(i) & 0x3ff) | half) ^ 1)] = step[i];
  }
}

function fetch(mem: N64Memory, src: number): void {
  for (let i = 0; i < 4; i++) step[i] = read16(mem, src + 2 * i);
}

/** All loads leave their coordinates in the tile, like SET_TILE_SIZE.
 *  どの読み込みも、SET_TILE_SIZE と同じように、座標をタイルに残す。 */
export function setTileSize(mem: N64Memory, tile: number, w0: number, w1: number): void {
  mem.i32[tile + T_SL] = (w0 >>> 12) & 0xfff;
  mem.i32[tile + T_TL] = w0 & 0xfff;
  mem.i32[tile + T_SH] = (w1 >>> 12) & 0xfff;
  mem.i32[tile + T_TH] = w1 & 0xfff;
}

/**
 * The ordinary case: image and tile agree on the pixel size and nothing is
 * split, so a step is just two words copied. Does `steps` of them for a row
 * number that goes up by `dxt` / 2048 each. False if store() has to do it.
 *
 * 普通の場合: イメージとタイルのピクセルサイズが同じで、分割もないので、1
 * ステップは 2 ワードのコピーで済む。これを `steps` 回繰り返す。行番号は 1 回
 * ごとに `dxt` / 2048 ずつ増える。store()で処理する必要があれば false を返す。
 */
function copy(mem: N64Memory, image: TextureImage, tile: number, src: number, steps: number, row: number, dxt: number): boolean {
  const { i32, u32 } = mem;
  const format = i32[tile + T_FORMAT];
  const plain = (format & 3) === image.size && image.size < 3 && format >> 2 !== YUV_FORMAT;
  if (!plain || src & 3 || src + steps * 8 > RDRAM_MASK) return false;
  const addr = i32[tile + T_ADDR];
  const stride = i32[tile + T_STRIDE];
  const from = src >> 2;
  for (let n = 0, t = row << 11; n < steps; n++, t += dxt) {
    const y = t >> 11;
    const to = (TMEM_BASE + ((addr + stride * y + n * 8) & 0xfff)) >> 2;
    const swap = y & 1;
    u32[to + swap] = u32[from + n * 2];
    u32[to + 1 - swap] = u32[from + n * 2 + 1];
  }
  return true;
}

/** LOAD_TILE: a rectangle of the image. / LOAD_TILE: イメージの中の矩形。 */
export function loadTile(mem: N64Memory, image: TextureImage, tile: number, w0: number, w1: number): void {
  setTileSize(mem, tile, w0, w1);
  const sl = (w0 >>> 14) & 0x3ff;
  const tl = (w0 >>> 2) & 0x3ff;
  const width = (((w1 >>> 14) & 0x3ff) - sl + 1) & 0xfff;
  const rows = ((w1 >>> 2) & 0x3ff) - tl + 1;
  if (image.size === 0) return; // the real chip hangs / 実機のチップはハングする
  const texels = 16 >> image.size; // per 64 bits / 64 ビットあたり
  for (let row = 0; row < rows; row++) {
    let src = image.addr + (((image.width * (tl + row) + sl) << image.size) >> 1);
    if (copy(mem, image, tile, src, Math.ceil(width / texels), row, 0)) continue;
    for (let s = 0; s < width; s += texels, src += 8) {
      fetch(mem, src);
      store(mem, tile, s, row);
    }
  }
}

/**
 * LOAD_BLOCK: one long run, which is faster on the bus. The row number,
 * needed for the odd-row swap, comes from a counter that advances by dxt
 * (1.11 fixed point) every 64 bits.
 *
 * LOAD_BLOCK: 長いひと続きのデータ。このほうがバスの転送が速い。奇数行の
 * 入れ替えに必要な行番号は、64 ビットごとに dxt（1.11 固定小数点）ずつ進む
 * カウンタから得る。
 */
export function loadBlock(mem: N64Memory, image: TextureImage, tile: number, w0: number, w1: number): void {
  setTileSize(mem, tile, w0, w1);
  const sl = (w0 >>> 12) & 0xfff;
  const tl = w0 & 0xfff;
  const width = (((w1 >>> 12) & 0xfff) - sl + 1) & 0xfff;
  const dxt = w1 & 0xfff;
  if (image.size === 0 || width > 2048) return;
  const texels = 16 >> image.size;
  let src = image.addr + (((image.width * (tl & 0x3ff) + sl) << image.size) >> 1);
  if (copy(mem, image, tile, src, Math.ceil(width / texels), 0, dxt)) return;
  for (let s = 0, t = 0; s < width; s += texels, src += 8, t += dxt) {
    fetch(mem, src);
    store(mem, tile, s, t >> 11);
  }
}

/** LOAD_TLUT: palette colors, each repeated across a whole 64-bit word.
 *  LOAD_TLUT: パレットの色。1 色を 64 ビットのワード全体に繰り返して書く。 */
export function loadTlut(mem: N64Memory, image: TextureImage, tile: number, w0: number, w1: number): void {
  setTileSize(mem, tile, w0, w1);
  const sl = (w0 >>> 14) & 0x3ff;
  const tl = (w0 >>> 2) & 0x3ff;
  const width = (((w1 >>> 14) & 0x3ff) - sl + 1) & 0xfff;
  if (image.size === 0 || (w1 & 0xfff) >> 2 > tl) return; // hangs, too / これもハングする
  const texels = 16 >> image.size;
  // With the intended 16-bit image each step reads one color, not four.
  // 本来の 16 ビットのイメージなら、1 ステップで読む色は 4 つではなく 1 つ。
  const colors = image.size === 2 ? 1 : texels;
  let src = image.addr + (((image.width * tl + sl) << image.size) >> 1);
  for (let i = 0; i * colors < width; i++, src += (colors << image.size) >> 1) {
    if (src & 1) fetch(mem, src);
    else step.fill(read16(mem, src));
    store(mem, tile, i * texels * 4, 0);
  }
}
