/**
 * The Game Boy as part of the emulator: recognizing files, savestates, saves,
 * the clock in some cartridges, cheats and movies. None of this needs
 * downloads. Whether it is a good Game Boy is for the other specs.
 *
 * エミュレーターの一部としてのゲームボーイ。ファイルの見分け、ステートセーブ、
 * セーブデータ、一部のカートリッジの時計、チート、ムービーを調べる。どれも
 * ダウンロードは要らない。ゲームボーイとして正しいかどうかは、ほかのテストが
 * 調べる。
 */

import { describe, expect, it } from "vitest";
import { createMachine, gameName, parseHardware, romSystem } from "../src/cores/factory";
import { decodeGameGenie, decodeGameShark, parseGameBoyCheat } from "../src/cores/gameboy/cheats";
import { GameBoy } from "../src/cores/gameboy/gameboy";
import { GameBoyButton } from "../src/cores/gameboy/joypad";
import type { Model } from "../src/cores/gameboy/model";
import { exportTsm, importTsm, Movie, MovieSession } from "../src/cores/shared/movie";
import { makeRom } from "./gameboy_helpers";

const MODELS: Model[] = ["gameboy", "color"];

describe("recognizing a file", () => {
  it("goes by the name, or by the header's checksum", () => {
    const rom = makeRom();
    expect(romSystem(rom, "Game.GB")).toBe("gameboy");
    expect(romSystem(rom, "game.gbc")).toBe("gameboy");
    expect(romSystem(rom, "game.bin")).toBe("gameboy");
    expect(romSystem(rom, "game.sfc")).toBe("snes");
    rom[0x134]++; // now the checksum is wrong / チェックサムが合わなくなる
    expect(romSystem(rom, "game.bin")).toBeNull();
    expect(gameName("My game.v1.gbc")).toBe("My game.v1");
  });

  it("picks the console that the game was made for", () => {
    const model = (color: number): Model => new GameBoy(makeRom({ color })).model;
    expect([model(0), model(0x80), model(0xc0)]).toEqual(["gameboy", "color", "color"]);
    const chosen = createMachine(makeRom(), "game.gb", { model: "color" });
    expect([chosen.hardware, chosen.soldWith]).toEqual([{ model: "color" }, { model: "gameboy" }]);
  });

  it("names the chip that is missing", () => {
    expect(() => new GameBoy(makeRom({ type: 0x22 }))).toThrow(/MBC7.*Kirby/);
    expect(() => new GameBoy(makeRom({ type: 0x77 }))).toThrow("$77");
  });
});

// ---------------------------------------------------------------------------

/**
 * A program that keeps every part of the console busy: background, window and
 * sprites in changing places, sound with changing pitch, the timer, OAM DMA,
 * cartridge RAM, and on the Color palettes, HBlank DMA and double speed. What
 * it writes depends on the buttons and on everything so far, so that a
 * difference anywhere spreads.
 *
 * ゲーム機のあらゆる部分を動かし続けるプログラム。背景、ウィンドウ、スプライト
 * の位置を変え、音程を変えながら音を鳴らし、タイマー、OAM DMA、カートリッジの
 * RAM を使う。カラーでは、パレット、HBlank DMA、倍速モードも使う。書き込む値
 * は、ボタンと、それまでのすべての結果で決まるので、どこかに違いがあれば全体に
 * 広がる。
 */
