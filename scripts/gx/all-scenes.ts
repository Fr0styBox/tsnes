/** What the scenes test: one function for each part of the chip.
 *  場面で調べること。チップの部分ごとに 1 つの関数がある。 */

import { COLOUR, NUMBER } from "../../src/cores/gamecube/gx/parser";
import { paletteSize, textureBytes } from "../../src/cores/gamecube/gx/texture";
import {
  alphaOf, colourOf, COPY_AS, type Corner, FAN, float, LEFT, LIGHT_ALPHA, LIGHT_COLOUR, LINE_STRIP, LINES, MIDDLE, type Place, POINTS,
  QUADS, Random, RIGHT, Scenes, STRIP, type Texture, TEXTURE_ALPHA, TEXTURE_COLOUR, type Tile, TRIANGLES,
} from "./scenes";

/** Show a tile's colour on the left and its alpha on the right, as brightness. For
 *  the latter, white is drawn first, and then multiplied by the new alpha.
 *  タイルの左に色を、右にアルファを明るさとして見せる。アルファを見せるには、ま
 *  ず白を描き、それに新しいアルファを掛ける。 */
function withAlpha(t: Tile, draw: (place: Place) => void): void {
  draw(LEFT);
  t.plain().rectangle(() => ({ c: [[255, 255, 255, 255]] }), RIGHT);
  t.bp[0x41] = 1 | 8 | (4 << 5); // nothing of the new colour, and the old one times its alpha
                                 // 新しい色は使わず、今の色にアルファを掛ける
  draw(RIGHT);
}

/** A texture with a different colour everywhere: red grows to the right, green
 *  downwards, blue in smaller steps, and alpha along the diagonal.
 *  どこを見ても色が違うテクスチャ。赤は右へ、緑は下へ行くほど強くなり、青はもっ
 *  と細かく変わり、アルファは対角線に沿って変わる。 */
const gradient = (s: Scenes, width = 64, height = 64): Texture =>
  s.painted(width, height, (x, y) => [(255 * x) / (width - 1), (255 * y) / (height - 1), ((x >> 2) ^ (y >> 2)) & 1 ? 200 : 40, (255 * (x + y)) / (width + height - 2)]);

/** Four corner colours that make gradients across a rectangle.
 *  長方形にグラデーションを作るための、4 つの角の色。 */
const corners = (u: number, v: number): number[][] => [
  [Math.round(255 * u), Math.round(255 * v), Math.round(255 * (1 - u)), Math.round(255 * (u + v) / 2)],
  [Math.round(255 * (1 - v)), 255, Math.round(255 * u * v), Math.round(255 * (1 - u))],
];

const FORMATS: Record<number, string> = { 0: "I4", 1: "I8", 2: "IA4", 3: "IA8", 4: "RGB565", 5: "RGB5A3", 6: "RGBA8", 8: "CI4", 9: "CI8", 10: "CI14", 14: "CMPR" };

/** All formats of textures, in sizes that fill their tiles and in others.
 *  テクスチャの全形式。タイルがちょうど埋まるサイズと、そうでないサイズで試す。 */
function formats(s: Scenes): void {
  const random = new Random(1);
  s.scene("texture formats");
  for (const [w, h] of [[32, 32], [17, 5], [3, 30]]) {
    for (const format of Object.keys(FORMATS).map(Number)) {
      const colours = paletteSize(format);
      for (const paletteFormat of colours ? [0, 1, 2] : [0]) {
        const palette = colours ? s.palette(Array.from({ length: Math.min(colours, 1024) }, () => random.bits(16))) : 0;
        const bytes = Uint8Array.from({ length: textureBytes(format, w, h) }, (_, i) => format === 10 && !(i & 1) ? random.bits(2) : random.bits(8));
        const texture = s.texture(format, w, h, bytes, 1, palette, paletteFormat);
        s.tile(`${FORMATS[format]} ${w}x${h}${colours ? ` palette ${paletteFormat}` : ""}`, (t) => {
          t.count({ textures: 1, colours: 0 });
          t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
          t.map(0, texture);
          withAlpha(t, (place) => t.rectangle((u, v) => ({ t: [[u, v]] }), place));
        });
      }
    }
  }
}

/** Beyond the edges of a texture, and smoothing. / テクスチャの端の外側と、滑らかにする処理。 */
function wrapping(s: Scenes): void {
  s.scene("wrapping and smoothing", { close: 5 });
  const random = new Random(2);
  for (const [w, h] of [[16, 8], [12, 6]]) {
    const texture = s.painted(w, h, (x, y) => [(255 * x) / (w - 1), (255 * y) / (h - 1), random.bits(8), random.bits(8)]);
    for (const smooth of [0, 1]) {
      for (const across of [0, 1, 2]) {
        for (const down of [0, 1, 2]) {
          if (w === 12 && (across || down)) continue; // the chip can only repeat powers of two
                                                      // チップが繰り返せるのは、2 の累乗のサイズだけ
          s.tile(`${w}x${h} wrap ${across} ${down}${smooth ? " smooth" : ""}`, (t) => {
            t.count({ textures: 1, colours: 0 });
            t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
            t.map(0, texture, across | (down << 2) | (smooth ? 0x90 : 0));
            t.rectangle((u, v) => ({ t: [[-1.3 + 4 * u, -1.4 + 4 * v]] }));
          });
        }
      }
    }
  }
  // What the size of the texture coordinates says may differ from the texture's own.
  // テクスチャ座標の単位になるサイズは、テクスチャ自身のサイズと違っていてもよ
  // い。
  const texture = gradient(s, 32, 32);
  for (const [width, height] of [[32, 32], [64, 32], [16, 16], [100, 7], [1000, 1000]]) {
    s.tile(`coordinates in ${width}x${height}`, (t) => {
      t.count({ textures: 1, colours: 0 });
      t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
      t.map(0, texture, 1 | (1 << 2));
      [t.bp[0x30], t.bp[0x31]] = [width - 1, height - 1];
      t.rectangle((u, v) => ({ t: [[u, v]] }));
    });
  }
}

/** Smaller versions of a texture: which one is taken.
 *  テクスチャの縮小版のうち、どれが使われるか。 */
