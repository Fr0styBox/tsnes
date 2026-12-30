/**
 * Save states and movies of the GameCube: going back to an earlier moment, and starting
 * from power-on, always with the same result.
 *
 * The program here mixes everything that could differ into one number, over and over: the
 * time, the first controller, and what it wrote to memory before. If anything is missing in
 * a state, the numbers go apart. (Whole games were compared in the same way, see the core's
 * README. But those can't be in this repository.)
 *
 * What only the graphics chip has is another matter: tested here is that it's asked for at
 * the right moment. Whether the images are right shows only in a browser.
 *
 * ゲームキューブのステートセーブとムービーのテスト。前の時点に戻っても、電源投入から始めて
 * も、結果はいつも同じでなければならない。
 *
 * ここで使うプログラムは、違いが出うるものをすべて 1 つの数に混ぜ込み続ける。時刻、1 つ目
 * のコントローラー、前にメモリに書いた値。ステートに足りないものがあれば、数が食い違う。
 * （ゲーム全体も同じ方法で比べた。コアの README を参照。ただし、ゲームはこのリポジトリには
 * 置けない。）
 *
 * グラフィックスチップだけが持つものは、また別の話になる。ここで調べるのは、それを正しい
 * タイミングで求めているかどうか。画像が正しいかどうかは、ブラウザでなければわからない。
 */

import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import * as A from "../src/cores/gamecube/bench/asm";
import { bootProgram, looksLikeProgram, prepareForMovie } from "../src/cores/gamecube/boot";
import { Disc } from "../src/cores/gamecube/disc";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { PictureMaker } from "../src/cores/gamecube/gx/picture";
import { GcButton } from "../src/cores/gamecube/pad";
import { exportTsm, importTsm, Movie, MovieSession } from "../src/cores/shared/movie";
import { pack, unpack } from "../src/web/gamecube/pack";
import { Session } from "../src/web/gamecube/session";

const START = 0x80004000;
/** Where the program writes its numbers, and how many there are before it begins anew.
 *  プログラムが数を書く場所と、先頭に戻るまでの個数。 */
const [NUMBERS, COUNT] = [0x10000, 1024];

const mtmsr = (s: number): number => A.xform(31, s, 0, 0, 146);
/** r3: hardware, r5: address in the table, r6: the number, r9: a factor. After each number, the
 *  processor sleeps until the decrementer wakes it up, or a field would take too long here.
 *  r3 はハードウェア、r5 は表の中の位置、r6 は数、r9 は掛ける値。1 つ書くたびに、プロセッサは
 *  デクリメンタに起こされるまで眠る。そうしないと、1 フィールドに時間がかかりすぎる。 */
const mixer = (factor: number): Uint8Array => {
  const code = [
    A.lis(3, 0xcc00), A.lis(7, 0xf7), A.ori(7, 7, 0x02f0), A.stw(7, 0x6430, 3), // ask the controllers in each field
                                                                               // 毎フィールド、コントローラーに尋ねさせる
    A.lis(7, 0x80), A.mtspr(1008, 7), A.lis(10, 4), A.ori(10, 10, 0xb032), // may sleep, see gamecube-programs.spec.ts
                                                                          // 眠れるようにする。gamecube-programs.spec.ts を参照
    A.lis(4, 0x8001), A.li(5, 0), A.li(6, 1), A.li(9, factor),
    // the loop / ここからループ
    A.mullw(6, 6, 9), A.lwz(7, 0x6404, 3), A.add(6, 6, 7), A.xform(31, 7, 12, 8, 371), A.add(6, 6, 7), // mftb
    A.lwzx(7, 4, 5), A.xor(6, 6, 7), A.xform(31, 6, 4, 5, 151), // stwx
    A.addi(5, 5, 4), A.rlwinm(5, 5, 0, 20, 29), A.li(7, 1500), A.mtspr(22, 7), mtmsr(10), A.b(-13),
  ];
  const out = new DataView(new ArrayBuffer(0x100 + 4 * code.length));
  [[0, 0x100], [0x48, START], [0x90, 4 * code.length], [0xe0, START]].forEach(([at, v]) => out.setUint32(at, v));
  code.forEach((op, i) => out.setUint32(0x100 + 4 * i, op));
  return new Uint8Array(out.buffer);
};
const PROGRAM = mixer(1021);

