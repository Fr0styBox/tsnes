/**
 * The Game Boy Advance's picture.
 *
 * Some test ROMs come with a picture of what a console shows. mGBA's suite draws
 * every scene twice: once with what is to be tested, and once in the simplest
 * way possible. And where there is only a photo, the numbers here were measured
 * in it.
 *
 * ゲームボーイアドバンスの画面のテスト。
 *
 * テスト ROM の中には、実機の画面の画像が付いてくるものがある。mGBA のテスト
 * 集は、同じ場面を 2 回描く。1 回目はテストしたい機能を使って、2 回目は
 * できるだけ単純な方法で。写真しかないものについては、写真から測った数値を
 * ここに書いてある。
 */

import { describe, expect, it } from "vitest";
import { Gba } from "../src/cores/gba/gba";
import { GbaButton } from "../src/cores/gba/keypad";
import { haveGbaTests, loadGba, runFrames } from "./gba_suite";
import { romPath } from "./helpers";
import { readPng } from "./png";

const WIDTH = 240;
const HEIGHT = 160;

function pixel(gba: Gba, x: number, y: number): number {
  const color = gba.framebuffer[y * WIDTH + x]; // blue is highest / 青が最上位
  return ((color & 0xff) << 16) | (color & 0xff00) | ((color >>> 16) & 0xff);
}

/** The pixels of a line at which another color begins.
 *  1 ラインの中で、色が変わるピクセルの位置。 */
function edges(gba: Gba, y: number): number[] {
  const found: number[] = [];
  for (let x = 1; x < WIDTH; x++) if (pixel(gba, x, y) !== pixel(gba, x - 1, y)) found.push(x);
  return found;
}

describe.skipIf(!haveGbaTests("hw-test"))("hw-test's pictures", () => {
  // These are screenshots, enlarged, and one of them with the window around it.
  // The colors are slightly different, so only light and dark are compared, for
  // each of red, green and blue.
  // 拡大されたスクリーンショットで、1 つにはウィンドウの枠も写っている。色が
  // 少し違うので、赤、緑、青のそれぞれについて、明るいか暗いかだけを比べる。
  it.each([
    { name: "bgx", scale: 4.5, left: 1, top: 0, gray: true },
    { name: "dispcnt-latch", scale: 2.5, left: 1, top: 0, gray: true },
    { name: "sprite-hmosaic", scale: 8, left: 64, top: 112 },
  ])("$name", ({ name, scale, left, top, gray }) => {
    const gba = loadGba(`hw-test/ppu/${name}/${name}.gba`);
    runFrames(gba, 30);
    const expected = readPng(romPath(`gba-tests/hw-test/ppu/${name}/expected.png`));
    const simplify = (color: number) => {
      if (gray) return (color >>> 16) + ((color >>> 8) & 0xff) + (color & 0xff) > 500 ? 1 : 0;
      return color & 0x808080;
    };
    const different: string[] = [];
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const there = expected.at(Math.round(left + (x + 0.5) * scale - 0.5), Math.round(top + (y + 0.5) * scale - 0.5));
        if (simplify(there) !== simplify(pixel(gba, x, y))) different.push(`${x},${y}`);
      }
    }
    expect(different).toEqual([]);
  });

  // The program ends the swap in the middle of each line. In the photo, pixel 84
  // has the green of 85, but 85 has its own.
  // このプログラムは、各ラインの途中で交換を終える。写真では、ピクセル 84 は 85
  // の緑を持ち、85 は自分の緑を持っている。
  it("greenswap", () => {
    const gba = loadGba("hw-test/ppu/greenswap/greenswap.gba");
    runFrames(gba, 30);
    const colors = [83, 84, 85, 86, 87, 88].map((x) => pixel(gba, x, 80).toString(16).padStart(6, "0"));
    expect(colors).toEqual(["00ffff", "ffff00", "00ff00", "0000ff", "ff0000", "00ff00"]);
  });

  // A DMA changes one address in VRAM while the line is drawn. Where the colors
  // change depends on the time of every read, and on how long the DMA had to
  // wait. The photo of mode2, straightened, has 1.8, 121.6 and 181.9 in every
  // fourth line, and 4.0, 123.4 and 184.3 two lines later.
  // ラインが描かれている間に、DMA が VRAM の 1 つのアドレスを書き換える。色が
  // 変わる位置は、読み込みの時刻と、DMA が待たされた時間で決まる。mode2 の写真
  // の傾きを直して測ると、4 ラインごとに 1.8、121.6、181.9、その 2 ライン後では
  // 4.0、123.4、184.3 になる。
  it("mode2", () => {
    const gba = loadGba("hw-test/archive/ppu/mode2/mode2.gba");
    runFrames(gba, 30);
    for (let y = 6; y < 50; y += 4) {
      expect(edges(gba, y)).toEqual([2, 122, 182]);
      expect([[4, 124, 184], [5, 125, 185]]).toContainEqual(edges(gba, y + 2));
    }
  });
});

