/**
 * TAS movie verification: a recorded session — including a mid-stream
 * re-record — must replay bit-identically from power-on, and the FM2
 * text round-trip must be lossless.
 */

import { describe, expect, it } from "vitest";
import { Button } from "../src/cores/nes/controller";
import { exportFm2, importFm2, Movie, MovieSession } from "../src/cores/shared/movie";
import type { Nes } from "../src/cores/nes/nes";
import { haveRom, loadNes } from "./helpers";

const ROM = "nes-test-roms/mmc3_test/4-scanline_timing.nes";

function hashFrame(nes: Nes): number {
  const fb = nes.framebuffer;
  let h = 0x811c9dc5;
  for (let i = 0; i < fb.length; i++) {
    h ^= fb[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function liveInput(frame: number): number {
  if (frame % 5 === 0) return Button.A;
  if (frame % 13 === 0) return Button.Start | Button.Down;
  if (frame % 3 === 0) return Button.Left | Button.B;
  return 0;
}

describe.skipIf(!haveRom(ROM))("TAS movies", () => {
  it("records (with a re-record) and replays bit-identically", () => {
    // ---- record a session the way the host does ----
    const rec = loadNes(ROM);
    const session = new MovieSession();
    session.startRecording({ romFilename: "test" });

    const step = (nes: Nes, p1: number) => {
      nes.setButtons(0, p1);
      nes.runFrame();
    };

    for (let f = 0; f < 60; f++) step(rec, session.record(liveInput(f), 0).p1);

    // Bookmark, push on 30 more frames, then re-record from the bookmark
    // with different input — exactly the TAS workflow.
    const bookmark = { state: rec.saveState(), frame: session.frameIndex };
    for (let f = 60; f < 90; f++)
      step(rec, session.record(liveInput(f), 0).p1);

    rec.loadState(bookmark.state);
    session.rewindTo(bookmark.frame);
    expect(session.movie.meta.rerecordCount).toBe(1);
    expect(session.movie.length).toBe(60);

    for (let f = 60; f < 150; f++)
      step(rec, session.record(liveInput(f * 7 + 3), 0).p1);

    const recordedHash = hashFrame(rec);
    const movie = session.movie;
    expect(movie.length).toBe(150);

    // ---- replay against a brand-new console ----
    const play = loadNes(ROM);
    const playback = new MovieSession();
    playback.startPlayback(movie);
    for (;;) {
      const rec2 = playback.play();
      if (!rec2) break;
      step(play, rec2.p1);
    }
    expect(hashFrame(play)).toBe(recordedHash);
    expect(Buffer.from(play.saveState()).equals(Buffer.from(rec.saveState()))).toBe(
      true,
    );
  });

  it("FM2 export/import round-trips", () => {
    const movie = new Movie();
    movie.meta.romFilename = "smb";
    movie.meta.rerecordCount = 42;
    movie.meta.romChecksumMd5 = "base64:abcdefghijklmnopqstuv==";
    for (let f = 0; f < 200; f++) {
      movie.setFrame(f, (f * 37) & 0xff, (f * 11) & 0xff, f === 50 ? 1 : 0);
    }

    const text = exportFm2(movie);
    expect(text).toContain("version 3");
    expect(text).toContain("rerecordCount 42");

    const back = importFm2(text);
    expect(back.length).toBe(200);
    expect(back.meta.rerecordCount).toBe(42);
    expect([...back.p1]).toEqual([...movie.p1]);
    expect([...back.p2]).toEqual([...movie.p2]);
    expect(back.commands.get(50)).toBe(1);
    expect(back.commands.size).toBe(1);
  });

  it("FM2 button columns encode RLDUTSBA", () => {
    const movie = new Movie();
    movie.setFrame(0, Button.A | Button.Right, Button.Up | Button.Select);
    const line = exportFm2(movie)
      .split("\n")
      .find((l) => l.startsWith("|"))!;
    expect(line).toBe("|0|R......A|...U.S..||");
  });
});
