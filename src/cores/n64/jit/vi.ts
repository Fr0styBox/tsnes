/**
 * The VI's filters (../vi.ts), 16 pixels at a time.
 *
 * Every pixel on the screen goes through these on every frame, whether or
 * not anything was drawn, and nearly all of it is comparing a pixel with
 * its neighbours: ideal for SIMD. Color channels fit in 8 bits, so with
 * R, G, B and coverage in separate rows ("planes"), one instruction does
 * 16 pixels.
 *
 *   unpack    one line of the image in RDRAM -> four planes
 *   filter    three lines of planes -> four planes, antialiased, undithered
 *             -> one line of finished pixels
 *
 * Moving down the screen, two of the three lines needed are already
 * unpacked.
 *
 * VI のフィルタ（../vi.ts）を、16 ピクセルずつまとめて処理する。
 *
 * 画面上のすべてのピクセルが、何か描かれたかどうかに関係なく、毎フレームここを
 * 通る。しかも処理のほとんどは、ピクセルを隣と比べることなので、SIMD に向いて
 * いる。色のチャンネルは 8 ビットに収まるため、R、G、B、カバレッジを別々の列
 * （「プレーン」）に分けると、1 命令で 16 ピクセルを処理できる。
 *
 *   unpack    RDRAM にあるイメージの 1 ライン -> 4 つのプレーン
 *   filter    3 ライン分のプレーン -> 4 つのプレーン
 *             （アンチエイリアスとディザ除去をしたもの）
 *             -> 完成したピクセル 1 ライン
 *
 * 画面を下へ進むとき、必要な 3 ラインのうち 2 ラインはすでに展開済み。
 */

import { HIDDEN_BASE, type N64Memory, RDRAM_SIZE, VI_ROWS } from "../memory";
import type { RowModes } from "../vi";
import {
  add, Code, ge, type Int, loadVec, lt, shl, sub, vand, vany, vbinary, vec, type Vec, vor, vpick, vshift, vshuffle16,
  vshuffle8, vunary, vxor,
} from "./expr";
import { buildModule, Simd } from "./wasm";

/** Bytes per plane: the widest image, plus room for whole vectors.
 *  プレーン 1 つのバイト数。最も幅の広いイメージに、ベクトル単位で処理するため
 *  の余裕を足したもの。 */
const PLANE = 1280 + 96;
/** Three lines of planes in turn, then a filtered one, then the output.
 *  順番に使う 3 ライン分のプレーン、フィルタ後の 1 ライン、出力の順に並ぶ。 */
const LINE = 4 * PLANE;
const FILTERED = VI_ROWS + 3 * LINE;
const OUTPUT = FILTERED + LINE;

// Lanes of 8 bits, all unsigned...
// 8 ビットのレーン。すべて符号なし...
const add8 = vbinary(Simd.i8x16_add);
const sub8 = vbinary(Simd.i8x16_sub);
const eq8 = vbinary(Simd.i8x16_eq);
const gt8 = vbinary(Simd.i8x16_gt_u);
const min8 = vbinary(Simd.i8x16_min_u);
const max8 = vbinary(Simd.i8x16_max_u);
/** Two vectors of 16-bit lanes to one.
 *  16 ビットレーンのベクトル 2 つを、1 つにまとめる。 */
const narrow = vbinary(Simd.i8x16_narrow_i16x8_u);
const all8 = (v: number): Vec => vec((v & 0xff) * 0x01010101);
// ...and of 16.
// ...こちらは 16 ビット。
const low16 = vunary(Simd.i16x8_extend_low_i8x16_u);
const high16 = vunary(Simd.i16x8_extend_high_i8x16_u);
const add16 = vbinary(Simd.i16x8_add);
const sub16 = vbinary(Simd.i16x8_sub);
const mul16 = vbinary(Simd.i16x8_mul);
const shl16 = vshift(Simd.i16x8_shl);
const shr16 = vshift(Simd.i16x8_shr_s);
const shrU16 = vshift(Simd.i16x8_shr_u);
const all16 = (v: number): Vec => vec((v & 0xffff) * 0x10001);