const BUSY = makeRom({
  type: 0x1b, // MBC5 + RAM + battery / MBC5 + RAM + 電池
  ramSize: 3,
  color: 0x80,
  banks: 4,
  at: {
    0x40: [0xc3, 0x00, 0x02], // VBlank: JP $0200
    0x48: [0xc3, 0x20, 0x02], // STAT:   JP $0220 / STAT 割り込み: JP $0220
    0x50: [0xc3, 0x40, 0x02], // timer:  JP $0240 / タイマー: JP $0240
    0x200: [
      0xf5, 0xcd, 0x80, 0xff, 0xf1, 0xd9, // PUSH AF; CALL $FF80 (OAM DMA); POP AF; RETI
    ],
    0x220: [
      0xf5, 0xf0, 0x43, 0x3c, 0xe0, 0x43, // PUSH AF; SCX + 1
      0xe0, 0x47, 0xe0, 0x69, //             the same to BGP and, on the Color, a palette
                              // BGP にも同じ値。カラーではパレットにも
      0xf1, 0xd9, //                         POP AF; RETI
    ],
    0x240: [
      0xf5, 0xf0, 0x43, 0xe0, 0x13, 0xe0, 0x22, 0xf1, 0xd9, // SCX as pitch of voices 1 and 4
                                                            // SCX をチャンネル 1 と 4 の音程にする
    ],
    0x260: [
      0xe0, 0x46, 0x3e, 0x28, 0x3d, 0x20, 0xfd, 0xc9, // to be run in HRAM: start OAM DMA and wait
                                                      // HRAM で実行する: OAM DMA を始めて待つ
    ],
  },
  program: [
    0xf3, 0x31, 0xfe, 0xdf, //        DI; LD SP,$DFFE
    0x47, //                          LD B,A: $11 on a Color / カラーなら $11
    0x21, 0x60, 0x02, 0x0e, 0x80, //  copy the routine to $FF80 / このルーチンを $FF80 にコピー
    0x2a, 0xe2, 0x0c, 0x79, 0xfe, 0x88, 0x20, 0xf8,
    0x3e, 0x80, 0xe0, 0x26, 0x3e, 0xff, 0xe0, 0x25, 0x3e, 0x77, 0xe0, 0x24, // sound on / 音声オン
    0x3e, 0xf0, 0xe0, 0x12, 0x3e, 0x87, 0xe0, 0x14, // voice 1 / チャンネル 1
    0x3e, 0xf0, 0xe0, 0x21, 0x3e, 0x80, 0xe0, 0x23, // voice 4 / チャンネル 4
    0x3e, 0x80, 0xe0, 0x1a, 0x3e, 0x20, 0xe0, 0x1c, 0x3e, 0x86, 0xe0, 0x1e, // voice 3
                                                                            // チャンネル 3
    0x3e, 0xc0, 0xe0, 0x06, 0x3e, 0x05, 0xe0, 0x07, // timer / タイマー
    0x3e, 0x08, 0xe0, 0x41, 0x3e, 0x07, 0xe0, 0xff, // interrupts: HBlank, VBlank, timer
                                                    // 割り込み: HBlank、VBlank、タイマー
    0x3e, 0x40, 0xe0, 0x4a, 0x3e, 0x50, 0xe0, 0x4b, // the window's place / ウィンドウの位置
    0x3e, 0xe7, 0xe0, 0x40, //                         LCD on, with everything; tiles at $9000
                            // LCD をオン、すべて表示。タイルは $9000
    0x3e, 0x0a, 0xea, 0x00, 0x00, //                   cartridge RAM on / カートリッジの RAM をオン
    0x78, 0xfe, 0x11, 0x20, 0x1a, //                   the rest only on a Color / 残りはカラーだけ
    0x3e, 0x80, 0xe0, 0x68, //                         palettes from 0, moving on
                            // パレットを 0 から、自動で進める
    0x3e, 0x01, 0xe0, 0x4d, 0xe0, 0x00, 0x10, 0x00, // double speed / 倍速モード
    0x3e, 0xc0, 0xe0, 0x51, 0xaf, 0xe0, 0x52, 0x3e, 0x80, 0xe0, 0x53, 0xaf, 0xe0, 0x54, // DMA $C000 to $8000
                                                                                        // $C000 から $8000 への DMA
    0x21, 0x00, 0xc0, 0xfb, //        LD HL,$C000; EI
    // loop: / ループ:
    0x3e, 0x10, 0xe0, 0x00, 0xf0, 0x00, 0x86, 0xce, 0x35, 0x22, // buttons + (HL) + $35 to (HL+)
                                                                // ボタン + (HL) + $35 を (HL+) へ
    0x5d, 0x16, 0x90, 0x12, //        the same to a tile, at $9000 + L,
                            // $9000 + L にあるタイルにも同じ値
    0x16, 0x98, 0x12, //              to the map, at $9800 + L, / $9800 + L にあるマップにも
    0xea, 0x20, 0xa0, //              and to cartridge RAM / カートリッジの RAM にも
    0xf6, 0x80, 0xe0, 0x55, //        on the Color: one more HBlank DMA
                            // カラーでは、HBlank DMA をもう 1 回
    0x7c, 0xe6, 0x1f, 0xf6, 0xc0, 0xfe, 0xdf, 0x20, 0x02, 0x3e, 0xc0, 0x67, // H stays in $C0-$DE
                                                                            // H を $C0〜$DE に保つ
    0x18, 0xda, //                    JR loop
  ],
});

