/**
 * Runs a movie from power-on to the end, once, and hands out what a video needs:
 * the picture, the sound and the buttons of every frame.
 *
 * This happens on a console of its own. Because the cores are deterministic, it
 * does the same as the one on the page did when the movie was played or recorded
 * there, only without a clock: it doesn't wait for the speaker or the display,
 * and nothing can make it leave out a frame. The game on the page can go on
 * meanwhile, or be closed.
 *
 * ムービーを電源投入から最後まで 1 回再生し、動画に必要なもの、つまり各フレームの
 * 画像、音、ボタンを取り出す。
 *
 * 専用のゲーム機を 1 台使う。コアは決定的なので、このゲーム機は、ページ上でムービー
 * を再生または記録したときと同じ動作をする。違うのは、時計に合わせないこと。スピー
 * カーもディスプレイも待たないし、何かの都合でフレームが抜けることもない。その間、
 * ページのゲームは続けてもよいし、閉じてもよい。
 */

import { createMachine, type SystemFiles } from "../../cores/factory";
import { type HardwareChoice, type Machine, PORTS } from "../../cores/machine";
import { Movie, MovieCommand, MovieSession } from "../../cores/shared/movie";
import type { FilterId } from "../filters";
import { TICKS } from "./mp4";

/** Everything the worker has to know. It arrives as a copy, in which a Movie is
 *  only an object with the same fields.
 *  ワーカーが知る必要のあるすべて。コピーとして届き、その中の Movie は、同じフィー
 *  ルドを持つただのオブジェクトになっている。 */
export interface FilmJob {
  rom: Uint8Array;
  romName: string;
  hardware: HardwareChoice;
  files: SystemFiles;
  movie: Pick<Movie, "pads" | "commands">;
  /** Seconds to go on for after the last input. Many movies end as soon as
   *  nothing more has to be pressed, which is before the ending is seen.
   *  最後の入力の後に続ける秒数。もう何も押さなくてよくなった時点で終わるムービーが
   *  多く、その時点ではまだエンディングが映っていない。 */
  extraSeconds: number;
  /** Size of the video, in pixels. / 動画の大きさ（ピクセル）。 */
  width: number;
  height: number;
  overscan: boolean;
  filter: FilterId;
  showInputs: boolean;
}

export interface FilmFrame {
  /** What each controller said. / 各コントローラーの値。 */
  pads: readonly number[];
  /** When its picture is shown and for how long, in ticks (see mp4.ts).
   *  画像を表示する時刻と長さ。単位は刻み（mp4.ts を参照）。 */
  start: number;
  length: number;
  /** The sound that was made meanwhile, valid until the next frame, and when that
   *  begins. In stereo, left and right take turns.
   *  その間に作られた音と、その始まりの時刻。次のフレームまで有効。ステレオでは左右が
   *  交互に並ぶ。 */
  sound: Float32Array<ArrayBuffer>;
  soundStart: number;
}

/** From here on, loud sound is held back.
 *  これより大きい音は抑える。 */
const LOUD = 0.75;

/**
 * Bend values that are nearly too large, so that they never reach 1. More than
 * that can't be stored, and cutting it off crackles. The Game Boy Advance adds up
 * six channels, and some games go a quarter over. On the page the volume is behind
 * that, and usually lower.
 *
 * 大きすぎる値に近づいたら、1 に届かないようになだらかに抑える。1 を超える値は記録
 * できず、切り捨てるとバリバリという音になる。ゲームボーイアドバンスは 6 つのチャン
 * ネルを足し合わせるので、2 割以上超えるゲームもある。ページでは、この後に音量の調整
 * があり、たいてい下げてある。
 */
function holdBack(sound: Float32Array): void {
  for (let i = 0; i < sound.length; i++) {
    const size = Math.abs(sound[i]);
    if (size > LOUD) sound[i] = Math.sign(sound[i]) * (LOUD + (1 - LOUD) * Math.tanh((size - LOUD) / (1 - LOUD)));
  }
}

export class Film {
  readonly machine: Machine;
  /** How many frames there will be. / 全部で何フレームになるか。 */
  readonly frames: number;
  private readonly session = new MovieSession();
  private readonly samples = new Float32Array(16384);
  private frame = 0;
  private time = 0;
  private soundTime = 0;

  constructor({ rom, romName, hardware, files, movie, extraSeconds }: Omit<FilmJob, "width" | "height" | "overscan" | "filter" | "showInputs">) {
    this.machine = createMachine(rom, romName, hardware, files);
    this.machine.setSampleRate(TICKS);
    this.session.startPlayback(Object.assign(new Movie(), movie));
    this.frames = this.session.movie.length + Math.round(extraSeconds * this.machine.nominalFps());
  }

  /** Run the next frame. Null: that was all.
   *  次のフレームを実行する。null なら、もう終わり。 */
  next(): FilmFrame | null {
    if (this.frame >= this.frames) return null;
    this.frame++;
    const { machine } = this;
    // As in EmuHost.prepareFrame(). After the movie's end, nobody presses
    // anything.
    // EmuHost.prepareFrame()と同じ処理。ムービーが終わった後は、誰も何も押さない。
    const input = this.session.play();
    if (input && input.cmd & MovieCommand.SoftReset) machine.reset();
    const pads = (input?.pads ?? [0, 0, 0, 0]).slice(0, PORTS[machine.system]);
    pads.forEach((word, player) => machine.setButtons(player, word));
    machine.runFrame();

    const values = machine.drainSamples(this.samples);
    const sound = this.samples.subarray(0, values);
    holdBack(sound);
    const soundStart = this.soundTime;
    this.soundTime += machine.stereo ? values >> 1 : values;

    // Pictures follow each other at an even pace. How much sound a frame came with
    // doesn't say how long it was, as some cores hand it out in lumps. But if the
    // two are more than a frame apart, a frame really was longer: a Game Boy game
    // that switches the screen off starts a new one when it switches it on again.
    // Then the pictures wait for the sound. So the two can't drift apart, however
    // long the movie is.
    // 画像は一定の間隔で並べる。1 フレームで受け取った音の量からは、そのフレームの長さ
    // はわからない。音をまとめて渡してくるコアもあるため。ただし、両者が 1 フレーム分よ
    // り離れたら、本当に長いフレームがあったということ。ゲームボーイのゲームが画面をオ
    // フにすると、次にオンにした時点から新しいフレームが始まる。そのときは、画像のほう
    // が音を待つ。こうすれば、ムービーがどれだけ長くても、両者がずれていくことはない。
    const even = TICKS / machine.nominalFps();
    const start = this.time;
    const behind = this.soundTime - (start + even);
    if (behind > even) this.time = this.soundTime;
    else this.time += behind < -even ? even / 2 : even;
    return { pads, start: Math.round(start), length: Math.round(this.time) - Math.round(start), sound, soundStart };
  }
}
