/**
 * Random but plausible work for the RDP: every mode, texture format and
 * kind of primitive, over random textures and random image contents.
 * Reproducible from a seed. Used to compare the reference renderer with
 * compiled code, and (outside the repo) with other emulators.
 *
 * RDP 用の、ランダムだが実際にありそうな処理。すべてのモード、テクスチャ形式、
 * 図形の種類を、ランダムなテクスチャとランダムな画像の上で使う。シードから再現
 * できる。基準のレンダラーとコンパイル済みコードの比較に使い、（リポジトリの外
 * では）ほかのエミュレーターとの比較にも使う。
 */

export const COLOR_IMAGE = 0x100000;
export const DEPTH_IMAGE = 0x180000;
export const TEXTURE = 0x200000;
export const WIDTH = 48;
export const HEIGHT = 40;
export const TEXTURE_BYTES = 0x1000;

export interface RdpCase {
  /** The two images and the texture, before drawing (host-order words).
   *  描画前の 2 つの画像とテクスチャ（ホストのバイト順のワード）。 */
  color: Uint32Array;
  depth: Uint32Array;
  texture: Uint32Array;
  /** The command list. / コマンドリスト。 */
  commands: number[];
  /** The words of its SET_OTHER_MODES and SET_COMBINE.
   *  その中の SET_OTHER_MODES と SET_COMBINE のワード。 */
  modes: [number, number, number, number];
  /** Bytes per color pixel. / カラーイメージの 1 ピクセルあたりのバイト数。 */
  pixel: number;
  about: string;
}

export interface GenOptions {
  /** Leave out everything fed by the noise generator.
   *  ノイズ発生器の値を使うものをすべて除く。 */
  noNoise?: boolean;
  /** Leave out inputs with no defined value, which on hardware come from
   *  a neighbouring pixel: COMBINED in the first cycle, TEXEL1 in the
   *  second, memory in the first blender cycle or when it isn't being
   *  read, and the alpha test and shade alpha of 2-cycle mode.
   *  値が定義されていない入力を除く。実機では、隣のピクセルの値になるもの。1
   *  サイクル目の COMBINED、2 サイクル目の TEXEL1、ブレンダの 1 サイクル目の
   *  メモリや読み込んでいないときのメモリ、2 サイクルモードのアルファテストと
   *  シェードのアルファ。 */
  defined?: boolean;
  /** Force a cycle type (0-3). / サイクルタイプを固定する（0〜3）。 */
  cycle?: number;
}

/** Mulberry32. */
export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Three screen points to a triangle command's edges and gradients. Each
 *  vertex: x, y, then attributes in s15.16.
 *  画面上の 3 点から、三角形コマンドのエッジと勾配を作る。各頂点は x、y、その後
 *  に属性（s15.16 形式）。 */