const buttonsFor = (frame: number): number =>
  frame % 7 === 0 ? GameBoyButton.A | GameBoyButton.Right : frame % 5 === 0 ? GameBoyButton.Start : 0;

const samples = new Float32Array(8192);

/** One number each for the picture and the sound of a frame.
 *  1 フレームの画像と音声を、それぞれ 1 つの数にする。 */
function runAndHash(gb: GameBoy, frame: number): { picture: number; sound: number } {
  gb.setButtons(0, buttonsFor(frame));
  gb.runFrame();
  let picture = 0x811c9dc5;
  for (const pixel of gb.framebuffer) picture = Math.imul(picture ^ pixel, 0x01000193);
  let sound = 0x811c9dc5;
  const n = gb.drainSamples(samples);
  for (let i = 0; i < n; i++) sound = Math.imul(sound ^ Math.round(samples[i] * 1e6), 0x01000193);
  return { picture, sound };
}

function run(gb: GameBoy, from: number, frames: number): { picture: number; sound: number }[] {
  return Array.from({ length: frames }, (_, i) => runAndHash(gb, from + i));
}
const pictures = (frames: { picture: number }[]): number[] => frames.map((f) => f.picture);

describe.each(MODELS)("determinism and savestates, %s", (model) => {
  const start = (): GameBoy => {
    const gb = new GameBoy(BUSY, model);
    gb.setSampleRate(48000);
    return gb;
  };

  it("does the same thing twice, and not always the same", () => {
    const frames = run(start(), 0, 60);
    expect(run(start(), 0, 60)).toEqual(frames);
    expect(new Set(pictures(frames)).size).toBeGreaterThan(50);
    expect(new Set(frames.map((f) => f.sound)).size).toBeGreaterThan(50);
  });

  // The sound chip's state is compared, but not the samples: these also depend
  // on what the speakers were doing before.
  // 音声チップの状態は比べるが、サンプルは比べない。サンプルは、それまで
  // スピーカーに何が出ていたかでも変わるため。
  it("goes on exactly as before from a savestate, taken at any moment", () => {
    const gb = start();
    run(gb, 0, 10);
    for (let i = 0; i < 25; i++) {
      for (let steps = 0; steps < 1777; steps++) gb.step();
      const state = gb.saveState();
      const future = pictures(run(gb, 10, 3));
      const after = gb.saveState();

      const other = start();
      run(other, 5, 4); // somewhere else entirely / まったく別のところへ
      other.loadState(state);
      expect(Buffer.compare(other.saveState(), state)).toBe(0);
      expect(pictures(run(other, 10, 3))).toEqual(future);
      expect(Buffer.compare(other.saveState(), after)).toBe(0);
    }
  });

  it("refuses a savestate from the other console", () => {
    const other = new GameBoy(BUSY, model === "color" ? "gameboy" : "color");
    expect(() => start().loadState(other.saveState())).toThrow("the other kind of Game Boy");
  });

  it("records and replays a movie, through a file", () => {
    const session = new MovieSession();
    const recording = start();
    session.startRecording({ romFilename: "busy.gb", hardware: recording.hardwareText });
    for (let i = 0; i < 40; i++) {
      session.record([buttonsFor(i)]);
      runAndHash(recording, i);
    }
    const { movie } = importTsm(exportTsm(session.movie, "gameboy"));
    session.stop();

    expect(parseHardware(movie.meta.hardware!)).toEqual({ model });
    const replay = createMachine(BUSY, "busy.gb", parseHardware(movie.meta.hardware!)!) as GameBoy;
    session.startPlayback(movie);
    for (let i = 0; i < 40; i++) {
      replay.setButtons(0, session.play()!.pads[0]);
      replay.runFrame();
    }
    expect([...replay.framebuffer]).toEqual([...recording.framebuffer]);
  });
});