const start = (program = PROGRAM, time = 0): Promise<Session> =>
  Session.start({ program }, null, 0, async (gc) => void (gc.exi.settings.time = time));
/** Run some fields, with a button pressed in every other one. Returns all of the numbers.
 *  何フィールドか実行する。ボタンは 1 フィールドおきに押す。数をすべて返す。 */
function play(gc: GameCube, fields: number, button: number = GcButton.A): number[] {
  for (let i = 0; i < fields; i++) {
    gc.si.setPad(0, i & 1 ? button : 0, 0);
    gc.runField();
  }
  return Array.from({ length: COUNT }, (_, i) => gc.mem.readPhysical(NUMBERS + 4 * i) >>> 0);
}

describe("save states", () => {
  it("bring back an earlier moment, as often as one likes", async () => {
    const session = await start();
    play(session.gc, 3);
    const state = await session.save();
    const { fields } = session.gc.vi;
    const after = play(session.gc, 5);
    for (let i = 0; i < 2; i++) {
      session.load(state);
      expect(session.gc.vi.fields).toBe(fields);
      expect(play(session.gc, 5)).toEqual(after);
    }
    // Otherwise, this would prove nothing. / これが違わなければ、上の比較に意味はない。
    session.load(state);
    expect(play(session.gc, 5, GcButton.B)).not.toEqual(after);
  });

  it("work in another console, and on the interpreter", async () => {
    const session = await start();
    play(session.gc, 3);
    const state = await session.save();
    const after = play(session.gc, 5);
    const other = await start(PROGRAM, 12345);
    other.load(state);
    expect(play(other.gc, 5)).toEqual(after);
    const slow = new GameCube(Disc.none());
    bootProgram(slow, PROGRAM);
    slow.loadState(state.core);
    expect(play(slow, 5)).toEqual(after);
  });

  it("bring back a program that has changed itself since then", async () => {
    const session = await start();
    const { gc } = session;
    play(gc, 3);
    const state = await session.save();
    const after = play(gc, 5);
    session.load(state);
    // Another factor from now on; compiled code from before it is thrown away.
    // ここから、掛ける値を変える。それまでのコンパイル済みコードは捨てられる。
    gc.mem.writePhysical(0x4000 + 4 * 12, A.mullw(6, 6, 6));
    gc.cpu.onCodeChange(START, 0x100);
    expect(play(gc, 5)).not.toEqual(after);
    session.load(state);
    expect(play(gc, 5)).toEqual(after);
  });

  it("don't bring along pixels that were still waiting", async () => {
    // What the processor writes to the chip's screen is collected first (gx/pokes.ts).
    // プロセッサがチップの画面に書き込んだものは、まずためられる（gx/pokes.ts）。
    const gc = new GameCube(Disc.none());
    bootProgram(gc, PROGRAM);
    gc.parser.drawing = new PictureMaker(gc.mem, gc.parser);
    gc.write(0xcc001002, 2, 0x18); // write colour and alpha / 色とアルファを書く
    gc.write(0xcc001006, 2, 7 << 8);
    const state = gc.saveState();
    gc.write(0xc8000000, 4, 0xff112233);
    gc.loadState(state);
    expect(gc.read(0xc8000000, 4) & 0xffffff).toBe(0);
    gc.write(0xc8000000, 4, 0xff112233);
    expect(gc.read(0xc8000000, 4) & 0xffffff).toBe(0x112233);
  });

  it("are refused by another game, which goes on undisturbed", async () => {
    const [one, other] = [await start(), await start(mixer(1019))];
    play(one.gc, 1);
    const [before, undisturbed] = [await other.save(), play(other.gc, 3)];
    other.load(before);
    const state = await one.save();
    expect(() => other.load(state)).toThrow("another game");
    expect(play(other.gc, 3)).toEqual(undisturbed);
  });

  it("ask whoever draws for the images, after all pictures up to now", async () => {
    const { port1, port2 } = new MessageChannel();
    const seen: string[] = [];
    port2.on("message", (m: object) => {
      seen.push(Object.keys(m).join());
      if ("game" in m) port2.postMessage("ready");
      if ("save" in m) port2.postMessage({ saved: Uint8Array.of(1, 2, 3) });
    });
    const session = await Session.start({ program: PROGRAM }, port1 as unknown as MessagePort);
    const state = await session.save();
    expect([...state.images]).toEqual([1, 2, 3]);
    session.load(state);
    await session.save();
    expect(seen).toEqual(["game", "save", "load,images", "save"]);
    expect([...state.images]).toEqual([1, 2, 3]); // it can be loaded again / もう一度読み込める
    port2.close();
  });

  it("become smaller as files, and come back the same", async () => {
    const core = new Uint8Array(300_000).map((_, i) => (i % 5000 < 1000 ? (i * i) >> 3 : 0));
    const images = Uint8Array.of(9, 8, 7);
    const file = await pack({ core, images });
    expect(file.length).toBeLessThan(150_000);
    const back = await unpack(file);
    expect(back.core).toEqual(core);
    expect(back.images).toEqual(images);
    await expect(unpack(file.slice(0, file.length >> 1))).rejects.toThrow();
    await expect(unpack(core)).rejects.toThrow("no savestate");
  });
});

