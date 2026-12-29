/**
 * Are the GameCube pictures right? Records moments of a game (gx/log.ts), has
 * them drawn by us and by Dolphin, and compares pixel by pixel.
 *
 *   npx esbuild scripts/compare-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs <disc image or .dol> <Dolphin.app> <Chromium browser> <new folder> <field,field,...> [picture]
 *
 * Start it in the project's folder. For each field, the folder then has
 * <field>.png: ours, Dolphin's, and the difference, four times as bright.
 *
 * A recording that is already in the folder, <name>.dff, isn't made again, and
 * can have any name, and more pictures; [picture] says which one to compare
 * (counting from 1; not the last). With "-" for Dolphin.app, only ours are drawn.
 *
 * No two renderers agree on everything: how edges are rounded, or which
 * version of a texture is taken for the distance. So Dolphin draws everything
 * twice, with its software renderer and with the graphics chip, and how much
 * those two differ from each other is what we are measured by.
 *
 * FLICKER=1 and ANTIALIAS=1 switch the player's settings on, see gx/draw.ts.
 *
 * Three programs take part. This one runs the game up to a field, without
 * drawing, and writes the recording. A browser draws it with our renderer
 * (gx/page.ts). Dolphin plays it, too: the format is its own, meant for
 * finding mistakes in its graphics.
 *
 * Dolphin gets settings of its own in that folder. It opens a window for a
 * moment; the browser doesn't.
 *
 * ゲームキューブの絵は正しいか。ゲームの場面を記録し（gx/log.ts）、この
 * エミュレーターと Dolphin の両方に描かせて、ピクセル単位で比べる。
 *
 *   npx esbuild scripts/compare-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<出力先>.mjs
 *   node <出力先>.mjs <ディスクイメージまたは .dol> <Dolphin.app> <Chromium 系ブラウザ> <新しいフォルダ> <フィールド,フィールド,...> [picture]
 *
 * プロジェクトのフォルダで起動する。終わると、フィールドごとに<field>.png が
 * できる。中身は、このエミュレーターの絵、Dolphin の絵、4 倍明るくした差の 3
 * つ。
 *
 * フォルダにすでに記録<name>.dff があれば、作り直さない。その場合、名前は何でも
 * よく、絵の数が多くてもよい。何枚目を比べるかは[picture]で指定する（1 から
 * 数える。最後の 1 枚は不可）。Dolphin.app の代わりに"-"を渡すと、この
 * エミュレーターの絵だけを描く。
 *
 * どの 2 つのレンダラーも、すべてが一致することはない。輪郭の丸め方や、距離に応
 * じて選ぶテクスチャの版が違うからだ。そこで Dolphin には、
 * ソフトウェアレンダラーとグラフィックスチップで 2 回描かせる。その 2 つがどれ
 * だけ違うかを、このエミュレーターを評価する物差しにする。
 *
 * FLICKER=1 と ANTIALIAS=1 で、プレイヤーの設定を有効にできる。gx/draw.ts を参照。
 *
 * 3 つのプログラムが関わる。このプログラムは、絵を描かずにゲームを目的の
 * フィールドまで進め、記録を書き出す。ブラウザは、それをこのエミュレーターの
 * レンダラーで描く（gx/page.ts）。Dolphin も同じ記録を再生する。記録の
 * 形式は、Dolphin が自分の描画の誤りを探すために作ったもの。
 *
 * Dolphin には、そのフォルダの中に専用の設定を用意する。Dolphin は少しの間
 * ウィンドウを開くが、ブラウザは開かない。
 */

import { existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GameBench } from "../src/cores/gamecube/bench/game";
import { boot, bootProgram } from "../src/cores/gamecube/boot";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { LogWriter } from "../src/cores/gamecube/gx/log";
import { CpuJit } from "../src/cores/gamecube/jit/cpu";
import { drawOurs, lookFromEnvironment, playInDolphin } from "./gx/draw";
import { compare, sideBySide, writePng } from "./gx/pictures";

/** `list`: fields, or names of recordings.
 *  `list`: フィールドの番号、または記録の名前。 */
const [image, dolphin, browser, folder, list, compared = "2"] = process.argv.slice(2);
const work = resolve(folder);
const names = list.split(",");
const recording = (name: string): string => join(work, `${name}.dff`);
/** Pictures per recording. The first may lack something, see gx/log.ts.
 *  Dolphin saves all but the last one, so the second is compared.
 *  記録 1 つあたりの絵の数。最初の 1 枚には欠けがあるかもしれない（gx/log.ts を
 *  参照）。Dolphin は最後の 1 枚を保存しないので、2 枚目を比べる。 */
const PICTURES = 3;
const COMPARED = Number(compared);

/** Run the game, and write a recording at each field that has none yet.
 *  ゲームを動かし、まだ記録のないフィールドごとに記録を書き出す。 */
function record(): void {
  const fields = names.filter((name) => !existsSync(recording(name))).map(Number).sort((a, b) => a - b);
  if (!fields.length) return;
  // A program without a disc, like those that people write at home, or a disc.
  // 個人が作ったもののような、ディスクのないプログラムか、ディスク。
  const alone = image.endsWith(".dol");
  const file = openSync(image, "r");
  const gc = new GameCube(alone ? Disc.none() : new Disc((at, n) => {
    const bytes = new Uint8Array(n);
    readSync(file, bytes, 0, n, at);
    return bytes;
  }));
  const jit = new CpuJit(gc.cpu, gc.mem);
  gc.runner = jit;
  if (alone) bootProgram(gc, new Uint8Array(readFileSync(image)));
  else boot(gc);
  const bench = new GameBench(gc, jit, () => performance.now());
  for (const field of fields) {
    // A few fields earlier, so that it knows all constants by then.
    // 数フィールド前から始める。必要な時点で、すべての定数がわかっているように
    // するため。
    while (bench.field < field - 5) bench.run();
    const log = new LogWriter(gc.mem, gc.parser, PICTURES);
    while (!log.done) {
      if (bench.field >= field) log.begin = true;
      if (bench.field > field + 600) throw new Error(`no pictures after field ${field}`);
      bench.run();
    }
    log.stop();
    // The ring buffer's first and last address, from CP's registers.
    // リングバッファの先頭と末尾のアドレス。CP のレジスタから読む。
    const register = (at: number): number => gc.cp.read(at) | (gc.cp.read(at + 2) << 16);
    writeFileSync(recording(`${field}`), log.file(gc.disc.id, { start: register(0x20), end: register(0x24) }));
  }
}

mkdirSync(work, { recursive: true });
record();
const look = lookFromEnvironment();
const ours = await drawOurs(browser, new Map(names.map((name) => [name, recording(name)])), [COMPARED], work, look);
if (dolphin === "-") {
  for (const [name, [mine]] of ours) writeFileSync(join(work, `${name}.png`), writePng(mine));
  process.exit();
}
console.log("Average difference of 255 (share of pixels above 8, above 40):");
for (const field of names) {
  const [software] = await playInDolphin(dolphin, recording(field), "Software Renderer", join(work, `${field}-Software`), [COMPARED], undefined, look);
  const [chip] = await playInDolphin(dolphin, recording(field), "Metal", join(work, `${field}-Metal`), [COMPARED], undefined, look);
  const [mine] = ours.get(field)!;
  writeFileSync(join(work, `${field}.png`), writePng(sideBySide(mine, chip)));
  console.log(`${field}: ours to Dolphin ${compare(mine, chip)}, to its software renderer ${compare(mine, software)}; those two ${compare(chip, software)}`);
}
