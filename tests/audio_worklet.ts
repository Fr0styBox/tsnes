/** The audio thread's program (public/audio-worklet.js), started here with
 *  the few things that a browser would provide for it: a class to extend, a
 *  function to register its own with, and the sample rate.
 *  音声スレッドのプログラム（public/audio-worklet.js）を、ここで起動する。
 *  ブラウザなら用意してくれる、継承元のクラス、自分のクラスを登録する関数、
 *  サンプリング周波数だけを代わりに渡す。 */

import { readFileSync } from "node:fs";
import { expect } from "vitest";

interface Processor {
  process(inputs: unknown, outputs: Float32Array[][]): boolean;
  port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void };
}

/** `sab`: the ring that it shares with whoever makes the sound; without one,
 *  it gets the sound by message (`post`). `size`: pairs it has to deliver at a
 *  time. `play` lets it do that once, and returns left and right. `posted` has
 *  the messages it sent.
 *  `sab`: 音を作る側と共有するリング。なければ、音はメッセージ（`post`）で
 *  受け取る。`size`: 1 回に渡さなければならない組の数。`play` はそれを 1 回さ
 *  せ、左と右を返す。`posted` には、プログラムが送ったメッセージが入る。 */
export function startWorklet(sab?: SharedArrayBuffer, sampleRate = 1000, size = 8): { play: () => [number[], number[]]; post: (data: unknown) => void; posted: unknown[] } {
  const posted: unknown[] = [];
  let made: (new (o: object) => Processor) | null = null;
  class Base {
    port = { onmessage: () => {}, postMessage: (m: unknown) => void posted.push(m) };
  }
  const code = readFileSync(new URL("../public/audio-worklet.js", import.meta.url), "utf8");
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", code)(
    Base, (_: string, c: typeof made) => (made = c), sampleRate,
  );
  const processor = new made!({ processorOptions: { sab } });
  return {
    posted,
    post: (data) => processor.port.onmessage({ data }),
    play: () => {
      const out = [new Float32Array(size), new Float32Array(size)];
      expect(processor.process([], [out])).toBe(true);
      return [[...out[0]], [...out[1]]];
    },
  };
}
