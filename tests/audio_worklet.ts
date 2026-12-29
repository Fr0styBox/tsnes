/** The audio thread's program (public/audio-worklet.js), started here with
 *  the few things that a browser would provide for it. */

import { readFileSync } from "node:fs";
import { expect } from "vitest";

interface Processor {
  process(inputs: unknown, outputs: Float32Array[][]): boolean;
  port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void };
}

/** `size`: pairs it has to deliver at a time. */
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