it("a movie without a word about the console still loads", () => {
  expect(parseHardware(new Movie().meta.hardware ?? "")).toBeNull();
});

// ---------------------------------------------------------------------------

describe("saves", () => {
  const cartridge = (type: number): GameBoy => new GameBoy(makeRom({ type, ramSize: 2 }));

  it("keeps cartridge RAM only if there is a battery", () => {
    expect(cartridge(0x02).batteryRam()).toBeNull(); // MBC1 + RAM
    const gb = cartridge(0x03);
    gb.pokeRam(0xa123, 0x45);
    const saved = gb.batteryRam()!.slice();
    expect(saved).toHaveLength(0x2000);
    const next = cartridge(0x03);
    next.loadBattery(saved);
    expect(next.peek(0xa123)).toBe(0x45);
    next.reset();
    expect(next.peek(0xa123)).toBe(0x45);
    next.loadBattery(new Uint8Array(100)); // from something else / 別のもののセーブデータ
    expect(next.peek(0xa123)).toBe(0x45);
  });
});

describe("the clock in MBC3 cartridges", () => {
  const T0 = 1_800_000_000;
  const DAY = 86400;

  function pokemon(): GameBoy {
    const gb = new GameBoy(makeRom({ type: 0x10, ramSize: 3 }));
    gb.bus.write(0x0000, 0x0a); // RAM and clock on / RAM と時計をオン
    return gb;
  }

  /** What the game would see: seconds since the clock was at zero.
   *  ゲームから見える値。時計が 0 だったときからの秒数。 */
  function read(gb: GameBoy): number {
    gb.bus.write(0x0000, 0x0a);
    gb.bus.write(0x6000, 0);
    gb.bus.write(0x6000, 1);
    const [s, m, h, low, high] = [8, 9, 10, 11, 12].map((register) => {
      gb.bus.write(0x4000, register);
      return gb.bus.read(0xa000);
    });
    return s + 60 * (m + 60 * (h + 24 * (low + 256 * (high & 1))));
  }

  const play = (gb: GameBoy, seconds: number): void => {
    for (let i = 0; i < Math.ceil(seconds * gb.nominalFps()); i++) gb.runFrame();
  };

  it("counts the console's own time when nobody tells the real one", () => {
    const gb = pokemon();
    play(gb, 3);
    expect(read(gb)).toBe(3);
  });

  it("catches up with what passed while the game was off", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    play(gb, 2);
    gb.setWallClock(T0 + 2);
    const saved = gb.batteryRam()!.slice();
    expect(saved).toHaveLength(0x8000 + 48); // as other emulators have it
                                             // ほかのエミュレーターと同じ大きさ

    const next = pokemon();
    next.loadBattery(saved);
    next.setWallClock(T0 + 2 + 3 * DAY + 3600);
    expect(read(next)).toBe(3 * DAY + 3602);
  });

  it("catches up with a pause, and with an old savestate", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    const state = gb.saveState();
    gb.setWallClock(T0 + 100); // the game was paused / ゲームが一時停止していた
    expect(read(gb)).toBe(100);
    gb.loadState(state);
    expect(read(gb)).toBe(0);
    gb.setWallClock(T0 + 5000);
    expect(read(gb)).toBe(5000);
  });

  it("gets ahead in fast-forward and then waits, but never goes back", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    play(gb, 10);
    gb.setWallClock(T0 + 1);
    expect(read(gb)).toBe(10);
    gb.setWallClock(T0 + 8);
    expect(read(gb)).toBe(10);
    gb.setWallClock(T0 + 30);
    expect(read(gb)).toBe(30);
  });

  it("isn't confused by a computer whose clock was wrong", () => {
    const gb = pokemon();
    gb.setWallClock(T0 + 1000 * DAY);
    gb.setWallClock(T0); // somebody has noticed / 誰かが気づいて直した
    expect(read(gb)).toBe(0);
    gb.setWallClock(T0 + 60);
    expect(read(gb)).toBe(60);
  });

  it("stands still when the game has stopped it", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    gb.bus.write(0x4000, 12);
    gb.bus.write(0xa000, 0x40);
    gb.setWallClock(T0 + 500);
    expect(read(gb)).toBe(0);
    gb.bus.write(0x4000, 12);
    gb.bus.write(0xa000, 0);
    gb.setWallClock(T0 + 510.5);
    expect(read(gb)).toBe(10); // the 500 are gone / 500 秒は消えた
  });

  it("says when its days have run over", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    gb.setWallClock(T0 + 513 * DAY);
    expect(read(gb)).toBe(1 * DAY);
    expect(gb.bus.read(0xa000) & 0x80).toBe(0x80);
  });

  it("reads the older form of the file, and one without a clock", () => {
    const gb = pokemon();
    gb.setWallClock(T0);
    gb.setWallClock(T0 + 70);
    const saved = gb.batteryRam()!.slice();
    const old = pokemon();
    old.loadBattery(saved.subarray(0, saved.length - 4)); // the time in four bytes
                                                          // 時刻が 4 バイトの形式
    old.setWallClock(T0 + 100);
    expect(read(old)).toBe(100);
    const none = pokemon();
    saved[5] = 9;
    none.loadBattery(saved.subarray(0, 0x8000));
    none.setWallClock(T0);
    expect(read(none)).toBe(0);
    expect(none.batteryRam()![5]).toBe(9);
  });
});

