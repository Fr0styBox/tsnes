/**
 * Are the GameCube pictures right? Records moments of a game (gx/log.ts), has
 * them drawn by us and by Dolphin, and compares pixel by pixel.
 *
 *   npx esbuild scripts/compare-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<somewhere>.mjs
 *   node <somewhere>.mjs <disc image> <Dolphin.app> <Chromium browser> <new folder> <field,field,...> [picture]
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
 * Three programs take part. This one runs the game up to a field, without
 * drawing, and writes the recording. A browser draws it with our renderer
 * (compare-gx-page.ts). Dolphin plays it, too: the format is its own, meant for
 * finding mistakes in its graphics.
 *
 * Dolphin gets settings of its own in that folder. It opens a window for a
 * moment; the browser doesn't.
 *
 * ゲームキューブの絵は正しいか。ゲームの場面を記録し（gx/log.ts）、この
 * エミュレーターと Dolphin の両方に描かせて、ピクセル単位で比べる。
 *
 *   npx esbuild scripts/compare-gx.ts --bundle --platform=node --format=esm --packages=external --outfile=<出力先>.mjs
 *   node <出力先>.mjs <ディスクイメージ> <Dolphin.app> <Chromium 系ブラウザ> <新しいフォルダ> <フィールド,フィールド,...> [picture]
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
 * 3 つのプログラムが関わる。このプログラムは、絵を描かずにゲームを目的の
 * フィールドまで進め、記録を書き出す。ブラウザは、それをこのエミュレーターの
 * レンダラーで描く（compare-gx-page.ts）。Dolphin も同じ記録を再生する。記録の
 * 形式は、Dolphin が自分の描画の誤りを探すために作ったもの。
 *
 * Dolphin には、そのフォルダの中に専用の設定を用意する。Dolphin は少しの間
 * ウィンドウを開くが、ブラウザは開かない。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { build } from "esbuild";
import { GameBench } from "../src/cores/gamecube/bench/game";
import { boot } from "../src/cores/gamecube/boot";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { LogWriter } from "../src/cores/gamecube/gx/log";
import { CpuJit } from "../src/cores/gamecube/jit/cpu";

/** `list`: fields, or names of recordings.
 *  `list`: フィールドの番号、または記録の名前。 */
const [image, dolphin, browser, folder, list, compared = "2"] = process.argv.slice(2);
const work = resolve(folder);
const names = list.split(",");
const recording = (name: string): string => join(work, `${name}.dff`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Pictures per recording. The first may lack something, see gx/log.ts.
 *  Dolphin saves all but the last one, so the second is compared.
 *  記録 1 つあたりの絵の数。最初の 1 枚には欠けがあるかもしれない（gx/log.ts を
 *  参照）。Dolphin は最後の 1 枚を保存しないので、2 枚目を比べる。 */
const PICTURES = 3;
const COMPARED = Number(compared);

// ---- pictures as files / 絵のファイル --------------------------------------------------

interface Pixels {
  width: number;
  height: number;
  rgb: Uint8Array;
}

/**
 * A PNG file: 8 bytes to recognize it, and then parts, each with its length, a
 * name, content and a checksum. IHDR has the size and kind of the picture, IDAT
 * the pixels, compressed.
 *
 * Before that, each row was replaced by its difference to a guess, as small
 * numbers compress better. The first byte of a row says what the guess is: 0
 * nothing, 1 the pixel to the left, 2 the one above, 3 the average of both, 4
 * whichever of left, above and above left is closest to left + above - above
 * left ("Paeth").
 *
 * PNG ファイル。先頭に PNG だと示す 8 バイトがあり、そのあとに部品（チャンク）
 * が続く。各部品は長さ、名前、中身、チェックサムからなる。IHDR には絵の大きさと
 * 種類、IDAT には圧縮されたピクセルが入る。
 *
 * 圧縮の前に、各行は予測値との差に置き換えられている。小さい数のほうがよく縮む
 * からだ。行の最初のバイトが予測の方法を示す。0 は予測なし、1 は左のピクセル、2
 * は上のピクセル、3 は両者の平均、4 は左、上、左上のうち、左 + 上 - 左上 に
 * いちばん近いもの（"Paeth"）。
 */
function readPng(file: Buffer): Pixels {
  let [width, height, channels] = [0, 0, 3];
  const data: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at);
    const part = file.subarray(at + 8, at + 8 + length);
    const name = file.toString("latin1", at + 4, at + 8);
    if (name === "IHDR") [width, height, channels] = [part.readUInt32BE(0), part.readUInt32BE(4), part[9] === 6 ? 4 : 3];
    else if (name === "IDAT") data.push(part);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const row = width * channels;
  const all = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const at = y * row + i;
      const left = i >= channels ? all[at - channels] : 0;
      const up = y ? all[at - row] : 0;
      const corner = y && i >= channels ? all[at - row - channels] : 0;
      let guess = [0, left, up, (left + up) >> 1][kind] ?? 0;
      if (kind === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      all[at] = raw[y * (row + 1) + 1 + i] + guess;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) for (let k = 0; k < 3; k++) rgb[3 * i + k] = all[channels * i + k];
  return { width, height, rgb };
}
/** The simplest kind: 8 bits for each of red, green, blue, and no guessing.
 *  いちばん単純な種類。赤、緑、青が 8 ビットずつで、予測は使わない。 */