function levels(s: Scenes): void {
  const palette = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255], [255, 255, 255]];
  const texture = s.painted(64, 64, (_x, _y, level) => [...palette[level], 255], 7);
  s.scene("levels");
  const tile = (name: string, mode: number, draw: (t: Tile) => void, lowest = 0, highest = 96): void => s.tile(name, (t) => {
    t.count({ textures: 1, colours: 0 });
    t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
    t.map(0, texture, mode | 1 | (1 << 2), lowest, highest);
    draw(t);
  });
  const names = ["one", "nearest", "mix"];
  for (const choose of [0, 1, 2]) {
    for (const size of [0.25, 0.5, 0.75, 1, 1.4, 1.6, 2, 2.5, 3, 4, 6, 8, 16, 40]) {
      tile(`${names[choose]}, ${size} texels per pixel`, (choose << 5) | 0x80, (t) => t.rectangle((u, v) => ({ t: [[u * size, (v * size) / 2]] })));
    }
  }
  for (const [across, down] of [[4, 1], [1, 4], [8, 2], [2, 8]]) {
    for (const more of [0, 1 << 8]) {
      tile(`${across} texels across, ${down} down${more ? ", edge" : ""}`, (1 << 5) | 0x80 | more, (t) => t.rectangle((u, v) => ({ t: [[u * across, (v * down) / 2]] })));
    }
    // Turned: the texture's x goes down. / 向きを変えて、テクスチャの x が下へ進むようにする。
    tile(`${across} texels across, ${down} down, turned by 45 degrees`, (1 << 5) | 0x80, (t) => t.rectangle((u, v) => ({ t: [[(u + v / 2) * across * Math.SQRT1_2, ((v / 2 - u) * down) * Math.SQRT1_2]] })));
  }
  for (const bias of [-64, -32, -16, -5, 5, 16, 32, 64]) {
    for (const choose of [1, 2]) tile(`${names[choose]}, 2 texels per pixel, plus ${bias} / 32`, (choose << 5) | 0x80 | ((bias & 255) << 9), (t) => t.rectangle((u, v) => ({ t: [[u * 2, v]] })));
  }
  for (const [lowest, highest] of [[0, 16], [24, 96], [16, 40], [32, 32], [0, 8]]) {
    for (const size of [1, 2, 4, 16]) tile(`levels ${lowest / 16} to ${highest / 16}, ${size} texels`, (2 << 5) | 0x80, (t) => t.rectangle((u, v) => ({ t: [[u * size, (v * size) / 2]] })), lowest, highest);
  }
}

/** The colour stages: each operation by itself, and then random programs.
 *  色を作るステージ。まず演算を 1 つずつ、次にランダムなプログラムを試す。 */
function stages(s: Scenes): void {
  const random = new Random(3);
  // Without smoothing and gradients: they are never quite the same in two renderers,
  // and some programs make large differences out of small ones.
  // 滑らかにする処理もグラデーションも使わない。どちらもレンダラーによってわずか
  // に違い、その小さな違いを大きくしてしまうプログラムもあるため。
  const texture = s.painted(32, 32, () => [0, 1, 2, 3].map(() => random.bits(8)));
  const inputs = (t: Tile): void => {
    t.count({ textures: 1, colours: 2 });
    t.map(0, texture);
    for (let i = 0; i < 4; i++) {
      t.registers[i] = [0, 1, 2, 3].map(() => random.below(2048) - 1024);
      t.constants[i] = [0, 1, 2, 3].map(() => random.bits(8));
    }
  };
  /** 4 x 2 smaller rectangles, each with its own two colours.
   *  4 x 2 個の小さな長方形。それぞれが自分の色を 2 つ持つ。 */
  const draw = (t: Tile): void => {
    const colours = Array.from({ length: 8 }, () => [0, 1].map(() => [0, 1, 2, 3].map(() => random.bits(8))));
    withAlpha(t, ([left, top, right, bottom]) => t.draw(QUADS, colours.flatMap((c, i) => [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => {
      const [u, v] = [((i & 3) + x) / 4, ((i >> 2) + y) / 2];
      return { p: [left + u * (right - left), top + v * (bottom - top), 0.5], c, t: [[u, v]] };
    }))));
  };

  s.scene("stages: operations");
  for (const clamp of [0, 1]) {
    for (let operation = 0; operation < 64; operation++) {
      const [bias, minus, scale] = [operation & 3, (operation >> 2) & 1, operation >> 3];
      if (scale > 3) continue;
      const bits = (bias << 16) | (minus << 18) | (clamp << 19) | (scale << 20);
      s.tile(`${bias === 3 ? "compare" : `add ${bias}`}${minus ? " minus" : ""} scale ${scale}${clamp ? " clamped" : ""}`, (t) => {
        inputs(t);
        // Texture and light, and a second stage that brings the result where it's seen.
        // テクスチャと光に加えて、結果を見える場所へ移す 2 つ目のステージを使
        // う。
        t.stage(0, { map: 0, light: 0, colour: colourOf(8, 10, 9, 12, bits), alpha: alphaOf(4, 5, 4, 7, bits) });
        t.count({ stages: 2 });
        t.stage(1, { colour: colourOf(0, 15, 15, 15, (3 << 20) | (1 << 19)), alpha: alphaOf(0, 7, 7, 7, (3 << 20) | (1 << 19)) });
        draw(t);
      });
    }
  }
  s.scene("stages: random programs");
  for (let i = 0; i < 120; i++) {
    const count = i < 60 ? 1 + random.below(3) : 1 + random.below(16);
    s.tile(`${count} stages`, (t) => {
      inputs(t);
      t.count({ stages: count });
      for (let k = 0; k < 4; k++) t.swap(k, [random.bits(2), random.bits(2), random.bits(2), random.bits(2)]);
      for (let k = 0; k < count; k++) {
        t.stage(k, {
          colour: random.bits(24), alpha: random.bits(24), light: random.pick([0, 1, 0, 1, 7]), map: random.bits(1) ? 0 : undefined,
          constant: random.pick([random.bits(3), 12 + random.bits(4), 16 + random.bits(4)]), constantAlpha: random.pick([random.bits(3), 16 + random.bits(4)]),
        });
      }
      draw(t);
    });
  }
}

/** Light: every kind by itself, then random combinations.
 *  光。まず種類ごとに、次にランダムな組み合わせで試す。 */
