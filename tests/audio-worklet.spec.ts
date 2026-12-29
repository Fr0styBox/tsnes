/** The audio thread's program, run here with the few things that a browser
 *  would provide for it. */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AudioRing } from "../src/web/audio-ring";

interface Processor {
  process(inputs: unknown, outputs: Float32Array[][]): boolean;
  port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void };
}

function start(sab?: SharedArrayBuffer): { play: () => [number[], number[]]; post: (data: unknown) => void; posted: unknown[] } {
  const posted: unknown[] = [];
  let made: (new (o: object) => Processor) | null = null;
  class Base {
    port = { onmessage: () => {}, postMessage: (m: unknown) => void posted.push(m) };
  }
  const code = readFileSync(new URL("../public/audio-worklet.js", import.meta.url), "utf8");
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", code)(
    Base, (_: string, c: typeof made) => (made = c), 1000, // Hz: 40 pairs have to be waiting
  );
  const processor = new made!({ processorOptions: { sab } });
  return {
    posted,
    post: (data) => processor.port.onmessage({ data }),
    play: () => {
      const out = [new Float32Array(8), new Float32Array(8)];
      expect(processor.process([], [out])).toBe(true);
      return [[...out[0]], [...out[1]]];
    },
  };
}

/** Left counts up, right counts down. */
const pairs = (from: number, n: number): Float32Array =>
  Float32Array.from({ length: 2 * n }, (_, i) => (i % 2 ? -1 : 1) * (from + (i >> 1)));
const count = (from: number, n = 8): number[] => Array.from({ length: n }, (_, i) => from + i);
const silence = new Array<number>(8).fill(0);

describe("audio worklet", () => {
  it("plays both channels from the ring, and counts gaps", () => {
    const ring = AudioRing.withRoomFor(64);
    const { play } = start(ring.buffer);
    ring.push(pairs(1, 30), 30);
    expect(play()).toEqual([silence, silence]); // too little to start with
    ring.push(pairs(31, 18), 18);
    for (let i = 0; i < 6; i++) expect(play()).toEqual([count(1 + 8 * i), count(1 + 8 * i).map((v) => -v)]);
    expect(ring.gaps).toBe(0);
    expect(play()).toEqual([silence, silence]);
    expect(ring.gaps).toBe(1);
    // Around the end of the ring.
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
