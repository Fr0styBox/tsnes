/**
 * The cartridge: its bus, DMA, and the kinds of save memory.
 *
 * What to expect from odd accesses was measured on consoles by the authors of
 * n64-systemtest (lemmy-64, MIT licence; src/tests/cart_memory, pif_memory and
 * sp_memory). Its rules are written out here again, so no ROM is needed.
 *
 * カートリッジのテスト。バス、DMA、各種のセーブメモリを調べる。
 *
 * 変則的なアクセスの結果は、n64-systemtest の作者たちが実機で測定したもの
 * （lemmy-64、MIT ライセンス。src/tests/cart_memory、pif_memory、sp_memory）。
 * その規則をここに書き直してあるので、ROM は必要ない。
 */

import { describe, expect, it } from "vitest";
import { MI_PI } from "../src/cores/n64/bus";
import type { SaveType } from "../src/cores/n64/library";
import { hardwareFor } from "../src/cores/n64/library";
import { N64 } from "../src/cores/n64/n64";
import { parseN64Rom } from "../src/cores/n64/rom";

const CART = 0x10001000;
const PI_DRAM_ADDR = 0x04600000;
const PI_CART_ADDR = 0x04600004;
const PI_RD_LEN = 0x04600008;
const PI_WR_LEN = 0x0460000c;
const PI_STATUS = 0x04600010;

function makeRom(code = "    ", fill: (i: number) => number = (i) => i): Uint8Array {
  const rom = new Uint8Array(0x4000);
  rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0x00, 0x04, 0x00]);
  for (let i = 0; i < 4; i++) rom[0x3b + i] = code.charCodeAt(i);
  for (let i = 0x1000; i < rom.length; i++) rom[i] = fill(i - 0x1000);
  return rom;
}

const console64 = (save: SaveType) =>
  new N64(makeRom(), false, { save, paks: ["none", "none", "none", "none"] });

/** DMA, and wait for it. Returns how many cycles it took.
 *  DMA を始め、終わるまで待つ。戻り値はかかったサイクル数。 */
function dma(m: N64, length: number, dram: number, cart: number, toCart = false): number {
  const { bus } = m;
  bus.write32(PI_DRAM_ADDR, dram);
  bus.write32(PI_CART_ADDR, cart);
  bus.write32(toCart ? PI_RD_LEN : PI_WR_LEN, length - 1);
  const start = bus.cycles;
  while (bus.read32(PI_STATUS) & 1) bus.tick(10);
  return bus.cycles - start;
}