function light(s: Scenes): void {
  const random = new Random(4);
  /** A surface that is bent like a part of a ball, of 8 x 4 rectangles.
   *  球の一部のように曲がった面。8 x 4 個の長方形でできている。 */
  const ball = (t: Tile, [left, top, right, bottom]: Place, more: (u: number, v: number) => Partial<Corner>): void => {
    const all: Corner[] = [];
    const corner = (u: number, v: number): Corner => {
      const [x, y] = [1.6 * u - 0.8, 0.8 - 1.6 * v];
      const z = Math.sqrt(Math.max(1.4 - x * x - y * y, 0));
      const length = Math.hypot(x, y, z);
      return { p: [left + u * (right - left), top + v * (bottom - top), 0.5], n: [x / length, y / length, z / length], ...more(u, v) };
    };
    for (let j = 0; j < 4; j++) for (let i = 0; i < 8; i++) all.push(corner(i / 8, j / 4), corner((i + 1) / 8, j / 4), corner((i + 1) / 8, (j + 1) / 4), corner(i / 8, (j + 1) / 4));
    t.draw(QUADS, all);
  };
  const lamp = (t: Tile, i: number, kind: number): void => {
    const at = 0x600 + 16 * i;
    t.xf[at + 3] = (random.bits(8) * 0x1000000 + random.bits(24)) >>> 0;
    const near = (): number => random.between(-1.5, 1.5);
    if (kind === 1) { // a highlight: position is the direction, and "direction" is halfway
                      // ハイライト。position が光の向きで、"direction"は光と視線の中間の向き
      t.floats(at + 4, 0, 0, 1, random.between(1, 8), 0, 1 - random.between(0, 0.9));
      const [x, y, z] = [near(), near(), 1.5];
      const n = Math.hypot(x, y, z);
      t.floats(at + 10, x * 1e6, y * 1e6, z * 1e6, x / n, y / n, z / n);
    } else {
      t.floats(at + 4, random.between(-0.5, 1), random.between(0, 1), random.between(0, 1), random.between(0.5, 1.5), random.between(0, 0.5), random.between(0, 0.5));
      const [x, y, z] = [near(), near(), 2];
      const n = Math.hypot(x, y, z);
      t.floats(at + 10, x, y, z, x / n, y / n, z / n);
    }
  };
  const tile = (name: string, control: (i: number) => number, lamps: number, kind: number, colours: number): void => s.tile(name, (t) => {
    t.count({ colours: 2 });
    t.stage(0, { light: random.bits(1) });
    for (let i = 0; i < 4; i++) {
      t.xf[0x100a + i] = (random.bits(8) * 0x1000000 + random.bits(24)) >>> 0;
      t.xf[0x100e + i] = control(i);
    }
    for (let i = 0; i < lamps; i++) lamp(t, i, kind);
    withAlpha(t, (place) => ball(t, place, (u, v) => (colours ? { c: corners(u, v).slice(0, colours) } : {})));
  });
  s.scene("light", { close: 5 });
  for (const kind of [0, 1, 2, 3]) {
    for (const diffuse of [0, 1, 2]) {
      for (const lamps of [1, 3]) {
        const control = 2 | (((1 << lamps) - 1) << 2) | (diffuse << 7) | (kind << 9);
        tile(`kind ${kind}, diffuse ${diffuse}, ${lamps} lamps`, () => control, lamps, kind, 0);
      }
    }
  }
  for (let i = 0; i < 90; i++) {
    const kind = random.bits(2);
    const mask = random.bits(8);
    tile(`random, kind ${kind}`, () => random.bits(2) | (random.bits(1) << 6) | ((mask & 15) << 2) | ((mask >> 4) << 11) | (random.below(3) << 7) | (kind << 9), 8, kind, random.below(3));
  }
}

