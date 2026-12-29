/** The audio thread's program, see audio_worklet.ts. Its sample rate is 1000 Hz
 *  here, so that 40 pairs have to be waiting before it starts.
 *  音声スレッドのプログラムのテスト。audio_worklet.ts を参照。ここでは
 *  サンプリング周波数を 1000 Hz にしてあるので、40 組たまるまで再生が始まら
 *  ない。 */

import { describe, expect, it } from "vitest";
import { AudioRing } from "../src/web/audio-ring";
import { startWorklet as start } from "./audio_worklet";

/** Left counts up, right counts down. / 左は 1 ずつ増え、右は 1 ずつ減る。 */
const pairs = (from: number, n: number): Float32Array =>
  Float32Array.from({ length: 2 * n }, (_, i) => (i % 2 ? -1 : 1) * (from + (i >> 1)));
const count = (from: number, n = 8): number[] => Array.from({ length: n }, (_, i) => from + i);
const silence = new Array<number>(8).fill(0);

describe("audio worklet", () => {
  it("plays both channels from the ring, and counts gaps", () => {
    const ring = AudioRing.withRoomFor(64);
    const { play } = start(ring.buffer);
    ring.push(pairs(1, 30), 30);
    expect(play()).toEqual([silence, silence]); // too little to start with / 始めるにはまだ少ない
    ring.push(pairs(31, 18), 18);
    for (let i = 0; i < 6; i++) expect(play()).toEqual([count(1 + 8 * i), count(1 + 8 * i).map((v) => -v)]);
    expect(ring.gaps).toBe(0);
    expect(play()).toEqual([silence, silence]);
    expect(ring.gaps).toBe(1);
    // Around the end of the ring.
    // リングの終わりをまたぐ場合。
    ring.push(pairs(100, 20), 20);
    expect(play()[1]).toEqual(count(100).map((v) => -v));
    expect(play()[0]).toEqual(count(108));
  });

  it("plays both channels from messages, across their borders", () => {
    const { play, post, posted } = start();
    post(pairs(1, 5));
    post(pairs(6, 6));
    expect(play()).toEqual([count(1), count(1).map((v) => -v)]);
    expect(play()[0]).toEqual([9, 10, 11, 0, 0, 0, 0, 0]);
    expect(posted).toEqual(["gap"]);
  });
});