describe("n64 cartridge DMA", () => {
  /** What a transfer leaves in memory, and how far both addresses move.
   *  転送後のメモリの内容と、2 つのアドレスがどれだけ進むかを調べる。 */
  function check(crooked: number, page: number, size: number, bytes: (number | null)[], cart: number, dram: number) {
    const m = new N64(makeRom());
    const to = 0x10000 + page + crooked;
    m.mem.u8.fill(0xaa, 0x10000 - 0x100, 0x11000);
    dma(m, size, to, CART);
    const got = Array.from({ length: bytes.length + 32 }, (_, i) => m.peek(to - 16 + i));
    const blank = new Array(16).fill(0xaa);
    const what = `${size} bytes to ${page + crooked}`;
    expect(got, what).toEqual([...blank, ...bytes.map((b) => b ?? 0xaa), ...blank]);
    expect(m.bus.read32(PI_CART_ADDR) - CART, what).toBe(cart);
    expect(m.bus.read32(PI_DRAM_ADDR) - to, what).toBe(dram);
    expect(m.bus.read32(PI_STATUS), what).toBe(8);
  }
  const even = (n: number) => (n + 1) & ~1;

  it("transfers odd sizes", () => {
    for (const size of [1, 2, 3, 4, 5, 7, 124, 125, 126, 127, 128, 129, 131, 133]) {
      const n = size >= 126 ? even(size) : size;
      check(0, 16, size, Array.from({ length: n }, (_, i) => i & 255), even(n), (n + 7) & ~7);
    }
  });

  it("loses bytes if the address in RDRAM isn't a multiple of 8", () => {
    // `first`: how much fits into the first load, up to 128 bytes or the end of a row.
    // `first`: 最初の読み込みに入る量。128 バイトまで、または行の終わりまで。
    for (const [page, first, sizes] of [
      [16, 128, [1, 2, 6, 7, 8, 16, 119, 120, 121, 122, 128, 284]],
      [2048 - 64, 64, [1, 2, 6, 7, 8, 16, 50, 51, 52, 53, 66, 284]],
    ] as const) {
      for (const size of sizes) {
        const crooked = 6;
        const loaded = size >= first - 2 - crooked ? even(size) : size;
        const n = Math.max(0, loaded < first - crooked ? loaded - crooked : loaded);
        const bytes = Array.from({ length: n }, (_, i) =>
          i >= first - 2 * crooked && i < first - crooked ? null : i & 255);
        check(crooked, page, size, bytes, even(loaded), ((n + crooked + 7) & ~7) - crooked);
      }
    }
  });

  it("loses them twice right before the end of a row", () => {
    for (const [crooked, sizes] of [
      [2, [1, 2, 4, 6, 7, 8, 16, 131, 132, 133, 224]],
      [4, [1, 2, 3, 4, 6, 7, 8, 16, 127, 128, 129, 130, 133, 224]],
      [6, [1, 2, 4, 6, 7, 8, 16, 123, 124, 125, 126, 224]],
    ] as const) {
      for (const size of sizes) {
        const row = 8 - crooked;
        const loaded = size >= row ? even(size) : size;
        let n = Math.max(0, loaded < row ? loaded - crooked : loaded);
        const second = row + 128 - crooked;
        if (n > second) n += crooked;
        const bytes = Array.from({ length: n }, (_, i) => {
          if (i >= Math.max(0, row - crooked) && i < row) return null;
          if (i >= second && i < second + crooked) return null;
          return (i >= second ? i - crooked : i) & 255;
        });
        check(crooked, 2048 - 8, size, bytes, even(loaded), ((n + crooked + 7) & ~7) - crooked);
      }
    }
  });

  it("takes as long as the cartridge's speed settings say", () => {
    const m = new N64(makeRom());
    // From the header: latency 0x40, pulse 0x12, release 3, pages of 512 bytes.
    // ヘッダの値: レイテンシ 0x40、パルス幅 0x12、リリース 3、ページは 512
    // バイト。
    const expected = (n: number) => 1.5 * ((n / 512) * (0x40 + 15) + (n / 2) * (0x12 + 3 + 2));
    const time = dma(m, 0x2000, 0x10000, CART);
    expect(time / expected(0x2000)).toBeGreaterThan(1);
    expect(time / expected(0x2000)).toBeLessThan(1.05);
    expect((0x2000 / time) * 93.75).toBeCloseTo(5.3, 1); // MB per second / MB/秒
  });

  it("does one at a time, and reports attempts to start another", () => {
    const { bus } = new N64(makeRom());
    bus.write32(PI_DRAM_ADDR, 0x10000);
    bus.write32(PI_CART_ADDR, CART);
    bus.write32(PI_WR_LEN, 0xff);
    bus.write32(PI_WR_LEN, 0xff);
    expect(bus.read32(PI_STATUS)).toBe(5); // busy, error / ビジー、エラー
    bus.tick(100000);
    expect(bus.read32(PI_STATUS)).toBe(12); // error, interrupt / エラー、割り込み
    bus.write32(PI_STATUS, 3);
    expect(bus.read32(PI_STATUS)).toBe(0);
    expect(bus.read32(0x04300008) & MI_PI).toBe(0);
  });
});

