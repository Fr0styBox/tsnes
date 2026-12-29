/**
 * The page for compare-gx.ts: draws recordings with our renderer, and sends
 * the pictures back.
 *
 * It's the emulator's graphics without the emulator: a recording goes through
 * the parser and the PictureMaker as if a game had sent it, and what comes out
 * goes to the renderer.
 */

import { playLog } from "../src/cores/gamecube/gx/log";
import { Parser } from "../src/cores/gamecube/gx/parser";
import { PictureMaker } from "../src/cores/gamecube/gx/picture";
import { type Picture } from "../src/cores/gamecube/gx/records";
import { GameCubeMemory } from "../src/cores/gamecube/memory";
import { Renderer } from "../src/web/gamecube/renderer";

/** Names of the recordings, and which picture of each to keep, from 1 on. */
const { fields, picture } = document.body.dataset;
const post = (what: string, body: BodyInit): Promise<Response> => fetch(`/${what}`, { method: "POST", body });

/** Draw one recording, and send back its picture and what was missing. */
async function draw(field: string): Promise<void> {
  const file = new Uint8Array(await (await fetch(`/log/${field}`)).arrayBuffer());
  const mem = new GameCubeMemory();
  const parser = new Parser(mem, { pixel() {} });
  const maker = new PictureMaker(mem, parser);
  const pictures: Picture[] = [];
  parser.drawing = maker;
  maker.onPicture = (p) => void pictures.push(p);
  playLog(file, mem, parser);

  const canvas = new OffscreenCanvas(640, 480);
  const renderer = new Renderer(canvas, 1);
  // Programs that aren't ready would be left out.
  const goOn = renderer.compileAhead(pictures.flatMap((p) => p.programs.map(({ key }) => JSON.stringify(key))));
  while (goOn() < 1) await new Promise((r) => setTimeout(r, 5));
  // The earlier ones as well: later ones may use textures that they made.
  for (const p of pictures.slice(0, Number(picture))) renderer.draw(p);
  const png = await canvas.convertToBlob();
  if (maker.missing.size) await post(`notes/${field}`, `not drawn: ${[...maker.missing].join(", ")}`);
  if (renderer.problems.size) await post(`notes/${field}`, `problems: ${[...renderer.problems].join(" / ").slice(0, 1000)}`);
  await post(`picture/${field}`, png);
  renderer.gl.getExtension("WEBGL_lose_context")?.loseContext(); // browsers allow only a few
}

void (async () => {
  try {
    for (const field of fields!.split(",")) await draw(field);
  } catch (error) {
    await post("failed", error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
})();
