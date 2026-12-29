/**
 * How far away is what's drawn at one point of the screen? For the processor, which
 * can ask that.
 *
 * The graphics chip keeps the unfinished picture in memory of its own (EFB). The
 * processor sees it from address c8000000 on, a word for each pixel. In the address,
 * bits 2-11 are x, 12-21 are y, and with bit 22 it's the depth instead of the colour.
 * Reading that is slow, so games do it only for a few points. The Wind Waker looks at
 * five around the sun, to know if something hides it. If not, it dazzles.
 *
 * The answer can't come from the graphics card that draws our pictures. It works
 * later, on another thread, and no two of them are quite the same: with that, a
 * movie wouldn't play the same everywhere. So we calculate it here, from the
 * same triangles. For so few points, that isn't much work.
 *
 * What is left out: triangles with holes (the alpha test throws pixels away, for
 * leaves or fences), as it would need the textures to know where the holes are.
 * And depth from textures.
 *
 * 画面のある点に描かれているものは、どれだけ遠くにあるか。プロセッサからの問い
 * 合わせに答える。
 *
 * グラフィックスチップは、描きかけの画像を自分専用のメモリ（EFB）に持っている。
 * プロセッサからは、それがアドレス c8000000 以降に、1 ピクセル 1 ワードで見え
 * る。アドレスのビット 2-11 が x、12-21 が y で、ビット 22 が 1 なら色ではなく
 * 深度になる。読むのに時間がかかるので、ゲームが読むのは数点だけ。「風の
 * タクト」は太陽のまわりの 5 点を調べ、何かに隠れていないかを確かめる。隠れてい
 * なければ、まぶしく光らせる。
 *
 * 答えを、画像を描いているグラフィックスカードから取ることはできない。描画は別
 * のスレッドで後から行われるし、カードによって結果も少しずつ違う。それを使う
 * と、ムービーがどこでも同じようには再生できなくなる。そこで、同じ三角形からこ
 * こで計算する。数点だけなら、たいした計算量ではない。
 *
 * 次のものは考慮しない。まず、穴のある三角形（葉や柵のように、アルファテストで
 * 一部のピクセルを捨てるもの）。穴の位置を知るには、テクスチャが必要になるた
 * め。それと、テクスチャから取る深度。
 */

import type { GameCubeMemory } from "../memory";
import { C, COPY, DRAW, MATRIX_FLOATS, R, RECORD } from "./records";
import { VERTEX_WORDS, VERTICES } from "./vertices";

/** 24 bits. What is cleared usually gets this.
 *  24 ビット。普通、消去した部分はこの値になる。 */
export const FARTHEST = 0xffffff;

/** What there is of the current picture, see `Picture` in records.ts.
 *  描きかけの画像の内容。records.ts の `Picture` を参照。 */
export interface Drawn {
  readonly mem: GameCubeMemory; // has the vertices / 頂点が入っている
  readonly indices: Uint32Array;
  readonly matrices: Float32Array;
  readonly blocks: Float32Array;
  readonly records: Int32Array;
  readonly recordCount: number;
  /** By program: does it leave every pixel, with the depth of its triangle?
   *  プログラムごとに、すべてのピクセルを、三角形の深度のまま残すかどうか。 */
  readonly solid: readonly boolean[];
}

export class Depths {
  /** What the picture was cleared to. / 画像を消去したときの値。 */
  private start = FARTHEST;
  /** Per vertex: x and y in pixels, depth from 0 to 1, and w. The first three still
   *  have to be divided by w.
   *  頂点ごとの x と y（ピクセル単位）、深度（0〜1）、w。最初の 3 つは、まだ w
   *  で割っていない。 */
  private places = new Float64Array(4 * 10_000);
  /** Per record: the lowest x and y of its vertices, then the highest. Most draws are
   *  somewhere else, and need no closer look.
   *  レコードごとに、頂点の x と y の最小値、続いて最大値。ほとんどの DRAW は離
   *  れた場所にあるので、これだけで調べずに済む。 */
  private bounds = new Float64Array(4 * 500);
  /** So many vertices are in there, and those of the draws before this record.
   *  変換の済んだ頂点の数。このレコードより前の DRAW の分は、すべて済んでいる。 */
  private vertices = 0;
  private record = 0;

