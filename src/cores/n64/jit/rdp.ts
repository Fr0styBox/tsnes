/**
 * RDP recompiler: keeps one compiled function per combination of drawing
 * modes and kinds of texture (see rdp-code.ts for the code itself), and
 * decides what is worth compiling.
 *
 * Whatever it can't or won't draw is left to the reference renderer, by
 * returning false. That covers settings hardly any game uses, and the
 * first few primitives drawn with new settings, which would take longer
 * to compile than to draw.
 *
 * RDP の再コンパイラ。描画モードとテクスチャの種類の組み合わせごとに、
 * コンパイル済みの関数を 1 つ持つ（コードそのものは rdp-code.ts を参照）。何を
 * コンパイルする価値があるかも、ここで決める。
 *
 * ここで描けないもの、描かないものは、false を返して基準レンダラーに任せる。
 * 対象は、ほとんどのゲームが使わない設定と、新しい設定で最初に描かれる数個の
 * プリミティブ。後者は、描くよりコンパイルするほうが時間がかかる。
 */

import { HIDDEN_BASE, type N64Memory, RDRAM_MASK } from "../memory";
import * as S from "../rdp/setup";
import { Span } from "../rdp/span";
import { Times } from "../times";
import * as C from "./rdp-code";
import { buildModule, type Func } from "./wasm";

interface Variant {
  draw: (() => void) | null;
  /** Lines drawn by the reference so far. / これまでに基準レンダラーが描いたライン数。 */
  heat: number;
}

/** Everything compiled for one combination of modes.
 *  モードの組み合わせ 1 つに対して、コンパイルしたものすべて。 */
interface Program {
  /** False if the modes include something rdp-code.ts doesn't do.
   *  rdp-code.ts が対応していないものがモードに含まれていれば false。 */
  supported: boolean;
  /** By traits of the tiles in use. / 使っているタイルの特徴ごとに分ける。 */
  variants: Map<number, Variant>;
}

/** Texture traits packed into one number, as Tiles in rdp-code.ts.
 *  テクスチャの特徴を 1 つの数値にまとめたもの。rdp-code.ts の Tiles に対応
 *  する。 */
const LEVELS = 1 << 18;
const SAME = 1 << 19;
/** The tiles used don't go together. / 使っているタイルを組み合わせて扱えない。 */
const MIXED = -1;

export class RdpJit {
  /** Compile once the reference has drawn this many lines.
   *  基準レンダラーがこのライン数を描いたらコンパイルする。 */
  hot = 64;
  readonly stats = { compiled: 0, reference: 0, drawn: 0 };
  /** Shared by all of the console, once it has one: see bus.ts.
   *  本体に組み込まれると、全体で 1 つのものを共有する。bus.ts を参照。 */
  times = new Times();

  private readonly programs = new Map<string, Program>();
  private program: Program | null = null;
  private tilesStale = true;
  private readonly traits = new Int32Array(8);
  private readonly span: Span;
  private readonly imports: WebAssembly.Imports;

  constructor(private readonly mem: N64Memory, private readonly modes: S.Modes) {
    this.span = new Span(mem);
    this.imports = { env: { memory: mem.memory } };
  }

  /** `modes` has changed; `id` stands for everything that went into it.
   *  `modes` が変わった。`id` は、その元になった設定すべてを表す。 */
  selectModes(id: string): void {
    let p = this.programs.get(id);
    if (!p) {
      if (this.programs.size >= 1000) this.programs.clear();
      this.programs.set(id, (p = { supported: this.supported(), variants: new Map() }));
    }
    this.program = p;
  }

  /** A tile descriptor has changed. / タイルディスクリプタが変わった。 */
  tilesChanged(): void {
    this.tilesStale = true;
  }