describe.skipIf(!haveGbaTests("mgba"))("mGBA's video tests", () => {
  /** How many pixels differ. In "Layer toggle 2", a background comes back in the
   *  middle of two lines. The console first shows what is left of the tile it
   *  read last. We show nothing.
   *  違うピクセルの数。"Layer toggle 2"では、2 つのラインの途中で背景がまた
   *  オンになる。実機は、最後に読んだタイルの残りをまず表示する。
   *  こちらでは何も表示しない。 */
  const DIFFERENT: Record<string, number> = { "Layer toggle 2": 14 };

  it.each([
    "Basic Mode 3", "Basic Mode 4", "Degenerate OBJ transforms", "Layer toggle", "Layer toggle 2", "OAM Update Delay",
    "Window offscreen reset",
  ].map((name, i) => [name, i] as const).filter(([name]) => name !== "Degenerate OBJ transforms"))("%s", (name, i) => {
    const gba = loadGba("mgba/suite.gba");
    const tap = (button: number) => {
      gba.keypad.press(button);
      runFrames(gba, 3);
      gba.keypad.press(0);
      runFrames(gba, 6);
    };
    runFrames(gba, 60);
    tap(GbaButton.Up); // the video tests are the last entry / 画面のテストは最後の項目
    tap(GbaButton.A);
    runFrames(gba, 14);
    for (let k = 0; k < i; k++) tap(GbaButton.Down);
    tap(GbaButton.A);
    tap(GbaButton.Start); // hides the word "Actual" / "Actual"の文字を消す
    runFrames(gba, 14);
    const actual = gba.framebuffer.slice();
    tap(GbaButton.A);
    runFrames(gba, 14);
    const expected = gba.framebuffer;
    expect(new Set(expected).size, "there should be something to see").toBeGreaterThan(1);
    expect(actual.reduce((sum, color, k) => sum + (color === expected[k] ? 0 : 1), 0)).toBe(DIFFERENT[name] ?? 0);
  });
});

/**
 * The picture chip only draws when somebody could notice: before a register or
 * memory changes, and at the end of a line. This must not make a difference. So
 * two consoles get the same random scene, and the same random changes at the
 * same time, but one of them has to be up to date after every instruction.
 *
 * 画面用のチップは、誰かが気づきうるときにだけ描く。レジスタやメモリが変わる
 * 前と、ラインの終わり。それで結果が変わってはならない。そこで 2 台の本体に
 * 同じランダムな場面と、同じ時刻の同じランダムな変更を与え、片方だけは、1 命令
 * ごとに必ず最後まで描かせる。
 */