/** How texture coordinates are made. / テクスチャ座標の作り方。 */
function coordinates(s: Scenes): void {
  const random = new Random(5);
  const texture = gradient(s);
  const wrap = 1 | (1 << 2) | 0x90;
  const some = (n: number): number[] => Array.from({ length: n }, () => random.between(-0.8, 0.8));
  s.scene("texture coordinates", { close: 8 });
  const tile = (name: string, set: (t: Tile) => void, corner: (u: number, v: number) => Partial<Corner>): void => s.tile(name, (t) => {
    t.count({ textures: 1, colours: 2 });
    t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
    t.map(0, texture, wrap);
    t.matrix(30, some(12));
    t.useMatrix(0, 30);
    t.floats(0x500 + 4 * 20, ...some(12));
    set(t);
    t.rectangle(corner);
  });
  const all = (u: number, v: number): Partial<Corner> => ({
    n: [u, v, 0.5], c: corners(u, v), t: Array.from({ length: 8 }, (_, i) => [u + i / 16, v - i / 8]),
  });
  for (let input = 0; input < 13; input++) {
    for (const three of [0, 1]) {
      for (const second of [-1, 0, 1]) {
        for (const form of [0, 1]) {
          if (input === 2) continue; // colours, only for the other kinds / 色。別の種類だけで使う
          if (input === 3 || input === 4) continue; // tangents, see below / 接線。下を参照
          tile(`input ${input}, ${three ? "three" : "two"} numbers${form ? " of input" : ""}, second step ${second}`, (t) => {
            t.xf[0x1040] = (three << 1) | (form << 2) | (input << 7);
            t.xf[0x1012] = second < 0 ? 0 : 1;
            t.xf[0x1050] = 20 | (Math.max(second, 0) << 8);
            if (three) t.floats(4 * 30 + 8, 0.1, 0.2, 0.05, 1.2);
            if (three && second >= 0) t.floats(0x500 + 88, 0.1, 0.2, 0.1, 1.3);
          }, all);
        }
      }
    }
  }
  s.scene("texture coordinates: other kinds", { close: 8, edges: true });
  const tangents = (u: number, v: number): Partial<Corner> => ({ ...all(u, v), n: [u, v, 0.5, 1, 0, 0.1 * u, 0, 1, v] });
  for (const input of [1, 3, 4]) tile(`input ${input}, with tangents`, (t) => (t.xf[0x1040] = (input << 7) | (1 << 2)), tangents);
  for (const kind of [2, 3]) tile(`colour ${kind - 2}`, (t) => (t.xf[0x1040] = (kind << 4) | (2 << 7)), all);
  for (let i = 0; i < 8; i++) {
    tile(`bumps from light ${i}`, (t) => {
      t.count({ textures: 2 });
      t.map(1, texture, wrap);
      t.stage(0, { map: 1, coordinate: 1 });
      t.floats(0x600 + 16 * i + 10, 1, 2, 3);
      t.xf[0x1041] = (1 << 4) | (5 << 7) | (0 << 12) | (i << 15);
    }, tangents);
  }
  for (let n = 2; n <= 8; n++) {
    // The last one is seen, and all others in smaller parts.
    // 最後のものがそのまま見え、ほかは小さな割合で混ざる。
    s.tile(`${n} coordinates, each with its own matrix`, (t) => {
      t.count({ textures: n, colours: 0, stages: n });
      for (let i = 0; i < n; i++) {
        t.map(i, texture, wrap);
        t.matrix(3 * i + 3, some(12));
        t.useMatrix(i, 3 * i + 3);
        t.stage(i, { map: i, coordinate: i, colour: i ? colourOf(0, 8, 14, 15) : TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, constant: 4 });
      }
      t.rectangle((u, v) => ({ t: Array.from({ length: n }, (_, i) => [u + i / 9, v * (1 + i / 5)]) }));
    });
  }
  for (const n of [1, 2, 5, 8]) {
    s.tile(`${n} texture matrices per vertex`, (t) => {
      t.count({ textures: n, colours: 0, stages: n });
      for (let i = 0; i < 20; i++) t.matrix(3 * i, some(12));
      for (let i = 0; i < n; i++) {
        t.map(i, texture, wrap);
        t.stage(i, { map: i, coordinate: i, colour: i ? colourOf(0, 8, 14, 15) : TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, constant: 4 });
      }
      t.matrix(60, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
      t.rectangle((u, v) => ({ m: 60, mt: Array.from({ length: n }, (_, i) => 3 * ((2 * u + v + i) % 20)), t: Array.from({ length: n }, () => [u, v]) }));
    });
  }
  // Positions with a matrix for each corner, and with perspective.
  // 位置の行列を角ごとに変え、遠近感も付ける。
  s.tile("matrices for positions per vertex", (t) => {
    for (let i = 0; i < 4; i++) t.matrix(3 * i, [0.8, 0, 0, 0.1 * i, 0, 0.8, 0, -0.1 * i, 0, 0, 1, 0]);
    t.rectangle((u, v) => ({ m: 3 * (2 * u + v), c: corners(u, v).slice(0, 1) }));
  });
  for (const three of [0, 1]) {
    s.tile(`perspective, ${three ? "three" : "two"} numbers`, (t) => {
      t.count({ textures: 1, colours: 0 });
      t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
      t.map(0, texture, wrap);
      t.xf[0x1026] = 0;
      t.floats(0x1020, 1, 0, 1, 0, -0.1, -1.1);
      t.matrix(30, [1, 0, 0, 0, 0, 1, 0, 0, 0.3, 0.1, 0, 1]);
      t.useMatrix(0, 30);
      t.xf[0x1040] = (three << 1) | (5 << 7);
      t.draw(QUADS, [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({ p: [(2 * u - 1) * (2 - v), 0.8 - 1.6 * v, -(2 - v)], t: [[2 * u, 2 * v]] })));
    });
  }
}

/** Indirect textures. / インダイレクトテクスチャ。 */
function indirect(s: Scenes): void {
  const random = new Random(6);
  const texture = gradient(s);
  const moves = s.painted(32, 32, (x, y) => [random.bits(8), 255 - 8 * x, 8 * y, 4 * (x + y)]);
  s.scene("indirect textures", { close: 5, edges: true });
  const tile = (name: string, command: (stage: number) => number, count = 1, textures = 4, more = (_t: Tile): void => {}): void => s.tile(name, (t) => {
    t.count({ textures: 2, colours: 1, stages: count, indirect: textures });
    t.map(0, texture, 1 | (1 << 2));
    t.map(1, moves, 1 | (1 << 2));
    t.bp[0x27] = 1 | (1 << 3) | (0 << 6) | (1 << 9) | (1 << 12) | (0 << 15) | (1 << 18) | (1 << 21);
    t.bp[0x25] = random.pick([0, 0x11, 0x2101, 0x1032]);
    t.bp[0x26] = random.pick([0, 0x11, 0x2101, 0x1032]);
    for (let i = 0; i < 9; i++) t.bp[6 + i] = random.bits(22) | (random.pick([1, 1, 1, 0, 2]) << 22);
    // The exponent is 6 bits, two in each of three registers. 17 is 1; near that.
    // 指数は 6 ビットで、3 つのレジスタに 2 ビットずつ入る。17 が 1 倍で、その前
    // 後を試す。
    for (let m = 0; m < 3; m++) {
      const exponent = 12 + random.below(9);
      for (let k = 0; k < 3; k++) t.bp[6 + 3 * m + k] = (t.bp[6 + 3 * m + k] & 0x3fffff) | (((exponent >> (2 * k)) & 3) << 22);
    }
    for (let i = 0; i < count; i++) {
      t.stage(i, { map: 0, coordinate: 0, light: random.pick([0, 5, 6]), colour: i ? colourOf(0, 8, 14, 15) : colourOf(15, 8, 13, 10), alpha: TEXTURE_ALPHA, constant: 4 });
      t.bp[0x10 + i] = command(i);
    }
    more(t);
    // A little more than whole 128ths of a texel, so that rounding is no question.
    // テクセルの 128 分の 1 の整数倍より、少しだけ大きくする。丸め方で結果が変わ
    // らないようにするため。
    const bit = 0.4 / 128 / 64;
    t.rectangle((u, v) => ({ c: [[40, 20, 0, 255]], t: [[u + bit, v + bit], [u + bit, v + bit]] }));
  });
  for (const matrix of [0, 1, 2, 3]) {
    for (const format of [0, 1, 2, 3]) {
      for (const how of [0, 1, 2]) tile(`matrix ${matrix}, format ${format}, kind ${how}`, () => (format << 2) | (7 << 4) | (matrix << 9) | (matrix ? how << 11 : 0));
    }
  }
  for (const wrap of [0, 1, 2, 3, 4, 5, 6, 7]) tile(`wrap ${wrap}`, () => (1 << 9) | (wrap << 13) | (wrap << 16));
  for (const part of [1, 2, 3]) {
    for (const format of [0, 1, 2, 3]) {
      for (const light of [5, 6]) tile(`part ${part} as light ${light}, format ${format}`, () => (format << 2) | (part << 7), 1, 4, (t) => t.stage(0, { light, colour: LIGHT_COLOUR }));
    }
  }
  for (const signed of [0, 1, 2, 4]) for (const format of [0, 1]) tile(`signed ${signed}, format ${format}`, () => (1 << 9) | (signed << 4) | (format << 2));
  for (const which of [0, 1, 2, 3]) for (const textures of [1, 2, 3, 4]) tile(`texture ${which} of ${textures}`, () => (1 << 9) | which, 1, textures);
  for (const size of [0, 0x11, 0x22, 0x48, 0x84, 0x99]) tile(`coordinates smaller by ${size.toString(16)}`, () => 1 << 9, 1, 1, (t) => (t.bp[0x25] = size));
  for (const matrix of [4, 8, 5, 6, 7, 9, 10, 11]) tile(`matrix bits ${matrix}`, () => matrix << 9);
  for (const count of [2, 3]) {
    tile(`${count} stages, all moved`, () => 1 << 9, count);
    tile(`${count} stages, each adds the one before`, (i) => (1 << 9) | (i ? 1 << 20 : 0), count);
    tile(`${count} stages, only the first is moved`, (i) => (i ? 0 : 1 << 9), count);
    tile(`${count} stages, light from the one before`, (i) => (i ? 0 : 1 << 7), count, 4, (t) => t.stage(count - 1, { light: 5, colour: LIGHT_COLOUR }));
  }
  tile("the first stage adds the one before", () => (1 << 9) | (1 << 20));
  tile("level as if not moved", () => (1 << 9) | (1 << 19));
  for (let i = 0; i < 64; i++) {
    // Bits 11 and 12 together mean nothing.
    // ビット 11 と 12 を両方とも 1 にした場合の意味は、決まっていない。
    const commands = Array.from({ length: 1 + random.below(4) }, () => random.bits(21) & ~(random.bits(1) ? 3 : 0)).map((c) => ((c >> 11) & 3) === 3 ? c & ~(3 << 11) : c);
    tile(`random: ${commands.map((c) => c.toString(16)).join(" ")}`, (k) => commands[k], commands.length);
  }
}

/** Everything that happens between the new colour and the one on the screen.
 *  新しい色と、画面にある色の間で起きることのすべて。 */
function blending(s: Scenes): void {
  const names = ["8 bits each", "with alpha", "565"];
  for (const format of [0, 1, 2]) {
    s.scene(`blending, ${names[format]}`, { format, close: format ? 9 : 3 });
    /** What is there before: a gradient, with alpha.
     *  前もって描いておくもの。アルファも変化するグラデーション。 */
    const below = (t: Tile): void => t.plain().rectangle((u, v) => ({ c: [[Math.round(255 * v), Math.round(255 * (1 - v)), 128, Math.round(255 * u)]] }));
    const tile = (name: string, blend: number, more = 0): void => s.tile(name, (t) => {
      below(t);
      t.bp[0x41] = blend;
      t.bp[0x42] = more;
      t.rectangle((u, v) => ({ c: [corners(u, v)[0]] }));
      // Alpha can't be seen, so show it on the right: white times what is there.
      // アルファは目に見えないので、右側に表示する。白に、そこにあるアルファを掛
      // ける。
      if (format !== 1) return;
      const p = t.plain();
      p.bp[0x41] = 1 | 8 | (6 << 8);
      p.rectangle(() => ({ c: [[255, 255, 255, 255]] }), RIGHT);
    });
    for (let source = 0; source < 8; source++) for (let target = 0; target < 8; target++) tile(`factors ${source} ${target}`, 1 | 8 | 16 | (target << 5) | (source << 8));
    for (let logic = 0; logic < 16; logic++) tile(`logic ${logic}`, 2 | 8 | 16 | (logic << 12));
    tile("minus", 1 | 8 | 16 | (1 << 11));
    tile("minus, with factors", 1 | 8 | 16 | (1 << 11) | (4 << 8) | (5 << 5));
    tile("logic and blending", 3 | 8 | 16 | (6 << 12) | (4 << 8) | (5 << 5));
    tile("logic and minus", 3 | 8 | 16 | (6 << 12) | (1 << 11));
    tile("only colour", 8);
    tile("only alpha", 16);
    tile("dither", 8 | 16 | 4);
    for (const alpha of [0, 0x100, 0x180]) {
      tile(`constant alpha ${alpha}`, 8 | 16, alpha);
      tile(`constant alpha ${alpha}, blended`, 1 | 8 | 16 | (4 << 8) | (5 << 5), alpha);
      tile(`constant alpha ${alpha}, blended with the old one`, 1 | 8 | 16 | (6 << 8) | (7 << 5), alpha);
      tile(`constant alpha ${alpha}, minus`, 1 | 8 | 16 | (1 << 11), alpha);
      tile(`constant alpha ${alpha}, logic`, 2 | 8 | 16 | (6 << 12), alpha);
    }
  }
}

/** Which pixels are left out because of their alpha.
 *  アルファによって、どのピクセルが描かれないか。 */
function alphaTest(s: Scenes): void {
  s.scene("alpha test");
  for (let a = 0; a < 8; a++) {
    for (let b = 0; b < 8; b++) {
      const how = (a + b) & 3;
      s.tile(`${a} and ${b}, combined ${how}`, (t) => {
        t.bp[0xf3] = 100 | (180 << 8) | (a << 16) | (b << 19) | (how << 22);
        t.rectangle((u, v) => ({ c: [[255, Math.round(255 * v), 0, Math.round(255 * u)]] }));
      });
    }
  }
}

/** Depth: comparisons, depth from textures, formats, fog.
 *  深度。比較、テクスチャから取る深度、形式、フォグ。 */
function depth(s: Scenes): void {
  const random = new Random(7);
  /** A slope: depth 0.2 on the left, 0.8 on the right. / 斜面。深度は左端が 0.2、右端が 0.8。 */
  const slope = (t: Tile, colour: number[], [from, to]: number[], down = false): void => {
    const [left, top, right, bottom] = MIDDLE;
    const at = (u: number, v: number): number => from + (to - from) * (down ? v : u);
    t.draw(QUADS, [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({ p: [left + u * (right - left), top + v * (bottom - top), at(u, v)], c: [colour] })));
  };
  for (const format of [0, 2]) {
    s.scene(`depth${format ? ", 16 bits" : ""}`, { format, close: format ? 9 : 3, edges: true });
    for (const early of [0, 1]) {
      for (let compare = 0; compare < 8; compare++) {
        for (const write of [0, 1]) {
          s.tile(`compare ${compare}${write ? ", write" : ""}${early ? ", early" : ""}`, (t) => {
            t.bp[0x40] = 1 | (7 << 1) | 16;
            t.bp[0x43] |= early << 6;
            slope(t, [255, 0, 0, 255], [0.2, 0.8]);
            t.bp[0x40] = 1 | (compare << 1) | (write << 4);
            slope(t, [0, 255, 0, 255], [0.6, 0.1], true);
            // And a third one, which shows what the second has left.
            // さらに 3 つ目を描いて、2 つ目が残した深度を見えるようにする。
            t.bp[0x40] = 1 | (1 << 1) | 16;
            slope(t, [0, 0, 255, 255], [0.45, 0.45]);
          });
        }
      }
    }
    if (format) for (const compressed of [0, 1, 2, 3]) {
      s.tile(`compressed ${compressed}`, (t) => {
        t.bp[0x43] |= compressed << 3;
        t.bp[0x40] = 1 | (7 << 1) | 16;
        slope(t, [255, 0, 0, 255], [0.9, 1]);
        t.bp[0x40] = 1 | (3 << 1) | 16;
        slope(t, [0, 255, 0, 255], [1, 0.9], true);
      });
    }
    s.tile("compare off, but write on", (t) => {
      t.bp[0x40] = 1 | (7 << 1) | 16;
      slope(t, [255, 0, 0, 255], [0.2, 0.8]);
      t.bp[0x40] = 16;
      slope(t, [0, 255, 0, 255], [0.1, 0.1]);
      t.bp[0x40] = 1 | (1 << 1);
      slope(t, [0, 0, 255, 255], [0.45, 0.45]);
    });
    s.tile("only part of the range", (t) => {
      t.bp[0x40] = 1 | (7 << 1) | 16;
      slope(t, [255, 0, 0, 255], [0.2, 0.8]);
      t.bp[0x40] = 1 | (1 << 1) | 16;
      t.viewport(t.x, t.y, 64, 40, 0.25, 0.75);
      slope(t, [0, 255, 0, 255], [0, 1], true);
    });
  }
  s.scene("depth from textures", { edges: true });
  const texture = s.painted(64, 32, (x, y) => [2 * x + 60, 8 * y, random.bits(8), 4 * x]);
  for (const kind of [0, 1, 2, 3]) {
    for (const operation of [0, 1, 2, 3]) {
      for (const early of [0, 1]) {
        s.tile(`kind ${kind}, operation ${operation}${early ? ", early" : ""}`, (t) => {
          t.bp[0x40] = 1 | (7 << 1) | 16;
          slope(t, [255, 0, 0, 255], [0.2, 0.8]);
          t.count({ textures: 1, stages: 2 });
          t.stage(1, { map: 0 });
          t.map(0, texture);
          t.bp[0x43] |= early << 6;
          t.bp[0xf4] = 0x123456;
          t.bp[0xf5] = kind | (operation << 2);
          t.bp[0x40] = 1 | (3 << 1) | 16;
          t.rectangle((u, v) => ({ c: [[0, 255, Math.round(255 * v), 255]], t: [[u, v]] }), MIDDLE, 0.3);
          const p = t.plain();
          p.bp[0x40] = 1 | (3 << 1);
          slope(p, [0, 0, 255, 255], [0.5, 0.5]);
        });
      }
    }
  }
}

function fog(s: Scenes): void {
  s.scene("fog", { close: 5 });
  /** Its numbers from start and end, as games do it (the SDK calls it GXSetFog).
   *  始まりと終わりの距離から、フォグの数値を求める。ゲームと同じ方法（SDK では
   *  GXSetFog という関数）。 */
  const numbers = (t: Tile, kind: number, start: number, end: number, near: number, far: number): void => {
    const flat = kind & 1;
    let [a, b, c] = flat ? [(far - near) / (end - start), 0, (start - near) / (end - start)] : [(far * near) / ((far - near) * (end - start)), far / (far - near), start / (end - start)];
    let exponent = 0;
    if (!flat) {
      while (b > 1) { b /= 2; exponent++; }
      while (b > 0 && b < 0.5) { b *= 2; exponent--; }
      a /= 2 ** (exponent + 1);
    }
    const bits = (v: number): number => (float(v) >>> 12) & 0xfffff;
    t.bp[0xee] = bits(a);
    t.bp[0xef] = Math.round(b * 8388638);
    t.bp[0xf0] = exponent + 1;
    t.bp[0xf1] = bits(c) | (flat << 20) | ((kind >> 1) << 21);
    t.bp[0xf2] = 0x40a0ff;
  };
  for (const flat of [0, 1]) {
    for (const kind of [0, 2, 4, 5, 6, 7]) {
      for (const [start, end] of [[1, 10], [3, 6], [5, 5.5]]) {
        // (Nothing here has the table for the left and right of the screen, registers e8 to
        // ed: what Dolphin does with it is a guess, by its own words.)
        // （画面の左右のための表、つまりレジスタ e8〜ed は、ここでは使わない。
        // Dolphin での扱いは、本人たちの言葉によれば推測なので、比べる相手になら
        // ない。）
        s.tile(`kind ${kind}${flat ? ", flat" : ""}, ${start} to ${end}`, (t) => {
          const [near, far] = [1, 10];
          t.xf[0x1026] = flat;
          if (flat) t.floats(0x1020, 1, 0, 1, 0, -1 / (far - near), -far / (far - near));
          else t.floats(0x1020, 1, 0, 1, 0, -near / (far - near), (-far * near) / (far - near));
          numbers(t, (kind << 1) | flat, start, end, near, far);
          t.draw(QUADS, [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
            const z = near + u * (far - near);
            const w = flat ? 1 : z;
            return { p: [(2 * u - 1) * w, (0.8 - 1.6 * v) * w, -z], c: [[255, 0, 0, 255]] };
          }));
        });
      }
    }
  }
}