// ---------------------------------------------------------------------------

describe("cheats", () => {
  it("decodes Game Genie codes", () => {
    // $4A7B is written "A7B" and "B" (its first digit's bits flipped); $35 is
    // compared: $35 ^ $BA = $8F, turned left by two bits: $3E, so "3?E".
    // $4A7B は"A7B"と"B"（最初の桁のビットを反転したもの）になる。比べる値は
    // $35 で、$35 ^ $BA = $8F。左に 2 ビット回転すると $3E なので、"3?E"。
    expect(decodeGameGenie("00A-7BB-30E")).toEqual({ address: 0x4a7b, value: 0x00, compare: 0x35 });
    expect(decodeGameGenie("99A-7BB")).toEqual({ address: 0x4a7b, value: 0x99, compare: null });
    expect(decodeGameGenie("99A-7B3")).toBeNull(); // $CA7B isn't in ROM / $CA7B は ROM ではない
    expect(decodeGameGenie("99A-7")).toBeNull();
  });

  it("decodes GameShark codes, with a RAM bank for the Color", () => {
    expect(decodeGameShark("010963DA")).toEqual({ address: 0xda63, value: 0x09, compare: null });
    expect(decodeGameShark("930963DA")).toEqual({ address: 0x3da63, value: 0x09, compare: null });
    expect(decodeGameShark("01096300")).toBeNull(); // ROM: that is Game Genie's
                                                    // ROM は Game Genie の担当
  });

  it("doesn't take anything else", () => {
    for (const bad of ["", "hello", "GOSSIP", "12345678", "D123:123"]) {
      expect(() => parseGameBoyCheat(bad), bad).toThrow("not a Game Boy cheat code");
    }
  });

  it("changes ROM where the old value matches, and keeps RAM as it should be", () => {
    // Every bank begins with its own number.
    // どのバンクも、自分の番号で始まる。
    const gb = new GameBoy(makeRom({ type: 0x19, banks: 4, at: { 0x4000: [1], 0x8000: [2], 0xc000: [3] } }));
    const inBank = (bank: number): number => {
      gb.bus.write(0x2000, bank);
      return gb.bus.read(0x4000);
    };
    gb.cheats.add(gb.parseCheatInput("4000?02:99"));
    expect([inBank(1), inBank(2), inBank(3)]).toEqual([1, 0x99, 3]);

    gb.cheats.add(gb.parseCheatInput("010963DA", "lives"));
    gb.runFrame();
    expect(gb.peek(0xda63)).toBe(9);
    gb.pokeRam(0xda63, 1);
    gb.runFrame();
    expect(gb.peek(0xda63)).toBe(9);
    gb.reset(); // they stay on / オンのまま残る
    gb.runFrame();
    expect(gb.peek(0xda63)).toBe(9);
  });

  it("reaches a RAM bank that isn't switched on", () => {
    const gb = new GameBoy(makeRom({ color: 0xc0 }));
    gb.cheats.add(gb.parseCheatInput("930963DA"));
    gb.runFrame();
    expect([gb.peek(0x3da63), gb.peek(0x1da63) === 9]).toEqual([9, false]);
  });
});
