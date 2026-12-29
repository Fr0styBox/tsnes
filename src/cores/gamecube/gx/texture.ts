/**
 * The GameCube's texture formats. The renderer calls decodeTexture() for each
 * texture that is new, and WebGL gets 4 bytes per texel. (A TEXEL is a pixel of
 * a texture.) picture.ts only needs to know how many bytes one has.
 *
 * Textures are stored in TILES of 32 bytes (64 for RGBA8), because that is
 * what the graphics chip's texture memory reads at a time: neighbours on the
 * screen are then also neighbours in memory. How many texels fit into a tile
 * depends on the format. Rows and columns that aren't a multiple of a tile
 * are filled up.
 *
 *   number  name    bits  tile
 *   0       I4      4     8 x 8   intensity: the same in red, green, blue, alpha
 *   1       I8      8     8 x 4
 *   2       IA4     8     8 x 4   alpha and intensity, 4 bits each
 *   3       IA8     16    4 x 4
 *   4       RGB565  16    4 x 4
 *   5       RGB5A3  16    4 x 4   1 rrrrr ggggg bbbbb, or 0 aaa rrrr gggg bbbb
 *   6       RGBA8   32    4 x 4   first all alpha and red, then green and blue
 *   8       CI4     4     8 x 8   numbers of colours in a palette
 *   9       CI8     8     8 x 4
 *   10      CI14    16    4 x 4
 *   14      CMPR    4     8 x 8   compressed: four blocks of 4 x 4
 *
 * Compressed is S3's method, like DXT1 on PCs: 8 bytes for 4 x 4 texels, two
 * colours and per texel two bits, that choose one of them or a mixture.
 *
 * A texture on something far away would flicker, as each pixel on the screen
 * hits one of many texels at random. So there can be smaller versions of it,
 * each half as wide and high as the one before, for the graphics chip to
 * choose from: LEVELS, or "mipmaps". They follow each other in memory.
 *
 * ゲームキューブのテクスチャ形式。レンダラーが、新しいテクスチャごとに
 * decodeTexture()を呼び出し、1 テクセルにつき 4 バイトにしたものを WebGL に
 * 渡す。（テクセル（texel）は、テクスチャの 1 ピクセルのこと。）picture.ts が
 * 必要とするのは、テクスチャのバイト数だけ。
 *
 * テクスチャは、32 バイト（RGBA8 では 64 バイト）のタイルに分けて保存されて
 * いる。グラフィックスチップのテクスチャメモリが一度に読む単位がこれで、画面で
 * 隣り合うものがメモリでも近くに並ぶ。1 つのタイルに何テクセル入るかは、形式
 * によって違う。行や列の数がタイルの倍数でないときは、足りない分を埋めてある。
 *
 *   番号  名前    ビット  タイル
 *   0     I4      4       8 x 8  明るさ。赤、緑、青、アルファが同じ値になる
 *   1     I8      8       8 x 4
 *   2     IA4     8       8 x 4  アルファと明るさ、4 ビットずつ
 *   3     IA8     16      4 x 4
 *   4     RGB565  16      4 x 4
 *   5     RGB5A3  16      4 x 4  1 rrrrr ggggg bbbbb または 0 aaa rrrr gggg bbbb
 *   6     RGBA8   32      4 x 4  先にアルファと赤をすべて、次に緑と青
 *   8     CI4     4       8 x 8  パレットの色の番号
 *   9     CI8     8       8 x 4
 *   10    CI14    16      4 x 4
 *   14    CMPR    4       8 x 8  圧縮形式。4 x 4 のブロックが 4 つ
 *
 * 圧縮形式は S3 の方式で、PC の DXT1 に似ている。4 x 4 テクセルが 8 バイトに
 * なる。色が 2 つあり、テクセルごとの 2 ビットで、そのどちらか、または混ぜた色
 * を選ぶ。
 *
 * 遠くにある物のテクスチャは、そのままではちらつく。画面の 1 ピクセルが、
 * たくさんのテクセルのどれに当たるかが、その時々で変わるためだ。そこで、縦横が
 * 1 つ前の半分になった縮小版をいくつか用意しておき、グラフィックスチップに選ば
 * せることができる。これをレベル、またはミップマップという。メモリでは続けて並
 * んでいる。
 */

import { type GameCubeMemory, RAM, RAM_MASK } from "../memory";

