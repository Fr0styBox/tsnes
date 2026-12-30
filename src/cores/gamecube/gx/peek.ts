/**
 * What is at one point of the screen? For the processor, which can ask that.
 *
 * The graphics chip keeps the unfinished picture in memory of its own (EFB). The
 * processor sees it from address c8000000 on, a word for each pixel. In the address,
 * bits 2-11 are x, 12-21 are y, and with bit 22 it's the depth instead of the colour.
 * Reading that is slow, so games do it only for a few points. The Wind Waker looks at
 * the depth of five around the sun, to know if something hides it. If not, it dazzles.
 *
 * The answer can't come from the graphics card that draws our pictures. It works
 * later, on another thread, and no two of them are quite the same: with that, a
 * movie wouldn't play the same everywhere. So we calculate it here: go through all
 * that was drawn so far, find the triangles that cover this point, and do with each
 * what the graphics chip does (pixel.ts). For so few points, that isn't much work.
 *
 * 画面のある点に、何が描かれているか。プロセッサからの問い合わせに答える。
 *
 * グラフィックスチップは、描きかけの画像を自分専用のメモリ（EFB）に持っている。
 * プロセッサからは、それがアドレス c8000000 以降に、1 ピクセル 1 ワードで見え
 * る。アドレスのビット 2-11 が x、12-21 が y で、ビット 22 が 1 なら色ではなく
 * 深度になる。読むのに時間がかかるので、ゲームが読むのは数点だけ。「風の
 * タクト」は太陽のまわりの 5 点の深度を調べ、何かに隠れていないかを確かめる。隠れ
 * ていなければ、まぶしく光らせる。
 *
 * 答えを、画像を描いているグラフィックスカードから取ることはできない。描画は別
 * のスレッドで後から行われるし、カードによって結果も少しずつ違う。それを使う
 * と、ムービーがどこでも同じようには再生できなくなる。そこで、ここで計算する。それ
 * までに描かれたものを順にたどり、この点を覆う三角形を見つけて、1 つごとに
 * グラフィックスチップと同じことをする（pixel.ts）。数点だけなら、たいした計算量
 * ではない。
 */

import { CORNER, type Drawn, Shading } from "./pixel";
import { C, COPY, DRAW, MATRIX_FLOATS, R, RECORD } from "./records";
import { HAIR, SAMPLE } from "./shader";
import { VERTEX_WORDS, VERTICES } from "./vertices";

/** Do the pixels on this edge belong to the triangle? Yes if it's at its left or its top.
 *  `turn` is positive if the corners go around clockwise. Then a left edge leads upwards,
 *  and a top one to the right.
 *  この辺の上にあるピクセルは、三角形に含まれるか。左側か上側の辺なら含まれる。`turn` は、
 *  頂点が時計回りに並んでいれば正。そのとき、左の辺は上へ、上の辺は右へ向かう。 */
function owns(fromX: number, fromY: number, toX: number, toY: number, turn: number): boolean {
  const [right, down] = turn > 0 ? [toX - fromX, toY - fromY] : [fromX - toX, fromY - toY];
  return down < 0 || (down === 0 && right > 0);
}

/** 24 bits. What is cleared usually gets this.
 *  24 ビット。普通、消去した部分はこの値になる。 */
export const FARTHEST = 0xffffff;

export class Peek {
  /** What the picture was cleared to: a depth, and a colour as in register C.colour of a
   *  copy (alpha, red, green, blue).
   *  画像を消去したときの値。深度と色。色は、コピーの C.colour と同じ並び（アルファ、
   *  赤、緑、青）。 */
  private start = FARTHEST;
  private startColour = 0;
  /** Per vertex: x and y in pixels, depth from 0 to 1, and w. The first three still
   *  have to be divided by w.
   *  頂点ごとに、ピクセル単位の x と y、0〜1 の深度、w。最初の 3 つはまだ w で割って
   *  いない。 */
  private places = new Float64Array(4 * 10_000);
  /** Per record: the lowest x and y of its vertices, then the highest. Most draws are
   *  somewhere else, and need no closer look.
   *  レコードごとに、頂点の x と y の最小値と、最大値。ほとんどの DRAW は別の場所に
   *  あり、詳しく調べる必要がない。 */
  private bounds = new Float64Array(4 * 500);
  /** So many vertices are in there, and those of the draws before this record.
   *  そこに入っている頂点の数と、どのレコードの前までの DRAW が済んでいるか。 */
  private vertices = 0;
  private record = 0;
  private readonly shading = new Shading();
  private readonly corners = new Float64Array(3 * CORNER);
  /** Red, green, blue, alpha of the pixel so far.
   *  ここまでのピクセルの赤、緑、青、アルファ。 */
  private readonly now = new Int32Array(4);

