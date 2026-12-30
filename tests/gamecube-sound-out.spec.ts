/**
 * The GameCube's sound on its way to the speaker, and the clock that it is
 * for the game (src/web/gamecube/sound-out.ts), with the real program of the
 * audio thread. Time is made up, so that it can stand still when we like.
 *
 * ゲームキューブの音がスピーカーに届くまでと、その音がゲームにとっての時計に
 * なる仕組み（src/web/gamecube/sound-out.ts）のテスト。オーディオスレッドでは
 * 本物のプログラムを動かす。時間は作り物なので、好きなときに止められる。
 */

import { describe, expect, it } from "vitest";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { AudioRing } from "../src/web/audio-ring";
import { SoundOut } from "../src/web/gamecube/sound-out";
import { startWorklet } from "./audio_worklet";

const RATE = 48000;
/** Pairs of samples that an audio thread has to deliver at a time.
 *  オーディオスレッドが 1 回に渡すサンプルの組（左右）の数。 */
const QUANTUM = 128;
/** Milliseconds. / ミリ秒。 */
const FIELD = 1000 / 59.94;

/** A game that makes a loud tone all the time, a speaker, and a clock.
 *  大きな音をずっと鳴らし続けるゲーム、スピーカー、時計。 */
class Room {
  /** Milliseconds. / ミリ秒。 */
  now = 0;
  /** True while nobody asks for samples, as when the phone rings.
   *  サンプルを要求するものがない間は true。電話がかかってきたときなどに
   *  起きる。 */
  silent = false;
  /** When the speaker last made a sound. / スピーカーから最後に音が出た時刻。 */
  heardAt = -Infinity;
  fields = 0;
  readonly ring = AudioRing.withRoomFor(16384);
  readonly out: SoundOut;
  private readonly worklet = startWorklet(this.ring.buffer, RATE, QUANTUM);
  private readonly dsp: { onSound: ((samples: Int16Array, count: number, from: number) => void) | null } = { onSound: null };
  /** When the next field should start. / 次のフィールドを始めるべき時刻。 */
  private due = 0;
  /** Up to when the speaker has asked for samples.
   *  スピーカーがどの時刻の分までサンプルを要求したか。 */
  private asked = 0;
  /** Pieces of sound that the game has made. / ゲームが作った音の断片の数。 */
  private pieces = 0;

  constructor() {
    this.out = new SoundOut({ dsp: this.dsp } as unknown as GameCube, this.ring.buffer, RATE);
  }

  /** Let time pass. The speaker asks for samples every 2.7 ms.
   *  時間を進める。スピーカーは 2.7 ms ごとにサンプルを要求する。 */
  pass(ms: number): void {
    this.now += ms;
    for (; this.asked < this.now; this.asked += (1000 * QUANTUM) / RATE) {
      if (this.silent) continue;
      if (this.worklet.play()[0].some((x) => Math.abs(x) > 0.1)) this.heardAt = this.asked;
    }
  }
  /** Emulate a field, which takes `ms`, and wait as game-worker.ts does.
   *  1 フィールドをエミュレートし（`ms` かかる）、game-worker.ts と同じように
   *  待つ。 */
  field(ms = 8): void {
    this.pass(ms);
    // 5 ms of sound at a time: 160 pairs at 32 kHz.
    // 音は 5 ms 分ずつ作る。32 kHz で 160 組になる。
    for (this.fields++; this.pieces * 5 < this.fields * FIELD; this.pieces++) this.dsp.onSound!(new Int16Array(320).fill(16000), 160, 32000);
    const next = this.out.next(this.now);
    this.due += FIELD;
    if (next === next) this.due = next;
    else if (this.now > this.due + 100) this.due = this.now;
    this.pass(Math.max(this.due - this.now, 0));
  }
  play(fields: number): void {
    for (let i = 0; i < fields; i++) this.field();
  }
  get isHeard(): boolean {
    return this.now - this.heardAt < 10;
  }
}

