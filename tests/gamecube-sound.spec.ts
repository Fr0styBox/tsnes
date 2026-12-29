/**
 * The GameCube's sound (src/cores/gamecube/sound/), compared with what the
 * original program does. See ax_golden.ts for how that's known.
 *
 * ゲームキューブの音（src/cores/gamecube/sound/）を、本来のプログラムの動作と
 * 比較する。その動作をどうやって知ったかは ax_golden.ts を参照。
 */

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { RateConverter } from "../src/cores/gamecube/sound/rate";
import { axGolden, playCases, soundOf, sumOf } from "./ax_golden";

const golden = axGolden();
const file = readFileSync(new URL("./gamecube-ax-golden.bin", import.meta.url));
const { cases } = golden;
const results = playCases(golden);

test("AX mixes voices exactly as the original", () => {
  const wrong = cases.filter((c, i) => !c.filtered && sumOf(c, results[i]) !== file.readUInt32LE(4 * i));
  expect(wrong.map((c) => c.name)).toEqual([]);
  expect(cases.filter((c) => !c.filtered).length).toBeGreaterThan(100);
});

test("voices that go through the filters sound nearly the same", () => {
  // The voices are noise, which is hard for a filter. Real sounds have less
  // at the top, where the tables differ, and come out much closer.
  // ここで使うボイスはノイズで、フィルタには難しい入力になる。実際の音は、表の
  // 違いが現れる高い音域の成分が少ないので、結果はずっと近くなる。
  let at = 4 * cases.length;
  cases.forEach((c, i) => {
    if (!c.filtered) return;
    const ours = soundOf(results[i]);
    let [difference, loudness] = [0, 0];
    for (let k = 0; k < ours.length; k++, at += 2) {
      const theirs = file.readInt16LE(at);
      difference += (ours[k] - theirs) ** 2;
      loudness += theirs ** 2;
    }
    const decibels = 10 * Math.log10((difference + 1) / (loudness + 1));
    if (process.env.SHOW) console.log(c.name, decibels.toFixed(1));
    expect(decibels, c.name).toBeLessThan(-30);
  });
  expect(at).toBe(file.length);
});

test("changing the rate keeps tones, and doesn't invent others", () => {
  for (const [from, to] of [[32000, 48000], [32000, 44100], [48000, 48000], [48000, 44100]]) {
    const converter = new RateConverter();
    const tone = (rate: number, i: number): number => Math.sin((2 * Math.PI * 3000 * i) / rate);
    const out: number[] = [];
    const seconds = 0.5;
    // In pieces of all sizes, as if it were a game's.
    // 実際のゲームのように、いろいろな大きさに分けて渡す。
    for (let done = 0, size = 1; done < from * seconds; done += size, size = (size * 7) % 331) {
      const piece = new Int16Array(2 * size);
      for (let i = 0; i < size; i++) {
        piece[2 * i] = Math.round(20000 * tone(from, done + i));
        piece[2 * i + 1] = 12345; // the right side: just a level / 右側: 一定の値だけ
      }
      const n = converter.convert(piece, size, from, to);
      out.push(...converter.out.subarray(0, 2 * n));
    }
    expect(out.length / 2 / to).toBeCloseTo(seconds, 1);
    // The best sine wave for what came out, and what else is in there.
    // 出力に最もよく合う正弦波と、それ以外に含まれている成分を求める。
    const [start, n] = [200, 20 * (to / 100)];
    let [sine, cosine] = [0, 0];
    const phase = (i: number): number => (2 * Math.PI * 3000 * i) / to;
    for (let i = 0; i < n; i++) {
      sine += (2 / n) * out[2 * (start + i)] * Math.sin(phase(i));
      cosine += (2 / n) * out[2 * (start + i)] * Math.cos(phase(i));
    }
    let rest = 0;
    for (let i = 0; i < n; i++) {
      rest += (out[2 * (start + i)] - sine * Math.sin(phase(i)) - cosine * Math.cos(phase(i))) ** 2 / n;
      expect(out[2 * (start + i) + 1]).toBeCloseTo(12345 / 32768, 5);
    }
    const loudness = Math.hypot(sine, cosine);
    expect(loudness, `${from} to ${to}`).toBeCloseTo(20000 / 32768, 2);
    expect(10 * Math.log10(rest / (loudness ** 2 / 2)), `${from} to ${to}`).toBeLessThan(-70);
  }
});
