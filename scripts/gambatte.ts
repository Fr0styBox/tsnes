/**
 * Counts how many of Gambatte's test ROMs pass. There are more than 3,000 of
 * them, by sinamas, and they ask at which clock exactly something happens: an
 * interrupt, the end of a DMA, a register that changes in the middle of a line.
 * Nothing in `npm test` depends on them, because their Color is an older
 * revision (CPU CGB C) than ours. They are good for finding mistakes, though.
 *
 * Usage: npx vite-node scripts/gambatte.ts [-- <part of the path> ...]
 *   e.g. npx vite-node scripts/gambatte.ts -- window/ sprites/
 *   LIST=1 also prints each ROM that fails.
 *
 * Each ROM runs for 15 frames. The name says what comes out then, for the first
 * Game Boy (dmg08), the Color (cgb04c) or both:
 *
 *   ..._dmg08_out2_cgb04c_out0.gbc   digits at the top left of the screen
 *   ..._cgb04c_outaudio1.gbc         1: there is a sound, 0: there is none
 *
 * An "x" before "out" stands for a result that Gambatte itself doesn't get.
 * Those are left out. ROMs without "out" have a picture next to them.
 *
 * Gambatte のテスト ROM がいくつ通るかを数える。sinamas が作ったもので、3,000
 * 個以上ある。割り込み、DMA の終わり、ラインの途中でのレジスタの変化などが、
 * 正確にどのクロックで起きるかを調べる。`npm test` には含めていない。対象の
 * カラーが、このコアより古いリビジョン（CPU CGB C）だからだ。それでも、間違いを
 * 見つけるのに役立つ。
 *
 * 使い方: npx vite-node scripts/gambatte.ts [-- <パスの一部> ...]
 *   例: npx vite-node scripts/gambatte.ts -- window/ sprites/
 *   LIST=1 を付けると、失敗した ROM の名前も表示する。
 *
 * どの ROM も 15 フレーム動かす。そのときの結果がファイル名に書いてある。初代
 * ゲームボーイ（dmg08）用、カラー（cgb04c）用、両方に共通のものがある。
 *
 *   ..._dmg08_out2_cgb04c_out0.gbc   画面の左上に出る数字
 *   ..._cgb04c_outaudio1.gbc         1: 音が出る、0: 出ない
 *
 * "out"の前に"x"が付いているのは、Gambatte 自身も再現できない結果。これは数え
 * ない。名前に"out"がない ROM には、横に画像が置いてある。
 */

import type { Model } from "../src/cores/gameboy/model";
import { comparePicture, havePicture, loadGameBoy, romsIn } from "../tests/gameboy_helpers";

const FRAMES = 15;
const CHIPS: Record<Model, string> = { gameboy: "dmg08", color: "cgb04c" };
const samples = new Float32Array(8192);

/** "out2" for the first name above and the Game Boy; "" if it isn't given.
 *  上の 1 つ目の名前とゲームボーイなら"out2"。書かれていなければ""。 */
function wantedOutput(name: string, model: Model): string {
  // The chips in front of an "out" are the ones it is for.
  // "out"の前に並んでいるチップが、その結果の対象。
  for (const [, chips, out] of name.matchAll(/((?:_(?:dmg08|cgb04c))+)_(out[0-9A-Fa-z]+)/g)) {
    if (chips.includes(CHIPS[model])) return out;
  }
  return "";
}

/** Is anything else than one constant level coming out in the last frame?
 *  最後のフレームで、一定のレベル以外の音が出ているか。 */
function soundIn(count: number): boolean {
  for (let i = 2; i < count; i++) if (samples[i] !== samples[i & 1]) return true;
  return false;
}

/** Returns "" if it has passed, undefined if there is nothing to compare with.
 *  通れば""、比べるものがなければ undefined を返す。 */
function run(rom: string, model: Model): string | undefined {
  const path = rom.replace(/\.gbc?$/, "");
  const wanted = wantedOutput(path, model);
  const picture = [`${path}_${CHIPS[model]}.png`, `${path}_dmg08_cgb04c.png`].find(havePicture);
  if (!wanted && !picture) return undefined;

  const gb = loadGameBoy(rom, model);
  let count = 0;
  for (let i = 0; i < FRAMES; i++) {
    gb.runFrame();
    count = gb.drainSamples(samples);
  }
  if (!wanted) return comparePicture(gb, picture!, model === "color");
  if (wanted.startsWith("outaudio")) {
    return soundIn(count) === wanted.endsWith("1") ? "" : "sound, or none, against expectation";
  }
  // The number of the tile is the digit.
  // タイルの番号が、そのまま数字になっている。
  let got = "";
  for (let i = 0; i < wanted.length - 3; i++) got += gb.peek(0x9800 + i).toString(16).toUpperCase();
  return got === wanted.slice(3) ? "" : `${got} instead of ${wanted.slice(3)}`;
}

const filters = process.argv.slice(2).filter((arg) => arg !== "--");
const totals = new Map<string, [passed: number, all: number]>();
for (const rom of romsIn("gambatte")) {
  if (filters.length && !filters.some((filter) => rom.includes(filter))) continue;
  for (const model of ["gameboy", "color"] as const) {
    const result = run(rom, model);
    if (result === undefined) continue;
    const row = `${rom.split("/")[1]}, ${model}`;
    const total = totals.get(row) ?? [0, 0];
    totals.set(row, total);
    total[1]++;
    if (result === "") total[0]++;
    else if (process.env.LIST) console.log(`${rom}, ${model}: ${result}`);
  }
}

let passed = 0, all = 0;
for (const [row, [some, of]] of totals) {
  console.log(`${`${some}/${of}`.padStart(10)}  ${row}`);
  passed += some;
  all += of;
}
console.log(`${`${passed}/${all}`.padStart(10)}  together`);