  /** `colours`: colours are asked for. If it's only the depth, draws that don't change it
   *  can be skipped, which is less work. So there is one of these for each.
   *  `colours`: 色を調べるかどうか。深度だけなら、深度を変えない DRAW は飛ばせるので、
   *  仕事が減る。そのため、色用と深度用に 1 つずつ作る。 */
  constructor(private readonly colours: boolean) {}

  /** A new picture begins. / 新しい画像が始まる。 */
  begin(depth: number, colour: number): void {
    [this.start, this.startColour] = [depth, colour];
    this.vertices = this.record = 0;
  }

  /** Does this draw matter? For the bits, see BP_CHANGES in picture.ts.
   *  この DRAW は結果に関わるか。ビットについては picture.ts の BP_CHANGES を参照。 */
  private matters(p: Drawn, at: number): boolean {
    const r = p.records;
    return r[at] === DRAW && r[at + R.count] > 0 && (this.colours || (r[at + R.depth] & 17) === 17);
  }

  /** Where all vertices are that are new since the last time.
   *  前回から新しく加わった、すべての頂点の位置を求める。 */
  private transform(p: Drawn): void {
    const { indices, records: r } = p;
    for (; this.record < p.recordCount; this.record++) {
      const at = this.record * RECORD;
      if (this.matters(p, at)) {
        // A draw has vertices of its own, one after the other. Its first index is
        // the lowest, and its last one the highest.
        // DRAW はそれぞれ自分の頂点を持ち、続けて並んでいる。最初のインデックスが
        // 最小で、最後のものが最大になる。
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
        const from = Math.max(indices[first], this.vertices);
        if (r[at + R.points] === 2) for (let v = from; v < end; v++) this.shading.place(p, at, v, places, 4 * v);
        else this.placeAll(p, r[at + R.transform] >> 2, from, end);
        const wide = r[at + R.points] === 1 ? p.blocks[(r[at + R.transform] >> 2) + 7] / 2 : 0; // points / 点
        for (let v = from; v < end; v++) {
          const right = places[4 * v];
          const down = places[4 * v + 1];
          const w = places[4 * v + 3];
          // A triangle that begins behind the viewer can be anywhere.
          // 視点より後ろから始まる三角形は、どこにあってもおかしくない。
          bounds[box] = Math.min(bounds[box], w > 0 ? right / w - wide : -Infinity);
          bounds[box + 1] = Math.min(bounds[box + 1], w > 0 ? down / w - wide : -Infinity);
          bounds[box + 2] = Math.max(bounds[box + 2], w > 0 ? right / w + wide : Infinity);
          bounds[box + 3] = Math.max(bounds[box + 3], w > 0 ? down / w + wide : Infinity);
        }
        this.vertices = end;
      }
      // More vertices may still come to the last one.
      // 最後の DRAW には、まだ頂点が加わるかもしれない。
      if (this.record === p.recordCount - 1) return;
    }
  }

  /** The same as Shading.place() for many vertices, with everything in one loop: there can
   *  be tens of thousands.
   *  Shading.place()と同じことを、たくさんの頂点に対して行う。何万個にもなることが
   *  あるので、すべてを 1 つのループの中で計算する。 */
  private placeAll({ mem, matrices: m, blocks: b }: Drawn, t: number, from: number, end: number): void {
    const { f32, u32 } = mem;
    const { places } = this;
    const flat = (b[t + 6] & 1) !== 0;
    const all = (b[t + 6] & 2) !== 0; // see vertexShader() / vertexShader()を参照
    for (let v = from; v < end; v++) {
      const i = (VERTICES >> 2) + v * VERTEX_WORDS;
      const x = f32[i];
      const y = f32[i + 1];
      const z = f32[i + 2];
      const k = (u32[i + 7] & 0xffff) * MATRIX_FLOATS;
      const px = m[k] * x + m[k + 1] * y + m[k + 2] * z + m[k + 3];
      const py = m[k + 4] * x + m[k + 5] * y + m[k + 6] * z + m[k + 7];
      const pz = m[k + 8] * x + m[k + 9] * y + m[k + 10] * z + m[k + 11];
      const w = flat ? 1 : -pz;
      const q = flat ? 1 : pz;
      places[4 * v] = (b[t] * px + b[t + 1] * q) * b[t + 8] + w * b[t + 10];
      places[4 * v + 1] = (b[t + 2] * py + b[t + 3] * q) * b[t + 9] + w * b[t + 11];
      places[4 * v + 2] = (b[t + 4] * pz + b[t + 5]) * b[t + 12] + w * b[t + 13];
      places[4 * v + 3] = w;
      if (all && w > 0) places[4 * v + 2] = Math.min(Math.max(places[4 * v + 2], -2 * HAIR * w), (1 + 2 * HAIR) * w);
    }
  }