  /** A new picture begins. / 新しい画像が始まる。 */
  begin(start: number): void {
    this.start = start;
    this.vertices = this.record = 0;
  }

  /** Only draws that change the depth matter. For the bits, see BP_CHANGES.
   *  深度を変える DRAW だけが関係する。ビットの意味は BP_CHANGES を参照。 */
  private static matters(p: Drawn, at: number): boolean {
    const r = p.records;
    return r[at] === DRAW && r[at + R.count] > 0 && !r[at + R.points] && (r[at + R.depth] & 17) === 17 && p.solid[r[at + R.program]];
  }

  /** The same as vertexShader() does with positions, for what is new since the last
   *  time.
   *  vertexShader()が位置に対してする計算と同じ。前回から増えた分だけを処理す
   *  る。 */
  private transform(p: Drawn): void {
    const { indices, matrices: m, blocks: t, records: r } = p;
    const { f32, u32 } = p.mem;
    for (; this.record < p.recordCount; this.record++) {
      const at = this.record * RECORD;
      if (Depths.matters(p, at)) {
        // A draw has vertices of its own, one after the other. Its first index is
        // the lowest, and its last one the highest.
        // 頂点はそれぞれの DRAW に専用のもので、順番に並んでいる。最初の
        // インデックスが最小、最後のインデックスが最大になる。
        const first = r[at + R.first];
        const end = indices[first + r[at + R.count] - 1] + 1;
        if (4 * end > this.places.length) {
          const bigger = new Float64Array(8 * end);
          bigger.set(this.places);
          this.places = bigger;
        }
        if (4 * p.recordCount > this.bounds.length) {
          const bigger = new Float64Array(8 * p.recordCount);
          bigger.set(this.bounds);
          this.bounds = bigger;
        }
        const { places, bounds } = this;
        const box = 4 * this.record;
        if (this.vertices <= indices[first]) { // nothing of this draw is there yet / この DRAW の頂点はまだ 1 つもない
          bounds[box] = bounds[box + 1] = Infinity;
          bounds[box + 2] = bounds[box + 3] = -Infinity;
        }
        const b = r[at + R.transform] >> 2;
        const flat = t[b + 6] !== 0; // without perspective / 遠近感なし
        for (let v = Math.max(indices[first], this.vertices); v < end; v++) {
          const from = (VERTICES >> 2) + v * VERTEX_WORDS;
          const x = f32[from];
          const y = f32[from + 1];
          const z = f32[from + 2];
          const k = (u32[from + 7] & 0xffff) * MATRIX_FLOATS;
          const px = m[k] * x + m[k + 1] * y + m[k + 2] * z + m[k + 3];
          const py = m[k + 4] * x + m[k + 5] * y + m[k + 6] * z + m[k + 7];
          const pz = m[k + 8] * x + m[k + 9] * y + m[k + 10] * z + m[k + 11];
          const w = flat ? 1 : -pz;
          const q = flat ? 1 : pz;
          const right = (t[b] * px + t[b + 1] * q) * t[b + 8] + w * t[b + 10];
          const down = (t[b + 2] * py + t[b + 3] * q) * t[b + 9] + w * t[b + 11];
          places[4 * v] = right;
          places[4 * v + 1] = down;
          places[4 * v + 2] = (t[b + 4] * pz + t[b + 5]) * t[b + 12] + w * t[b + 13];
          places[4 * v + 3] = w;
          // A triangle that begins behind the viewer can be anywhere.
          // 見る人の後ろから始まる三角形は、画面のどこにでもありうる。
          bounds[box] = Math.min(bounds[box], w > 0 ? right / w : -Infinity);
          bounds[box + 1] = Math.min(bounds[box + 1], w > 0 ? down / w : -Infinity);
          bounds[box + 2] = Math.max(bounds[box + 2], w > 0 ? right / w : Infinity);
          bounds[box + 3] = Math.max(bounds[box + 3], w > 0 ? down / w : Infinity);
        }
        this.vertices = end;
      }
      // More vertices may still come to the last one.
      // 最後の DRAW には、まだ頂点が増えるかもしれない。
      if (this.record === p.recordCount - 1) return;
    }
  }

