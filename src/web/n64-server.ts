/**
 * The worker's half of running the N64 on a thread of its own.
 *
 * == Why a worker ==
 *
 * A web page has one thread for everything: scripts, layout, input, drawing.
 * An N64 frame can take 25 ms on a phone, and for that long nothing else
 * happens; the other way round, whatever the page does holds up the game. A
 * Web Worker is a second thread, on another processor core. (The NES and
 * SNES need so little time that they stay on the page, which is simpler.)
 *
 * == How two threads talk ==
 *
 * They share no variables. Each has its own JavaScript world, and they send
 * each other messages, which are copied. Two ways around copying matter for
 * large things:
 *
 *   transfer   an ArrayBuffer can be handed over. It arrives at once, however
 *              large, and the sender's copy becomes empty. Used for pictures,
 *              which go back and forth so that none has to be allocated.
 *   sharing    a SharedArrayBuffer is the same bytes on both sides. Used for
 *              sound (audio-ring.ts) and for RDRAM, which plugins on the page
 *              read. Only allowed if the page is cross-origin isolated; if it
 *              isn't, both are sent by message as well.
 *
 * == The protocol ==
 *
 * The page is in charge: it orders frames, one message each, and gets a
 * message back for each. An order contains the input for that frame, and
 * messages arrive in the order they were sent. So "frame 100 with A pressed,
 * save the state, frame 101" means the same as calling three functions, no
 * matter how far behind the worker is, and movies replay exactly.
 *
 * This class knows nothing about workers, so tests can run it in the same
 * thread. n64-worker.ts connects it to a real one; remote-n64.ts is the
 * page's half.
 *
 * N64 を専用のスレッドで動かす仕組みのうち、ワーカー側の部分。
 *
 * == ワーカーを使う理由 ==
 *
 * ウェブページには、スクリプト、レイアウト、入力、描画のすべてを受け持つ
 * スレッドが 1 つしかない。スマートフォンでは N64 の 1 フレームに 25 ms かかる
 * ことがあり、その間はほかのことが何もできない。逆に、ページが何かしている間は
 * ゲームが待たされる。Web Worker は、別のプロセッサコアで動く 2 つ目のスレッド
 * である。（NES と SNES は処理時間がごく短いので、より単純な、ページ上で動かす
 * 方法をとっている。）
 *
 * == 2 つのスレッドのやり取り ==
 *
 * スレッドの間で変数は共有されない。それぞれが独立した JavaScript の環境を
 * 持ち、互いにメッセージを送り合う。メッセージの内容はコピーされる。大きな
 * データでは、コピーを避ける 2 つの方法が重要になる。
 *
 *   移譲（transfer）
 *       ArrayBuffer は所有権ごと渡せる。どれだけ大きくてもすぐに届き、送った
 *       側のバッファは空になる。画像に使う。同じバッファを往復させるので、
 *       新しくメモリを確保しなくて済む。
 *   共有（sharing）
 *       SharedArrayBuffer では、両側が同じバイト列を見る。音（audio-ring.ts）
 *       と、ページ側のプラグインが読む RDRAM に使う。使えるのは、ページが
 *       クロスオリジン分離されている場合だけで、そうでなければ、どちらも
 *       メッセージで送る。
 *
 * == 通信の手順 ==
 *
 * 主導するのはページ側。フレームを 1 つずつメッセージで依頼し、それぞれに返事の
 * メッセージを受け取る。依頼にはそのフレームの入力が含まれ、メッセージは送った
 * 順に届く。そのため、「A を押してフレーム 100、ステートを保存、フレーム 101」
 * という依頼は、3 つの関数を順に呼ぶのと同じ意味になる。ワーカーがどれだけ遅れ
 * ていても変わらず、ムービーも正確に再生される。
 *
 * このクラスはワーカーのことを何も知らないので、テストでは同じスレッドで
 * 動かせる。本物のワーカーにつなぐのは n64-worker.ts、ページ側の部分は
 * remote-n64.ts。
 */

import type { HardwareChoice } from "../cores/n64/library";
import { N64 } from "../cores/n64/n64";
import { SPMEM_BASE } from "../cores/n64/memory";
import type { Meters } from "../cores/machine";
import type { Cheat } from "../cores/shared/cheats";
import { AudioRing } from "./audio-ring";
import { describeSpeed, measureSpeed } from "./benchmark";

/** What the worker is told. Those with an `id` are answered by Done or
 *  Failed with the same id.
 *  ワーカーへの指示。`id` のあるものには、同じ id を持つ Done か Failed で返事
 *  をする。 */