type Unpack = (from: number, end: number, to: number) => void;
type Filter = (above: number, here: number, below: number, count: number) => void;

/**
 * Compiles the two functions for each combination of filter settings, of
 * which a game uses one or two, and feeds them line by line.
 *
 * フィルタ設定の組み合わせごとに 2 つの関数をコンパイルし、1 ラインずつ処理
 * させる。1 つのゲームが使う組み合わせは、1 つか 2 つ。
 */
export class ViJit {
  private readonly compiled = new Map<number, { unpack: Unpack; filter: Filter }>();
  private code!: { unpack: Unpack; filter: Filter };
  private modes!: RowModes;
  private stride = 0;
  /** Which image line (by index of its first pixel) each of the three
   *  buffers holds.
   *  3 つのバッファが、それぞれイメージのどのラインを持っているか（ラインの最初
   *  のピクセルの添字で表す）。 */
  private readonly held = new Int32Array(3);
  private readonly output: Uint32Array;

  constructor(private readonly mem: N64Memory) {
    this.output = mem.u32.subarray(OUTPUT >> 2);
  }

  /** Start on a new picture. / 新しい画像を始める。 */
  begin(modes: RowModes, stride: number): void {
    this.modes = modes;
    this.stride = stride;
    this.held.fill(-1);
    const key = +modes.wide | (+modes.antialias << 1) | (+modes.ditherFilter << 2) | (+modes.divot << 3) | (+modes.gamma << 4);
    let code = this.compiled.get(key);
    if (!code) {
      const module = buildModule([], { unpack: unpack(modes.wide), filter: filter(modes) }, this.mem);
      const instance = new WebAssembly.Instance(new WebAssembly.Module(module), { env: { memory: this.mem.memory } });
      this.compiled.set(key, (code = instance.exports as unknown as { unpack: Unpack; filter: Filter }));
    }
    this.code = code;
  }

  /** Filter `count` pixels from index `at` of RDRAM into `pixels`. False if
   *  that would run over either end of RDRAM.
   *  RDRAM の添字 `at` から `count` ピクセルをフィルタに通し、`pixels` に書く。
   *  RDRAM のどちらかの端を越える場合は false。 */
  filterRow(at: number, count: number, pixels: Uint32Array, to: number): boolean {
    const { stride, modes } = this;
    const size = RDRAM_SIZE >> (modes.wide ? 2 : 1);
    if (at - stride < 8 || at + stride + count + 32 > size || count + 64 > PLANE) return false;
    const around = modes.antialias || modes.ditherFilter;
    const here = this.line(at, count, at);
    const above = around ? this.line(at - stride, count, at) : here;
    const below = around ? this.line(at + stride, count, at) : here;
    this.code.filter(above, here, below, count);
    pixels.set(this.output.subarray(0, count), to);
    return true;
  }

  /** Where the pixel before index `at` is in the planes. Unpacks the line
   *  unless that has been done, over one that isn't next to line `middle`.
   *  添字 `at` の 1 つ前のピクセルが、プレーンのどこにあるか。まだ展開してい
   *  ないラインなら展開する。そのとき上書きするのは、ライン `middle` でもその隣
   *  でもないもの。 */
  private line(at: number, count: number, middle: number): number {
    const { held, stride } = this;
    // Three more pixels on the left: one for the divot filter, which
    // itself needs two for antialiasing. Pairs of pixels share a word.
    // 左側に 3 ピクセル余分に必要になる。1 つは divot フィルタ用で、その
    // ピクセルのアンチエイリアスにさらに 2 つ要る。また、2 ピクセルが 1 ワード
    // を共有している。
    const first = (at - 3) & ~1;
    let n = held.indexOf(at);
    if (n < 0) {
      n = held.findIndex((line) => line !== middle && line !== middle - stride && line !== middle + stride);
      held[n] = at;
      this.code.unpack(first, at + count + 3, VI_ROWS + n * LINE);
    }
    return VI_ROWS + n * LINE + (at - 1 - first);
  }
}

