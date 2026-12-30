/**
 * Makes a video from a movie, on a thread of its own: runs the game (film.ts),
 * draws each frame, has it compressed, and puts the result into a file (mp4.ts).
 *
 * The other way to get a video from a page is MediaRecorder, which films a canvas
 * while it is shown. That is simpler, but it goes by the clock: a frame that is
 * late, or that the display skips, is missing from the video. For a TAS each one
 * counts. Here every frame gets its place on the time axis from the console, no
 * matter how long it took to make. So this may be faster than the game, too.
 *
 * ムービーから動画を作る。専用のスレッドで、ゲームを動かし（film.ts）、フレームごと
 * に絵を描き、圧縮し、結果をファイルにまとめる（mp4.ts）。
 *
 * ページから動画を作るもう 1 つの方法は、表示中の canvas を撮影する MediaRecorder。そ
 * のほうが簡単だが、実際の時計に従って進むので、遅れたフレームや、ディスプレイが飛ば
 * したフレームは、動画から抜けてしまう。TAS では 1 フレームも抜けてはならない。ここで
 * は、時間軸上の位置をゲーム機が決めるので、作るのにかかった時間は関係ない。そのた
 * め、ゲームより速く進むこともできる。
 */

import type { Machine } from "../../cores/machine";
import { FilterRenderer } from "../filters";
import { drawInputs, playersIn } from "../input-viewer";
import { cropRows } from "../video";
import { bytesOf, choosePictures, chooseSound, soundDelay, soundSettings, toMicroseconds, toTicks } from "./encoders";
import { Film, type FilmJob } from "./film";
import { Mp4Writer, TICKS } from "./mp4";

export type ExportReply =
  /** So much is done, from 0 to 1. / どこまで進んだか。0〜1。 */
  | { type: "progress"; done: number }
  | { type: "done"; file: Blob }
  | { type: "failed"; message: string };

const worker = self as unknown as {
  postMessage(message: ExportReply): void;
  onmessage: (e: MessageEvent<FilmJob>) => void;
};

/** Pictures that may wait for the encoder. Each takes megabytes.
 *  エンコーダーを待ってよい画像の枚数。1 枚で何メガバイトも使う。 */
const MAX_WAITING = 8;
/** A player can only jump to key frames, so there should be one every so often.
 *  They are much bigger than the others, though.
 *  プレーヤーはキーフレームにしか飛べないので、ときどき入れておく必要がある。ただ
 *  し、ほかのフレームよりずっと大きい。 */
const KEY_EVERY = 2 * TICKS;
const REPORT_EVERY_MS = 250;

/** Draws a frame as it looks on the page, enlarged, with the filter that is on
 *  there and with the inputs.
 *  フレームを、ページでの見た目どおりに拡大して描く。ページで選ばれているフィルタと、
 *  入力の表示も加える。 */
class Painter {
  readonly canvas: OffscreenCanvas;
  private readonly g: OffscreenCanvasRenderingContext2D;
  /** The picture in its own size. / 元の大きさの画像。 */
  private readonly small = new OffscreenCanvas(1, 1);
  private readonly smallG = this.small.getContext("2d", { willReadFrequently: true })!;
  private image = new ImageData(1, 1);
  private readonly filtered: OffscreenCanvas;
  private readonly renderer: FilterRenderer | null = null;
  private readonly players: readonly number[];

  constructor(private readonly job: FilmJob) {
    const { width, height } = job;
    this.canvas = new OffscreenCanvas(width, height);
    // The encoder reads this canvas after every frame. This keeps it in ordinary
    // memory, instead of getting it back from the graphics chip each time.
    // エンコーダーは、フレームごとにこの canvas を読む。毎回グラフィックスチップから
    // 取り寄せなくて済むように、通常のメモリに置く指定をする。
    this.g = this.canvas.getContext("2d", { alpha: false, willReadFrequently: true })!;
    this.filtered = new OffscreenCanvas(width, height);
    if (job.filter !== "off") {
      this.renderer = FilterRenderer.create(this.filtered);
      if (!this.renderer) throw new Error("the picture filter doesn't work here: switch it off");
    }
    this.players = job.showInputs ? playersIn(job.movie) : [];
  }