  /** Draw the primitive in the setup slots, or return false.
   *  セットアップスロットにあるプリミティブを描く。描かない場合は false を
   *  返す。 */
  draw(): boolean {
    const { modes, program } = this;
    const { i32 } = this.mem;
    if (!program?.supported) return this.leave();
    if (modes.cycleType === S.FILL) return this.fill() ? this.done() : this.leave();
    if (modes.cycleType === S.COPY && !i32[S.FLIP]) return this.leave();
    const kind = this.textures();
    if (kind === MIXED) return this.leave();
    let v = program.variants.get(kind);
    if (!v) program.variants.set(kind, (v = { draw: null, heat: 0 }));
    if (!v.draw) {
      v.heat += ((i32[S.YL] - i32[S.YH]) >> 2) + 1;
      if (v.heat < this.hot) return this.leave();
      this.compile(v, kind);
    }
    v.draw!();
    return this.done();
  }

  /** Counting, for tests and tuning. ("Leave" as in: to the reference.)
   *  テストと調整のための集計。（leave は「基準レンダラーに任せる」という
   *  意味。） */
  private done(): true {
    this.stats.drawn++;
    return true;
  }

  private leave(): false {
    this.stats.reference++;
    return false;
  }

  /**
   * Does rdp-code.ts do everything these modes need? What is missing is mostly
   * never seen (such as 4-bit images and chroma keying), or reaches beyond the
   * current line.
   *
   * これらのモードに必要なことを、rdp-code.ts がすべて実装しているか。対応し
   * ていないのは、ほとんどが実際には見かけないもの（4 ビットのイメージや
   * クロマキーなど）か、現在のラインの外まで見る必要があるもの。
   */
  private supported(): boolean {
    const { modes } = this;
    if (modes.cycleType === S.FILL) return modes.colorSize >= 2;
    if (modes.cycleType === S.COPY) return modes.colorSize === 2 && !modes.lodEnable;
    if (modes.colorSize === 0 || modes.key || modes.nextTexel) return false;
    if (modes.convertOne && modes.texel1) return false;
    if (modes.cycleType === S.TWO_CYCLE) return true;
    // Level of detail in 1-cycle mode looks ahead to the next line.
    // 1 サイクルモードの LOD は、次のラインまで先読みする。
    const { c, alphaC } = modes.combiner[1];
    return c !== 13 && alphaC !== 0;
  }

  /** What there is to know about the textures of this primitive.
   *  このプリミティブのテクスチャについて、知っておくべきこと。 */
  private textures(): number {
    const { modes, traits } = this;
    const { i32 } = this.mem;
    if (this.tilesStale) this.updateViews();
    const copy = modes.cycleType === S.COPY;
    if (!modes.texel0 && !modes.texel1 && !copy) return 0;
    const tile = i32[S.TILE];
    // The code depends on how texels are stored and on whether coordinates
    // need shifting, clamping or mirroring. All of that goes in `kind`;
    // everything else about a tile is data, read when drawing. Drawing the
    // line there is a trade: more in `kind` makes for faster code, but more
    // of it.
    // 生成するコードは、テクセルの格納形式と、座標にシフト、クランプ、ミラーが
    // 必要かどうかで変わる。それらはすべて `kind` に入れる。タイルのそれ以外の
    // 情報はデータとして、描画時に読む。どこで線を引くかは兼ね合いになる。
    // `kind` に多く入れるほどコードは速くなるが、コードの量も増える。
    const maxLevel = i32[S.MAX_LEVEL];
    let kind: number;
    if (modes.lodEnable && (maxLevel > 0 || modes.detail)) {
      if (modes.cycleType === S.ONE_CYCLE) return MIXED;
      // Any of these tiles may be used, so handle whatever they need.
      // どのタイルも使われる可能性があるので、どれか 1 つでも必要とする処理は
      // 入れておく。
      let all = traits[tile];
      for (let n = 1; n <= maxLevel + (modes.detail ? 2 : 1); n++) {
        const next = traits[(tile + n) & 7];
        if ((next ^ all) & 31) return MIXED;
        all |= next;
      }
      kind = all | (all << 9) | LEVELS;
    } else {
      const other = modes.lodEnable ? tile : (tile + 1) & 7;
      kind = (modes.texel0 || copy ? traits[tile] : 0) | (modes.texel1 ? traits[other] << 9 : 0) |
        (modes.lodEnable ? SAME : 0);
    }
    const yuv = (t: number): boolean => ((t >> 2) & 7) === S.YUV_FORMAT;
    if (yuv(kind) || yuv(kind >> 9)) {
      if (!modes.tlut || copy) return MIXED;
    }
    // Copying from other sizes than the image's widens texels.
    // イメージと違うサイズからコピーすると、テクセルが広げられる。
    if (copy && !modes.tlut && (kind & 3) !== 2) return MIXED;
    return kind;
  }

