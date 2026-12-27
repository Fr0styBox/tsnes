/**
 * N64 determinism & feature-parity specs — the same tripwires the NES
 * and SNES cores live under: identical fresh runs, savestate
 * exact-future, movie round-trip carrying the packed analog stick.
 * Runs on krom's InputCPU ROM so scripted pad input (buttons + stick)
 * actually flows through the joybus and changes the picture.
 */

import { describe, expect, it } from "vitest";
import type { Machine } from "../src/cores/machine";
import { N64Button, packPad } from "../src/cores/n64/n64";
import { exportTsm, importTsm, Movie, MovieSession } from "../src/cores/shared/movie";
import { haveN64Rom, loadN64 } from "./n64_helpers";

const ROM = "Input/CPU/InputCPU.N64";

function hashFrame(m: Machine): number {
  const fb = m.framebuffer;
  let h = 0x811c9dc5;
  for (let i = 0; i < fb.length; i++) {
    h ^= fb[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Scripted input incl. an analog stick sweep — the word must survive
 *  recording/replay bit-exactly. */
function scripted(frame: number): number {
  const buttons =
    frame % 7 === 0 ? N64Button.A | N64Button.Z : frame % 5 === 0 ? N64Button.Start | N64Button.CLeft : 0;
  return packPad(buttons, ((frame * 13) % 169) - 84, 84 - ((frame * 7) % 169));
}

function runFrames(m: Machine, from: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    m.setButtons(0, scripted(from + i));
    m.runFrame();
    out.push(hashFrame(m));
  }
  return out;
}

describe.skipIf(!haveN64Rom(ROM))("N64 determinism", () => {
  it("two fresh runs produce identical framebuffer streams", () => {
    const a = loadN64(ROM);
    const b = loadN64(ROM);
    expect(runFrames(a, 0, 60)).toEqual(runFrames(b, 0, 60));
  });

  it("savestate roundtrip reproduces the exact future", () => {
    const m = loadN64(ROM);
    runFrames(m, 0, 30);
    const snap = m.saveState();
    const future1 = runFrames(m, 30, 30);
    const after1 = m.saveState();
    m.loadState(snap);
    const future2 = runFrames(m, 30, 30);
    expect(future2).toEqual(future1);
    expect(Buffer.from(m.saveState()).equals(Buffer.from(after1))).toBe(true);
  });

  it("a state loads into a brand-new console", () => {
    const a = loadN64(ROM);
    runFrames(a, 0, 25);
    const snap = a.saveState();
    const f1 = runFrames(a, 25, 25);
    const b = loadN64(ROM);
    b.loadState(snap);
    expect(runFrames(b, 25, 25)).toEqual(f1);
  });

  it("movies record/replay bit-identically with packed analog words", () => {
    const rec = loadN64(ROM);
    const session = new MovieSession();
    session.startRecording({ romFilename: "test" });
    for (let f = 0; f < 60; f++) {
      const { p1 } = session.record(scripted(f), 0);
      rec.setButtons(0, p1);
      rec.runFrame();
    }
    const recorded = hashFrame(rec);

    const play = loadN64(ROM);
    const playback = new MovieSession();
    playback.startPlayback(session.movie);
    for (;;) {
      const r = playback.play();
      if (!r) break;
      play.setButtons(0, r.p1);
      play.runFrame();
    }
    expect(hashFrame(play)).toBe(recorded);
  });

  it(".tsm movies round-trip full 32-bit pad words (stick Y sign bit)", () => {
    const movie = new Movie();
    movie.meta.romFilename = "n64test";
    for (let f = 0; f < 40; f++) {
      movie.setFrame(f, packPad(N64Button.A, -84, -84), scripted(f), 0);
    }
    const text = exportTsm(movie, "n64");
    const back = importTsm(text);
    expect(back.system).toBe("n64");
    expect(back.movie.length).toBe(40);
    expect([...back.movie.p1]).toEqual([...movie.p1]);
    expect([...back.movie.p2]).toEqual([...movie.p2]);
  });
});