  /** The depth of a pixel, 0 (near) to FARTHEST, or its colour (alpha, red, green, blue
   *  from the highest bits down), after all that was drawn so far.
   *  ここまでに描かれたものを反映した、ピクセルの深度（0（手前）〜FARTHEST）、または
   *  色（上位から順にアルファ、赤、緑、青）。 */
  at(x: number, y: number, p: Drawn): number {
    this.transform(p);
    const { places, bounds, now } = this;
    const { indices, records: r } = p;
    const mx = x + SAMPLE; // the place in the pixel that counts / ピクセル内の、判定に使う位置
    const my = y + SAMPLE;
    let depth = this.start;
    const set = (colour: number, bits: number): void => {
      if (bits & 8) [now[0], now[1], now[2]] = [(colour >> 16) & 255, (colour >> 8) & 255, colour & 255];
      if (bits & 16) now[3] = colour >>> 24;
    };
    set(this.startColour, 24);
    for (let i = 0; i < p.recordCount; i++) {
      const at = i * RECORD;
      if (r[at] === COPY) {
        const inside = x >= r[at + C.x] && y >= r[at + C.y] && x < r[at + C.x] + r[at + C.width] && y < r[at + C.y] + r[at + C.height];
        if (!inside || !r[at + C.clear]) continue;
        if (r[at + C.depth] & 16) depth = r[at + C.depthValue];
        set(r[at + C.colour], r[at + C.blend]);
        continue;
      }
      if (!this.matters(p, at)) continue;
      if (x < r[at + R.x] || y < r[at + R.y] || x >= r[at + R.x] + r[at + R.width] || y >= r[at + R.y] + r[at + R.height]) continue;
      if (mx < bounds[4 * i] || my < bounds[4 * i + 1] || mx > bounds[4 * i + 2] || my > bounds[4 * i + 3]) continue;
      const cull = r[at + R.cull];
      const end = r[at + R.first] + r[at + R.count];
      if (r[at + R.points] === 1) {
        const half = p.blocks[(r[at + R.transform] >> 2) + 7] / 2;
        for (let k = r[at + R.first]; k < end; k++) {
          const a = 4 * indices[k];
          const w = places[a + 3];
          if (w > 0 && Math.abs(places[a] / w - mx) <= half && Math.abs(places[a + 1] / w - my) <= half) {
            depth = this.draw(p, at, k, k, k, 1, 0, 0, mx, my, places[a + 2] / w, depth);
          }
        }
        continue;
      }
      for (let k = r[at + R.first]; k < end; k += 3) {
        // Is the point inside of the triangle? First move everything, so that the
        // point is at 0, 0. To do that before the division by w, move by w times as
        // much. Then there's no need to divide, and triangles that begin behind the
        // viewer, where w is negative, need no special care.
        // 点は三角形の内側にあるか。まず、点が 0, 0 に来るように全体を動かす。w で
        // 割る前なので、w 倍だけ動かす。こうすると割り算が要らず、視点より後ろから
        // 始まって w が負になる三角形も、特別扱いせずに済む。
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
        // この点で、それぞれの角がどれだけ影響するか。内側なら、すべて同じ符号になる。
        const ofA = bx * cy - cx * by;
        const ofB = cx * ay - ax * cy;
        const ofC = ax * by - bx * ay;
        const all = ofA * aw + ofB * bw + ofC * cw;
        if (all > 0 ? ofA < 0 || ofB < 0 || ofC < 0 : ofA > 0 || ofB > 0 || ofC > 0 || all === 0) continue;
        // Exactly on an edge, a pixel belongs to only one of the two triangles that share it.
        // Otherwise it would be mixed with the screen twice.
        // ちょうど辺の上にあるピクセルは、その辺を共有する 2 つの三角形のうち、一方だけの
        // ものになる。そうしないと、画面の色と 2 回混ざってしまう。
        if (ofA === 0 && !owns(bx / bw, by / bw, cx / cw, cy / cw, all)) continue;
        if (ofB === 0 && !owns(cx / cw, cy / cw, ax / aw, ay / aw, all)) continue;
        if (ofC === 0 && !owns(ax / aw, ay / aw, bx / bw, by / bw, all)) continue;
        if (cull & (all > 0 ? 2 : 1)) continue; // we see its front (2), or its back (1) / 表が見えている（2）か、裏が見えている（1）
        depth = this.draw(p, at, k, k + 1, k + 2, ofA, ofB, ofC, mx, my, (ofA * places[a + 2] + ofB * places[b + 2] + ofC * places[c + 2]) / all, depth);
      }
    }
    return this.colours ? ((now[3] << 24) | (now[0] << 16) | (now[1] << 8) | now[2]) >>> 0 : depth;
  }