export const CI4 = 8;
export const CI8 = 9;
export const CI14 = 10;
const CMPR = 14;
/** Not a texture format, but that of the picture for the TV, for pictures that the
 *  processor has drawn: two pixels in 4 bytes, row by row. See fromVideo().
 *  テクスチャの形式ではなく、テレビ用の画像の形式。プロセッサが描いた画像に使う。
 *  2 ピクセルが 4 バイトで、行の順に並ぶ。fromVideo()を参照。 */
export const VIDEO = 15;

/** Bits per texel, and texels in a tile, by format. 0: there is no such format.
 *  形式ごとの、1 テクセルのビット数と、タイルの縦横のテクセル数。0: その形式は
 *  存在しない。 */
const BITS = [4, 8, 8, 16, 16, 16, 32, 0, 4, 8, 16, 0, 0, 0, 4, 0];
const TILE_WIDTH = [8, 8, 8, 4, 4, 4, 4, 0, 8, 8, 4, 0, 0, 0, 8, 0];
const TILE_HEIGHT = [8, 4, 4, 4, 4, 4, 4, 0, 8, 4, 4, 0, 0, 0, 8, 0];

/** Bytes of a texture in RAM; 0 for a format that doesn't exist.
 *  テクスチャが RAM で占めるバイト数。存在しない形式なら 0。 */
export function textureBytes(format: number, width: number, height: number): number {
  const [w, h] = [TILE_WIDTH[format], TILE_HEIGHT[format]];
  return w ? (Math.ceil(width / w) * w * Math.ceil(height / h) * h * BITS[format]) >> 3 : 0;
}
/** Each level is half the size of the one before, but not less than 1.
 *  各レベルの大きさは 1 つ前の半分。ただし 1 より小さくはならない。 */
export const levelSize = (size: number, level: number): number => Math.max(size >> level, 1);

/** All levels together. / 全レベルの合計。 */
export function levelsBytes(format: number, width: number, height: number, levels: number): number {
  let bytes = 0;
  for (let i = 0; i < levels; i++) bytes += textureBytes(format, levelSize(width, i), levelSize(height, i));
  return bytes;
}
/** Colours that a texture can have in its palette. (CI14 has two bits per texel
 *  that aren't used.)
 *  テクスチャのパレットに入る色の数。（CI14 では、1 テクセルのうち 2 ビットが使
 *  われない。） */
export const paletteSize = (format: number): number => (format === CI4 ? 16 : format === CI8 ? 256 : format === CI14 ? 16384 : 0);

