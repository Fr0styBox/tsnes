/**
 * Making a video from a movie, as far as that works without a browser: running
 * the movie, and writing the file. The encoders are the browser's.
 *
 * The file is checked by reading it back, box by box, as a player would.
 *
 * ムービーから動画を作る処理のうち、ブラウザなしで動く部分: ムービーの実行と、ファイ
 * ルの書き出し。エンコーダーはブラウザのものを使う。
 *
 * ファイルは、プレーヤーと同じようにボックスを 1 つずつ読み戻して確かめる。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createMachine } from "../src/cores/factory";
import { Movie, MovieCommand } from "../src/cores/shared/movie";
import { choosePictures, soundSettings, toMicroseconds, toTicks } from "../src/web/export/encoders";
import { videoSize } from "../src/web/export/exporter";
import { Film } from "../src/web/export/film";
import { Mp4Writer, type PictureFormat, type SoundFormat, TICKS } from "../src/web/export/mp4";
import { makeRom } from "./gameboy_helpers";

// ---- running the movie / ムービーの実行 -----------------------------------------------------

/** Counts in $02 how often it was started, and keeps what the controller says in
 *  $01, with A in the highest bit.
 *  $02 で起動した回数を数え、$01 にコントローラーの値を入れ続ける。A が最上位ビット。 */
function padRom(): Uint8Array {
  const rom = new Uint8Array(16 + 16384 + 8192);
  rom.set([0x4e, 0x45, 0x53, 0x1a, 1, 1]);
  rom.set(
    [
      0xe6, 0x02, //                               $8000: INC $02
      0xa9, 0x01, 0x8d, 0x16, 0x40, //             $8002: LDA #1, STA $4016
      0xa9, 0x00, 0x8d, 0x16, 0x40, 0xa2, 0x08, //        LDA #0, STA $4016, LDX #8
      0xad, 0x16, 0x40, 0x4a, 0x26, 0x00, 0xca, 0xd0, 0xf7, // LDA $4016, LSR, ROL $00, DEX, BNE
      0xa5, 0x00, 0x85, 0x01, 0x4c, 0x02, 0x80, //        LDA $00, STA $01, JMP $8002
    ],
    16,
  );
  for (let v = 0x3ffa; v < 0x4000; v += 2) rom.set([0x00, 0x80], 16 + v);
  return rom;
}

const film = (rom: Uint8Array, romName: string, movie: Movie, extraSeconds = 0): Film =>
  new Film({ rom, romName, hardware: {}, files: {}, movie: structuredClone({ pads: movie.pads, commands: movie.commands }), extraSeconds });

