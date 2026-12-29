/**
 * Determinism of the N64 core, and the features it shares with the others. The
 * checks are the same as for the NES and SNES: fresh runs are identical, a
 * savestate leads to exactly the same future, and a movie keeps the packed
 * analog stick when it is written to a file and read back. They run on krom's
 * InputCPU ROM, where scripted input (buttons and stick) goes through the
 * joybus and changes the picture.
 *
 * N64 コアの決定性と、ほかのコアと共通の機能を調べる。項目は NES や SNES と
 * 同じ。最初から 2 回動かした結果が同じになること、ステートセーブから続けても
 * 同じ結果になること、ムービーをファイルに書いて読み戻しても、まとめて格納した
 * スティックの値が残ること。krom の InputCPU ROM を使うので、決められた入力
 * （ボタンとスティック）が joybus を通り、画面を変える。
 */

import { describe, expect, it } from "vitest";
import type { Machine } from "../src/cores/machine";
import { describeHardware, parseHardware } from "../src/cores/n64/library";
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

/** Scripted input, including a sweep of the analog stick. The word must survive
 *  recording and replay bit for bit. InputCPU's picture only follows the D-pad,
 *  so the script always presses it: without that, every frame is identical and
 *  the comparisons below prove nothing.
 *  決められた入力。スティックも端から端まで動かす。この値は、記録と再生を経ても
 *  1 ビットも変わってはならない。InputCPU の画面は十字ボタンにしか反応しない
 *  ので、常にどこかを押している。押さないとどのフレームも同じになり、下の比較は
 *  何の証明にもならない。 */
function scripted(frame: number): number {
  const dpad = [N64Button.Up, N64Button.Left, N64Button.Down | N64Button.Left, N64Button.Right];
  const buttons =
    dpad[(frame >> 2) & 3] |
    (frame % 7 === 0 ? N64Button.A | N64Button.Z : frame % 5 === 0 ? N64Button.Start | N64Button.CLeft : 0);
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
    const frames = runFrames(a, 0, 60);
    expect(frames).toEqual(runFrames(b, 0, 60));
    expect(new Set(frames).size, "input never changed the picture").toBeGreaterThan(2);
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
    const recorded: number[] = [];
    const session = new MovieSession();
    session.startRecording({ romFilename: "test" });
    for (let f = 0; f < 60; f++) {
      session.record([scripted(f)]);
      rec.setButtons(0, scripted(f));
      rec.runFrame();
      recorded.push(hashFrame(rec));
      expect(session.movie.pads[0][f], "recorded word").toBe(scripted(f));
    }

    const play = loadN64(ROM);
    const replayed: number[] = [];
    const playback = new MovieSession();
    playback.startPlayback(session.movie);
    for (;;) {
      const r = playback.play();
      if (!r) break;
      play.setButtons(0, r.pads[0]);
      play.runFrame();
      replayed.push(hashFrame(play));
    }
    // Every frame, not just the last: the picture has to follow the pad.
    // 最後だけでなく全フレームを比べる。画面はパッドに反応しなければならない。
    expect(replayed).toEqual(recorded);
    expect(new Set(recorded).size, "input never changed the picture").toBeGreaterThan(2);
  });

  it(".tsm movies round-trip full 32-bit pad words (stick Y sign bit)", () => {
    const movie = new Movie();
    movie.meta.romFilename = "n64test";
    for (let f = 0; f < 40; f++) {
      movie.setFrame(f, [packPad(N64Button.A, -84, -84), scripted(f)]);
    }
    const text = exportTsm(movie, "n64");
    expect(text.split("\n").at(-2)!.split("|")).toHaveLength(5); // as it always was / 以前と同じ形
    const back = importTsm(text);
    expect(back.system).toBe("n64");
    expect(back.movie.length).toBe(40);
    // Against the source words, so truncation on the way in fails too.
    // 元の値と比べるので、書き出すときに切り捨てが起きても失敗する。
    for (let f = 0; f < 40; f++) {
      expect(back.movie.pads[0][f]).toBe(packPad(N64Button.A, -84, -84));
      expect(back.movie.pads[1][f]).toBe(scripted(f));
    }
  });
});

