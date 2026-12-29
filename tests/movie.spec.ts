/**
 * Tests for TAS movies. A recorded session, with a re-record in the middle,
 * must replay identically from power-on, bit for bit, and nothing may get lost
 * when it is written as FM2 text and read back.
 *
 * TAS ムービーのテスト。途中に録り直しを含む記録を電源投入から再生し、1 ビット
 * の違いもなく同じ結果になることを確かめる。FM2 形式の文字列に書き出して読み戻
 * しても、何も失われてはならない。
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
    // ---- record a session the way the host does / ホストと同じ方法で記録する ---
    const rec = loadNes(ROM);
    const session = new MovieSession();
    session.startRecording({ romFilename: "test" });

    const step = (nes: Nes, p1: number) => {
      nes.setButtons(0, p1);
      nes.runFrame();
    };

    const record = (input: number) => {
      session.record([input, 0]);
      step(rec, input);
    };
    for (let f = 0; f < 60; f++) record(liveInput(f));

    // Make a savestate, record 30 more frames, then go back to the savestate
    // and record again with different input, as one does when making a TAS.
    // ステートセーブを作り、さらに 30 フレーム記録してからそこに戻り、違う入力
    // で録り直す。TAS を作るときの普通の手順。
    const bookmark = { state: rec.saveState(), frame: session.frameIndex };
    for (let f = 60; f < 90; f++) record(liveInput(f));

    rec.loadState(bookmark.state);
    session.rewindTo(bookmark.frame);
    expect(session.movie.meta.rerecordCount).toBe(1);
    expect(session.movie.length).toBe(60);

    for (let f = 60; f < 150; f++) record(liveInput(f * 7 + 3));

    const recordedHash = hashFrame(rec);
    const movie = session.movie;
    expect(movie.length).toBe(150);

    // ---- replay against a brand-new console / 新しい本体で再生する ---
    const play = loadNes(ROM);
    const playback = new MovieSession();
    playback.startPlayback(movie);
    for (;;) {
      const rec2 = playback.play();
      if (!rec2) break;
      step(play, rec2.pads[0]);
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
      movie.setFrame(f, [(f * 37) & 0xff, (f * 11) & 0xff], f === 50 ? 1 : 0);
    }

    const text = exportFm2(movie);
    expect(text).toContain("version 3");
    expect(text).toContain("rerecordCount 42");

    const back = importFm2(text);
    expect(back.length).toBe(200);
    expect(back.meta.rerecordCount).toBe(42);
    expect(back.pads).toEqual(movie.pads);
    expect(back.commands.get(50)).toBe(1);
    expect(back.commands.size).toBe(1);
  });

  it("FM2 button columns encode RLDUTSBA", () => {
    const movie = new Movie();
    movie.setFrame(0, [Button.A | Button.Right, Button.Up | Button.Select]);
    const line = exportFm2(movie)
      .split("\n")
      .find((l) => l.startsWith("|"))!;
    expect(line).toBe("|0|R......A|...U.S..||");
  });
});