  /** A triangle (or a point) covers the pixel: draw it. `ofA` to `ofC` say how much each of
   *  its corners counts. Returns the depth of the pixel afterwards.
   *  三角形（または点）がピクセルを覆っているので、描く。`ofA`〜`ofC` は、それぞれの角の
   *  影響の大きさ。その後のピクセルの深度を返す。 */
  private draw(
    p: Drawn, at: number, a: number, b: number, c: number, ofA: number, ofB: number, ofC: number,
    mx: number, my: number, near: number, depth: number,
  ): number {
    if (!(near >= -HAIR && near <= 1 + HAIR)) return depth; // too near, or too far / 近すぎるか、遠すぎる
    const { records: r, indices } = p;
    const { shading, corners, places, now } = this;
    const [z, program] = [Math.floor(Math.min(Math.max(near, 0), 1) * FARTHEST), r[at + R.program]];
    // Bit 0 of the comparison: less, bit 1: the same, bit 2: more.
    // 比較のビット 0: 小さい、ビット 1: 等しい、ビット 2: 大きい。
    const [compares, how] = [r[at + R.depth] & 1, (r[at + R.depth] >> 1) & 7];
    const visible = (z: number): boolean => !compares || (how & (z < depth ? 1 : z === depth ? 2 : 4)) !== 0;
    const fromTexture = p.keys[program].depth !== undefined;
    if (!fromTexture && !visible(z)) return depth;
    if (!this.colours && p.solid[program]) return z;

    const which = p.mem.u32[(VERTICES >> 2) + indices[a] * VERTEX_WORDS + 7];
    const { here, result } = shading;
    shading.vertex(p, at, indices[a], corners, 0);
    if (a === b) for (let i = 0; i < 3 * CORNER; i++) here[i] = corners[i % CORNER];
    else {
      shading.vertex(p, at, indices[b], corners, CORNER);
      shading.vertex(p, at, indices[c], corners, 2 * CORNER);
      const [ia, ib, ic] = [4 * indices[a], 4 * indices[b], 4 * indices[c]];
      for (let side = 0; side < 3; side++) { // this pixel, the one to the right, the one below / このピクセル、右隣、下隣
        if (side) {
          const [u, v] = [mx + (side & 1), my + (side >> 1)];
          const [ax, bx, cx] = [places[ia] - u * places[ia + 3], places[ib] - u * places[ib + 3], places[ic] - u * places[ic + 3]];
          const [ay, by, cy] = [places[ia + 1] - v * places[ia + 3], places[ib + 1] - v * places[ib + 3], places[ic + 1] - v * places[ic + 3]];
          [ofA, ofB, ofC] = [bx * cy - cx * by, cx * ay - ax * cy, ax * by - bx * ay];
        }
        const sum = ofA + ofB + ofC;
        for (let i = 0; i < CORNER; i++) here[side * CORNER + i] = (ofA * corners[i] + ofB * corners[CORNER + i] + ofC * corners[2 * CORNER + i]) / sum;
      }
    }
    if (!shading.pixel(p, at, which, mx, z, now)) return depth;
    if (fromTexture && !visible(result[4])) return depth;
    this.blend(r, at);
    return (r[at + R.depth] & 17) === 17 ? result[4] : depth;
  }

  /** Mix the pixel's colour with what is there: see blending() in picture.ts.
   *  ピクセルの色を、今ある色と混ぜる。picture.ts の blending()を参照。 */
  private blend(r: Int32Array, at: number): void {
    const { now, mixed } = this;
    const { result } = this.shading;
    const how = r[at + R.blend];
    const [source, target] = [result[3], now[3]];
    /** Factor number `f` for part `k`; `other` is the other colour. 255 counts as 256, so
     *  that it's exactly 1.
     *  成分 `k` に対する係数。`f` はその番号、`other` は相手の色。255 はちょうど 1 に
     *  なるように、256 として数える。 */
    const factor = (f: number, other: Int32Array, k: number): number => {
      const v = f < 2 ? 0 : f < 4 ? other[k] : f < 6 ? source : target;
      const part = f & 1 ? 255 - v : v;
      return part + (part >> 7);
    };
    for (let k = 0; k < 4; k++) {
      mixed[k] = !(how & 1) ? result[k] : how & 0x800 ? Math.max(now[k] - result[k], 0)
        : Math.min((result[k] * factor((how >> 8) & 7, now, k) + now[k] * factor((how >> 5) & 7, result, k)) >> 8, 255);
    }
    if (how & 8) for (let k = 0; k < 3; k++) now[k] = mixed[k];
    if (how & 16) now[3] = r[at + R.alpha] ? r[at + R.alpha] - 1 : mixed[3];
  }
  private readonly mixed = new Int32Array(4);
}