describe("n64 cartridge, accessed by the CPU", () => {
  const DATA = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x21, 0x43, 0x65, 0x87, 0x99, 0xba, 0xdc, 0xfe, 0xa9, 0x88];
  const { bus } = new N64(makeRom("    ", (i) => DATA[i] ?? 0));

  it("reads words, but only the first half of each by halves", () => {
    const read = (n: number, f: (a: number) => number, size: number) =>
      Array.from({ length: n }, (_, i) => f.call(bus, CART + i * size));
    expect(read(4, bus.read32, 4)).toEqual([0x01234567, 0x89abcdef, 0x21436587, 0x99badcfe]);
    expect(read(8, bus.read16, 2)).toEqual([0x0123, 0x89ab, 0x89ab, 0x2143, 0x2143, 0x99ba, 0x99ba, 0xa988]);
    expect(read(8, bus.read8, 1)).toEqual([0x01, 0x23, 0x89, 0xab, 0x89, 0xab, 0x21, 0x43]);
  });

  it("gives back what was just written, once, and for a short while", () => {
    bus.write32(0x10000000, 0xbadc0ffe);
    bus.write32(CART, 0xdecaf); // ignored, as the first isn't done / 1 つ目が終わっていないので無視される
    expect(bus.read32(PI_STATUS)).toBe(2);
    expect(bus.read32(CART)).toBe(0xbadc0ffe);
    expect(bus.read32(PI_STATUS)).toBe(0);
    expect(bus.read32(CART)).toBe(0x01234567);
    bus.write8(CART, 0xba);
    expect(bus.read32(CART)).toBe(0xba000000);
    bus.write8(CART + 1, 0x123456ba);
    expect(bus.read32(CART)).toBe(0x56ba0000);
    bus.write64(CART, 0x98765432, 0x1af1231a);
    expect(bus.read32(CART)).toBe(0x98765432);
    bus.write32(CART, 0xbadc0ffe);
    bus.tick(330); // 110 rounds of a loop in the original / 元のテストではループ 110 回分
    expect(bus.read32(CART)).toBe(0x01234567);
  });
});

describe("n64 narrow stores outside of RDRAM", () => {
  it.each([["SP memory", 0x04000000], ["PIF RAM", 0x1fc007c0]])("%s: replace the whole word", (_, base) => {
    const { bus } = new N64(makeRom());
    const word = () => bus.read32(base) >>> 0;
    [0x78000000, 0x56780000, 0x34567800, 0x12345678].forEach((expected, i) => {
      bus.write32(base, 0xdeadbeef);
      bus.write8(base + i, 0x12345678);
      expect(word()).toBe(expected);
    });
    bus.write16(base, 0x12345678);
    expect(word()).toBe(0x56780000);
    bus.write16(base + 2, 0x12345678);
    expect(word()).toBe(0x12345678);
    bus.write32(base + 4, 0xbaddecaf);
    bus.write64(base, 0xabcdef98, 0x76543210);
    expect(word()).toBe(0xabcdef98);
    expect(bus.read32(base + 4) >>> 0).toBe(0xbaddecaf);
    expect([0, 1, 2, 3].map((i) => bus.read8(base + i))).toEqual([0xab, 0xcd, 0xef, 0x98]);
    expect([0, 2].map((i) => bus.read16(base + i))).toEqual([0xabcd, 0xef98]);
  });

  it("SP memory repeats", () => {
    const { bus } = new N64(makeRom());
    bus.write32(0x0403e000, 0x76543210);
    expect(bus.read32(0x04000000)).toBe(0x76543210);
  });
});

