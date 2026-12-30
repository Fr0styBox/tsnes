/**
 * The two who draw a recording of graphics commands (gx/log.ts): Dolphin, and our
 * renderer in a browser. For the scripts that compare them.
 *
 * グラフィックスコマンドの記録（gx/log.ts）を描く 2 つのプログラム。Dolphin と、
 * ブラウザで動くこのエミュレーターのレンダラー。両者を比べるスクリプトが使う。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { build } from "esbuild";
import type { Look } from "../../src/web/gamecube/renderer";
import { type Pixels, readPng } from "./pictures";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What the player can choose (renderer.ts), from the environment: FLICKER=1 is the flicker
 *  filter, which Dolphin gets as well, and ANTIALIAS=1 smooth edges, which it doesn't.
 *  プレイヤーが選べる設定（renderer.ts）を環境変数で指定する。FLICKER=1 はちらつき防止フィ
 *  ルターで、Dolphin にも同じ設定を渡す。ANTIALIAS=1 は輪郭を滑らかにするもので、Dolphin
 *  には渡さない。 */
export const lookFromEnvironment = (): Partial<Look> =>
  ({ flickerFilter: process.env.FLICKER === "1", antialias: process.env.ANTIALIAS === "1" });

/**
 * Have Dolphin draw a recording with one of its renderers.
 *
 * It's controlled by its settings alone, which are written to a new folder
 * (-u). They say: ask nothing, play the recording once, without sound, and save
 * each picture as a file, in the console's own size. Copies of the screen go
 * through RAM, as on the console; keeping them on the graphics card is one of
 * its shortcuts for speed. -b ends Dolphin after playing, and -e is what to play.
 *
 * Dolphin のレンダラーの 1 つに記録を描かせる。
 *
 * 操作は設定だけで行う。設定は新しいフォルダに書く（-u）。内容は、何も質問
 * しない、記録を音なしで 1 回だけ再生する、絵を 1 枚ずつ本体の本来の解像度で
 * ファイルに保存する、というもの。画面のコピーは実機と同じく RAM を通す。
 * グラフィックスカードの上に置いたままにするのは、Dolphin が速度のために使う
 * 近道の 1 つなので、ここでは切る。-b は再生後に Dolphin を終了させ、-e は再生
 * するものを指定する。
 */
export async function playInDolphin(
  dolphin: string, recording: string, backend: string, user: string, pictures: readonly number[], numberOf?: (p: Pixels) => number,
  look: Partial<Look> = {},
): Promise<Pixels[]> {
  mkdirSync(join(user, "Config"), { recursive: true });
  writeFileSync(join(user, "Config", "Dolphin.ini"), `[Analytics]
Enabled = False
PermissionAsked = True
[AutoUpdate]
UpdateTrack =
[Core]
GFXBackend = ${backend}
[DSP]
Backend = No Audio Output
[FifoPlayer]
LoopReplay = False
[Interface]
ConfirmStop = False
UsePanicHandlers = False
[Movie]
DumpFrames = True
DumpFramesSilent = True
`);
  writeFileSync(join(user, "Config", "GFX.ini"), `[Settings]
DumpFramesAsImages = True
FrameDumpsResolutionType = 2
InternalResolution = 1
WaitForShadersBeforeStarting = True
[Enhancements]
DisableCopyFilter = ${look.flickerFilter ? "False" : "True"}
[Hacks]
EFBToTextureEnable = False
XFBToTextureEnable = False
DeferEFBCopies = False
SkipDuplicateXFBs = False
`);
  // It ends by itself after the last picture.
  // 最後の絵のあと、自動で終了する。
  const process = spawn(join(dolphin, "Contents/MacOS/Dolphin"), ["-u", user, "-b", "-e", recording], { stdio: "ignore" });
  for (let i = 0; i < 240 && process.exitCode === null; i++) await sleep(250);
  process.kill();
  const saved = new Map<number, Pixels>();
  for (let i = 1; ; i++) {
    const picture = join(user, "Dump", "Frames", `framedump_${i}.png`);
    if (!existsSync(picture)) break;
    const pixels = readPng(readFileSync(picture));
    saved.set(numberOf?.(pixels) ?? i, pixels);
  }
  return pictures.map((n) => {
    if (!saved.has(n)) throw new Error(`Dolphin (${backend}) didn't save picture ${n} of ${recording}`);
    return saved.get(n)!;
  });
}

/** Ours needs WebGL, so a browser: it opens a page that draws the files
 *  (scripts/gx/page.ts), and sends the pictures back. For that, this is
 *  a small web server for as long as it takes. It answers
 *
 *    GET /             the page, with what to draw in its attributes
 *    GET /script       its program
 *    GET /log/<name>   a recording
 *    POST /picture/<name>/<n>, /notes/<name>, /failed   what comes back
 *
 *  このエミュレーターのレンダラーには WebGL が必要なので、ブラウザを使う。
 *  ブラウザはファイルを描くページ（scripts/gx/page.ts）を開き、絵を
 *  送り返す。そのためにこのプログラムは、描き終わるまでの間、小さな Web
 *  サーバーになる。応答するのは次のもの。
 *
 *    GET /             ページ。何を描くかは属性に書いてある
 *    GET /script       ページのプログラム
 *    GET /log/<name>   記録
 *    POST /picture/<name>/<n>, /notes/<name>, /failed   送り返されるもの
 */
export async function drawOurs(
  browser: string, recordings: Map<string, string>, numbers: readonly number[], work: string, look: Partial<Look> = {},
): Promise<Map<string, Pixels[]>> {
  const { outputFiles } = await build({ entryPoints: ["scripts/gx/page.ts"], bundle: true, write: false, format: "iife" });
  const pictures = new Map<string, Pixels[]>();
  let count = 0;
  let failed = "";
  const server = createServer((request, answer) => {
    const [, what, name, number] = (request.url ?? "").split("/");
    if (request.method === "POST") {
      const parts: Buffer[] = [];
      request.on("data", (d: Buffer) => parts.push(d));
      request.on("end", () => {
        const body = Buffer.concat(parts);
        if (what === "failed") failed = body.toString();
        else if (what === "notes") console.log(`${name}: ${body.toString()}`);
        else {
          if (!pictures.has(name)) pictures.set(name, []);
          pictures.get(name)![numbers.indexOf(Number(number))] = readPng(body);
          count++;
        }
        answer.end();
      });
    } else if (what === "script") answer.end(outputFiles[0].text);
    else if (what === "log") answer.end(recordings.has(name) ? readFileSync(recordings.get(name)!) : undefined);
    else {
      answer.setHeader("content-type", "text/html");
      answer.end(`<body data-names="${[...recordings.keys()].join(",")}" data-pictures="${numbers.join(",")}" data-look='${JSON.stringify(look)}'><script src="/script"></script>`);
    }
  });
  // Port 0: any that is free. Only this computer can reach it.
  // ポート 0 は、空いているポートならどれでもよいという意味。このコンピューター
  // からしか接続できない。
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const process = spawn(browser, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "browser")}`, address], { stdio: "ignore" });
  for (let i = 0; i < 480 && count < recordings.size * numbers.length && !failed; i++) await sleep(250);
  process.kill();
  server.close();
  if (failed || count < recordings.size * numbers.length) throw new Error(`drawing failed: ${failed || "it took too long"}`);
  return pictures;
}
