/**
 * Reads PNG files, for tests that compare with a reference picture.
 *
 * A PNG is a list of chunks. IHDR has the size, IDAT the pixels, compressed as
 * in a ZIP file. Before the compression, each line was turned into differences
 * to its neighbors, in one of five ways ("filters"), because those are mostly
 * small numbers. This undoes both. It can read what the test ROMs come with: 8
 * bits per channel, not interlaced.
 *
 * PNG ファイルを読む。見本の画像と比べるテストのため。
 *
 * PNG は「チャンク」が並んだもの。IHDR に大きさ、IDAT にピクセルが入り、ZIP
 * ファイルと同じ方式で圧縮されている。圧縮の前に、各行は隣との差に変換される。
 * 方法は 5 通り（「フィルター」）あり、差はたいてい小さな数になる。ここでは
 * その両方を元に戻す。読めるのは、テスト ROM に付いてくる形式だけ（1 チャンネル
 * 8 ビット、インターレースなし）。
 */

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

export interface Picture {
  width: number;
  height: number;
  /** Red, green and blue as one number, red highest.
   *  赤、緑、青を 1 つの数にしたもの。赤が最上位。 */
  at(x: number, y: number): number;
}

/** Bytes per pixel, by the color type in IHDR.
 *  1 ピクセルのバイト数。IHDR の色の種類で決まる。 */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 6: 4 };

export function readPng(path: string): Picture {
  const file = readFileSync(path);
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const type = file[25];
  const size = CHANNELS[type];
  if (file[24] !== 8 || size === undefined || file[28] !== 0) throw new Error(`${path}: unsupported kind of PNG`);

  const parts: Buffer[] = [];
  let palette = Buffer.alloc(0);
  for (let at = 8; at < file.length; ) {
    const length = file.readUInt32BE(at);
    const name = file.toString("latin1", at + 4, at + 8);
    const data = file.subarray(at + 8, at + 8 + length);
    if (name === "IDAT") parts.push(data);
    if (name === "PLTE") palette = Buffer.from(data);
    at += 12 + length;
  }

  const lines = inflateSync(Buffer.concat(parts));
  const row = width * size;
  const pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const filter = lines[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const left = i >= size ? pixels[y * row + i - size] : 0;
      const up = y > 0 ? pixels[(y - 1) * row + i] : 0;
      const corner = i >= size && y > 0 ? pixels[(y - 1) * row + i - size] : 0;
      const guess = [0, left, up, (left + up) >> 1, closest(left, up, corner)][filter];
      pixels[y * row + i] = lines[y * (row + 1) + 1 + i] + guess;
    }
  }
  return {
    width,
    height,
    at(x, y) {
      const i = y * row + x * size;
      if (type === 3) return palette.readUIntBE(3 * pixels[i], 3);
      return size >= 3 ? pixels.readUIntBE(i, 3) : pixels[i] * 0x010101;
    },
  };
}

/** The filter that Alan Paeth thought of: whichever of the three is closest to
 *  left + up - corner.
 *  Alan Paeth 氏が考えたフィルター。3 つのうち、left + up - corner に
 *  いちばん近いもの。 */
function closest(left: number, up: number, corner: number): number {
  const byLeft = Math.abs(up - corner);
  const byUp = Math.abs(left - corner);
  const byCorner = Math.abs(left + up - 2 * corner);
  if (byLeft <= byUp && byLeft <= byCorner) return left;
  return byUp <= byCorner ? up : corner;
}