export type Request =
  /** Switch on. Without a ROM: again, with the same one. `hardware`:
   *  what should be different from the console the game expects.
   *  電源を入れる。ROM がなければ、同じ ROM でもう一度入れ直す。`hardware` は、
   *  ゲームが想定するゲーム機と変えたい部分。 */
  | {
      type: "start"; id: number; rom: Uint8Array | null; battery: Uint8Array | null; shared: boolean;
      hardware: HardwareChoice;
    }
  | RunRequest
  | { type: "reset" }
  | { type: "poke"; addr: number; value: number }
  | { type: "cheats"; cheats: Cheat[] }
  /** Where sound goes: into the ring, or without one, back by message.
   *  音の送り先。リングバッファがあればそこに書き、なければメッセージで
   *  送り返す。 */
  | { type: "audio"; ring: SharedArrayBuffer | null; sampleRate: number }
  | { type: "save"; id: number }
  | { type: "load"; id: number; state: Uint8Array }
  | { type: "measure"; id: number; skip: number };

/** Emulate one frame. / 1 フレームをエミュレートする。 */
export interface RunRequest {
  type: "run";
  pads: readonly number[];
  /** Is its sound going to be played, and its picture shown?
   *  このフレームの音を鳴らすか、画像を表示するか。 */
  sound: boolean;
  picture: boolean;
  /** Send a copy of RDRAM along (for plugins, where it can't be shared).
   *  RDRAM のコピーも送る（メモリを共有できない場合に、プラグインのために
   *  使う）。 */
  ram: boolean;
  /** Fast mode: pictures that may be left out in a row.
   *  高速モード: 続けて省いてよい画像の枚数。 */
  skip: number;
  /** Is somebody looking at the performance monitor? Then the answer comes with
   *  the console's meters, and only then are its parts timed.
   *  パフォーマンスモニターが表示されているか。表示されていれば、返事に本体の
   *  累計（meters）を付ける。各部の時間を計るのも、そのときだけ。 */
  meters: boolean;
  /** Buffers from earlier frames, to be used again.
   *  以前のフレームで使ったバッファ。使い回すために返す。 */
  spare: ArrayBuffer[];
}

export interface Picture {
  pixels: Uint32Array<ArrayBuffer>;
  width: number;
  height: number;
}

export interface FrameReply {
  type: "frame";
  /** Frames since power-on. / 電源投入からのフレーム数。 */
  count: number;
  /** Milliseconds it took to emulate. / エミュレーションにかかったミリ秒。 */
  ms: number;
  /** Null if not asked for, or if fast mode left it out.
   *  頼まれていない場合と、高速モードで省かれた場合は null。 */
  picture: Picture | null;
  /** Left and right in turn. / 左右のサンプルが交互に並ぶ。 */
  sound: Float32Array<ArrayBuffer> | null;
  ram: Uint8Array<ArrayBuffer> | null;
  /** Frames per second as they should be. The game decides.
   *  本来の毎秒フレーム数。ゲームによって決まる。 */
  fps: number;
  /** Which controllers are shaking, a bit each.
   *  どのコントローラーが振動しているか。1 ビットずつ。 */
  rumble: number;
  /** The cartridge's save memory, if the game has written to it.
   *  カートリッジのセーブ用メモリ。ゲームが書き込んだ場合だけ入る。 */
  battery: Uint8Array | null;
  /** Null if not asked for. / 頼まれていなければ null。 */
  meters: Meters | null;
}

/** The console as it is after being switched on or loading a state.
 *  電源を入れた後、またはステートを読み込んだ後のゲーム機の状態。 */
export interface Condition {
  count: number;
  fps: number;
  /** RDRAM and SP memory: shared, or a copy.
   *  RDRAM と SP のメモリ。共有しているもの、またはコピー。 */
  ram: Uint8Array;
  battery: Uint8Array | null;
  cheats: Cheat[];
  picture: Picture;
}

export type Reply =
  | FrameReply
  | { type: "done"; id: number; value: unknown }
  /** Without an id: a frame went wrong.
   *  id がない場合は、フレームの実行中に失敗したことを示す。 */
  | { type: "failed"; id: number | null; message: string };

const clock = (): number => performance.now();

/** The part of memory that plugins can see. / メモリのうち、プラグインから見える範囲。 */
const VISIBLE_BYTES = SPMEM_BASE + 0x2000;

export class N64Server {
  private machine: N64 | null = null;
  private rom: Uint8Array | null = null;
  private ring: AudioRing | null = null;
  private sampleRate = 48000;
  private readonly samples = new Float32Array(16384);
  private spare: ArrayBuffer[] = [];

  constructor(private readonly send: (reply: Reply, transfer: ArrayBuffer[]) => void) {}

  async handle(request: Request): Promise<void> {
    try {
      await this.obey(request);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.send({ type: "failed", id: "id" in request ? request.id : null, message }, []);
    }
  }