/** Triangles in all their forms, and what isn't one.
 *  あらゆる形で指定した三角形と、三角形ではないもの。 */
function primitives(s: Scenes): void {
  const random = new Random(8);
  const texture = gradient(s);
  s.scene("primitives", { close: 12, edges: true });
  const names: Record<number, string> = { 0: "quadrangles", 1: "quadrangles (1)", 2: "triangles", 3: "strip", 4: "fan", 5: "lines", 6: "line strip", 7: "points" };
  for (const kind of [QUADS, 1, TRIANGLES, STRIP, FAN]) {
    for (const cull of [0, 1, 2, 3]) {
      for (const count of [12, 11, 5, 2]) {
        s.tile(`${count} corners of ${names[kind]}, cull ${cull}`, (t) => {
          t.count({ cull });
          t.draw(kind, Array.from({ length: count }, (_, i) => {
            const angle = (i / count) * 2 * Math.PI;
            const wide = i & 1 ? 0.9 : 0.4;
            return { p: [wide * Math.cos(angle), 0.8 * wide * Math.sin(angle), 0.5], c: [[random.bits(8), random.bits(8), random.bits(8), 255]] };
          }));
        });
      }
    }
  }
  s.scene("lines and points", { close: 5, edges: true });
  const sizes = [6, 12, 1, 30, 64, 255];
  for (const size of sizes) {
    for (const kind of [LINES, LINE_STRIP]) {
      s.tile(`${names[kind]}, ${size} / 6 wide`, (t) => {
        t.bp[0x22] = size;
        t.draw(kind, [[-0.8, 0.6], [0.7, 0.6], [0.8, -0.5], [-0.3, -0.7], [-0.75, 0.3], [0.2, 0.1]].map((p, i) => ({ p: [...p, 0.5], c: [[255, 40 * i, 255 - 40 * i, 255]] })));
      });
    }
    s.tile(`points, ${size} / 6 wide`, (t) => {
      t.bp[0x22] = size << 8;
      t.draw(POINTS, [[-0.5, 0.4], [0.5, 0.4], [0, -0.3]].map((p, i) => ({ p: [...p, 0.5], c: [[255, 100 * i, 0, 255]] })));
    });
    // A texture across a line or a point: its coordinates get something added.
    // 線や点の上に張ったテクスチャ。座標が、端から端までの間に変化する。
    for (const offset of [0, 1, 2, 3, 4, 5]) {
      if (size < 12) continue;
      s.tile(`points with texture, ${size} / 6 wide, offset ${offset}`, (t) => {
        t.count({ textures: 1, colours: 0 });
        t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
        t.map(0, texture);
        t.bp[0x22] = (size << 8) | (offset << 19);
        t.bp[0x30] |= 1 << 19;
        t.draw(POINTS, [[-0.5, 0], [0.5, 0]].map((p) => ({ p: [...p, 0.5], t: [[0, 0]] })));
      });
      s.tile(`lines with texture, ${size} / 6 wide, offset ${offset}`, (t) => {
        t.count({ textures: 1, colours: 0 });
        t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
        t.map(0, texture);
        t.bp[0x22] = size | (offset << 16);
        t.bp[0x30] |= 1 << 18;
        t.draw(LINES, [[-0.8, 0.4], [0.8, 0.4], [-0.5, 0.1], [-0.4, -0.7]].map((p, i) => ({ p: [...p, 0.5], t: [[i & 1, 0]] })));
      });
    }
  }
}