  draw({ system, framebuffer, screenWidth: columns, screenHeight, lcdGap = 0 }: Machine, pads: readonly number[]): void {
    const { g, job, small } = this;
    // The N64 changes the size while it runs.
    // N64 では、動作中に大きさが変わる。
    if (this.image.width !== columns || this.image.height !== screenHeight) {
      this.image = new ImageData(columns, screenHeight);
      small.width = columns;
      small.height = screenHeight;
    }
    const { image } = this;
    new Uint32Array(image.data.buffer).set(framebuffer);
    const crop = cropRows(job.overscan, columns, screenHeight);
    const rows = screenHeight - 2 * crop;
    if (this.renderer && job.filter !== "off") {
      this.renderer.draw(job.filter, image.data, columns, crop, rows, lcdGap);
      g.drawImage(this.filtered, 0, 0);
    } else {
      this.smallG.putImageData(image, 0, 0);
      g.imageSmoothingEnabled = false; // square pixels / ピクセルを四角いまま拡大する
      g.drawImage(small, 0, crop, columns, rows, 0, 0, job.width, job.height);
    }
    if (this.players.length > 0) {
      drawInputs(g, job.width, job.height, system, pads.map((word) => ({ word })), this.players);
    }
  }
}

async function make(job: FilmJob): Promise<Blob> {
  const film = new Film(job);
  const { machine } = film;
  const painter = new Painter(job);
  const file = new Mp4Writer();
  const pictures = await choosePictures(job.width, job.height, machine.nominalFps());
  const sound = await chooseSound(machine.stereo ? 2 : 1);
  const delay = await soundDelay(sound);

  let problem: Error | null = null;
  const error = (e: Error): void => void (problem ??= e);
  let pictureFormat: VideoDecoderConfig | undefined;
  let soundFormat: AudioDecoderConfig | undefined;
  const bytes = (packet: EncodedVideoChunk | EncodedAudioChunk): Uint8Array<ArrayBuffer> => {
    const data = new Uint8Array(packet.byteLength);
    packet.copyTo(data);
    return data;
  };
  const video = new VideoEncoder({
    output: (packet, more) => {
      pictureFormat ??= more?.decoderConfig;
      file.add(file.pictures, bytes(packet), packet.type === "key", toTicks(packet.timestamp), toTicks(packet.duration ?? 0));
    },
    error,
  });
  const audio = new AudioEncoder({
    output: (packet, more) => {
      soundFormat ??= more?.decoderConfig;
      file.add(file.sound, bytes(packet), true, toTicks(packet.timestamp), toTicks(packet.duration ?? 0));
    },
    error,
  });
  video.configure(pictures);
  audio.configure(sound);

  let nextKey = 0;
  let reported = 0;
  let count = 0;
  for (let frame = film.next(); frame; frame = film.next()) {
    if (problem) throw problem;
    count++;
    painter.draw(machine, frame.pads);
    const time = { timestamp: toMicroseconds(frame.start), duration: toMicroseconds(frame.length) };
    const picture = new VideoFrame(painter.canvas, time);
    const keyFrame = frame.start >= nextKey;
    if (keyFrame) nextKey = frame.start + KEY_EVERY;
    video.encode(picture, { keyFrame });
    picture.close();
    if (frame.sound.length > 0) {
      const { numberOfChannels } = sound;
      const samples = new AudioData({
        format: "f32", sampleRate: TICKS, numberOfFrames: frame.sound.length / numberOfChannels, numberOfChannels,
        timestamp: toMicroseconds(frame.soundStart), data: frame.sound,
      });
      audio.encode(samples);
      samples.close();
    }

    const now = performance.now();
    if (now - reported > REPORT_EVERY_MS) {
      reported = now;
      worker.postMessage({ type: "progress", done: count / film.frames });
    }
    // Packets and errors only arrive while we aren't running.
    // パケットもエラーも、こちらの処理が止まっている間にしか届かない。
    while (video.encodeQueueSize > MAX_WAITING && !problem) await new Promise((done) => setTimeout(done, 1));
  }
  await video.flush();
  await audio.flush();
  if (problem) throw problem;
  if (!pictureFormat?.description) throw new Error("this browser's encoder doesn't describe its pictures");
  return file.finish(
    { width: job.width, height: job.height, description: bytesOf(pictureFormat.description), color: pictureFormat.colorSpace },
    {
      codec: sound.codec === "opus" ? "opus" : "aac",
      channels: sound.numberOfChannels,
      description: soundSettings(soundFormat),
      delay,
    },
  );
}

worker.onmessage = (e) =>
  void make(e.data).then(
    (file) => worker.postMessage({ type: "done", file }),
    (problem) => worker.postMessage({ type: "failed", message: problem instanceof Error ? problem.message : String(problem) }),
  );
