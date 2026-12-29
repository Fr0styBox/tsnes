/**
 * Are all settings of the graphics chip right? Draws the scenes of gx/all-scenes.ts
 * here and in Dolphin, and lists the tiles that differ.
 *
 *   npx esbuild scripts/test-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs <Dolphin.app> <Chromium browser> <new folder> [part,part,...]
 *
 * The parts are the names of the functions there, such as "light" or "fog"; without any, all
 * are tested. Of a tile that differs, it prints how many pixels do, and by how much at
 * most: from the software renderer, from Dolphin's other one, and those two from each other.
 * With FLICKER=1 before the command, the flicker filter is on.
 *
 * グラフィックスチップの設定は、すべて正しく動いているか。gx/all-scenes.ts の場
 * 面を、このエミュレーターと Dolphin の両方に描かせ、違うタイルを一覧にする。
 *
 *   npx esbuild scripts/test-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<出力先>.mjs
 *   node <出力先>.mjs <Dolphin.app> <Chromium 系ブラウザ> <新しいフォルダ> [part,part,...]
 *
 * part は、そこにある関数の名前（"light" や "fog" など）。指定しなければ、すべてを調べ
 * る。違うタイルについては、違うピクセルの数と、最大でどれだけ違うかを表示する。順に、
 * ソフトウェアレンダラーとの差、Dolphin のもう 1 つのレンダラーとの差、その 2 つどうし
 * の差。コマンドの前に FLICKER=1 を付けると、ちらつき防止フィルターが有効になる。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { allScenes } from "./gx/all-scenes";
import { drawOurs, lookFromEnvironment, playInDolphin } from "./gx/draw";
import { type Pixels, sideBySide, writePng } from "./gx/pictures";
import { ACROSS, NUMBER_FIELDS, NUMBER_HEIGHT, peekPlace, PEEKS, type Rules, TILE_HEIGHT, TILE_WIDTH } from "./gx/scenes";

const [dolphin, browser, folder, only = ""] = process.argv.slice(2);
/** METAL=0: without Dolphin's renderer for the graphics card, which takes long if
 *  there are many programs to compile.
 *  METAL=0: Dolphin のグラフィックスカード用レンダラーを使わない。コンパイルする
 *  プログラムが多いと、時間がかかるため。 */
const both = process.env.METAL !== "0";
const work = resolve(folder);
mkdirSync(work, { recursive: true });
const scenes = allScenes(only ? only.split(",") : []);
const recording = join(work, "scenes.dff");
writeFileSync(recording, scenes.file());
const numbers = scenes.list.flatMap((_, i) => [3 * i + 1, 3 * i + 2, 3 * i + 3]);
/** Red, green and blue of a scene are three pictures: see showChannels().
 *  1 つの場面の赤、緑、青は、3 枚の画像になっている。showChannels()を参照。 */
function together(pictures: Pixels[]): Pixels[] {
  return scenes.list.map((_, i) => {
    const [r, g, b] = pictures.slice(3 * i, 3 * i + 3);
    const rgb = r.rgb.slice();
    for (let k = 0; k < rgb.length; k += 3) [rgb[k + 1], rgb[k + 2]] = [g.rgb[k + 1], b.rgb[k + 2]];
    return { ...r, rgb };
  });
}

/** The number of a picture, from its lowest rows. / 画像の番号。いちばん下の数行に入っている。 */
function numberOf({ width, height, rgb }: Pixels): number {
  let n = 0;
  for (let i = 0; i < NUMBER_FIELDS; i++) {
    const white = rgb[3 * ((height - NUMBER_HEIGHT / 2) * width + Math.floor(((i + 0.5) * width) / NUMBER_FIELDS))] > 128;
    if (i < 2) {
      if (white !== (i === 0)) return -1; // an empty one / 空の画像
    } else if (white) n |= 1 << (i - 2);
  }
  return n;
}

const look = lookFromEnvironment();
const start = performance.now();
const timed = async <T>(name: string, p: Promise<T>): Promise<T> => {
  const result = await p;
  if (process.env.TIMES) console.log(`${name}: ${Math.round(performance.now() - start)} ms`);
  return result;
};
const [ours, software, chip] = await Promise.all([
  timed("ours", drawOurs(browser, new Map([["scenes", recording]]), numbers.map((n) => 2 * n), work, look).then((m) => together(m.get("scenes")!))),
  timed("software", playInDolphin(dolphin, recording, "Software Renderer", join(work, "software"), numbers, numberOf, look).then(together)),
  both ? timed("metal", playInDolphin(dolphin, recording, "Metal", join(work, "metal"), numbers, numberOf, look).then(together)) : null,
]);
console.log(`${scenes.list.length} scenes, ${Math.round((performance.now() - start) / 1000)} s`);

/** So many pixels on slanted edges may be different: a line that is thinner than a pixel
 *  is missing somewhere in every renderer, but not in the same places.
 *  斜めの辺では、この数までのピクセルが違ってもよい。1 ピクセルより細い線は、ど
 *  のレンダラーでもどこかで途切れるが、その場所は同じではない。 */