/** Parts of the screen, and what is behind the viewer.
 *  画面の一部だけに描く場合と、視点の後ろにあるもの。 */
function clipping(s: Scenes): void {
  const random = new Random(9);
  s.scene("clipping", { close: 5, edges: true });
  const triangle = (t: Tile, scale = 1): void => t.draw(TRIANGLES, Array.from({ length: 3 }, () => ({ p: [random.between(-1, 1) * scale, random.between(-1, 1) * scale, random.between(-0.5, 1.5)], c: [[random.bits(8), random.bits(8), random.bits(8), 255]] })));
  for (let i = 0; i < 10; i++) s.tile("random triangle", (t) => triangle(t));
  for (let i = 0; i < 10; i++) s.tile("large triangle", (t) => triangle(t, 50));
  for (const [x, y, w, h] of [[5, 5, 20, 20], [0, 0, 1, 1], [63, 39, 1, 1], [10, 0, 7, 40]]) {
    s.tile(`scissor ${x} ${y} ${w} ${h}`, (t) => {
      t.scissor(t.x + x, t.y + y, w, h);
      t.rectangle((u, v) => ({ c: corners(u, v).slice(0, 1) }), [-1, 1, 1, -1]);
    });
  }
  s.tile("scissor with another offset", (t) => {
    // What is drawn moves by the difference. / 描かれるものは、差の分だけ動く。
    t.bp[0x59] = 175 | (169 << 10);
    t.bp[0x20] += 8 << 12;
    t.bp[0x21] += 8 << 12;
    t.rectangle((u, v) => ({ c: corners(u, v).slice(0, 1) }));
  });
  for (const [w, h] of [[32, 32], [-64, 40], [64, -40], [200, 100]]) {
    s.tile(`viewport ${w} x ${h}`, (t) => {
      t.viewport(t.x, t.y, w, h);
      t.rectangle((u, v) => ({ c: corners(u, v).slice(0, 1) }));
    });
  }
  // With perspective: some corners are behind the viewer, or nearer than allowed.
  // 遠近感あり。いくつかの角は視点の後ろか、描ける範囲より手前にある。
  for (let i = 0; i < 40; i++) {
    for (const cull of [0, 1]) {
      s.tile(`perspective${cull ? ", cull 1" : ""}`, (t) => {
        t.count({ cull });
        t.xf[0x1026] = 0;
        t.floats(0x1020, 1, 0, 1, 0, -0.1, -1.1);
        t.draw(TRIANGLES, Array.from({ length: 3 }, () => ({ p: [random.between(-3, 3), random.between(-3, 3), random.between(-6, 2)], c: [[random.bits(8), random.bits(8), random.bits(8), 255]] })));
      });
    }
  }
}