function writePng({ width, height, rgb }: Pixels): Buffer {
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const part = (name: string, bytes: Buffer): Buffer => {
    const out = Buffer.alloc(12 + bytes.length);
    out.writeUInt32BE(bytes.length);
    out.write(name, 4, "latin1");
    out.set(bytes, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + bytes.length)), 8 + bytes.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", deflateSync(raw)), part("IEND", Buffer.alloc(0)),
  ]);
}

// ---- comparing / 比較 ------------------------------------------------------------------

/** Per pixel, the colour that differs most: average, and share of pixels
 *  where it's easy to measure (8 of 255) and easy to see (40).
 *  ピクセルごとに、差がいちばん大きい色を見る。その平均と、測ればわかる差（255
 *  のうち 8）を超えたピクセルの割合、目で見てわかる差（40）を超えたピクセルの
 *  割合を出す。 */
function compare(a: Pixels, b: Pixels): string {
  if (a.width !== b.width || a.height !== b.height) return `sizes differ: ${a.width}x${a.height}, ${b.width}x${b.height}`;
  const n = a.width * a.height;
  let [sum, some, much] = [0, 0, 0];
  for (let i = 0; i < 3 * n; i += 3) {
    const d = Math.max(Math.abs(a.rgb[i] - b.rgb[i]), Math.abs(a.rgb[i + 1] - b.rgb[i + 1]), Math.abs(a.rgb[i + 2] - b.rgb[i + 2]));
    sum += d;
    if (d > 8) some++;
    if (d > 40) much++;
  }
  return `${(sum / n).toFixed(1)} (${((100 * some) / n).toFixed(1)}%, ${((100 * much) / n).toFixed(1)}%)`;
}
/** Three pictures next to each other: both, and four times their difference.
 *  3 つの絵を横に並べる。両方の絵と、その差を 4 倍にしたもの。 */
function sideBySide(a: Pixels, b: Pixels): Pixels {
  const { width, height } = a;
  const rgb = new Uint8Array(3 * width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < 3 * width; i++) {
      const [from, to] = [3 * width * y + i, 9 * width * y + i];
      rgb[to] = a.rgb[from];
      rgb[to + 3 * width] = b.rgb[from];
      rgb[to + 6 * width] = Math.min(4 * Math.abs(a.rgb[from] - b.rgb[from]), 255);
    }
  }
  return { width: 3 * width, height, rgb };
}

// ---- the three who draw / 絵を描く 3 つのプログラム ------------------------------------

/** Run the game, and write a recording at each field that has none yet.
 *  ゲームを動かし、まだ記録のないフィールドごとに記録を書き出す。 */