const STRAY = 8;
/** Of the pixels of a tile: how many are different, and by how much at most.
 *  タイルのうち、違うピクセルがいくつあり、最大でどれだけ違うか。 */
function differ(a: Pixels, b: Pixels, tile: number, { close = 3, edges = false }: Rules): { most: number; pixels: number } {
  const [left, top] = [(tile % ACROSS) * TILE_WIDTH, Math.floor(tile / ACROSS) * TILE_HEIGHT];
  const difference = (x: number, y: number, u: number, v: number): number => {
    const [i, k] = [3 * (y * a.width + x), 3 * (v * a.width + u)];
    return Math.max(Math.abs(a.rgb[i] - b.rgb[k]), Math.abs(a.rgb[i + 1] - b.rgb[k + 1]), Math.abs(a.rgb[i + 2] - b.rgb[k + 2]));
  };
  let [most, pixels] = [0, 0];
  for (let y = top; y < top + TILE_HEIGHT; y++) {
    for (let x = left; x < left + TILE_WIDTH; x++) {
      let d = difference(x, y, x, y);
      for (let k = 0; edges && d > close && k < 9; k++) {
        const [u, v] = [x + (k % 3) - 1, y + Math.floor(k / 3) - 1];
        if (u >= left && v >= top && u < left + TILE_WIDTH && v < top + TILE_HEIGHT) d = Math.min(d, difference(x, y, u, v));
      }
      most = Math.max(most, d);
      if (d > close) pixels++;
    }
  }
  return { most, pixels: edges && pixels <= STRAY ? 0 : pixels };
}

/** The core's own answers for single pixels (gx/peek.ts). They count as right if one of the
 *  three pictures has that colour there, or next to it.
 *  1 つ 1 つのピクセルについての、コア自身の答え（gx/peek.ts）。3 枚の絵のどれか
 *  で、その場所か隣に同じ色があれば、正しいとみなす。 */
function peeks(i: number): void {
  const { tiles, close = 3 } = scenes.list[i];
  const pictures = [software[i], ...(chip ? [chip[i]] : []), ours[i]];
  const wrong = tiles.flatMap((tile, k) => {
    const all: string[] = [];
    for (let n = k * PEEKS; n < (k + 1) * PEEKS; n++) {
      const [x, y] = peekPlace(n);
      const v = scenes.peeks[i][n];
      const colour = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
      const near = ({ width, rgb }: Pixels): number => Math.min(...[-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => {
        const at = 3 * ((y + dy) * width + x + dx);
        return Math.max(...colour.map((c, j) => Math.abs(c - rgb[at + j])));
      })));
      if (Math.min(...pictures.map(near)) > close + 1) {
        const at = 3 * (y * pictures[0].width + x);
        all.push(`${x % TILE_WIDTH},${y % TILE_HEIGHT}: ${colour.join(" ")} | ${[...pictures[0].rgb.subarray(at, at + 3)].join(" ")}`);
      }
    }
    return all.length ? [`  ${k} ${tile}: ${all.length} of ${PEEKS}; ${all[0]}`] : [];
  });
  console.log(`   single pixels: ${wrong.length ? `different in ${wrong.length} tiles` : "all the same"}`);
  if (wrong.length) console.log(wrong.join("\n"));
}

scenes.list.forEach((scene, i) => {
  const { name, tiles } = scene;
  const at = `${i + 1}`.padStart(2, "0");
  writeFileSync(join(work, `${at}.png`), writePng(sideBySide(ours[i], software[i])));
  if (chip) writeFileSync(join(work, `${at}-metal.png`), writePng(sideBySide(ours[i], chip[i])));
  const lines: string[] = [];
  const same = { both: 0, software: 0, metal: 0, between: 0, neither: 0 };
  tiles.forEach((tile, k) => {
    const a = differ(ours[i], software[i], k, scene);
    const b = chip && differ(ours[i], chip[i], k, scene);
    const c = chip && differ(chip[i], software[i], k, scene);
    // "Between": closer to one of them than they are to each other.
    // "between": Dolphin の 2 つの絵どうしの違いよりも、どちらか一方に近い。
    const kind = !a.pixels ? (b?.pixels ? "software" : "both") : b && !b.pixels ? "metal" : b && c && Math.min(a.pixels, b.pixels) <= c.pixels ? "between" : "neither";
    same[kind]++;
    if (kind !== "neither" && !(process.env.ALL && kind !== "both")) return;
    const pair = ({ pixels, most }: { pixels: number; most: number }): string => `${pixels} (${most})`;
    lines.push(`  ${k} ${tile}: ${pair(a)}${b ? `, ${pair(b)}, ${pair(c!)}` : ""}`);
  });
  console.log(`${at} ${name}: ${tiles.length} tiles, ${same.both} the same${chip ? `; only as in software ${same.software}, only as with Metal ${same.metal}, between them ${same.between}` : ""}; different ${same.neither}`);
  if (lines.length) console.log(lines.join("\n"));
  peeks(i);
});