describe("sound as the game's clock", () => {
  it("runs evenly, without gaps, at the right speed", () => {
    const room = new Room();
    room.play(20);
    const { now } = room;
    room.play(600);
    expect(room.isHeard).toBe(true);
    expect(room.ring.gaps).toBe(0);
    expect((room.now - now) / 600).toBeCloseTo(FIELD, 1);
  });

  it("comes back after a delay, whenever that happens", () => {
    // After the first delay the audio thread waits until enough has
    // collected. The second one comes 0, 1, 2... fields into that.
    // 1 回目の遅れの後、オーディオスレッドは十分な量がたまるまで待つ。2 回目の
    // 遅れは、その 0、1、2…フィールド後に来る。
    for (const first of [60, 200, 2800]) for (const second of [100, 310, 2800]) for (let between = 0; between < 8; between++) {
      const room = new Room();
      room.play(100);
      room.field(first);
      room.play(between);
      room.field(second);
      room.play(12);
      const { gaps } = room.ring;
      const what = `${first} ms, ${between} fields, ${second} ms`;
      expect(room.isHeard, what).toBe(true);
      room.play(200);
      expect(room.isHeard, what).toBe(true);
      expect(room.ring.gaps, what).toBe(gaps);
    }
  });

  it("isn't needed: the game goes on while the sound is off, and joins it later", () => {
    const room = new Room();
    room.play(100);
    room.silent = true;
    const { now } = room;
    room.play(600);
    expect((room.now - now) / 600).toBeGreaterThan(0.95 * FIELD);
    expect((room.now - now) / 600).toBeLessThan(1.05 * FIELD);
    room.silent = false;
    room.play(12);
    expect(room.isHeard).toBe(true);
    const { gaps } = room.ring;
    room.play(300);
    expect(room.ring.gaps).toBe(gaps);
    // And what is seen and heard fit together again.
    // 見えるものと聞こえるものも、またそろっている。
    expect((1000 * room.ring.waiting) / RATE).toBeLessThan(70);
  });
});

describe("what the console sends to the speaker", () => {
  // Registers of the DMA for sound (hw/dsp.ts), the last with the number of blocks of 32 bytes.
  // 音声用 DMA のレジスタ（hw/dsp.ts）。最後のものには、32 バイトのブロックの数を入れる。
  const [HIGH, LOW, CONTROL] = [0x30, 0x32, 0x36];
  const PLAY = 0x8000;
  /** Counts the seconds of sound, and those of them that aren't silent.
   *  音の長さ（秒）と、そのうち無音でない部分の長さを数える。 */
  function listening(): { gc: GameCube; heard: { all: number; loud: number } } {
    const gc = new GameCube(Disc.none());
    gc.mem.writePhysical(0, 0x48000000); // b: the program jumps to itself forever / 自分自身に飛び続けるプログラム
    const heard = { all: 0, loud: 0 };
    gc.dsp.onSound = (samples, count, rate) => {
      heard.all += count / rate;
      heard.loud += samples.subarray(0, 2 * count).filter((x) => x).length / 2 / rate;
    };
    return { gc, heard };
  }
  const run = (gc: GameCube, fields: number): number => {
    for (let i = 0; i < fields; i++) gc.runField();
    return fields / gc.vi.fieldsPerSecond;
  };

  it("is silence as long as the field, if a program plays nothing", () => {
    // Without it, the page would order one field after another, waiting for sound that never
    // comes. The 240p Test Suite ran six times too fast.
    // これがないと、ページは来ることのない音を待って、次々とフィールドを依頼してしまう。
    // 240p Test Suite は 6 倍の速さで動いていた。
    const { gc, heard } = listening();
    const seconds = run(gc, 120);
    expect(heard.all).toBeCloseTo(seconds, 3);
    expect(heard.loud).toBe(0);
  });

  it("is the sound alone while there is some, and silence again after it", () => {
    const { gc, heard } = listening();
    for (let at = 0; at < 20 * 32; at += 4) gc.mem.writePhysical(0x10000 + at, 0x40004000);
    gc.dsp.write(HIGH, 1);
    gc.dsp.write(LOW, 0);
    gc.dsp.write(CONTROL, PLAY | 20); // 3.3 ms, again and again / 3.3 ms を繰り返す
    const playing = run(gc, 60);
    expect(heard.loud).toBe(heard.all);
    expect(Math.abs(heard.all - playing)).toBeLessThan(0.004); // a piece may be under way
                                                               // 再生中の区間が 1 つありうる
    gc.dsp.write(CONTROL, 0);
    const after = run(gc, 60);
    expect(Math.abs(heard.all - playing - after)).toBeLessThan(0.0001);
    expect(heard.loud).toBeLessThan(playing + 0.004);
  });
});