  /** The depth of a pixel, 0 (near) to FARTHEST, after all that was drawn so far.
   *  ここまでに描いたものによる、あるピクセルの深度。0（手前）から FARTHEST ま
   *  で。 */
  at(x: number, y: number, p: Drawn): number {
    this.transform(p);
    const { places, bounds, start } = this;
    const { indices, records: r } = p;
    const mx = x + 0.5; // the middle of the pixel / ピクセルの中心
    const my = y + 0.5;
    let depth = start;
    for (let i = 0; i < p.recordCount; i++) {
      const at = i * RECORD;
      if (r[at] === COPY) {
        const inside = x >= r[at + C.x] && y >= r[at + C.y] && x < r[at + C.x] + r[at + C.width] && y < r[at + C.y] + r[at + C.height];
        if (inside && r[at + C.clear] && r[at + C.depth] & 16) depth = r[at + C.depthValue];
        continue;
      }
      if (!Depths.matters(p, at)) continue;
      if (x < r[at + R.x] || y < r[at + R.y] || x >= r[at + R.x] + r[at + R.width] || y >= r[at + R.y] + r[at + R.height]) continue;
      if (mx < bounds[4 * i] || my < bounds[4 * i + 1] || mx > bounds[4 * i + 2] || my > bounds[4 * i + 3]) continue;
      const compare = (r[at + R.depth] >> 1) & 7;
      const cull = r[at + R.cull];
      const end = r[at + R.first] + r[at + R.count];
      for (let k = r[at + R.first]; k < end; k += 3) {
        // Is the point inside of the triangle? First move everything, so that the
        // point is at 0, 0. To do that before the division by w, move by w times as
        // much. Then there's no need to divide, and triangles that begin behind the
        // viewer, where w is negative, need no special care.
        // 点は三角形の中にあるか。まず、点が原点に来るように全体を動かす。w で
        // 割る前なので、動かす量は w 倍にする。こうすると割り算が要らず、見る人
        // の後ろから始まる（w が負になる）三角形も、特別扱いしなくてよい。
        const a = 4 * indices[k];
        const b = 4 * indices[k + 1];
        const c = 4 * indices[k + 2];
        const aw = places[a + 3];
        const bw = places[b + 3];
        const cw = places[c + 3];
        const ax = places[a] - mx * aw;
        const bx = places[b] - mx * bw;
        const cx = places[c] - mx * cw;
        if ((ax > 0 && bx > 0 && cx > 0) || (ax < 0 && bx < 0 && cx < 0)) continue; // most of them / ほとんどはここで終わる
        const ay = places[a + 1] - my * aw;
        const by = places[b + 1] - my * bw;
        const cy = places[c + 1] - my * cw;
        // How much each corner counts at this point. Inside, all have the same sign.
        // この点での、各頂点の重み。三角形の中なら、すべて同じ符号になる。
        const ofA = bx * cy - cx * by;
        const ofB = cx * ay - ax * cy;
        const ofC = ax * by - bx * ay;
        const all = ofA * aw + ofB * bw + ofC * cw;
        if (all > 0 ? ofA < 0 || ofB < 0 || ofC < 0 : ofA > 0 || ofB > 0 || ofC > 0 || all === 0) continue;
        if (cull & (all > 0 ? 2 : 1)) continue; // we see its front (2), or its back (1) / 見えているのが表（2）か、裏（1）か
        const here = (ofA * places[a + 2] + ofB * places[b + 2] + ofC * places[c + 2]) / all;
        if (!(here >= 0 && here <= 1)) continue; // too near, or too far / 近すぎるか、遠すぎる
        const z = Math.floor(here * FARTHEST);
        // Bit 0 of the comparison: less, bit 1: the same, bit 2: more.
        // 比較のビット 0: 小さい、ビット 1: 等しい、ビット 2: 大きい。
        if (compare & (z < depth ? 1 : z === depth ? 2 : 4)) depth = z;
      }
    }
    return depth;
  }
}
