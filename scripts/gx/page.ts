/**
 * The page for drawOurs() in draw.ts: draws recordings with our renderer, and sends
 * the pictures back.
 *
 * It's the emulator's graphics without the emulator: a recording goes through
 * the parser and the PictureMaker as if a game had sent it, and what comes out
 * goes to the renderer.
 *
 * draw.ts の drawOurs()が使うページ。記録をこのエミュレーターのレンダラーで描き、でき
 * た絵を送り返す。
 *
 * エミュレーターから画像の部分だけを取り出したもの。記録は、ゲームが送ってきた
 * のと同じようにパーサーと PictureMaker を通り、その出力がレンダラーに渡る。
 */

import { playLog } from "../../src/cores/gamecube/gx/log";
import { Parser } from "../../src/cores/gamecube/gx/parser";
import { PictureMaker } from "../../src/cores/gamecube/gx/picture";
import { C, type Picture, RECORD, trimmed } from "../../src/cores/gamecube/gx/records";
import { GameCubeMemory } from "../../src/cores/gamecube/memory";
import { PLAIN, Renderer } from "../../src/web/gamecube/renderer";

/** Names of the recordings, and which pictures of each to keep, from 1 on.
 *  記録の名前と、それぞれ何枚目の絵を残すか（1 から数える）。 */
const { names, pictures: numbers } = document.body.dataset;
const wanted = numbers!.split(",").map(Number);
const post = (what: string, body: BodyInit): Promise<Response> => fetch(`/${what}`, { method: "POST", body });

/** Draw one recording, and send back its pictures and what was missing.
 *  記録を 1 つ描き、その絵と、描けなかったものを送り返す。 */
async function draw(name: string): Promise<void> {
  const file = new Uint8Array(await (await fetch(`/log/${name}`)).arrayBuffer());
  const mem = new GameCubeMemory();
  const parser = new Parser(mem, { pixel() {} });
  const maker = new PictureMaker(mem, parser);
  const pictures: Picture[] = [];
  parser.drawing = maker;
  maker.onPicture = (p) => {
    pictures.push(trimmed(p));
    maker.spare.push(p);
  };
  playLog(file, mem, parser);

  const canvas = new OffscreenCanvas(640, 480);
  const renderer = new Renderer(canvas, 1);
  renderer.setLook({ ...PLAIN, ...JSON.parse(document.body.dataset.look!) });
  // Programs that aren't ready would be left out.
  // 準備のできていないプログラムがあると、その部分が描かれない。
  const goOn = renderer.compileAhead(pictures.flatMap((p) => p.programs.map(({ key }) => JSON.stringify(key))));
  while (goOn() < 1) await new Promise((r) => setTimeout(r, 5));
  // The earlier ones as well: later ones may use textures that they made.
  // 前の絵も描く。前の絵が作ったテクスチャを、あとの絵が使うことがある。
  for (const [i, p] of pictures.slice(0, Math.max(...wanted)).entries()) {
    // Dolphin saves a picture of 240 lines as it is, without stretching it to 480. The
    // last record, SHOW, knows how many it has.
    // 240 行の絵を、Dolphin は 480 行に引き伸ばさずに保存する。行の数は、最後のレコード
    // SHOW でわかる。
    canvas.height = new Int32Array(p.records)[(p.recordCount - 1) * RECORD + C.height] <= 264 ? 240 : 480;
    renderer.draw(p);
    if (wanted.includes(i + 1)) await post(`picture/${name}/${i + 1}`, await canvas.convertToBlob());
  }
  if (maker.missing.size) await post(`notes/${name}`, `not drawn: ${[...maker.missing].join(", ")}`);
  if (renderer.problems.size) await post(`notes/${name}`, `problems: ${[...renderer.problems].join(" / ").slice(0, 1000)}`);
  renderer.gl.getExtension("WEBGL_lose_context")?.loseContext(); // browsers allow only a few
                                                                 // ブラウザが許す数はわずか
}

void (async () => {
  try {
    for (const name of names!.split(",")) await draw(name);
  } catch (error) {
    await post("failed", error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
})();