function record(): void {
  const fields = names.filter((name) => !existsSync(recording(name))).map(Number).sort((a, b) => a - b);
  if (!fields.length) return;
  const file = openSync(image, "r");
  const gc = new GameCube(new Disc((at, n) => {
    const bytes = new Uint8Array(n);
    readSync(file, bytes, 0, n, at);
    return bytes;
  }));
  const jit = new CpuJit(gc.cpu, gc.mem);
  gc.runner = jit;
  boot(gc);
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
async function playInDolphin(field: string, backend: string): Promise<Pixels> {
  const user = join(work, `${field}-${backend.split(" ")[0]}`);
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
[Hacks]
EFBToTextureEnable = False
XFBToTextureEnable = False
DeferEFBCopies = False
SkipDuplicateXFBs = False
`);
  // It ends by itself after the last picture.
  // 最後の絵のあと、自動で終了する。
  const process = spawn(join(dolphin, "Contents/MacOS/Dolphin"), ["-u", user, "-b", "-e", recording(field)], { stdio: "ignore" });
  for (let i = 0; i < 80 && process.exitCode === null; i++) await sleep(250);
  process.kill();
  const picture = join(user, "Dump", "Frames", `framedump_${COMPARED}.png`);
  if (!existsSync(picture)) throw new Error(`Dolphin (${backend}) saved nothing for field ${field}`);
  return readPng(readFileSync(picture));
}

/** Ours needs WebGL, so a browser: it opens a page that draws the files
 *  (scripts/compare-gx-page.ts), and sends the pictures back. For that, this is
 *  a small web server for as long as it takes. It answers
 *
 *    GET /             the page, with what to draw in its attributes
 *    GET /script       its program
 *    GET /log/<name>   a recording
 *    POST /picture/<name>, /notes/<name>, /failed   what comes back
 *
 *  このエミュレーターのレンダラーには WebGL が必要なので、ブラウザを使う。
 *  ブラウザはファイルを描くページ（scripts/compare-gx-page.ts）を開き、絵を
 *  送り返す。そのためにこのプログラムは、描き終わるまでの間、小さな Web
 *  サーバーになる。応答するのは次のもの。
 *
 *    GET /             ページ。何を描くかは属性に書いてある
 *    GET /script       ページのプログラム
 *    GET /log/<name>   記録
 *    POST /picture/<name>, /notes/<name>, /failed   送り返されるもの
 */
async function drawOurs(): Promise<Map<string, Pixels>> {
  const { outputFiles } = await build({ entryPoints: ["scripts/compare-gx-page.ts"], bundle: true, write: false, format: "iife" });
  const pictures = new Map<string, Pixels>();
  let failed = "";
  const server = createServer((request, answer) => {
    const [, what, field] = (request.url ?? "").split("/");
    if (request.method === "POST") {
      const parts: Buffer[] = [];
      request.on("data", (d: Buffer) => parts.push(d));
      request.on("end", () => {
        const body = Buffer.concat(parts);
        if (what === "failed") failed = body.toString();
        else if (what === "notes") console.log(`${field}: ${body.toString()}`);
        else pictures.set(field, readPng(body));
        answer.end();
      });
    } else if (what === "script") answer.end(outputFiles[0].text);
    else if (what === "log") answer.end(names.includes(field) ? readFileSync(recording(field)) : undefined);
    else {
      answer.setHeader("content-type", "text/html");
      answer.end(`<body data-fields="${names.join(",")}" data-picture="${COMPARED}"><script src="/script"></script>`);
    }
  });
  // Port 0: any that is free. Only this computer can reach it.
  // ポート 0 は、空いているポートならどれでもよいという意味。このコンピューター
  // からしか接続できない。
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const process = spawn(browser, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "browser")}`, address], { stdio: "ignore" });
  for (let i = 0; i < 480 && pictures.size < names.length && !failed; i++) await sleep(250);
  process.kill();
  server.close();
  if (failed || pictures.size < names.length) throw new Error(`drawing failed: ${failed || "it took too long"}`);
  return pictures;
}

mkdirSync(work, { recursive: true });
record();
const ours = await drawOurs();
if (dolphin === "-") {
  for (const [name, mine] of ours) writeFileSync(join(work, `${name}.png`), writePng(mine));
  process.exit();
}
console.log("Average difference of 255 (share of pixels above 8, above 40):");
for (const field of names) {
  const software = await playInDolphin(field, "Software Renderer");
  const chip = await playInDolphin(field, "Metal");
  const mine = ours.get(field)!;
  writeFileSync(join(work, `${field}.png`), writePng(sideBySide(mine, chip)));
  console.log(`${field}: ours to Dolphin ${compare(mine, chip)}, to its software renderer ${compare(mine, software)}; those two ${compare(chip, software)}`);
}