  /** Prepare all tiles for vector code.
   *  すべてのタイルを、ベクトル命令のコード用に準備する。 */
  private updateViews(): void {
    this.tilesStale = false;
    const { i32 } = this.mem;
    for (let n = 0; n < 8; n++) {
      const t = S.TILES + n * S.TILE_SLOTS;
      const view = (C.VIEWS + (n << C.VIEW_LOG)) >> 2;
      // S and T for each of the four texels that a filtered lookup needs, so
      // everything is repeated to fill a vector: once as 32-bit lanes, S T S
      // T, or as pairs of 16-bit lanes.
      // フィルタリングで必要な 4 テクセルそれぞれに S と T が要るので、すべてを
      // 繰り返してベクトルを埋める。32 ビットのレーンで S T S T と並べるか、16
      // ビットのレーンの組にする。
      const put = (at: number, s: number, t: number): void => {
        i32[view + (at >> 2)] = i32[view + (at >> 2) + 2] = s;
        i32[view + (at >> 2) + 1] = i32[view + (at >> 2) + 3] = t;
      };
      const pairs = (at: number, s: number, t: number): void => {
        const v = (s & 0xffff) | (t << 16);
        put(at, v, v);
      };
      const format = i32[t + S.T_FORMAT];
      let traits = format;
      const side = (n: number): number[] => {
        const shift = i32[t + S.T_SHIFT_S + n];
        const mask = i32[t + S.T_MASK_S + n];
        const mirror = i32[t + S.T_MIRROR_S + n];
        const clamp = i32[t + S.T_CLAMP_S + n];
        const low = i32[t + S.T_SL + n];
        const high = i32[t + S.T_SH + n];
        const limit = ((high >> 2) - (low >> 2)) & 0x3ff;
        if (shift) traits |= C.TILE_SHIFTS;
        if (clamp) traits |= C.TILE_CLAMPS;
        if (mask && mirror) traits |= C.TILE_MIRRORS;
        if (n && (mask ? mask > 8 : limit > 254)) traits |= C.TILE_TALL;
        return [
          low << 3,
          clamp ? low << 3 : -0x8000,
          clamp ? (high << 3) - 1 : 0x7fff,
          limit << 5,
          mask && mirror ? 1 << mask : 0,
          mask ? (1 << mask) - 1 : -1,
          // Right by 0-10, or left by 1-5 keeping 16 bits.
          // 右に 0〜10 ビット、または左に 1〜5 ビット（16 ビットに収める）。
          1 << (shift < 11 ? 16 - shift : 32 - shift),
        ];
      };
      const s = side(0);
      const u = side(1);
      [C.V_LOW, C.V_BELOW, C.V_ABOVE, C.V_LIMIT, C.V_MIRROR, C.V_MASK].forEach((at, k) => pairs(at, s[k], u[k]));
      put(C.V_SCALE, s[6], u[6]);
      // Addresses count bytes, or half bytes for 4-bit texels.
      // アドレスはバイト単位。4 ビットのテクセルでは半バイト単位。
      const size = format & 3;
      const half = size === 0 ? 1 : 0;
      pairs(C.V_STEP, size >= 2 ? 2 : 1, i32[t + S.T_STRIDE] << half);
      put(C.V_ADDR, i32[t + S.T_ADDR] << half, i32[t + S.T_ADDR] << half);
      put(C.V_PALETTE, i32[t + S.T_PALETTE], 0);
      this.traits[n] = traits;
    }
  }