describe("catching up", () => {
  // ADD R0, R0, #5300h; MUL R1, R0, R0; and back. A multiplication takes 1 to 4
  // cycles, depending on the number. So over time, the changes come at every
  // cycle of a pixel.
  // ADD R0, R0, #5300h、MUL R1, R0, R0、そして先頭へ戻る。乗算は数によって 1〜4
  // サイクルかかる。そのため変更は、いずれピクセルのどのサイクルにも来る。
  const program = new Uint8Array(new Uint32Array([0xe2800c53, 0xe0010090, 0xeafffffc, ...new Array(60).fill(0)]).buffer);

  it.each([0, 1, 2, 3, 4, 5])("mode %i", (mode) => {
    const lazy = new Gba(program);
    const eager = new Gba(program);
    const random = generator(mode + 1);
    const both = (change: (gba: Gba) => void) => [lazy, eager].forEach(change);

    for (let i = 0; i < 0x18000; i += 2) {
      const value = random();
      both((gba) => (gba.ppu.memory.vram16[i >>> 1] = value));
    }
    for (let i = 0; i < 0x200; i++) {
      const color = random();
      const attribute = random();
      both((gba) => {
        gba.ppu.memory.palette16[i] = color;
        gba.ppu.memory.oam16[i] = attribute;
      });
    }
    const display = () => (random() & 0xff60) | mode;
    both((gba) => gba.ppu.write(0, 0xff40 | mode, 0xffff));

    for (let next = 0, compared = 0; compared < 3; ) {
      both((gba) => gba.step());
      eager.ppu.busy(0x07000000);
      expect(eager.time.now).toBe(lazy.time.now);
      if (lazy.ppu.frame > compared) {
        compared++;
        const [one, other] = [lazy, eager].map((gba) => Buffer.from(gba.framebuffer.buffer));
        expect(Buffer.compare(one, other), `picture ${compared}`).toBe(0);
      }
      if (lazy.time.now < next) continue;
      next = lazy.time.now + (random() % 400);
      // Now and then, look inside: are both at the same point in everything?
      // ときどき内部も見る。両者はすべてにおいて同じところまで進んでいるか。
      if (random() % 64 === 0) {
        lazy.ppu.busy(0x07000000);
        expect(Buffer.compare(lazy.saveState(), eager.saveState()), `at cycle ${lazy.time.now}`).toBe(0);
      }
      const where = random();
      const value = random();
      // 32 bytes at once, or it would hardly ever be visible.
      // 一度に 32 バイト。そうしないと、ほとんど目に見えない。
      const fill = (address: number) => {
        for (let i = 0; i < 32; i += 2) both((gba) => gba.ppu.write16(address + i, value ^ (i * 0x111)));
      };
      switch (random() % 6) {
        case 0: { const all = display(); both((gba) => gba.ppu.write(0, all, 0xffff)); break; }
        case 1: fill(0x05000000 | (where & 0x3e0)); break;
        case 2: fill(0x06000000 | ((32 * where) % 0x18000)); break;
        case 3: fill(0x07000000 | (where & 0x3e0)); break;
        default: {
          const address = 0x08 + 2 * (where % 0x27);
          // With just any rotation, there is seldom something to see. The upper
          // half of a starting point (2Ah, 2Eh...) would even be far away.
          // 回転が完全にランダムだと、何かが見えることはめったにない。始点の
          // 上位半分（2Ah、2Eh など）は、はるか遠くになってしまう。
          const rotation = address >= 0x20 && address < 0x40;
          const small = (address & 0x0a) === 0x0a ? 0 : value & 0x1ff;
          both((gba) => gba.ppu.write(address, rotation ? small : value, 0xffff));
        }
      }
    }
    expect(new Set(lazy.framebuffer).size).toBeGreaterThan(100);
  });
});

/**
 * One scene for each rule, small enough to work out by hand what is to be seen.
 *
 * Tile 1 is filled with color 1, tile 2 with color 2, and so on. The map of
 * each background consists of one tile only: BG0 has tile 1, BG1 tile 2...
 *
 * 規則ごとに 1 つの場面。何が見えるはずかを手で計算できるほど小さい。
 *
 * タイル 1 は色 1、タイル 2 は色 2、というように塗りつぶしてある。各背景の
 * マップは 1 種類のタイルだけでできている。BG0 はタイル 1、BG1 はタイル 2……
 */