describe("n64 save memory", () => {
  const SAVE = 0x08000000;
  const COMMAND = 0x08010000;
  const text = [..."hello from 1999!"].map((c) => c.charCodeAt(0));

  function put(m: N64, at: number, bytes: number[]): void {
    bytes.forEach((b, i) => m.pokeRam(at + i, b));
  }
  const get = (m: N64, at: number, n: number) => Array.from({ length: n }, (_, i) => m.peek(at + i));
  function command(m: N64, value: number): void {
    m.bus.write32(COMMAND, value);
    m.bus.tick(300);
  }

  it("SRAM: writes and reads by DMA", () => {
    const m = console64("sram");
    expect(m.batteryRam()!.length).toBe(0x8000);
    expect(m.hasSaved()).toBe(false);
    put(m, 0x2000, text);
    dma(m, 16, 0x2000, SAVE + 0x120, true);
    expect([...m.batteryRam()!.subarray(0x120, 0x130)]).toEqual(text);
    expect(m.hasSaved()).toBe(true);
    expect(m.hasSaved()).toBe(false);
    dma(m, 16, 0x3000, SAVE + 0x120);
    expect(get(m, 0x3000, 16)).toEqual(text);
    expect(m.bus.read32(SAVE + 0x120)).toBe(0x68656c6c);
  });

  it("SRAM: three chips in Dezaemon 3D", () => {
    const m = console64("sram96k");
    put(m, 0x2000, text);
    dma(m, 16, 0x2000, SAVE + 0x80000, true);
    expect([...m.batteryRam()!.subarray(0x10000, 0x10010)]).toEqual(text);
    dma(m, 16, 0x2000, SAVE + 0xc0000, true); // there is no fourth / 4 つ目はない
    expect(m.batteryRam()!.length).toBe(0x18000);
  });

  it("no save memory: reads what is left on the bus", () => {
    const m = console64("none");
    expect(m.batteryRam()).toBeNull();
    expect(m.bus.read32(SAVE + 0x1234)).toBe(0x12341236);
    dma(m, 16, 0x2000, SAVE, true);
    expect(m.hasSaved()).toBe(false);
  });

  it.each([["flash", 1, 0x00c2001d], ["flashOld", 2, 0x00c2001e]] as const)("%s: commands", (kind, scale, id) => {
    const m = console64(kind);
    const saved = m.batteryRam()!;
    expect(saved.length).toBe(0x20000);
    const page = Array.from({ length: 128 }, (_, i) => (i * 5) & 255);

    command(m, 0xe1000000); // ask for the chip's ID / チップの ID を尋ねる
    dma(m, 8, 0x3000, SAVE);
    expect([m.bus.read32(0x3000), m.bus.read32(0x3004)]).toEqual([0x11118001, id]);

    command(m, 0xb4000000); // fill the page buffer, then write it to page 0x123
                            // ページバッファに入れ、それをページ 0x123 に書き込む
    put(m, 0x2000, page);
    dma(m, 128, 0x2000, SAVE, true);
    expect(m.hasSaved()).toBe(false);
    m.bus.write32(COMMAND, 0xa5000123);
    expect(m.hasSaved()).toBe(true);
    m.bus.tick(300);
    expect(m.bus.read32(SAVE) & 0x81).toBe(1); // busy for 3.5 ms / 3.5 ms の間ビジー
    m.bus.tick(3.5 * 93750);
    expect(m.bus.read32(SAVE) & 0x85).toBe(0x84); // and successful / 成功している
    expect([...saved.subarray(0x123 * 128, 0x124 * 128)]).toEqual(page);

    command(m, 0xf0000000); // read it back / 読み戻す
    dma(m, 128, 0x3000, SAVE + (0x123 * 128) / scale);
    expect(get(m, 0x3000, 128)).toEqual(page);

    // Writing again only turns ones into zeros...
    // もう一度書き込んでも、1 が 0 に変わるだけ…
    command(m, 0xb4000000);
    put(m, 0x2000, page.map((b) => b ^ 0xff));
    dma(m, 128, 0x2000, SAVE, true);
    command(m, 0xa5000123);
    m.bus.tick(4 * 93750);
    expect(new Set(saved.subarray(0x123 * 128, 0x124 * 128))).toEqual(new Set([0]));

    // ...until the sector is erased, which leaves the others alone.
    // …1 に戻すにはセクタを消去する。ほかのセクタは変わらない。
    saved[0x3fff] = saved[0xc000] = 7;
    command(m, 0x4b000123);
    command(m, 0x78000000);
    expect(m.bus.read32(SAVE) & 0x82).toBe(2);
    m.bus.tick(86 * 93750);
    expect(m.bus.read32(SAVE) & 0x88).toBe(0x88);
    expect(new Set(saved.subarray(0x8000, 0xc000))).toEqual(new Set([255]));
    expect([saved[0x3fff], saved[0xc000]]).toEqual([7, 7]);

    // The state includes a mode in the middle of something.
    // ステートには、処理の途中にあるモードも含まれる。
    command(m, 0xe1000000);
    const copy = console64(kind);
    copy.loadState(m.saveState());
    expect(copy.bus.read32(SAVE + 0)).toBe(0x11118001);
    expect(copy.batteryRam()).toEqual(saved);
  });

  it("knows what games have", () => {
    const save = (code: string) => hardwareFor(parseN64Rom(makeRom(code)));
    expect(save("NSME")).toMatchObject({ save: "eeprom4k" });
    expect(save("CZLE")).toMatchObject({ save: "sram", paks: ["rumble", "rumble", "rumble", "rumble"] });
    expect(save("NZSE")).toMatchObject({ save: "flashOld" });
    expect(save("NB7E")).toMatchObject({ save: "eeprom16k" });
    expect(save("NKTE")).toMatchObject({ save: "eeprom4k", paks: ["controller", "rumble", "rumble", "rumble"] });
  });
});