  private compile(v: Variant, kind: number): void {
    const start = this.times.now();
    const { modes } = this;
    const tiles: C.Tiles = {
      traits0: kind & 0x1ff,
      traits1: (kind >> 9) & 0x1ff,
      levels: (kind & LEVELS) !== 0,
      same: (kind & SAME) !== 0,
    };
    // A module per variant, with no imports but memory: these functions never
    // call anything. On the phone we measured, 16 of them took 31 ms to
    // compile.
    // 組み合わせ 1 つにつきモジュールを 1 つ作る。これらの関数は何も呼び出さ
    // ないので、インポートはメモリだけ。実測したスマートフォンでは、16 個の
    // コンパイルに 31 ms かかった。
    const draw: Func = modes.cycleType === S.COPY ? C.compileCopy(modes, tiles) : C.compilePixels(modes, tiles);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(buildModule([], { draw }, this.mem)), this.imports);
    v.draw = instance.exports.draw as () => void;
    this.stats.compiled++;
    this.times.moduleDone(start);
  }

  /**
   * Fill mode ignores coverage, so a rectangle is the same few pixels on
   * every line: a job for the browser's own fill().
   *
   * フィルモードはカバレッジを無視するので、矩形ならどのラインでも同じ範囲の
   * ピクセルを塗ることになる。これはブラウザの fill()に任せられる。
   */
  private fill(): boolean {
    const { i32, u8, u16, u32 } = this.mem;
    const { span, modes } = this;
    if (i32[S.FIELD] >= 0 || !i32[S.FLIP] || i32[S.DXHDY] | i32[S.DXMDY] | i32[S.DXLDY] || i32[S.XM] !== i32[S.XL]) return false;
    // Edges are in quarter lines. There is no reason to generate code for
    // this: TypedArray.fill() is a memset, as fast as memory allows.
    // エッジは 1/4 ライン単位。このためにコードを生成する理由はない。
    // TypedArray.fill()は memset なので、メモリが許すかぎりの速さで動く。
    const first = Math.max(i32[S.YH], i32[S.CLIP_Y0]) >> 2;
    const last = Math.min(i32[S.YL] - 1, i32[S.CLIP_Y1] - 1) >> 2;
    if (first > last) return true;
    const width = i32[S.COLOR_WIDTH];
    const base = i32[S.COLOR_BASE];
    const size = modes.colorSize;
    if ((base + (last + 1) * width + 1024) << (size - 1) > RDRAM_MASK) return false;
    span.compute(first, false);
    if (!span.valid) return true; // its edges cross, or it is off screen
                                  // エッジが交差しているか、画面の外にある
    const color = i32[S.FILL_COLOR];
    for (let y = first; y <= last; y++) {
      let from = base + y * width + span.start;
      let to = base + y * width + span.end + 1;
      if (size === 3) {
        u32.fill(color, from, to);
        u8.fill(0, HIDDEN_BASE + from * 2, HIDDEN_BASE + to * 2);
        continue;
      }
      u8.fill(0, HIDDEN_BASE + from, HIDDEN_BASE + to);
      // Two pixels per word; a loose one at either end.
      // 1 ワードに 2 ピクセル。両端で余ったピクセルは個別に書く。
      if (from & 1) u16[from++ ^ 1] = color;
      if (to & 1 && to > from) u16[--to ^ 1] = color >> 16;
      if (to > from) u32.fill(color, from >> 1, to >> 1);
    }
    return true;
  }
}