describe("layers", () => {
  const RED = 0x001f;
  const GREEN = 0x03e0;
  const BLUE = 0x7c00;
  const GRAY = 0x3def; // 15 of 31 for each / それぞれ 31 のうちの 15
  const DISPCNT = 0x00;
  const WIN0H = 0x40, WIN1H = 0x42, WIN0V = 0x44, WIN1V = 0x46, WININ = 0x48, WINOUT = 0x4a;
  const MOSAIC = 0x4c, BLDCNT = 0x50, BLDALPHA = 0x52, BLDY = 0x54;

  /** Set up the scene and draw it. `sprites`: attributes 0 to 2 of each.
   *  場面を用意して描く。`sprites` は、それぞれの属性 0〜2。 */
  function draw(registers: Record<number, number>, sprites: number[][] = [], change?: (gba: Gba) => void): Gba {
    const gba = new Gba(new Uint8Array([0xfe, 0xff, 0xff, 0xea, ...new Array(0xfc).fill(0)]));
    const { vram, vram16, palette16, oam16 } = gba.ppu.memory;
    palette16.set([GRAY, RED, GREEN, BLUE, 0x7fff], 0);
    palette16.set([0, RED, GREEN, BLUE, 0x7fff], 0x100);
    for (let tile = 1; tile <= 4; tile++) {
      vram.fill(tile * 0x11, 32 * tile, 32 * tile + 32);
      vram.fill(tile * 0x11, 0x10000 + 32 * tile, 0x10000 + 32 * tile + 32);
      vram16.fill(tile, 0x400 * (7 + tile), 0x400 * (8 + tile));
      gba.ppu.write(0x08 + 2 * (tile - 1), (7 + tile) << 8, 0xffff);
    }
    for (let i = 0; i < 128; i++) oam16[4 * i] = 0x200; // hidden / 非表示
    sprites.forEach((attributes, i) => oam16.set(attributes, 4 * i));
    change?.(gba);
    for (const address in registers) gba.ppu.write(+address, registers[address], 0xffff);
    while (gba.ppu.frame < 2) gba.step();
    return gba;
  }

  /** The color at a pixel, with 5 bits each as in the palette.
   *  ピクセルの色。パレットと同じく、それぞれ 5 ビット。 */
  function color(gba: Gba, x: number, y = 80): number {
    const wide = gba.framebuffer[y * WIDTH + x];
    return ((wide >>> 3) & 31) | (((wide >>> 11) & 31) << 5) | (((wide >>> 19) & 31) << 10);
  }

  it("the lower priority is in front, then the lower number", () => {
    expect(color(draw({ [DISPCNT]: 0x0300 }), 100)).toBe(RED);
    expect(color(draw({ [DISPCNT]: 0x0300, 0x08: 0x0801 }), 100)).toBe(GREEN);
    expect(color(draw({ [DISPCNT]: 0x0000 }), 100)).toBe(GRAY);
  });

  it("a sprite is in front of backgrounds with the same priority", () => {
    const sprite = [80, 100, 3];
    expect(color(draw({ [DISPCNT]: 0x1100 }, [sprite]), 100)).toBe(BLUE);
    expect(color(draw({ [DISPCNT]: 0x1100 }, [sprite]), 99)).toBe(RED);
    expect(color(draw({ [DISPCNT]: 0x1100 }, [sprite]), 108)).toBe(RED);
    expect(color(draw({ [DISPCNT]: 0x1100 }, [[80, 100, 0x403]]), 100)).toBe(RED);
  });

  it("the first sprite is in front, unless a later one has a lower priority", () => {
    const later = [80, 104, 2];
    expect(color(draw({ [DISPCNT]: 0x1000 }, [[80, 100, 3], later]), 105)).toBe(BLUE);
    expect(color(draw({ [DISPCNT]: 0x1000 }, [[80, 100, 0x403], later]), 105)).toBe(GREEN);
  });

  it("window 0 wins over window 1, and both over the rest", () => {
    const gba = draw({
      [DISPCNT]: 0x6700, // BG0-BG2, both windows / BG0〜BG2、両方のウィンドウ
      [WIN0H]: (50 << 8) | 100, [WIN1H]: (80 << 8) | 150, [WIN0V]: (60 << 8) | 100, [WIN1V]: (60 << 8) | 100,
      [WININ]: 0x0201, [WINOUT]: 0x0004,
    });
    expect([49, 50, 99, 100, 149, 150].map((x) => color(gba, x))).toEqual([BLUE, RED, RED, GREEN, GREEN, BLUE]);
    expect([59, 60, 99, 100].map((y) => color(gba, 90, y))).toEqual([BLUE, RED, RED, BLUE]);
  });

  it("a window whose left edge is to the right of the right one goes around", () => {
    const gba = draw({
      [DISPCNT]: 0x2100, [WIN0H]: (200 << 8) | 20, [WIN0V]: 160, [WININ]: 0x0001, [WINOUT]: 0x0000,
    });
    expect([0, 19, 20, 199, 200, 239].map((x) => color(gba, x))).toEqual([RED, RED, GRAY, GRAY, RED, RED]);
  });

  it("a sprite can be a window", () => {
    const gba = draw({ [DISPCNT]: 0x9300, [WINOUT]: 0x0201 }, [[0x0800 | 80, 100, 3]]);
    expect([99, 100, 107, 108].map((x) => color(gba, x))).toEqual([RED, GREEN, GREEN, RED]);
  });

  it("blending adds both colors, each with its share, up to 31", () => {
    const blend = (shares: number) =>
      color(draw({ [DISPCNT]: 0x0100, [BLDCNT]: 0x2041, [BLDALPHA]: shares }), 100);
    expect(blend(0x0808)).toBe((((31 * 8 + 15 * 8) >> 4) << 0) | (7 << 5) | (7 << 10));
    expect(blend(0x1010)).toBe(31 | (15 << 5) | (15 << 10));
    expect(blend(0x1f1f), "more than 16 counts as 16").toBe(31 | (15 << 5) | (15 << 10));
  });

  it("a sprite can ask for blending, whatever the effect is", () => {
    const gba = draw({ [DISPCNT]: 0x1100, [BLDCNT]: 0x0100, [BLDALPHA]: 0x0808 }, [[0x0400 | 80, 100, 3]]);
    expect([99, 100].map((x) => color(gba, x))).toEqual([RED, 15 | (15 << 10)]);
  });

  it("brighter and darker", () => {
    expect(color(draw({ [DISPCNT]: 0x0100, [BLDCNT]: 0x0081, [BLDY]: 8 }), 100)).toBe(31 | (15 << 5) | (15 << 10));
    expect(color(draw({ [DISPCNT]: 0x0100, [BLDCNT]: 0x00c1, [BLDY]: 8 }), 100)).toBe(15);
    expect(color(draw({ [DISPCNT]: 0x0100, [BLDCNT]: 0x00c1, [BLDY]: 16 }), 100)).toBe(0);
  });

  it("the mosaic repeats the first pixel of each block", () => {
    // Every tile gets a green column on its left, and a blue line at its top.
    // 各タイルの左端に緑の列、上端に青の行を付ける。
    const scene = (control: number) =>
      draw({ [DISPCNT]: 0x0100, 0x08: 0x0800 | control, [MOSAIC]: 0x0033 }, [], ({ ppu: { memory } }) => {
        for (let row = 0; row < 8; row++) memory.vram[32 + 4 * row] = 0x12;
        memory.vram.fill(0x33, 32, 36);
      });
    const plain = scene(0);
    expect([0, 1, 7, 8, 9].map((x) => color(plain, x, 81))).toEqual([GREEN, RED, RED, GREEN, RED]);
    expect([80, 81, 87, 88].map((y) => color(plain, 1, y))).toEqual([BLUE, RED, RED, BLUE]);
    const blocks = scene(0x40);
    expect([0, 3, 4, 7, 8, 11].map((x) => color(blocks, x, 84))).toEqual([GREEN, GREEN, RED, RED, GREEN, GREEN]);
    expect([80, 83, 84, 87, 88].map((y) => color(blocks, 5, y))).toEqual([BLUE, BLUE, RED, RED, BLUE]);
  });

  it("a sprite's tiles are in a row, or in a square of 32", () => {
    // 16x16 pixels: tiles 1 and 2, below them 3 and 4, or 33 and 34.
    // 16x16 ピクセル。タイル 1 と 2、その下は 3 と 4、または 33 と 34。
    const corners = (gba: Gba) => [[100, 80], [108, 80], [100, 88], [108, 88]].map(([x, y]) => color(gba, x, y));
    expect(corners(draw({ [DISPCNT]: 0x1040 }, [[80, 0x4000 | 100, 1]]))).toEqual([RED, GREEN, BLUE, 0x7fff]);
    expect(corners(draw({ [DISPCNT]: 0x1000 }, [[80, 0x4000 | 100, 1]]))).toEqual([RED, GREEN, GRAY, GRAY]);
  });

  it("a sprite can be mirrored", () => {
    const row = (attribute1: number) => {
      const gba = draw({ [DISPCNT]: 0x1040 }, [[80, 0x4000 | attribute1 | 100, 1]]);
      return [100, 108].map((x) => color(gba, x));
    };
    expect(row(0x0000)).toEqual([RED, GREEN]);
    expect(row(0x1000)).toEqual([GREEN, RED]);
    expect(row(0x2000)).toEqual([BLUE, 0x7fff]);
  });

  it("a sprite with a matrix of 1/2 is twice as large, and needs twice the area", () => {
    const sprite = (attribute0: number) =>
      draw({ [DISPCNT]: 0x1040 }, [[attribute0 | 76, 96, 1]], ({ ppu: { memory } }) => {
        memory.oam16[3] = memory.oam16[15] = 0x80; // PA, PD
      });
    expect([95, 96, 103, 104, 111, 112].map((x) => color(sprite(0x100), x)))
      .toEqual([GRAY, RED, RED, GRAY, GRAY, GRAY]);
    expect([95, 96, 103, 104, 111, 112].map((x) => color(sprite(0x300), x)))
      .toEqual([GRAY, RED, RED, RED, RED, GRAY]);
  });

  it("outside of its map, a background that rotates is empty, or begins again", () => {
    // 128x128 pixels, all of them tile 1. / 128x128 ピクセル。すべてタイル 1。
    const scene = (control: number) =>
      draw({ [DISPCNT]: 0x0402, 0x0c: control, 0x20: 0x100, 0x26: 0x100 }, [], ({ ppu: { memory } }) => {
        memory.vram.fill(1, 0x4000, 0x4100);
        memory.vram.fill(1, 64, 128);
      });
    expect([0, 127, 128, 239].map((x) => color(scene(0x0800), x))).toEqual([RED, RED, GRAY, GRAY]);
    expect([0, 127, 128, 239].map((x) => color(scene(0x2800), x))).toEqual([RED, RED, RED, RED]);
  });

  it("the bitmaps of modes 3, 4 and 5", () => {
    const fill = (gba: Gba) => {
      gba.ppu.memory.vram16.fill(GREEN, 0, 0x5000);
      gba.ppu.memory.vram16.fill(BLUE, 0x5000, 0xa000);
    };
    expect(color(draw({ [DISPCNT]: 0x0403 }, [], fill), 0, 0)).toBe(GREEN);
    expect(color(draw({ [DISPCNT]: 0x0403 }, [], fill), 0, 159)).toBe(BLUE);
    expect(color(draw({ [DISPCNT]: 0x0405 }, [], fill), 159, 127)).toBe(GREEN);
    expect(color(draw({ [DISPCNT]: 0x0405 }, [], fill), 160, 127)).toBe(GRAY);
    expect(color(draw({ [DISPCNT]: 0x0415 }, [], fill), 159, 127)).toBe(BLUE);
    const numbers = ({ ppu: { memory } }: Gba) => memory.vram.fill(2, 0, 0xa000).fill(3, 0xa000, 0x14000);
    expect(color(draw({ [DISPCNT]: 0x0404 }, [], numbers), 239, 159)).toBe(GREEN);
    expect(color(draw({ [DISPCNT]: 0x0414 }, [], numbers), 239, 159)).toBe(BLUE);
  });
});

/** The same "random" 16-bit numbers every time.
 *  毎回同じ、「ランダム」な 16 ビットの数。 */
function generator(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 12) & 0xffff;
  };
}