export function triangle(op: number, vertices: number[][], tile: number, level: number): number[] {
  const [h, m, l] = [...vertices].sort((a, b) => a[1] - b[1]);
  const slope = (a: number[], b: number[]): number => (b[1] - a[1] < 1 / 8 ? 0 : (b[0] - a[0]) / (b[1] - a[1]));
  const cross = (m[0] - h[0]) * (l[1] - h[1]) - (m[1] - h[1]) * (l[0] - h[0]);
  const flip = cross > 0 ? 1 : 0; // middle vertex right of the major edge
                                  // 中央の頂点がメジャーエッジの右にある
  const fixed = (v: number): number => Math.max(-0x80000000, Math.min(0x7fffffff, Math.round(v * 65536))) | 0;
  const quarter = (v: number): number => Math.round(v * 4) & 0x3fff;
  const top = Math.floor(h[1]);
  const dh = slope(h, l);
  const dm = slope(h, m);
  const dl = slope(m, l);
  const w = [
    (op << 24) | (flip << 23) | (level << 19) | (tile << 16) | quarter(l[1]),
    (quarter(m[1]) << 16) | quarter(h[1]),
    fixed(m[0]), fixed(dl),
    fixed(h[0] + (top - h[1]) * dh), fixed(dh),
    fixed(h[0] + (top - h[1]) * dm), fixed(dm),
  ];
  const area = cross || 1;
  const plane = (i: number): number[] => {
    const a = m[i] - h[i];
    const b = l[i] - h[i];
    const dx = (a * (l[1] - h[1]) - b * (m[1] - h[1])) / area;
    const dy = (b * (m[0] - h[0]) - a * (l[0] - h[0])) / area;
    const de = dy + dx * dh;
    const limit = (v: number): number => Math.max(-0x7fffffff, Math.min(0x7fffffff, Math.round(v))) | 0;
    return [limit(h[i] + (top - h[1]) * de), limit(dx), limit(de), limit(dy)];
  };
  const block = (first: number): void => {
    const p = [0, 1, 2, 3].map((k) => plane(first + k));
    for (const g of [0, 2]) {
      for (const part of [0, 1]) {
        for (const k of [g, g + 1]) {
          for (const pair of [0, 2]) {
            const [a, b] = [p[pair][k], p[pair + 1][k]];
            w.push(part ? (a << 16) | (b & 0xffff) : (a & ~0xffff) | (b >>> 16));
          }
        }
      }
    }
  };
  if (op & 4) block(2);
  if (op & 2) block(6);
  if (op & 1) w.push(...plane(10));
  return w;
}

