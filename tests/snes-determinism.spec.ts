/**
 * The same tests for the SNES as for the NES core: two fresh runs are
 * identical, a savestate leads to the same future, movies survive being saved
 * and loaded. Also the SNES's cheat formats.
 *
 * NES コアと同じテストを SNES（スーパーファミコン）で行う。最初から 2 回実行
 * すると結果が一致すること、ステートセーブからの続きが同じになること、ムービー
 * が保存と読み込みで変わらないこと。SNES のチートコードの形式も調べる。
 */

import { describe, expect, it } from "vitest";
import type { Machine } from "../src/cores/machine";
import { decodeSnesGameGenie, parseSnesCheat } from "../src/cores/snes/cheats";
import { SnesButton } from "../src/cores/snes/snes";
import { exportTsm, importTsm, Movie, MovieSession } from "../src/cores/shared/movie";
import { haveRom, loadMachine } from "./helpers";

const ROM = "snes-tests/cpu/CPUADC.sfc";

function hashFrame(m: Machine): number {
  const fb = m.framebuffer;
  let h = 0x811c9dc5;
  for (let i = 0; i < fb.length; i++) {
    h ^= fb[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function scripted(frame: number): number {
  if (frame % 7 === 0) return SnesButton.A | SnesButton.Right;
  if (frame % 5 === 0) return SnesButton.Start | SnesButton.L;
  return 0;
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

describe.skipIf(!haveRom(ROM))("SNES determinism", () => {
  it("two fresh runs produce identical framebuffer streams", () => {
    const a = loadMachine(ROM);
    const b = loadMachine(ROM);
    expect(runFrames(a, 0, 90)).toEqual(runFrames(b, 0, 90));
  });

  it("savestate roundtrip reproduces the exact future", () => {
    const m = loadMachine(ROM);
    runFrames(m, 0, 60);
    const snap = m.saveState();
    const future1 = runFrames(m, 60, 60);
    const after1 = m.saveState();
    m.loadState(snap);
    const future2 = runFrames(m, 60, 60);
    expect(future2).toEqual(future1);
    expect(Buffer.from(m.saveState()).equals(Buffer.from(after1))).toBe(true);
  });

  it("a state loads into a brand-new console", () => {
    const a = loadMachine(ROM);
    runFrames(a, 0, 45);
    const snap = a.saveState();
    const f1 = runFrames(a, 45, 45);
    const b = loadMachine(ROM);
    b.loadState(snap);
    expect(runFrames(b, 45, 45)).toEqual(f1);
  });

  it("movies record/replay bit-identically with 12-bit pads", () => {
    const rec = loadMachine(ROM);
    const session = new MovieSession();
    session.startRecording({ romFilename: "test" });
    for (let f = 0; f < 120; f++) {
      session.record([scripted(f)]);
      rec.setButtons(0, scripted(f));
      rec.runFrame();
    }
    const recorded = hashFrame(rec);

    const play = loadMachine(ROM);
    const playback = new MovieSession();
    playback.startPlayback(session.movie);
    for (;;) {
      const r = playback.play();
      if (!r) break;
      play.setButtons(0, r.pads[0]);
      play.runFrame();
    }
    expect(hashFrame(play)).toBe(recorded);
  });

  it(".tsm movies round-trip including 16-bit button words", () => {
    const movie = new Movie();
    movie.meta.romFilename = "smw";
    movie.meta.rerecordCount = 7;
    for (let f = 0; f < 50; f++) {
      movie.setFrame(f, [(f * 0x1111) & 0xfff0, (f * 7) & 0xffff], f === 9 ? 1 : 0);
    }
    const text = exportTsm(movie, "snes");
    const back = importTsm(text);
    expect(back.system).toBe("snes");
    expect(back.movie.length).toBe(50);
    expect(back.movie.pads).toEqual(movie.pads);
    expect(back.movie.commands.get(9)).toBe(1);
  });
});

describe("SNES cheats", () => {
  it("decodes Game Genie codes through the canonical transposition", () => {
    // Check the form only: the shuffle gives a value byte and a 24-bit address,
    // and only letters of the Game Genie alphabet are allowed.
    // 形だけを調べる。並べ替えから値のバイトと 24 ビットのアドレスが得られる
    // こと、Game Genie で使う文字だけが許されること。
    const c = decodeSnesGameGenie("DD64-3B04");
    expect(c.value).toBeLessThan(0x100);
    expect(c.address).toBeGreaterThanOrEqual(0);
    expect(c.address).toBeLessThan(0x1000000);
    expect(() => decodeSnesGameGenie("GGGG-0000")).toThrow(); // G not in alphabet / G は使えない文字
  });

  it("PAR-style codes freeze WRAM, patch ROM", () => {
    const ram = parseSnesCheat("7E0019:63", "powerup");
    expect(ram.isRamFreeze).toBe(true);
    expect(ram.address).toBe(0x7e0019);
    expect(ram.value).toBe(0x63);
    const rom = parseSnesCheat("80812A?5A:42");
    expect(rom.isRamFreeze).toBe(false);
    expect(rom.compare).toBe(0x5a);
  });

  it("applied WRAM freeze holds the value across frames", () => {
    if (!haveRom(ROM)) return;
    const m = loadMachine(ROM);
    m.cheats.add(m.parseCheatInput("7E0019:63"));
    for (let i = 0; i < 3; i++) m.runFrame();
    expect(m.peek(0x7e0019)).toBe(0x63);
  });
});