describe("N64 movie files", () => {
  it("have room for four players and the hardware", () => {
    const movie = new Movie();
    movie.meta.hardware = describeHardware({ save: "sram", paks: ["rumble", "controller", "none", "none"] });
    for (let f = 0; f < 5; f++) movie.setFrame(f, [f, 0, 0, f === 3 ? packPad(N64Button.B, 5, -84) : 0]);
    const { movie: back } = importTsm(exportTsm(movie, "n64"));
    expect(back.pads).toEqual(movie.pads);
    expect(parseHardware(back.meta.hardware!)).toEqual({ save: "sram", paks: ["rumble", "controller", "none", "none"] });
  });

  it("from before are still read", () => {
    const { movie } = importTsm("tsm 1\nsystem n64\nrerecordCount 1\nromFilename x\n|0|8000|ab540000|\n|1|0000|0000|\n");
    expect(movie.pads).toEqual([[0x8000, 0], [0xab540000, 0], [0, 0], [0, 0]]);
    expect(movie.commands.get(1)).toBe(1);
    expect(movie.meta.hardware).toBeUndefined();
  });
});

// Most of what a game's CPU executes are idle loops, so skipping them saves
// more time than anything else. It is only acceptable if nobody can tell the
// difference. Between them, these ROMs wait for the beam, for interrupts and
// for the pad.
// ゲームの CPU が実行するものの大半は待ちループなので、これを飛ばすのが最も時間
// の節約になる。ただし、結果に違いが出ないことが条件になる。ここにある ROM は、
// 走査位置、割り込み、パッドのいずれかを待つ。
describe("N64 idle skipping", () => {
  const roms = [
    ROM,
    "Interrupt/VI/InterruptVI.N64",
    "N64NICCC/N64NICCC.N64",
    "RSPTest/XBUS/RSPXBUSRDP.N64",
    "CPUTest/CP0/COP0Cause/COP0Cause.N64",
  ].filter(haveN64Rom);
  it.each(roms)("%s: identical state with and without", (rel) => {
    const skip = loadN64(rel);
    const full = loadN64(rel);
    full.cpu.idleSkipping = false;
    for (let f = 0; f < 30; f++) {
      for (const m of [skip, full]) {
        m.setButtons(0, scripted(f));
        m.runFrame();
      }
      if (f % 10 === 9) {
        expect(Buffer.from(skip.saveState()).equals(Buffer.from(full.saveState())), `frame ${f}`).toBe(true);
      }
    }
  });
});

// Which engine runs the RSP depends on the browser, and a movie or state
// made with one has to work with the other. n64-rsp-jit.spec.ts compares
// them instruction by instruction; this is the machine as a whole.
// RSP をどちらのエンジンで動かすかはブラウザによって変わる。片方で作った
// ムービーやステートは、もう片方でも使えなければならない。命令ごとの比較は
// n64-rsp-jit.spec.ts にあり、ここでは本体全体を比べる。
describe("N64 RSP recompiler", () => {
  const roms = ["N64NICCC/N64NICCC.N64", "RSPTest/XBUS/RSPXBUSRDP.N64", ROM].filter(haveN64Rom);
  it.each(roms)("%s: identical states, interchangeable with the interpreter's", (rel) => {
    const jit = loadN64(rel);
    const plain = loadN64(rel);
    expect(jit.bus.rsp.jit).not.toBeNull();
    plain.bus.rsp.jit = null;
    const same = (): boolean => Buffer.from(jit.saveState()).equals(Buffer.from(plain.saveState()));
    for (let f = 0; f < 30; f++) {
      expect(hashFrame(jit), `frame ${f}`).toBe(hashFrame(plain));
      runFrames(jit, f, 1);
      runFrames(plain, f, 1);
      expect(same(), `state after frame ${f}`).toBe(true);
    }
    // Swap states: each engine carries on from the other's.
    // ステートを交換し、それぞれのエンジンが相手のステートから続ける。
    const [a, b] = [jit.saveState(), plain.saveState()];
    jit.loadState(b);
    plain.loadState(a);
    expect(runFrames(jit, 30, 15)).toEqual(runFrames(plain, 30, 15));
    expect(same(), "state after swapping").toBe(true);
  });
});