/** All ways to write the numbers of a vertex. / 頂点の数の、あらゆる書き方。 */
function vertices(s: Scenes): void {
  const random = new Random(10);
  const texture = gradient(s);
  const kinds = ["", "direct", "8 bits", "16 bits"];
  const types = ["u8", "s8", "u16", "s16", "float"];
  const whole = (v: number, bytes: number): number[] => Array.from({ length: bytes }, (_, i) => (v >> (8 * (bytes - 1 - i))) & 255);
  const number = (type: number, shift: number, v: number): number[] => {
    if (type >= 4) return [24, 16, 8, 0].map((k) => (float(v) >>> k) & 255);
    return whole(Math.round(v * 2 ** shift), NUMBER[type]);
  };
  /** Four corners. Each part is given as bytes per corner, and is written directly or
   *  into an array, at a random place of it.
   *  4 つの角。各部分は角ごとのバイト列で渡され、頂点に直接書くか、配列の適当な
   *  位置に置く。 */
  const quad = (t: Tile, parts: { kind: number; array: number; bytes: number[][]; indices?: number }[]): void => {
    const all: number[][] = [[], [], [], []];
    for (const { kind, array, bytes, indices = 1 } of parts) {
      if (kind === 1) {
        bytes.forEach((b, i) => all[i].push(...b));
        continue;
      }
      const part = bytes[0].length / indices;
      const step = bytes[0].length + random.below(5);
      const entries = kind === 2 ? 200 : 700;
      const memory = new Uint8Array(step * entries);
      const base = kind === 2 ? 0 : 300;
      bytes.forEach((b, i) => {
        const index = base + 7 * i + random.below(7);
        memory.set(b, index * step);
        for (let k = 0; k < indices; k++) all[i].push(...whole(index, kind - 1));
      });
      t.cp[0xa0 + array] = s.store(memory);
      t.cp[0xb0 + array] = step;
    }
    t.drawBytes(QUADS, 3, 4, all.flat());
  };
  const places = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const position = (t: Tile): { kind: number; array: number; bytes: number[][] } => {
    t.cp[0x50] = 1 << 9;
    t.cp[0x73] = 1 | (4 << 1) | (1 << 30);
    return { kind: 1, array: 0, bytes: places.map(([u, v]) => [2 * u - 1, 0.8 - 1.6 * v, 0.5].flatMap((x) => number(4, 0, x))) };
  };
  s.scene("vertices: positions");
  for (let type = 0; type < 5; type++) {
    for (const three of [0, 1]) {
      for (const kind of [1, 2, 3]) {
        for (const shift of type === 4 ? [0] : [2, type < 2 ? 5 : 11]) {
          s.tile(`${types[type]}, ${three ? 3 : 2} numbers, ${kinds[kind]}, ${shift} bits behind the point`, (t) => {
            t.cp[0x50] = (kind << 9) | (1 << 13);
            t.cp[0x73] = three | (type << 1) | (shift << 4) | (5 << 14) | (1 << 30);
            // As large as the numbers allow, and the matrix makes the tile out of it.
            // 表せる範囲いっぱいの数を使い、行列でタイルの大きさに直す。
            const most = Math.min(2 ** ([8, 7, 16, 15, 4][type] - shift) - 1, 20);
            const small = type & 1 || type === 4 ? -most : 0;
            const size = 2 / (most - small);
            t.matrix(0, [size, 0, 0, -1 - small * size, 0, size * 0.8, 0, -0.8 - small * size * 0.8, 0, 0, three ? 0.5 / most : 0, 0.25]);
            quad(t, [
              { kind, array: 0, bytes: places.map(([u, v]) => [u ? most : small, v ? small : most, ...(three ? [most] : [])].flatMap((x) => number(type, shift, x))) },
              { kind: 1, array: 2, bytes: places.map(([u, v]) => corners(u, v)[0]) },
            ]);
          });
        }
      }
    }
  }
  s.scene("vertices: normals and tangents", { close: 5 });
  for (const type of [1, 3, 4]) {
    for (const kind of [1, 2, 3]) {
      for (const [form, count, indices] of [["alone", 3, 1], ["with tangents", 9, 1], ["with tangents, three indices", 9, 3]] as const) {
        for (const input of count === 9 ? [1, 3, 4] : [1]) {
          s.tile(`${types[type]}, ${kinds[kind]}, ${form}, input ${input}`, (t) => {
            const p = position(t);
            t.count({ textures: 1, colours: 0 });
            t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
            t.map(0, texture);
            t.cp[0x50] |= kind << 11;
            t.cp[0x73] |= ((count === 9 ? 1 << 9 : 0) | (type << 10) | (indices === 3 ? 1 << 31 : 0)) >>> 0;
            t.xf[0x1008] = (count === 9 ? 2 : 1) << 2;
            t.xf[0x1040] = (input << 7) | (1 << 2);
            t.matrix(30, [0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 1, 0]);
            t.useMatrix(0, 30);
            const shift = type === 1 ? 6 : 14;
            const bytes = places.map(([u, v]) => [2 * u - 1, 1 - 2 * v, 0.5, ...(count === 9 ? [1 - 2 * u, v - 0.5, 0, v, u, 0.5] : [])].flatMap((x) => number(type, shift, x)));
            quad(t, [p, { kind, array: 1, bytes, indices }]);
          });
        }
      }
    }
  }
  s.scene("vertices: colours and coordinates", { close: 5 });
  for (let type = 0; type < 6; type++) {
    for (const kind of [1, 2, 3]) {
      for (const second of [0, 1]) {
        s.tile(`colour ${second}, format ${type}, ${kinds[kind]}`, (t) => {
          const p = position(t);
          t.count({ colours: 2 });
          t.stage(0, { light: second });
          t.cp[0x50] |= (kind << 13) | (second ? kind << 15 : 0);
          t.cp[0x73] |= (type << 14) | (type << 18);
          t.xf[0x1008] = 1 + second;
          const colour = (array: number): { kind: number; array: number; bytes: number[][] } => ({ kind, array, bytes: places.map(() => Array.from({ length: COLOUR[type] }, () => random.bits(8))) });
          quad(t, second ? [p, colour(2), colour(3)] : [p, colour(2)]);
        });
      }
    }
  }
  s.tile("colour 1 without colour 0", (t) => {
    const p = position(t);
    t.count({ colours: 2 });
    t.cp[0x50] |= 1 << 15;
    t.cp[0x73] |= 5 << 18;
    t.xf[0x1008] = 1;
    quad(t, [p, { kind: 1, array: 3, bytes: places.map(([u, v]) => corners(u, v)[0]) }]);
  });
  for (let type = 0; type < 5; type++) {
    for (const two of [0, 1]) {
      for (const kind of [1, 2, 3]) {
        for (const which of [0, 1, 4, 7]) {
          s.tile(`coordinate ${which}: ${types[type]}, ${two ? 2 : 1} numbers, ${kinds[kind]}`, (t) => {
            const p = position(t);
            t.count({ textures: which + 1, colours: 0 });
            t.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0, coordinate: which });
            t.map(0, texture, 1 | 4 | 0x90, 0, 0, which);
            const shift = type === 4 ? 0 : type < 2 ? 6 : 13;
            const format = two | (type << 1) | (shift << 4);
            for (const [reg, at, from] of [[0x73, 21, 0], [0x83, 0, 1], [0x83, 9, 2], [0x83, 18, 3], [0x83, 27, 4], [0x93, 5, 5], [0x93, 14, 6], [0x93, 23, 7]]) t.cp[reg] = (t.cp[reg] | (format << at)) >>> 0 || from;
            t.cp[0x83] = (t.cp[0x83] | (1 << 31)) >>> 0;
            // The fifth begins at bit 27 of one register and has its last part in the next.
            // 5 つ目はレジスタのビット 27 から始まり、最後の部分は次のレジスタに
            // 入る。
            t.cp[0x93] = (t.cp[0x93] & ~31) | (format >> 4);
            t.cp[0x60] = 0;
            for (let i = 0; i <= which; i++) t.cp[0x60] |= kind << (2 * i);
            t.xf[0x1008] = (which + 1) << 4;
            quad(t, [p, ...Array.from({ length: which + 1 }, (_, i) => ({
              kind, array: 4 + i, bytes: places.map(([u, v]) => [u * (1 + i / 10), v].slice(0, 1 + two).flatMap((x) => number(type, shift, x))),
            }))]);
          });
        }
      }
    }
  }
}

