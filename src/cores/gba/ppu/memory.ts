/**
 * The picture chip's three memories.
 *
 *   palette   1 KB   256 colors for the backgrounds, 256 for the sprites
 *   VRAM     96 KB   what things look like: tiles, maps, bitmaps
 *   OAM       1 KB   where the sprites are ("object attribute memory")
 *
 * The program can read and write all of them, at 05000000, 06000000 and
 * 07000000. But each can only do one thing at a time. If the picture chip is
 * reading, the CPU has to wait for a cycle. (ppu.ts)
 *
 * `16` and `32` are the same bytes, seen in larger units.
 *
 * 画面用チップの 3 つのメモリ。
 *
 *   パレット   1 KB   背景用に 256 色、スプライト用に 256 色
 *   VRAM      96 KB   見た目のデータ。タイル、マップ、ビットマップ
 *   OAM        1 KB   スプライトの位置（object attribute memory）
 *
 * プログラムはどれも読み書きできる。アドレスは 05000000、06000000、07000000。
 * ただし、それぞれ一度に 1 つのことしかできない。チップが読んでいる間、CPU は 1
 * サイクル待たされる。（ppu.ts）
 *
 * `16` と `32` は、同じバイト列をより大きな単位で見たもの。
 */
export class PictureMemory {
  readonly palette = new Uint8Array(0x400);
  readonly palette16 = new Uint16Array(this.palette.buffer);
  readonly palette32 = new Int32Array(this.palette.buffer);

  readonly vram = new Uint8Array(0x18000);
  readonly vram16 = new Uint16Array(this.vram.buffer);
  readonly vram32 = new Int32Array(this.vram.buffer);

  readonly oam = new Uint8Array(0x400);
  readonly oam16 = new Uint16Array(this.oam.buffer);
  readonly oam32 = new Int32Array(this.oam.buffer);
}

/** Where the sprites' part of VRAM begins: tiles 0 to 1023.
 *  VRAM の中で、スプライトの領域が始まるところ。タイル 0〜1023。 */
export const SPRITE_TILES = 0x10000;
/** In the bitmap modes, the backgrounds take 16 KB of that.
 *  ビットマップのモードでは、そのうち 16 KB を背景が使う。 */
export const SPRITE_TILES_BITMAP = 0x14000;