  private async obey(r: Request): Promise<void> {
    if (r.type === "start") {
      if (r.rom) this.rom = r.rom;
      const machine = new N64(this.rom!, r.shared, r.hardware);
      machine.setSampleRate(this.sampleRate);
      if (r.battery) machine.loadBattery(r.battery);
      this.machine = machine;
      return this.answerWithCondition(r.id);
    }
    if (r.type === "audio") {
      this.ring = r.ring && new AudioRing(r.ring);
      this.sampleRate = r.sampleRate;
      this.machine?.setSampleRate(r.sampleRate);
      return;
    }
    const machine = this.machine;
    if (!machine) throw new Error("the N64 is off");
    switch (r.type) {
      case "run":
        return this.run(machine, r);
      case "reset":
        return machine.reset();
      case "poke":
        return machine.pokeRam(r.addr, r.value);
      case "cheats":
        machine.cheats.cheats = r.cheats;
        return machine.cheats.refresh();
      case "save": {
        const state = machine.saveState() as Uint8Array<ArrayBuffer>;
        return this.send({ type: "done", id: r.id, value: state }, [state.buffer]);
      }
      case "load":
        machine.loadState(r.state);
        return this.answerWithCondition(r.id);
      case "measure": {
        const copy = new N64(this.rom!, machine.mem.shared, machine.hardware);
        copy.loadState(machine.saveState());
        copy.setSampleRate(this.sampleRate);
        copy.skipPictures(r.skip);
        const report = describeSpeed(await measureSpeed(copy), copy.nominalFps());
        return this.send({ type: "done", id: r.id, value: report }, []);
      }
    }
  }

  private run(machine: N64, r: RunRequest): void {
    const start = performance.now();
    this.spare.push(...r.spare);
    r.pads.forEach((buttons, player) => machine.setButtons(player, buttons));
    machine.skipPictures(r.skip);
    machine.stopwatch = r.meters ? clock : null;
    machine.runFrame();

    // Sound first: it is what must not be late.
    // 音を先に送る。遅れてはならないのは音なので。
    const n = machine.drainSamples(this.samples);
    let sound: FrameReply["sound"] = null;
    if (r.sound && this.ring) this.ring.push(this.samples, n >> 1);
    else if (r.sound) sound = this.samples.slice(0, n);

    const battery = machine.hasSaved() ? (machine.batteryRam()?.slice() ?? null) : null;
    const picture = r.picture && !machine.pictureSkipped ? this.picture(machine) : null;
    const ram = r.ram ? this.ramCopy(machine) : null;

    const transfer: ArrayBuffer[] = [];
    if (picture) transfer.push(picture.pixels.buffer);
    if (sound) transfer.push(sound.buffer);
    if (ram) transfer.push(ram.buffer);
    const ms = performance.now() - start;
    const { rumble } = machine;
    const fps = machine.nominalFps();
    const meters = r.meters ? machine.meters() : null;
    this.send({ type: "frame", count: machine.frameCount(), ms, picture, sound, ram, battery, fps, rumble, meters }, transfer);
  }

  private answerWithCondition(id: number): void {
    const machine = this.machine!;
    const { mem } = machine;
    const picture = this.picture(machine);
    const ram = mem.shared ? mem.u8.subarray(0, VISIBLE_BYTES) : this.ramCopy(machine);
    const value: Condition = {
      count: machine.frameCount(),
      fps: machine.nominalFps(),
      ram,
      battery: machine.batteryRam()?.slice() ?? null,
      cheats: machine.cheats.cheats,
      picture,
    };
    const transfer = [picture.pixels.buffer];
    // Shared memory is simply mentioned in the message, not transferred.
    // 共有メモリは移譲せず、メッセージに参照を入れるだけでよい。
    if (!mem.shared) transfer.push(ram.buffer as ArrayBuffer);
    this.send({ type: "done", id, value }, transfer);
  }

  private picture(machine: N64): Picture {
    const { framebuffer, screenWidth: width, screenHeight: height } = machine;
    const pixels = new Uint32Array(this.buffer(framebuffer.byteLength));
    pixels.set(framebuffer);
    return { pixels, width, height };
  }

  private ramCopy(machine: N64): Uint8Array<ArrayBuffer> {
    const copy = new Uint8Array(this.buffer(VISIBLE_BYTES));
    copy.set(machine.mem.u8.subarray(0, VISIBLE_BYTES));
    return copy;
  }

  /** A used buffer of the right size if there is one: allocating a megabyte
   *  60 times a second would keep the garbage collector busy.
   *  ちょうどよい大きさの使用済みバッファがあれば、それを返す。1 メガバイトを
   *  毎秒 60 回も確保すると、ガベージコレクタの負担が大きくなるため。 */
  private buffer(bytes: number): ArrayBuffer {
    const i = this.spare.findIndex((b) => b.byteLength === bytes);
    if (i >= 0) return this.spare.splice(i, 1)[0];
    if (this.spare.length > 6) this.spare.length = 0; // left over from another resolution
                                                      // 別の解像度のときに残ったもの
    return new ArrayBuffer(bytes);
  }
}