/**
 * unpack(from, end, to): pixels from index `from` to `end` into planes at
 * `to`, 16 at a time.
 *
 * Colors are stored one pixel after the other (RGBA RGBA, "array of
 * structures"), but it is much better for SIMD to have all the R next to each
 * other ("structure of arrays"), as then a whole vector gets the same
 * treatment. Most of this function is that conversion.
 *
 * unpack(from, end, to): 添字 `from` から `end` までのピクセルを、16 個ずつ
 * `to` のプレーンに展開する。
 *
 * 色はピクセルごとに並んでいる（RGBA RGBA。「構造体の配列」、array of
 * structures）。しかし SIMD では、すべての R が隣り合って並ぶ形（「配列の構造
 * 体」、structure of arrays）のほうがずっと扱いやすい。ベクトル全体に同じ処理を
 * すればよいため。この関数の大部分は、その並べ替え。
 */
function unpack(wide: boolean) {
  const c = new Code(3);
  const [from, end, to] = [0, 1, 2].map((n) => c.param(n));
  const address = c.let(shl(from, wide ? 2 : 1));
  c.loop((again) => {
    const planes: Vec[] = [];
    if (wide) {
      // Bytes in memory: coverage, B, G, R.
      // メモリでのバイト順: カバレッジ、B、G、R。
      const four = [0, 16, 32, 48].map((n) => c.let(loadVec(address, n)));
      const pick = [0, 4, 8, 12, 16, 20, 24, 28];
      for (const byte of [3, 2, 1, 0]) {
        const half = (a: Vec, b: Vec): Vec => vshuffle8(a, b, [...pick, ...pick].map((n) => n + byte));
        planes.push(vshuffle8(half(four[0], four[1]), half(four[2], four[3]), [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23]));
      }
      planes[3] = vand(shrU16(planes[3], 5), all8(7)); // neighbours' bits masked off
                                                       // 隣のビットをマスクで消す
    } else {
      // Two pixels share a word, the first in its upper half.
      // 2 ピクセルが 1 ワードを共有し、最初のピクセルが上位半分にある。
      const [a, b] = [0, 16].map((n) => {
        const v = c.let(loadVec(address, n));
        return c.let(vshuffle16(v, v, [1, 0, 3, 2, 5, 4, 7, 6]));
      });
      const field = (shift: (v: Vec) => Vec): Vec => narrow(vand(shift(a), all16(0xf8)), vand(shift(b), all16(0xf8)));
      planes.push(field((v) => shrU16(v, 8)), field((v) => shrU16(v, 3)), field((v) => shl16(v, 2)));
      const covered = narrow(vand(a, all16(1)), vand(b, all16(1)));
      planes.push(vxor(vand(sub8(all8(0), covered), all8(7)), loadVec(from, HIDDEN_BASE)));
    }
    planes.forEach((v, n) => c.storeVec(to, n * PLANE, v));
    c.set(address, add(address, wide ? 64 : 32));
    c.set(to, add(to, 16));
    c.set(from, add(from, 16));
    c.leave(again, lt(from, end));
  });
  return c.finish();
}

/**
 * filter(above, here, below, count): see filterPixel() in ../vi.ts for what
 * the hardware does; this has the same steps in the same order. There are no
 * branches per pixel. Where the reference has an `if`, this computes both and
 * picks by mask, and only skips work that none of the 16 pixels needs
 * (`vany`).
 *
 * filter(above, here, below, count): ハードウェアの動作は ../vi.ts の
 * filterPixel()を参照。ここでも同じ手順を同じ順番で実行する。ピクセルごとの分岐
 * はない。基準の実装に `if` がある場所では、両方を計算してマスクで選ぶ。省くの
 * は、16 ピクセルのどれにも必要のない処理だけ（`vany`）。
 */