/** Copies of the screen to textures. / 画面からテクスチャへのコピー。 */
function copies(s: Scenes): void {
  const names = ["8 bits each", "with alpha", "565", "depth"];
  for (const screen of [0, 1, 2, 3]) {
    s.scene(`copies of a screen ${names[screen]}`, { format: screen === 3 ? 0 : screen, close: 5, edges: true });
    const tile = (name: string, format: number, more = 0, coefficients?: number[]): void => s.tile(name, (t) => {
      // Something with colours, alpha, and depth. / 色とアルファと深度がすべて変化するもの。
      t.bp[0x40] = 1 | (7 << 1) | 16;
      const place = (u: number, v: number, z: number): Corner => ({ p: [2 * u - 1, 1 - 2 * v, z], c: [corners(u, v)[0]] });
      t.draw(QUADS, [place(0, 0, 0.1), place(1, 0, 0.9), place(1, 1, 0.7), place(0, 1, 0.3)]);
      t.draw(TRIANGLES, [{ p: [-0.5, 0.5, 0.2], c: [[255, 255, 255, 255]] }, { p: [0.6, 0.6, 0.4], c: [[255, 0, 255, 0]] }, { p: [0.1, -0.8, 0.9], c: [[0, 0, 0, 128]] }]);
      const half = (more >> 9) & 1;
      const as = COPY_AS[format];
      const [w, h] = [64 >> half, 40 >> half];
      const texture: Texture = { at: s.reserve(textureBytes(as, w, h)), width: w, height: h, format: as, levels: 1, palette: 0, paletteFormat: 0 };
      if (screen === 3) {
        t.bp[0x43] = 3;
        t.flush();
      }
      t.copy(texture.at, format, more, coefficients);
      const p = t.plain();
      p.bp[0x43] = screen === 3 ? 0 : screen;
      p.count({ textures: 1, colours: 0 });
      p.stage(0, { colour: TEXTURE_COLOUR, alpha: TEXTURE_ALPHA, map: 0 });
      p.map(0, texture);
      // Half of the texels are seen. A little to the side, so that it's clear which.
      // テクセルの半分だけが見える。どれが見えるかがはっきりするように、少し横に
      // ずらす。
      withAlpha(p, (where) => p.rectangle((u, v) => ({ t: [[u + 0.25 / 64, v]] }), where));
    });
    // Not all of them exist for depth. / 深度では使えない形式もある。
    for (const format of screen === 3 ? [0, 1, 6, 8, 9, 10, 11, 12] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      tile(`format ${format}`, format);
      if (screen === 3) continue;
      tile(`format ${format}, half`, format, 1 << 9);
      if (format < 4) for (const bits of [1, 2, 3]) tile(`format ${format}, brightness bits ${bits}`, format, bits << 15);
    }
    if (screen === 3) continue;
    for (const gamma of [1, 2]) tile(`gamma ${gamma}`, 6, gamma << 7);
    for (const clamp of [0, 1, 2, 3]) tile(`smoothed downwards, clamp ${clamp}`, 6, clamp, [8, 8, 10, 12, 10, 8, 8]);
    tile("darker", 6, 0, [0, 0, 10, 12, 10, 0, 0]);
    tile("brighter", 6, 0, [0, 0, 30, 40, 30, 0, 0]);
  }
}


const PARTS: Record<string, (s: Scenes) => void> = {
  formats, wrapping, levels, stages, light, coordinates, indirect, blending, alphaTest, depth, fog, primitives, clipping, vertices, copies,
};

/** All of them, or those whose names are in `only`.
 *  すべての場面。`only` に名前があれば、その場面だけ。 */
export function allScenes(only: readonly string[]): Scenes {
  const s = new Scenes();
  for (const [name, make] of Object.entries(PARTS)) if (!only.length || only.includes(name)) make(s);
  return s;
}