// Colours are red, green, blue, alpha from the lowest byte up, as WebGL wants.
// WebGL に合わせて、最下位のバイトから赤、緑、青、アルファの順に並べる。
const rgba = (r: number, g: number, b: number, a: number): number => (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
// More bits out of few: repeat them, so that all ones stay all ones.
// 少ないビットを 8 ビットに増やす。同じビットを繰り返すと、すべて 1 の値は
// すべて 1 のままになる。
const from3 = (x: number): number => (x << 5) | (x << 2) | (x >> 1);
const from4 = (x: number): number => x * 17;
const from5 = (x: number): number => (x << 3) | (x >> 2);
const from6 = (x: number): number => (x << 2) | (x >> 4);

// Texels of 16 bits.
// 16 ビットのテクセル。
export const rgb565 = (v: number): number => rgba(from5(v >> 11), from6((v >> 5) & 63), from5(v & 31), 255);
export const ia8 = (v: number): number => rgba(v & 255, v & 255, v & 255, v >> 8);
export const rgb5a3 = (v: number): number => v & 0x8000
  ? rgba(from5((v >> 10) & 31), from5((v >> 5) & 31), from5(v & 31), 255)
  : rgba(from4((v >> 8) & 15), from4((v >> 4) & 15), from4(v & 15), from3((v >> 12) & 7));
/** Palettes have one of three formats. / パレットの形式は 3 つのうちのどれか。 */
const PALETTE = [ia8, rgb565, rgb5a3];

/** To 4 bytes per texel, row by row. `bytes` is in the GameCube's order. It goes
 *  from tile to tile: `left` and `top` are where one begins.
 *  1 テクセル 4 バイトにし、行の順に並べる。`bytes` はゲームキューブのバイト
 *  順。タイルを順に処理していき、`left` と `top` はそのタイルが始まる位置を
 *  表す。 */
export function decodeTexture(
  format: number, width: number, height: number, bytes: Uint8Array, palette: Uint16Array | null, paletteFormat: number,
): Uint32Array<ArrayBuffer> {
  if (format === VIDEO) return fromVideo(bytes, width * height);
  const out = new Uint32Array(width * height);
  const colours = palette && Uint32Array.from(palette, PALETTE[paletteFormat] ?? ia8);
  const [w, h] = [TILE_WIDTH[format], TILE_HEIGHT[format]];
  if (!w) return out;
  // Tiles at the right and lower edge may have texels that aren't in the texture.
  // 右端と下端のタイルには、テクスチャの外になるテクセルが含まれることがある。
  const put = (x: number, y: number, v: number): void => {
    if (x < width && y < height) out[y * width + x] = v;
  };
  let at = 0;
  for (let top = 0; top < height; top += h) {
    for (let left = 0; left < width; left += w) {
      if (format === CMPR) {
        for (let block = 0; block < 4; block++, at += 8) compressed(bytes, at, left + 4 * (block & 1), top + 4 * (block >> 1), put);
        continue;
      }
      for (let y = top; y < top + h; y++) {
        for (let x = left; x < left + w; x++) {
          const i = (y - top) * w + x - left; // number of the texel in its tile / タイル内でのテクセルの番号
          if (BITS[format] === 4) {
            const v = (bytes[at + (i >> 1)] >> (i & 1 ? 0 : 4)) & 15;
            put(x, y, format === CI4 ? colours![v] : rgba(from4(v), from4(v), from4(v), from4(v)));
          } else if (BITS[format] === 8) {
            const v = bytes[at + i];
            const light = from4(v & 15);
            put(x, y, format === CI8 ? colours![v] : format === 1 ? rgba(v, v, v, v) : rgba(light, light, light, from4(v >> 4)));
          } else {
            const v = (bytes[at + 2 * i] << 8) | bytes[at + 2 * i + 1];
            if (format === 3) put(x, y, ia8(v));
            else if (format === 4) put(x, y, rgb565(v));
            else if (format === 5) put(x, y, rgb5a3(v));
            else if (format === 6) put(x, y, rgba(v & 255, bytes[at + 32 + 2 * i], bytes[at + 33 + 2 * i], v >> 8));
            else put(x, y, colours![v & 0x3fff]);
          }
        }
      }
      at += (w * h * BITS[format]) >> 3;
    }
  }
  return out;
}

/**
 * What the TV gets isn't red, green and blue. As in television signals, and in most
 * video files today, there is a brightness Y for each pixel, but for every two pixels
 * only one colour. That is said with two numbers: how much bluer (Cb) and how much
 * redder (Cr) than grey. The eye doesn't notice, as it sees colours less sharply than
 * brightness. The 4 bytes are Y, Cb, Y, Cr. Black is Y = 16, white 235, and 128 means
 * no colour.
 *
 * テレビに送るのは、赤、緑、青ではない。テレビの信号や、今のほとんどの動画ファイル
 * と同じく、明るさ Y はピクセルごとにあるが、色は 2 ピクセルに 1 つしかない。色は、
 * 灰色と比べてどれだけ青いか（Cb）、どれだけ赤いか（Cr）という 2 つの数で表す。人の
 * 目は、明るさほど細かくは色を見分けられないので、気づかない。4 バイトの順は Y、Cb、
 * Y、Cr。Y は 16 が黒、235 が白。Cb と Cr は 128 が色なし。
 */
function fromVideo(bytes: Uint8Array, pixels: number): Uint32Array<ArrayBuffer> {
  const out = new Uint8ClampedArray(4 * pixels);
  for (let i = 0; i < pixels; i++) {
    const pair = 4 * (i >> 1);
    const y = 1.164 * (bytes[2 * i] - 16);
    const [cb, cr] = [bytes[pair + 1] - 128, bytes[pair + 3] - 128];
    out[4 * i] = y + 1.596 * cr;
    out[4 * i + 1] = y - 0.392 * cb - 0.813 * cr;
    out[4 * i + 2] = y + 2.017 * cb;
    out[4 * i + 3] = 255;
  }
  return new Uint32Array(out.buffer);
}

/** A single texel of a texture at address `at` in RAM, `width` texels wide. For
 *  pixel.ts, which only needs a few of them. `palette`: where in the graphics chip's
 *  memory for palettes the first colour is.
 *  RAM のアドレス `at` にある、幅 `width` テクセルのテクスチャから、1 つのテクセルだけ
 *  を読む。少しのテクセルしか要らない pixel.ts のためのもの。`palette`: パレットの最初
 *  の色が、グラフィックスチップのパレット用メモリのどこにあるか。 */
export function texelAt(
  mem: GameCubeMemory, format: number, at: number, width: number, x: number, y: number,
  colours: Uint16Array, palette: number, paletteFormat: number,
): number {
  const byte = (i: number): number => mem.u8[(RAM + (i & RAM_MASK)) ^ 3];
  const [w, h, bits] = [TILE_WIDTH[format], TILE_HEIGHT[format], BITS[format]];
  if (!w) return 0;
  const tile = at + ((Math.floor(y / h) * Math.ceil(width / w) + Math.floor(x / w)) * w * h * bits) / 8;
  const i = (y % h) * w + (x % w); // number of the texel in its tile / タイルの中で何番目のテクセルか
  const chosen = (n: number): number => (PALETTE[paletteFormat] ?? ia8)(colours[palette + n]);
  if (format === CMPR) {
    const block = new Uint8Array(8);
    const from = tile + 8 * (((y & 4) >> 1) | ((x & 4) >> 2));
    for (let k = 0; k < 8; k++) block[k] = byte(from + k);
    let texel = 0;
    compressed(block, 0, 0, 0, (u, v, c) => {
      if (u === (x & 3) && v === (y & 3)) texel = c;
    });
    return texel;
  }
  if (bits === 4) {
    const v = (byte(tile + (i >> 1)) >> (i & 1 ? 0 : 4)) & 15;
    return format === CI4 ? chosen(v) : rgba(from4(v), from4(v), from4(v), from4(v));
  }
  if (bits === 8) {
    const v = byte(tile + i);
    const light = from4(v & 15);
    return format === CI8 ? chosen(v) : format === 1 ? rgba(v, v, v, v) : rgba(light, light, light, from4(v >> 4));
  }
  const v = (byte(tile + 2 * i) << 8) | byte(tile + 2 * i + 1);
  switch (format) {
    case 3: return ia8(v);
    case 4: return rgb565(v);
    case 5: return rgb5a3(v);
    case 6: return rgba(v & 255, byte(tile + 32 + 2 * i), byte(tile + 33 + 2 * i), v >> 8);
  }
  return chosen(v & 0x3fff);
}

/** One block of 4 x 4 texels: two colours in 565, then a byte for each row, with
 *  two bits per texel, the leftmost in the highest bits.
 *  4 x 4 テクセルのブロック 1 つ。565 形式の色が 2 つあり、その後に 1 行につき
 *  1 バイトが続く。1 テクセルは 2 ビットで、最上位のビットが左端になる。 */
function compressed(b: Uint8Array, at: number, left: number, top: number, put: (x: number, y: number, v: number) => void): void {
  const [c0, c1] = [(b[at] << 8) | b[at + 1], (b[at + 2] << 8) | b[at + 3]];
  const [x, y] = [rgb565(c0), rgb565(c1)];
  /** p eighths of the first colour, and q eighths of the second.
   *  1 つ目の色を 8 分の p、2 つ目の色を 8 分の q の割合で混ぜる。 */
  const mix = (p: number, q: number, alpha: number): number => {
    const one = (shift: number): number => (((x >>> shift) & 255) * p + ((y >>> shift) & 255) * q) >> 3;
    return rgba(one(0), one(8), one(16), alpha);
  };
  // The first colour being the larger number means: two mixtures. Else there
  // is only the middle, and "transparent". This chip mixes 5 to 3, not 2 to
  // 1 as PCs do.
  // 1 つ目の色の方が数として大きければ、混ぜた色が 2 つある。そうでなければ、
  // 中間の色 1 つと「透明」になる。このチップが混ぜる割合は 5 対 3 で、PC の
  // ような 2 対 1 ではない。
  const colours = c0 > c1 ? [x, y, mix(5, 3, 255), mix(3, 5, 255)] : [x, y, mix(4, 4, 255), mix(4, 4, 0)];
  for (let i = 0; i < 16; i++) put(left + (i & 3), top + (i >> 2), colours[(b[at + 4 + (i >> 2)] >> (6 - 2 * (i & 3))) & 3]);
}