function filter(modes: RowModes) {
  const c = new Code(4);
  const [above, here, below, count] = [0, 1, 2, 3].map((n) => c.param(n));
  const full = all8(7);

  // First pass, including the pixel before and the one after the row.
  // 1 回目の処理。行の 1 つ前と 1 つ後のピクセルも含む。
  const to = c.let(FILTERED);
  const left = c.let(add(count, 2));
  c.loop((again) => {
    const cover = c.let(modes.antialias ? loadVec(here, 3 * PLANE) : full);
    const plain = [0, 1, 2].map((n) => c.let(loadVec(here, n * PLANE)));
    const result = plain.map((v, n) => {
      if (!modes.ditherFilter) return c.let(v);
      // One step towards each neighbour. A comparison gives -1 for true.
      // Dithering added up to 7 to a color before its low three bits were
      // dropped. So neighbours with a slightly different color are likely to
      // be the same color really, and each pulls this one a step its way.
      // 隣のピクセルそれぞれに向かって、1 ずつ近づける。比較の結果は、真なら -1
      // になる。ディザでは、色に最大 7 を足してから下位 3 ビットを捨てている。
      // そのため、少しだけ色の違う隣のピクセルは、本来は同じ色である可能性が
      // 高い。そこで、それぞれがこのピクセルを自分の側へ 1 ずつ引き寄せる。
      const five = (x: Vec): Vec => (modes.wide ? vand(x, all8(0xf8)) : x);
      const mine = modes.wide ? c.let(five(v)) : v;
      const sum = c.let(v);
      for (const line of [above, here, below]) {
        for (const x of [-1, 0, 1]) {
          if (line === here && x === 0) continue;
          const other = c.let(five(loadVec(sub(line, 1), n * PLANE + x + 1)));
          c.set(sum, add8(sub8(sum, gt8(other, mine)), gt8(mine, other)));
        }
      }
      return sum;
    });
    if (modes.antialias) {
      const whole = c.let(eq8(cover, full));
      c.if(vany(vxor(whole, all8(0xff))), () => {
        const around: [Int, number][] = [[above, -1], [above, 1], [here, -2], [here, 2], [below, -1], [below, 1]];
        const solid = around.map(([line, x]) => c.let(eq8(loadVec(sub(line, 2), 3 * PLANE + x + 2), full)));
        const missing = c.let(sub8(full, cover));
        plain.forEach((v, n) => {
          const least = c.let(v);
          const most = c.let(v);
          const second = c.let(v);
          const penultimate = c.let(v);
          around.forEach(([line, x], k) => {
            const u = c.let(loadVec(sub(line, 2), n * PLANE + x + 2));
            // Neighbours that aren't solid don't count: make them lose.
            // Second lowest and second highest of up to seven values, without
            // sorting: keep the two extremes on each side, and pass every
            // value through them with min and max. This is a "sorting
            // network", the usual way to sort in SIMD, cut down to the
            // outputs needed.
            // 完全に覆われていない隣は数に入れない。必ず比較に負ける値にして
            // おく。最大 7 個の値から、2 番目に小さい値と 2 番目に大きい値を、
            // 並べ替えずに求める。小さい側と大きい側で、それぞれ端の 2 つを
            // 持っておき、すべての値を min と max でそこに通す。これは
            // 「ソーティングネットワーク」（sorting network）といい、SIMD で並
            // べ替えるときの普通の方法。ここでは、必要な出力の分だけに減らして
            // ある。
            const high = c.let(vor(u, vxor(solid[k], all8(0xff))));
            const low = c.let(vand(u, solid[k]));
            c.set(second, min8(second, max8(high, least)));
            c.set(penultimate, max8(penultimate, min8(low, most)));
            c.set(least, min8(least, high));
            c.set(most, max8(most, low));
          });
          const half = (part: (v: Vec) => Vec): Vec => {
            const own = c.let(part(v));
            const difference = sub16(add16(part(second), part(penultimate)), shl16(own, 1));
            const step = shr16(add16(mul16(difference, part(missing)), all16(4)), 3);
            return vand(add16(own, step), all16(0xff));
          };
          c.set(result[n], vpick(whole, result[n], narrow(half(low16), half(high16))));
        });
      });
    }
    result.forEach((v, n) => c.storeVec(to, n * PLANE, v));
    c.storeVec(to, 3 * PLANE, cover);
    for (const p of [above, here, below, to]) c.set(p, add(p, 16));
    c.set(left, sub(left, 16));
    c.leave(again, ge(left, 1));
  });

  // Second pass: median, gamma, and interleaving.
  // 2 回目の処理: 中央値、ガンマ、インターリーブ。
  c.set(to, 0);
  const from = c.let(FILTERED);
  c.loop((again) => {
    const channels = [0, 1, 2].map((n) => c.let(loadVec(from, n * PLANE + 1)));
    if (modes.divot && modes.antialias) {
      const covers = [0, 1, 2].map((x) => loadVec(from, 3 * PLANE + x));
      const whole = c.let(eq8(vand(vand(covers[0], covers[1]), covers[2]), full));
      channels.forEach((v, n) => {
        const l = c.let(loadVec(from, n * PLANE));
        const r = loadVec(from, n * PLANE + 2);
        c.set(v, vpick(whole, v, max8(min8(l, v), min8(max8(l, v), r))));
      });
    }
    if (modes.gamma) for (const v of channels) c.set(v, gamma(v));
    const [r, g, b] = channels;
    // And back to one pixel after the other: zip R with G and B with A, then
    // zip those pairs.
    // ピクセルごとの並びに戻す。R と G、B と A を交互に組み合わせ、できた組
    // どうしをもう一度交互に組み合わせる。
    const pairs = (x: Vec, y: Vec, half: number): Vec =>
      vshuffle8(x, y, Array.from({ length: 16 }, (_, i) => (i >> 1) + 8 * half + (i & 1 ? 16 : 0)));
    for (let half = 0; half < 2; half++) {
      const rg = c.let(pairs(r, g, half));
      const ba = c.let(pairs(b, all8(0xff), half));
      c.storeVec(to, OUTPUT + half * 32, vshuffle16(rg, ba, [0, 8, 1, 9, 2, 10, 3, 11]));
      c.storeVec(to, OUTPUT + half * 32 + 16, vshuffle16(rg, ba, [4, 12, 5, 13, 6, 14, 7, 15]));
    }
    c.set(to, add(to, 64));
    c.set(from, add(from, 16));
    c.set(count, sub(count, 16));
    c.leave(again, ge(count, 1));
  });
  return c.finish();
}

/** floor(sqrt(64 v)) * 2, as GAMMA in ../vi.ts. Single precision is far
 *  more than enough to get the integer part right.
 *  ../vi.ts の GAMMA と同じ、floor(sqrt(64 v)) * 2。整数部を正しく求めるだけ
 *  なら、単精度で十分に足りる。 */
function gamma(v: Vec): Vec {
  const toFloat = vunary(Simd.f32x4_convert_i32x4_s);
  const root = vunary(Simd.f32x4_sqrt);
  const toInt = vunary(Simd.i32x4_trunc_sat_f32x4_s);
  const lowHalf = vunary(Simd.i32x4_extend_low_u);
  const highHalf = vunary(Simd.i32x4_extend_high_u);
  const pack = vbinary(Simd.i16x8_narrow_i32x4_s);
  const half = (part: (v: Vec) => Vec): Vec => {
    const wide = shl16(part(v), 6);
    return shl16(pack(toInt(root(toFloat(lowHalf(wide)))), toInt(root(toFloat(highHalf(wide))))), 1);
  };
  return narrow(half(low16), half(high16));
}
