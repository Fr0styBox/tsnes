/**
 * Pictures for the scripts that compare graphics: PNG files, and how much two
 * pictures differ.
 *
 * 描画を比べるスクリプトが使う、絵のための部品。PNG ファイルの読み書きと、2 つの
 * 絵がどれだけ違うかの計算。
 */

import { crc32, deflateSync, inflateSync } from "node:zlib";

export interface Pixels {
  width: number;
  height: number;
  rgb: Uint8Array;
}

/**
 * A PNG file: 8 bytes to recognize it, and then parts, each with its length, a
 * name, content and a checksum. IHDR has the size and kind of the picture, IDAT
 * the pixels, compressed.
 *
 * Before that, each row was replaced by its difference to a guess, as small
 * numbers compress better. The first byte of a row says what the guess is: 0
 * nothing, 1 the pixel to the left, 2 the one above, 3 the average of both, 4
 * whichever of left, above and above left is closest to left + above - above
 * left ("Paeth").
 *
 * PNG ファイル。先頭に PNG だと示す 8 バイトがあり、そのあとに部品（チャンク）
 * が続く。各部品は長さ、名前、中身、チェックサムからなる。IHDR には絵の大きさと
 * 種類、IDAT には圧縮されたピクセルが入る。
 *
 * 圧縮の前に、各行は予測値との差に置き換えられている。小さい数のほうがよく縮む
 * からだ。行の最初のバイトが予測の方法を示す。0 は予測なし、1 は左のピクセル、2
 * は上のピクセル、3 は両者の平均、4 は左、上、左上のうち、左 + 上 - 左上 に
 * いちばん近いもの（"Paeth"）。
 */
export function readPng(file: Buffer): Pixels {
  let [width, height, channels] = [0, 0, 3];
  const data: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at);
    const part = file.subarray(at + 8, at + 8 + length);
    const name = file.toString("latin1", at + 4, at + 8);
    if (name === "IHDR") [width, height, channels] = [part.readUInt32BE(0), part.readUInt32BE(4), part[9] === 6 ? 4 : 3];
    else if (name === "IDAT") data.push(part);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const row = width * channels;
  const all = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const at = y * row + i;
      const left = i >= channels ? all[at - channels] : 0;
      const up = y ? all[at - row] : 0;
      const corner = y && i >= channels ? all[at - row - channels] : 0;
      let guess = [0, left, up, (left + up) >> 1][kind] ?? 0;
      if (kind === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      all[at] = raw[y * (row + 1) + 1 + i] + guess;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) for (let k = 0; k < 3; k++) rgb[3 * i + k] = all[channels * i + k];
  return { width, height, rgb };
}
/** The simplest kind: 8 bits for each of red, green, blue, and no guessing.
 *  いちばん単純な種類。赤、緑、青が 8 ビットずつで、予測は使わない。 */
export function writePng({ width, height, rgb }: Pixels): Buffer {
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const part = (name: string, bytes: Buffer): Buffer => {
    const out = Buffer.alloc(12 + bytes.length);
    out.writeUInt32BE(bytes.length);
    out.write(name, 4, "latin1");
    out.set(bytes, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + bytes.length)), 8 + bytes.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", deflateSync(raw)), part("IEND", Buffer.alloc(0)),
  ]);
}

// ---- comparing / 比較 ------------------------------------------------------------------

/** Per pixel, the colour that differs most: average, and share of pixels
 *  where it's easy to measure (8 of 255) and easy to see (40).
 *  ピクセルごとに、差がいちばん大きい色を見る。その平均と、測ればわかる差（255
 *  のうち 8）を超えたピクセルの割合、目で見てわかる差（40）を超えたピクセルの
 *  割合を出す。 */
export function compare(a: Pixels, b: Pixels): string {
  if (a.width !== b.width || a.height !== b.height) return `sizes differ: ${a.width}x${a.height}, ${b.width}x${b.height}`;
  const n = a.width * a.height;
  let [sum, some, much] = [0, 0, 0];
  for (let i = 0; i < 3 * n; i += 3) {
    const d = Math.max(Math.abs(a.rgb[i] - b.rgb[i]), Math.abs(a.rgb[i + 1] - b.rgb[i + 1]), Math.abs(a.rgb[i + 2] - b.rgb[i + 2]));
    sum += d;
    if (d > 8) some++;
    if (d > 40) much++;
  }
  return `${(sum / n).toFixed(1)} (${((100 * some) / n).toFixed(1)}%, ${((100 * much) / n).toFixed(1)}%)`;
}
/** Three pictures next to each other: both, and four times their difference.
 *  3 つの絵を横に並べる。両方の絵と、その差を 4 倍にしたもの。 */
export function sideBySide(a: Pixels, b: Pixels): Pixels {
  const { width, height } = a;
  const rgb = new Uint8Array(3 * width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < 3 * width; i++) {
      const [from, to] = [3 * width * y + i, 9 * width * y + i];
      rgb[to] = a.rgb[from];
      rgb[to + 3 * width] = b.rgb[from];
      rgb[to + 6 * width] = Math.min(4 * Math.abs(a.rgb[from] - b.rgb[from]), 255);
    }
  }
  return { width: 3 * width, height, rgb };
}