export function makeCase(seed: number, options: GenOptions = {}): RdpCase {
  const r = random(seed);
  const int = (n: number): number => Math.floor(r() * n);
  const chance = (p: number): boolean => r() < p;
  const bits = (n: number): number => int(2 ** n);
  const pick = <T>(...of: T[]): T => of[int(of.length)];
  const words = (n: number, f: () => number): Uint32Array => Uint32Array.from({ length: n }, f);
  const commands: number[] = [];
  const emit = (...w: number[]): void => void commands.push(...w.map((v) => v | 0));

  const cycle = options.cycle ?? pick(0, 0, 0, 1, 1, 1, 2, 3);
  const size = cycle === 2 ? pick(1, 2, 2, 2) : pick(1, 2, 2, 2, 2, 3);
  const format = size === 2 && chance(0.1) ? 3 : 0;
  const pixel = 1 << (size - 1);

  emit((0x3f << 24) | (format << 21) | (size << 19) | (WIDTH - 1), COLOR_IMAGE);
  emit(0x3e << 24, DEPTH_IMAGE);
  const box = chance(0.7)
    ? [0, 0, WIDTH * 4, HEIGHT * 4]
    : [int(60), int(60), 100 + int(WIDTH * 4 - 104), 80 + int(HEIGHT * 4 - 80)];
  emit((0x2d << 24) | (box[0] << 12) | box[1], (chance(0.05) ? (2 | int(2)) << 24 : 0) | (box[2] << 12) | box[3]);

  // Textures: load a random block the normal way, then lay tiles over it.
  // テクスチャ。ランダムなブロックを普通の方法で読み込み、その上にタイルを
  // 重ねて設定する。
  const tlut = chance(0.3);
  const quad = chance(0.7);
  const mipmaps = chance(0.25);
  const formats: [number, number][] = [
    [0, 2], [0, 2], [0, 3], [2, 0], [2, 1], [3, 0], [3, 1], [3, 2], [4, 0], [4, 1], [1, 2], [0, 0], [0, 1], [2, 2], [4, 2],
  ];
  const [texFormat, texSize] = pick(
    ...formats.filter(([f, s]) => (!tlut || s < 3) && (f !== 1 || (!tlut && cycle !== 2))),
  );
  const line = texSize === 0 ? 2 : pick(2, 4, 8);
  // Row numbers have 8 bits in one place and 10 in another.
  // 行番号は、8 ビットの場所と 10 ビットの場所がある。
  const tall = chance(0.1);
  const setTile = (t: number, f: number, s: number, stride: number, addr: number, plain = false): void => {
    const maskS = plain ? 0 : pick(0, 3, 4, 5, 6);
    const maskT = plain ? 0 : tall ? pick(0, 8, 9, 10) : pick(0, 3, 4, 5, 6);
    const shift = (): number => (plain || chance(0.7) ? 0 : int(16));
    emit(
      (0x35 << 24) | (f << 21) | (s << 19) | (stride << 9) | addr,
      (t << 24) | (int(16) << 20) | (int(4) << 18) | (maskT << 14) | (shift() << 10) | (int(4) << 8) | (maskS << 4) | shift(),
    );
  };
  if (tlut) {
    emit((0x3d << 24) | (2 << 19), TEXTURE + 0x800);
    if (chance(0.8)) {
      setTile(6, 0, 0, 0, 0x100, true);
      emit(0x30 << 24, (6 << 24) | (255 << 14));
    } else {
      // Not a real palette load: the four copies of each color differ.
      // 本来のパレットの読み込みではないので、各色の 4 つのコピーが違う値に
      // なる。
      setTile(6, 0, 2, 0, 0x100, true);
      emit(0x33 << 24, (6 << 24) | (1023 << 12));
    }
  }
  // The load uses the tile's own size, except that 4-bit loads as 16.
  // 読み込みにはタイル自身のサイズを使う。ただし、4 ビットのものは 16 ビット
  // として読み込む。
  const loadSize = texSize === 0 ? 2 : texSize;
  const bytes = tlut ? 0x800 : 0x1000;
  if (chance(0.5)) {
    emit((0x3d << 24) | (texFormat << 21) | (loadSize << 19), TEXTURE);
    setTile(7, texFormat, loadSize, 0, 0, true);
    const perWord = 16 >> loadSize;
    const texels = Math.min((bytes >> 3) * perWord, 2048);
    emit(0x33 << 24, (7 << 24) | ((texels - 1) << 12) | Math.ceil(2048 / line));
  } else {
    const perWord = 16 >> loadSize;
    const across = line * perWord * (texSize === 3 ? 2 : 1);
    const rows = Math.min(bytes / (line * 8 * (texSize === 3 ? 2 : 1)), 64);
    const [sl, tl] = [int(8), int(4)];
    emit((0x3d << 24) | (texFormat << 21) | (loadSize << 19) | (across + 7), TEXTURE + 8 * int(4));
    setTile(7, texFormat, loadSize, line, 0, true);
    emit((0x34 << 24) | (sl << 14) | (tl << 2), (7 << 24) | ((sl + across - 1) << 14) | ((tl + rows - 1) << 2));
  }
  for (let t = 0; t < 8; t++) {
    setTile(t, texFormat, texSize, mipmaps ? Math.max(line >> t, 1) : line, t ? int(0x80) : 0);
    const [sl, tl] = chance(0.7) ? [0, 0] : [int(64), int(64)];
    emit((0x32 << 24) | (sl << 12) | tl, (t << 24) | ((sl + int(256)) << 12) | (tall ? int(4096) : tl + int(256)));
  }

  // Colors and constants.
  // 色と定数。
  for (const op of [0x37, 0x38, 0x39, 0x3b]) emit(op << 24, bits(32));
  emit((0x3a << 24) | (int(32) << 8) | int(256), bits(32));
  emit((0x2a << 24) | bits(24), bits(32));
  emit((0x2b << 24), bits(28));
  emit((0x2c << 24) | bits(22), bits(32));
  emit(0x2e << 24, (int(0x8000) << 16) | pick(0, 1, 16, 1 << int(16)));

  // Modes. Real settings are far from uniform, so lean towards them.
  // モード。実際の設定は均等に散らばっていないので、よくあるほうへ寄せる。
  const noise = !options.noNoise;
  const dither = (): number => (noise ? int(4) : pick(0, 1, 3));
  const depth = cycle < 2;
  const hi =
    (cycle << 20) | ((chance(0.6) ? 1 : 0) << 19) |
    (mipmaps ? (int(4) << 17) | ((chance(0.8) ? 1 : 0) << 16) : 0) |
    ((tlut ? 1 : 0) << 15) | (int(2) << 14) | ((quad ? 1 : 0) << 13) | ((chance(0.2) ? 1 : 0) << 12) |
    ((chance(0.85) ? 1 : 0) << 11) | ((chance(0.85) ? 1 : 0) << 10) | ((chance(0.1) ? 1 : 0) << 9) |
    ((chance(0.06) ? 1 : 0) << 8) |
    (dither() << 6) | (dither() << 4);
  let lo =
    (chance(0.5) ? pick(0x00550000, 0x0c084000, 0x0f0a4000, 0xc8000000, 0x00500000) : bits(16) * 65536) |
    ((chance(0.3) ? 1 : 0) << 14) | ((chance(0.2) ? 1 : 0) << 13) | ((chance(0.2) ? 1 : 0) << 12) |
    (int(4) << 10) | (int(4) << 8) | ((chance(0.2) ? 1 : 0) << 7) |
    (depth ? ((chance(0.7) ? 1 : 0) << 6) | ((chance(0.6) ? 1 : 0) << 5) | ((chance(0.7) ? 1 : 0) << 4) : 0) |
    ((chance(0.7) ? 1 : 0) << 3) | ((chance(0.15) ? 1 : 0) << 2) |
    (noise && chance(0.1) ? 2 : 0) | (chance(0.2) ? 1 : 0);
  if (options.defined && cycle === 1) {
    for (const field of [30, 22, 18]) if (((lo >>> field) & 3) === 1) lo ^= 1 << field;
    if (((lo >>> 24) & 3) === 2) lo ^= 1 << 24;
    lo &= ~1;
  }
  if (options.defined && depth && [30, 28, 22, 20].some((field) => ((lo >>> field) & 3) === 1)) lo |= 0x40;
  const modes = commands.length;
  emit((0x2f << 24) | hi, lo);
  // Combiner inputs. In 1-cycle mode only the second set counts.
  // コンバイナの入力。1 サイクルモードで使われるのは 2 組目だけ。
  const input = (cycleSet: number, common: () => number): number => {
    const first = cycleSet === 0 || cycle === 0;
    for (;;) {
      const v = common();
      if (!options.defined || v !== (first ? 0 : 2)) return v;
    }
  };
  const color = [0, 1].map((n) => ({
    a: input(n, () => (chance(0.1) ? (noise ? pick(6, 7, 8) : pick(6, 8)) : int(6))),
    b: input(n, () => (chance(0.1) ? pick(6, 7, 8) : int(6))),
    c: input(n, () => {
      const v = chance(0.3) ? int(17) : int(6);
      return options.defined && (v === 7 || v === 9) ? 10 : v; // the same two, alpha / 同じ 2 つのアルファ
    }),
    d: input(n, () => int(8)),
  }));
  const alpha = [0, 1].map((n) => ({
    a: input(n, () => int(8)),
    b: input(n, () => int(8)),
    c: int(8),
    d: input(n, () => int(8)),
  }));
  if (options.defined) alpha[1].c = alpha[1].c === 2 ? 1 : alpha[1].c;
  emit(
    (0x3c << 24) | (color[0].a << 20) | (color[0].c << 15) | (alpha[0].a << 12) | (alpha[0].c << 9) |
      (color[1].a << 5) | color[1].c,
    (color[0].b << 28) | (color[1].b << 24) | (alpha[1].a << 21) | (alpha[1].c << 18) | (color[0].d << 15) |
      (alpha[0].b << 12) | (alpha[0].d << 9) | (color[1].d << 6) | (alpha[1].b << 3) | alpha[1].d,
  );

  const modeWords = commands.slice(modes) as RdpCase["modes"];

  // Primitives.
  // 図形（プリミティブ）。
  const kinds: string[] = [];
  for (let n = 1 + int(3); n > 0; n--) {
    const kind = r();
    if (kind < 0.6) {
      const op = cycle < 2 ? 8 + int(8) : cycle === 2 ? 10 : 8;
      const spread = chance(0.2) ? 8 : 60;
      const [cx, cy] = [int(WIDTH), int(HEIGHT)];
      const near = 0.05 + r() * 0.9;
      const vertex = (): number[] => {
        const w = near * (0.3 + r() * 0.7);
        const [s, t] = [(r() * 80 - 10) * 32, (r() * 80 - 10) * (tall ? 512 : 32)];
        const q = hi & (1 << 19) ? w : 1;
        return [
          cx + (r() - 0.5) * spread, cy + (r() - 0.5) * spread,
          bits(8) * 65536, bits(8) * 65536, bits(8) * 65536, bits(8) * 65536,
          s * q * 65536, t * q * 65536, w * 32767 * 65536, 0,
          int(0x7fff) * 65536,
        ];
      };
      const vertices = [vertex(), vertex(), vertex()];
      const tile = chance(0.8) ? 0 : int(8);
      const level = mipmaps ? int(6) : 0;
      let words = triangle(op, vertices, tile, level);
      if (cycle === 2 && !(words[0] & (1 << 23))) {
        // Copy mode only makes sense left to right.
        // コピーモードは、左から右へ描くときにしか意味がない。
        words = triangle(op, vertices.map(([x, ...rest]) => [WIDTH - x, ...rest]), tile, level);
      }
      emit(...words);
      kinds.push(`tri${op.toString(16)}`);
    } else {
      const [x0, y0] = [int(WIDTH * 4 - 8), int(HEIGHT * 4 - 8)];
      const [x1, y1] = [Math.min(x0 + int(140), WIDTH * 4 - 1), Math.min(y0 + int(120), HEIGHT * 4 - 1)];
      const whole = chance(0.5) ? ~3 : ~0;
      const corner = ((x1 & whole) << 12) | (y1 & whole);
      const origin = ((x0 & whole) << 12) | (y0 & whole);
      if (kind < 0.7 && cycle !== 2) {
        emit((0x36 << 24) | corner, origin);
        kinds.push("rect");
      } else if (cycle !== 3) {
        const op = chance(0.8) ? 0x24 : 0x25;
        const step = (): number => (chance(0.6) ? 1024 : int(4096) - 1024);
        emit(
          (op << 24) | corner, ((chance(0.8) ? 0 : int(8)) << 24) | origin,
          (bits(12) << 16) | bits(12), ((cycle === 2 ? 4096 : step()) << 16) | (step() & 0xffff),
        );
        kinds.push(op === 0x24 ? "texrect" : "texflip");
      }
    }
  }

  // Depth values that the primitives will be near, in front of and behind.
  // 図形のすぐ近く、手前、奥になる深度の値。
  const far = chance(0.3);
  return {
    color: words((WIDTH * (HEIGHT + 2) * pixel) >> 2, () => bits(32)),
    depth: words((WIDTH * (HEIGHT + 2) * 2) >> 2, () => (far && chance(0.8) ? 0xfffcfffc : bits(32))),
    texture: words(TEXTURE_BYTES * 2 >> 2, () => bits(32)),
    commands,
    modes: modeWords,
    pixel,
    about: `cycle ${cycle}, image ${format}/${8 << (size - 1)}, tex ${texFormat}/${4 << texSize}${tlut ? " tlut" : ""}` +
      `${quad ? " quad" : ""}${mipmaps ? " mip" : ""}, hi ${(hi >>> 0).toString(16)} lo ${(lo >>> 0).toString(16)}, ${kinds.join("+")}`,
  };
}