describe("a film", () => {
  it("presses what the movie says, and nothing after its end", () => {
    const movie = new Movie();
    for (let f = 0; f < 40; f++) movie.setFrame(f, [f % 2 ? 0x01 : 0x80, 0]);
    const shown = film(padRom(), "pad.nes", movie, 0.5);
    expect(shown.frames).toBe(40 + 30);
    let frames = 0;
    for (let frame = shown.next(); frame; frame = shown.next()) {
      const word = frames < 40 ? (frames % 2 ? 0x01 : 0x80) : 0;
      expect(frame.pads).toEqual([word, 0]);
      // Not in the first frames, when the console is still starting.
      // 最初の数フレームは、本体がまだ起動中なので調べない。
      if (frames > 5) expect(shown.machine.peek(1)).toBe(word === 0x01 ? 0x80 : word === 0x80 ? 0x01 : 0);
      frames++;
    }
    expect(frames).toBe(70);
  });

  it("does the same as the console on the page, resets included", () => {
    const movie = new Movie();
    for (let f = 0; f < 60; f++) movie.setFrame(f, [f * 7, 0], f === 30 ? MovieCommand.SoftReset : MovieCommand.None);
    const shown = film(padRom(), "pad.nes", movie);
    while (shown.next());
    const other = createMachine(padRom(), "pad.nes");
    for (let f = 0; f < 60; f++) {
      if (f === 30) other.reset();
      other.setButtons(0, (f * 7) >>> 0);
      other.runFrame();
    }
    expect(shown.machine.peek(2)).toBe(2);
    expect(shown.machine.frameCount()).toBe(other.frameCount());
    expect(shown.machine.framebuffer).toEqual(other.framebuffer);
  });

  it("shows pictures at an even pace, next to each other", () => {
    const shown = film(padRom(), "pad.nes", new Movie(), 5);
    let end = 0;
    for (let frame = shown.next(); frame; frame = shown.next()) {
      expect(frame.start).toBe(end);
      expect(Math.abs(frame.length - TICKS / 60.0988)).toBeLessThan(1);
      end = frame.start + frame.length;
    }
    expect(end / TICKS).toBeCloseTo(shown.frames / 60.0988, 3);
  });

  it("doesn't lose the sound when a Game Boy's frames get longer", () => {
    // Switches the screen off for a while, and on again, forever. Every such frame
    // lasts longer than it should.
    // 画面をしばらくオフにし、またオンにすることを繰り返す。そのフレームは、どれも
    // 本来より長くなる。
    const program = [
      0xf0, 0x44, 0xfe, 0x90, 0x20, 0xfa, // LDH A,(LY); CP 144; JR NZ: until the picture is complete / 画面が完成するまで待つ
      0xaf, 0xe0, 0x40, //                   XOR A; LDH (LCDC),A: off / オフ
      0x01, 0x00, 0x08, 0x0b, 0x78, 0xb1, 0x20, 0xfb, // LD BC,$0800; DEC BC, LD A,B, OR C, JR NZ: wait / 待つ
      0x3e, 0x91, 0xe0, 0x40, 0x18, 0xe9, // LD A,$91; LDH (LCDC),A: on; JR to the start / オンにして先頭へ
    ];
    const shown = film(makeRom({ program }), "off.gb", new Movie(), 10);
    let longest = 0;
    let end = 0;
    let furthest = 0;
    for (let frame = shown.next(); frame; frame = shown.next()) {
      expect(frame.start).toBe(end);
      expect(frame.length).toBeGreaterThan(0);
      end = frame.start + frame.length;
      longest = Math.max(longest, frame.length);
      furthest = Math.max(furthest, Math.abs(frame.soundStart - frame.start));
    }
    const even = TICKS / shown.machine.nominalFps();
    expect(longest).toBeGreaterThan(1.5 * even); // or this test tests nothing / そうでなければ、このテストに意味がない
    expect(furthest).toBeLessThan(1.5 * even);
  });

  it("keeps loud sound below 1", () => {
    const shown = film(padRom(), "loud.nes", new Movie(), 0.1);
    const values = [0.1, -0.5, 0.75, 0.9, -1.3, 2];
    shown.machine.drainSamples = (out) => (out.set(values), values.length);
    const { sound } = shown.next()!;
    expect([...sound.slice(0, 3)]).toEqual([...new Float32Array(values.slice(0, 3))]); // as they were / 元のまま
    expect(sound[3]).toBeGreaterThan(0.75);
    expect(sound[4]).toBeLessThan(-sound[3]);
    expect(Math.max(...sound.map(Math.abs))).toBeLessThanOrEqual(1);
  });
});

it("makes videos of the shape that the page shows", () => {
  const nes = { screenWidth: 256, screenHeight: 240 };
  expect(videoSize(nes, true, 4)).toEqual({ width: 1024, height: 896 });
  expect(videoSize(nes, false, 4)).toEqual({ width: 1024, height: 960 });
  // Whichever size the game has chosen. / ゲームがどの大きさを選んでいても同じ。
  for (const [screenWidth, screenHeight] of [[320, 240], [640, 480]]) {
    expect(videoSize({ screenWidth, screenHeight, displayAspect: 4 / 3 }, true, 3)).toEqual({ width: 960, height: 720 });
  }
});

// ---- the encoders / エンコーダー ------------------------------------------------------------