describe("movies", () => {
  it("begin with the same console, whatever was there before", async () => {
    const [a, b] = [await start(PROGRAM, 1), await start(PROGRAM, 99999)];
    play(a.gc, 7);
    play(b.gc, 2, GcButton.B);
    for (const s of [a, b]) {
      s.powerOn(prepareForMovie);
      expect(s.gc.vi.fields).toBe(0);
    }
    expect(play(b.gc, 6)).toEqual(play(a.gc, 6));
    expect(a.gc.exi.cards[0]!.data).toEqual(b.gc.exi.cards[0]!.data);
  });

  it("have two words for each controller, in the file as well", () => {
    const session = new MovieSession();
    session.startRecording({ romFilename: "x" });
    session.record([0x81000000, 1, 0, 0], 0, [0x80ff0010, 0, 0, 2]);
    session.record([0, 0, 0, 0]);
    const text = exportTsm(session.movie, "gamecube");
    expect(text).toContain("|0|8100000080ff0010|0000000100000000|0000000000000000|0000000000000002|\n");
    const { movie, system } = importTsm(text);
    expect(system).toBe("gamecube");
    session.startPlayback(movie);
    expect(session.play()).toEqual({ pads: [0x81000000, 1, 0, 0], more: [0x80ff0010, 0, 0, 2], cmd: 0 });
    expect(session.play()).toEqual({ pads: [0, 0, 0, 0], more: [0, 0, 0, 0], cmd: 0 });
    movie.truncateFrom(1);
    expect(movie.more.map((list) => list.length)).toEqual([1, 1, 1, 1]);
  });

  it("of other consoles stay as they are", () => {
    const movie = new Movie();
    movie.setFrame(0, [0x80, 0x1234]);
    expect(exportTsm(movie, "snes")).toContain("|0|0080|1234|\n");
  });
});

describe("a .dol file", () => {
  it("is recognized by what it says about its parts", () => {
    expect(looksLikeProgram(PROGRAM)).toBe(true);
    expect(looksLikeProgram(PROGRAM.slice(0, -8))).toBe(false); // the end is missing / 末尾が足りない
    expect(looksLikeProgram(new Uint8Array(1000))).toBe(false);
  });
});