describe("encoders", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("get times that come back exact", () => {
    for (let ticks = 0; ticks < 5000 * TICKS; ticks += 999_983) expect(toTicks(toMicroseconds(ticks))).toBe(ticks);
  });

  it("use the lowest H.264 level that is enough, and simpler profiles if necessary", async () => {
    let refused = "";
    vi.stubGlobal("VideoEncoder", {
      isConfigSupported: async ({ codec }: VideoEncoderConfig) => ({ supported: !refused || !codec.startsWith(refused) }),
    });
    expect((await choosePictures(1024, 896, 60.1)).codec).toBe("avc1.640028");
    expect((await choosePictures(1920, 1440, 59.8)).codec).toBe("avc1.640033");
    refused = "avc1.64";
    expect((await choosePictures(1024, 896, 60.1)).codec).toBe("avc1.4d0028");
    refused = "avc1";
    await expect(choosePictures(1024, 896, 60.1)).rejects.toThrow("H.264");
  });

  it("may describe AAC barely, or in descriptors as Safari does", () => {
    const from = (...description: number[]): number[] =>
      [...soundSettings({ codec: "mp4a.40.2", sampleRate: TICKS, numberOfChannels: 2, description: new Uint8Array(description) })];
    expect(from(0x11, 0x90)).toEqual([0x11, 0x90]);
    // What Safari 27 says. / Safari 27 が実際に返す内容。
    expect(
      from(
        0x03, 0x80, 0x80, 0x80, 0x22, 0, 0, 0, 0x04, 0x80, 0x80, 0x80, 0x14, 0x40, 0x14, 0, 0x18, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0x05, 0x80, 0x80, 0x80, 0x02, 0x11, 0x90, 0x06, 0x80, 0x80, 0x80, 0x01, 0x02,
      ),
    ).toEqual([0x11, 0x90]);
    expect(() => from(0x03, 0x01, 0x00, 0x00, 0x00, 0x07)).toThrow("unknown way");
  });
});

// ---- the file / ファイル ------------------------------------------------------------------------

/** All boxes with this path, such as "moov/trak/mdia". / このパスのボックスすべて。 */
function boxes(data: Uint8Array, path: string): Uint8Array[] {
  const [name, ...rest] = path.split("/");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found: Uint8Array[] = [];
  for (let at = 0; at < data.length; ) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    }
    expect(size).toBeGreaterThanOrEqual(header);
    if (String.fromCharCode(...data.subarray(at + 4, at + 8)) === name) found.push(data.subarray(at + header, at + size));
    at += size;
  }
  return rest.length ? found.flatMap((inside) => boxes(inside, rest.join("/"))) : found;
}

/** A box's 32-bit numbers, without version and flags.
 *  ボックスに並ぶ 32 ビットの数。バージョンとフラグは除く。 */
function numbers(box: Uint8Array): number[] {
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
  return Array.from({ length: (box.length >> 2) - 1 }, (_, i) => view.getInt32(4 + 4 * i));
}

const PICTURES: PictureFormat = {
  width: 1024, height: 896, description: new Uint8Array([1, 0x64, 0, 0x28]),
  color: { primaries: "bt709", transfer: "iec61966-2-1", matrix: "bt709", fullRange: true },
};
const AAC: SoundFormat = { codec: "aac", channels: 2, description: new Uint8Array([0x11, 0x90]), delay: 2112 };

const packet = (value: number, length: number): Uint8Array<ArrayBuffer> => new Uint8Array(length).fill(value);
const read = async (file: Blob): Promise<Uint8Array> => new Uint8Array(await file.arrayBuffer());
const table = (file: Uint8Array, track: number, name: string): Uint8Array => boxes(file, `moov/trak/mdia/minf/stbl/${name}`)[track];

describe("an MP4 file", () => {
  /** Three pictures and three packets of sound, mixed as they come from encoders.
   *  画像 3 枚と音のパケット 3 つ。エンコーダーから出てくる順に混ざっている。 */
  function example(): Mp4Writer {
    const file = new Mp4Writer();
    file.add(file.pictures, packet(1, 50), true, 0, 799);
    file.add(file.sound, packet(2, 7), true, 0, 1024);
    file.add(file.pictures, packet(3, 20), false, 799, 799);
    file.add(file.sound, packet(4, 8), true, 1024, 1024);
    file.add(file.sound, packet(5, 9), true, 2048, 1024);
    file.add(file.pictures, packet(6, 30), false, 1598, 798);
    return file;
  }

  it("says where everything is", async () => {
    const file = await read(example().finish(PICTURES, AAC));
    expect(["ftyp", "moov", "mdat"].map((name) => boxes(file, name).length)).toEqual([1, 1, 1]);
    expect(boxes(file, "mdat")[0].length).toBe(124);
    [[1, 3, 6], [2, 4, 5]].forEach((values, track) => {
      const [, count, ...sizes] = numbers(table(file, track, "stsz"));
      const [, ...places] = numbers(table(file, track, "co64"));
      expect(count).toBe(3);
      values.forEach((value, i) => {
        const place = places[2 * i] * 2 ** 32 + places[2 * i + 1];
        expect(new Set(file.subarray(place, place + sizes[i]))).toEqual(new Set([value]));
      });
    });
  });

  it("says when everything is shown", async () => {
    const file = await read(example().finish(PICTURES, AAC));
    expect(numbers(table(file, 0, "stts"))).toEqual([2, 2, 799, 1, 798]);
    expect(numbers(table(file, 1, "stts"))).toEqual([1, 3, 1024]);
    expect(numbers(table(file, 0, "stss"))).toEqual([1, 1]);
    expect(table(file, 0, "ctts")).toBeUndefined();
    // Only the sound begins too late. It ends with the pictures.
    // 遅れて始まるのは音だけ。終わりは映像に合わせる。
    expect(boxes(file, "moov/trak/edts/elst").map(numbers)).toEqual([[1, 2396, 2112, 0x10000]]);
  });

  it("can hold pictures that aren't stored in the order they are shown", async () => {
    const file = new Mp4Writer();
    for (const [i, start] of [0, 1600, 800, 2400].entries()) file.add(file.pictures, packet(i, 5), i === 0, start, 800);
    file.add(file.sound, packet(9, 5), true, 0, 1024);
    const data = await read(file.finish(PICTURES, AAC));
    expect(numbers(table(data, 0, "stts"))).toEqual([1, 4, 800]);
    expect(numbers(table(data, 0, "ctts"))).toEqual([4, 1, 0, 1, 800, 1, -800, 1, 0]);
  });

  it("describes the pictures' colors and both kinds of sound", async () => {
    const entry = (data: Uint8Array, track: number): string => String.fromCharCode(...table(data, track, "stsd"));
    const aac = await read(example().finish(PICTURES, AAC));
    expect(entry(aac, 0)).toContain("avcC\x01\x64\x00\x28");
    expect(entry(aac, 0)).toContain("colrnclx\x00\x01\x00\x0d\x00\x01\x80");
    expect(entry(aac, 1)).toContain("esds");
    expect(entry(aac, 1)).toContain("\x05\x02\x11\x90");

    // "OpusHead", version 1, 2 channels, 312 = $138 too many, 48000 = $BB80 Hz
    // "OpusHead"、バージョン 1、2 チャンネル、余分は 312 = $138、48000 = $BB80 Hz
    const description = new Uint8Array([..."OpusHead"].map((c) => c.charCodeAt(0)).concat(1, 2, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0));
    const opus = await read(example().finish({ ...PICTURES, color: undefined }, { codec: "opus", channels: 2, description, delay: 312 }));
    expect(entry(opus, 0)).not.toContain("colr");
    expect(entry(opus, 1)).toContain("dOps\x00\x02\x01\x38\x00\x00\xbb\x80\x00\x00\x00");
  });

  it("can be bigger than 4 GB", async () => {
    const file = new Mp4Writer();
    // As if that much had been written before. / それだけ書いた後の状態にする。
    (file as unknown as { size: number }).size = 5 * 2 ** 30;
    file.add(file.pictures, packet(1, 5), true, 0, 800);
    file.add(file.sound, packet(2, 5), true, 0, 1024);
    const data = await read(file.finish(PICTURES, AAC));
    const [high, low] = numbers(boxes(boxes(data, "moov")[0], "trak/mdia/minf/stbl/co64")[0]).slice(1);
    const front = data.length - 10; // all that comes before the data / データの前にあるものすべて
    expect(high * 2 ** 32 + (low >>> 0)).toBe(5 * 2 ** 30 + front);
    const mdat = new DataView(data.buffer, front - 16);
    expect([mdat.getUint32(0), mdat.getBigUint64(8)]).toEqual([1, BigInt(16 + 5 * 2 ** 30 + 10)]);
  });
});
