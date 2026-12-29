/**
 * Our own BIOS for the Game Boy Advance: the functions that calculate and
 * unpack. mGBA's test suite covers the arithmetic (gba-roms.spec.ts), so this is
 * mostly about unpacking. The packed data is made here, some by hand and some by
 * small packers.
 *
 * With Nintendo's BIOS in roms/gba/bios.bin, the last part calls the same
 * functions in both, and compares.
 *
 * 自作のゲームボーイアドバンス用 BIOS のうち、計算と展開の関数のテスト。計算は
 * mGBA のテスト集（gba-roms.spec.ts）でも調べるので、ここでは主に展開を扱う。
 * 圧縮データはここで作る。手で書いたものと、小さな圧縮プログラムによるものが
 * ある。
 *
 * roms/gba/bios.bin に任天堂の BIOS があれば、最後の部分で同じ関数を両方で
 * 呼び、結果を比べる。
 */

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Mode } from "../src/cores/gba/cpu/arm7tdmi";
import { Gba } from "../src/cores/gba/gba";
import { romPath } from "./helpers";

const ROM = 0x08000000;
const RAM = 0x02000000;
const VRAM = 0x06000000;
const SOURCE = RAM;
const TARGET = RAM + 0x10000;

/** A cartridge with one call and an endless loop.
 *  関数を 1 回呼び、あとは無限ループするだけのカートリッジ。 */
function consoleCalling(number: number, bios?: Uint8Array): Gba {
  const rom = new Uint8Array(0x100);
  new Uint32Array(rom.buffer).set([0xef000000 | (number << 16), 0xeafffffe]); // swi number;  b .
  const gba = new Gba(rom, { bios });
  gba.cpu.cpsr = Mode.System;
  gba.cpu.r.fill(0);
  gba.cpu.r[13] = 0x03007f00;
  gba.cpu.jump(ROM);
  return gba;
}

const returned = (gba: Gba) => gba.cpu.r[15] === ROM + 4 + 8 && gba.cpu.mode === Mode.System;

/** Until the function returns. / 関数から戻るまで動かす。 */
function finish(gba: Gba, each: () => void = () => {}): void {
  for (let steps = 0; !returned(gba); steps++) {
    if (steps > 2_000_000) throw new Error("the function doesn't come back");
    each();
    gba.step();
  }
}

function call(number: number, registers: number[], data: Uint8Array = new Uint8Array()): Gba {
  const gba = consoleCalling(number);
  gba.bus.largeRam.set(data);
  gba.cpu.r.set(registers);
  finish(gba);
  return gba;
}

const ram = (gba: Gba, address: number, length: number) => [
  ...gba.bus.largeRam.subarray(address - RAM, address - RAM + length),
];
const vram = (gba: Gba, address: number, length: number) => [
  ...gba.ppu.memory.vram.subarray(address - VRAM, address - VRAM + length),
];

// ---- packing / 圧縮 --------------------------------------------------------------------

const header = (method: number, size: number) => [method, size & 0xff, (size >>> 8) & 0xff, size >>> 16];

/** `closest`: the smallest distance that may be used.
 *  `closest`: 使ってよい最小の距離。 */
function packLz77(data: Uint8Array, closest: number): Uint8Array {
  const out = header(0x10, data.length);
  for (let at = 0; at < data.length; ) {
    let flags = 0;
    const blocks: number[] = [];
    for (let i = 0; i < 8 && at < data.length; i++) {
      let best = 0;
      let distance = 0;
      for (let d = closest; d <= Math.min(at, 4096); d++) {
        let n = 0;
        while (n < 18 && at + n < data.length && data[at + n] === data[at + n - d]) n++;
        if (n > best) [best, distance] = [n, d];
      }
      if (best >= 3) {
        flags |= 0x80 >> i;
        blocks.push(((best - 3) << 4) | ((distance - 1) >>> 8), (distance - 1) & 0xff);
        at += best;
      } else blocks.push(data[at++]);
    }
    out.push(flags, ...blocks);
  }
  return new Uint8Array(out);
}

function packRunLengths(data: Uint8Array): Uint8Array {
  const out = header(0x30, data.length);
  const run = (at: number) => {
    let n = 1;
    while (n < 130 && data[at + n] === data[at]) n++;
    return n;
  };
  for (let at = 0; at < data.length; ) {
    const same = run(at);
    if (same >= 3) {
      out.push(0x80 | (same - 3), data[at]);
      at += same;
      continue;
    }
    let n = 1;
    while (n < 128 && at + n < data.length && run(at + n) < 3) n++;
    out.push(n - 1, ...data.subarray(at, at + n));
    at += n;
  }
  return new Uint8Array(out);
}

type Tree = { weight: number; value?: number; children?: [Tree, Tree] };

function packHuffman(data: Uint8Array, bits: 4 | 8): Uint8Array {
  const values = bits === 8 ? [...data] : [...data].flatMap((byte) => [byte & 0xf, byte >>> 4]);
  const count = new Map<number, number>();
  for (const value of values) count.set(value, (count.get(value) ?? 0) + 1);
  let trees: Tree[] = [...count].map(([value, weight]) => ({ value, weight }));
  // Put the two rarest together until there is only one tree
  // 木が 1 本になるまで、最も少ない 2 つをまとめる
  while (trees.length > 1) {
    trees.sort((a, b) => a.weight - b.weight);
    const [a, b, ...rest] = trees;
    trees = [...rest, { weight: a.weight + b.weight, children: [a, b] }];
  }

  // Byte 0 is the size, byte 1 the root. Each pair of children goes to the end.
  // バイト 0 はサイズ、バイト 1 は根。子の組は、順に後ろへ足していく。
  const bytes = [0, 0];
  const codes = new Map<number, string>();
  const queue: [Tree, number, string][] = [[trees[0], 1, ""]];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [tree, at, code] = next;
    if (tree.children) {
      const [left, right] = tree.children;
      const distance = (bytes.length - (at & ~1) - 2) / 2;
      expect(distance).toBeLessThan(64);
      bytes[at] = distance | (left.children ? 0 : 0x80) | (right.children ? 0 : 0x40);
      queue.push([left, bytes.length, `${code}0`], [right, bytes.length + 1, `${code}1`]);
      bytes.push(0, 0);
    } else {
      bytes[at] = tree.value!;
      codes.set(tree.value!, code);
    }
  }
  while (bytes.length % 4) bytes.push(0);
  bytes[0] = bytes.length / 2 - 1;
  const stream = values.map((value) => codes.get(value)).join("");
  for (let i = 0; i < stream.length; i += 32) {
    const word = Number.parseInt(stream.slice(i, i + 32).padEnd(32, "0"), 2);
    bytes.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, word >>> 24);
  }
  return new Uint8Array([...header(0x20 | bits, data.length), ...bytes]);
}

function packDifferences(data: Uint8Array): Uint8Array {
  return new Uint8Array([...header(0x81, data.length), ...data.map((byte, i) => byte - (data[i - 1] ?? 0))]);
}

function packDifferences16(data: Uint8Array): Uint8Array {
  const units = new Uint16Array(data.slice().buffer);
  const packed = units.map((unit, i) => unit - (units[i - 1] ?? 0));
  return new Uint8Array([...header(0x82, data.length), ...new Uint8Array(packed.buffer)]);
}

/** Something like a picture: runs, repetitions, and a little noise. Always the
 *  same.
 *  画像に似たデータ。同じ値の並び、繰り返し、少しのノイズ。毎回同じになる。 */
function picture(length: number): Uint8Array {
  const data = new Uint8Array(length);
  let random = 1;
  for (let i = 0; i < length; i++) {
    random = (Math.imul(random, 1103515245) + 12345) >>> 0;
    const kind = (i >>> 6) & 3;
    if (kind === 0) data[i] = 0x11 * ((i >>> 7) & 7);
    else if (kind === 1) data[i] = i & 0x1f;
    else if (kind === 2) data[i] = data[i - 70];
    else data[i] = (random >>> 16) & 0x33;
  }
  return data;
}

const PICTURE = picture(3000);

/** Function, name, packed data, whether it is meant for the picture memory.
 *  関数、名前、圧縮データ、画面用メモリのためのものか。 */
const UNPACKING: [number, string, Uint8Array, boolean][] = [
  [0x11, "LZ77 (Wram)", packLz77(PICTURE, 1), false],
  [0x12, "LZ77 (Vram)", packLz77(PICTURE, 2), true],
  [0x13, "Huffman, 8 bits", packHuffman(PICTURE, 8), true],
  [0x13, "Huffman, 4 bits", packHuffman(PICTURE, 4), true],
  [0x14, "run lengths (Wram)", packRunLengths(PICTURE), false],
  [0x15, "run lengths (Vram)", packRunLengths(PICTURE), true],
  [0x16, "differences (Wram)", packDifferences(PICTURE), false],
  [0x17, "differences (Vram)", packDifferences(PICTURE), true],
  [0x18, "differences, 16 bits", packDifferences16(PICTURE), true],
];

// ---- the tests / テスト ----------------------------------------------------------------

describe("the GBA's own BIOS: unpacking", () => {
  it.each(UNPACKING)("SWI %x, %s", (number, _, packed, forVram) => {
    const gba = call(number, [SOURCE, TARGET], packed);
    expect(ram(gba, TARGET, PICTURE.length)).toEqual([...PICTURE]);
    expect(ram(gba, TARGET + PICTURE.length, 32), "nothing behind the end").toEqual(Array(32).fill(0));
    if (forVram) expect(vram(call(number, [SOURCE, VRAM], packed), VRAM, PICTURE.length)).toEqual([...PICTURE]);
  });

  it("LZ77: a reference into what is just being written", () => {
    // "7", then 18 bytes from 1 byte ago
    // 「7」のあと、1 バイト前から 18 バイト
    const packed = new Uint8Array([...header(0x10, 19), 0b01000000, 7, 0xf0, 0x00]);
    expect(ram(call(0x11, [SOURCE, TARGET], packed), TARGET, 20)).toEqual([...Array(19).fill(7), 0]);
    // The Vram version finds what was there before: 0 for every byte that is
    // still waiting.
    // Vram 版では、待っているバイトの代わりに前からあった値（0）が読まれる。
    expect(ram(call(0x12, [SOURCE, TARGET], packed), TARGET, 4)).not.toEqual([7, 7, 7, 7]);
  });

  it("Huffman: the example from the comment", () => {
    // A is 0, B is 10, C is 11. "ABAAC" and three more A: 0 10 0 0 11 0 0 0
    // A は 0、B は 10、C は 11。「ABAAC」と、A をあと 3 つ
    const tree = [3, 0x80, 0x41, 0xc0, 0x42, 0x43, 0, 0]; // size, root, A, fork, B, C / サイズ、根、A、分かれ道、B、C
    const packed = new Uint8Array([...header(0x28, 8), ...tree, 0, 0, 0, 0b01000110]);
    const text = String.fromCharCode(...ram(call(0x13, [SOURCE, TARGET], packed), TARGET, 8));
    expect(text).toBe("ABAACAAA");
  });

  it("BitUnPack: a font for tiles with 16 colors", () => {
    const description = SOURCE + 0x100;
    const data = new Uint8Array(0x108);
    data.set([0b10000001, 0b00001111, 0, 0xff]);
    // 4 bytes, from 1 bit to 4, add 6. Then the same, but to zeros as well.
    // 4 バイト、1 ビットから 4 ビットへ、6 を足す。次は、0 にも足す。
    data.set([4, 0, 1, 4, 6, 0, 0, 0], 0x100);
    expect(ram(call(0x10, [SOURCE, TARGET, description], data), TARGET, 16)).toEqual([
      0x07, 0, 0, 0x70, 0x77, 0x77, 0, 0, 0, 0, 0, 0, 0x77, 0x77, 0x77, 0x77,
    ]);
    data[0x107] = 0x80;
    expect(ram(call(0x10, [SOURCE, TARGET, description], data), TARGET, 4)).toEqual([0x67, 0x66, 0x66, 0x76]);
  });

  it("refuses to copy from the BIOS", () => {
    for (const number of [0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18]) {
      expect(ram(call(number, [0, TARGET]), TARGET, 64)).toEqual(Array(64).fill(0));
    }
  });

  it("does nothing if there is nothing to unpack", () => {
    const gba = call(0x11, [SOURCE, TARGET], new Uint8Array(header(0x10, 0)));
    expect(ram(gba, TARGET, 4)).toEqual([0, 0, 0, 0]);
  });
});

describe("the GBA's own BIOS: in the middle of a function", () => {
  const HANDLER = 0x03000000;
  const OTHER = RAM + 0x30000;
  // An interrupt handler that itself unpacks something, with the same function
  // それ自身も、同じ関数で何かを展開する割り込みハンドラ
  // prettier-ignore
  const PROGRAM = [
    0xe92d4010, // stmfd sp!, {r4, lr}
    0xe3a00301, // mov   r0, #04000000h
    0xe2800c02, // add   r0, r0, #200h
    0xe3a01008, // mov   r1, #8           timer 0 / タイマー 0
    0xe1c010b2, // strh  r1, [r0, #2]     IF
    0xe3a00402, // mov   r0, #02000000h
    0xe2800803, // add   r0, r0, #30000h
    0xe2801c80, // add   r1, r0, #8000h
    0xef110000, // swi   11h
    0xe8bd4010, // ldmfd sp!, {r4, lr}
    0xe12fff1e, // bx    lr
  ];

  it("interrupts are served, and may use the same function", () => {
    const small = packLz77(PICTURE.subarray(0, 100), 1);
    const gba = consoleCalling(0x11);
    gba.bus.largeRam.set(packLz77(PICTURE, 1));
    gba.bus.largeRam.set(small, OTHER - RAM);
    const write = (address: number, value: number) => gba.bus.write32(address, value, 0);
    PROGRAM.forEach((word, i) => write(HANDLER + 4 * i, word));
    write(0x03007ffc, HANDLER);
    write(0x04000200, 8); // IE
    write(0x04000208, 1); // IME
    write(0x04000100, 0xc00000 | (0x10000 - 5000)); // timer 0 / タイマー 0
    const mine = [4, 5, 6, 7, 8, 9, 10].map((i) => i * 0x1111);
    gba.cpu.r.set([SOURCE, TARGET, 0, 0, ...mine]);
    let interrupts = 0;
    finish(gba, () => {
      if (gba.cpu.r[15] === HANDLER + 8) interrupts++;
    });
    expect(interrupts).toBeGreaterThan(5);
    expect(ram(gba, TARGET, PICTURE.length)).toEqual([...PICTURE]);
    expect(ram(gba, OTHER + 0x8000, 100)).toEqual([...PICTURE.subarray(0, 100)]);
    expect([...gba.cpu.r.subarray(4, 11)], "R4 to R10 belong to the program").toEqual(mine);
    expect(gba.cpu.r[13]).toBe(0x03007f00);
  });

  it.each(UNPACKING)("a savestate during SWI %x, %s", (number, _, packed) => {
    const original = consoleCalling(number);
    original.bus.largeRam.set(packed);
    original.cpu.r.set([SOURCE, TARGET]);
    for (let i = 0; i < 1000; i++) original.step();
    expect(returned(original)).toBe(false);
    const copy = consoleCalling(number);
    copy.loadState(original.saveState());
    finish(copy);
    finish(original);
    expect(copy.time.now).toBe(original.time.now);
    expect(ram(copy, TARGET, PICTURE.length)).toEqual([...PICTURE]);
  });
});

/** Numbers that are the same every time, spread over all sizes.
 *  毎回同じで、いろいろな大きさに散らばった数。 */
function numbers(count: number): number[] {
  let random = 7;
  return Array.from({ length: count }, (_, i) => {
    random = (Math.imul(random, 1664525) + 1013904223) | 0;
    return random >> (i % 31);
  });
}

describe("the GBA's own BIOS: calculating", () => {
  it("square root", () => {
    for (const n of [0, 1, 2, 3, 4, 15, 16, 17, -1, ...numbers(200)]) {
      expect(call(0x08, [n]).cpu.r[0], `${n >>> 0}`).toBe(Math.floor(Math.sqrt(n >>> 0)));
    }
  });

  it("division", () => {
    const all = numbers(101).filter((n) => n !== 0);
    for (let i = 0; i + 1 < all.length; i++) {
      const [a, b] = [all[i], all[i + 1]];
      const { r } = call(0x06, [a, b]).cpu;
      expect([r[0], r[1], r[3]], `${a} / ${b}`).toEqual([(a / b) | 0, (a % b) | 0, Math.abs((a / b) | 0)]);
      expect(call(0x07, [b, a]).cpu.r[0]).toBe((a / b) | 0);
    }
  });

  it("the angle of a point", () => {
    // Within one part in 1000 of a circle / 誤差は円周の 1000 分の 1 以内
    for (let i = 0; i < 64; i++) {
      const angle = (i * Math.PI) / 32;
      const point = [Math.round(Math.cos(angle) * 10000), Math.round(Math.sin(angle) * 10000)];
      const difference = (call(0x0a, point).cpu.r[0] - i * 1024 + 0x18000) % 0x10000;
      expect(Math.abs(difference - 0x8000), `${point}`).toBeLessThan(66);
    }
  });

  it("the frequency of a key", () => {
    const wave = new Uint8Array(new Uint32Array([0, 0x10000000]).buffer);
    const frequency = (key: number, fine = 0) => call(0x1f, [SOURCE, key, fine], wave).cpu.r[0];
    expect(frequency(168)).toBe(0x08000000); // an octave below 180: half / 180 の 1 オクターブ下で半分
    expect(frequency(60)).toBe(0x10000000 / 1024);
    expect(frequency(156, 128)).toBeCloseTo(0x04000000 * (1 + (2 ** (1 / 12) - 1) / 2), -1);
    expect(frequency(200)).toBe(frequency(178, 255));
  });
});

const view = (gba: Gba) => new DataView(gba.bus.largeRam.buffer);

describe("the GBA's own BIOS: rotation", () => {
  /** Scale x, y, angle for sprites. / スプライトの x と y の倍率、角度。 */
  const sprite = (x: number, y: number, angle: number) => new Uint8Array(new Uint16Array([x, y, angle, 0]).buffer);

  it("sprites", () => {
    const matrix = (data: Uint8Array) => {
      const gba = call(0x0f, [SOURCE, TARGET, 1, 2], data);
      return [0, 2, 4, 6].map((i) => view(gba).getInt16(TARGET - RAM + i, true));
    };
    expect(matrix(sprite(0x100, 0x100, 0))).toEqual([0x100, 0, 0, 0x100]);
    expect(matrix(sprite(0x100, 0x100, 0x4000))).toEqual([0, -0x100, 0x100, 0]);
    expect(matrix(sprite(0x200, 0x80, 0x80ff))).toEqual([-0x200, 0, 0, -0x80]);
    expect(matrix(sprite(0x100, 0x100, 0x2000))).toEqual([181, -181, 181, 181]); // 256 * sin(45 deg)
  });

  it("sprites, right into OAM", () => {
    const gba = call(0x0f, [SOURCE, 0x07000006, 1, 8], sprite(0x100, 0x100, 0x4000));
    expect([6, 14, 22, 30].map((i) => gba.peek(0x07000000 + i) | (gba.peek(0x07000001 + i) << 8))).toEqual([
      0, 0xff00, 0x100, 0,
    ]);
  });

  it("backgrounds: the center stays where it is", () => {
    const data = new DataView(new ArrayBuffer(40));
    for (const [i, angle] of [0x2000, 0xb300].entries()) {
      data.setInt32(20 * i, 128 << 8, true);
      data.setInt32(20 * i + 4, 64 << 8, true);
      [120, 80, 0x100, 0x180, angle].forEach((value, j) => data.setUint16(20 * i + 8 + 2 * j, value, true));
    }
    const gba = call(0x0e, [SOURCE, TARGET, 2], new Uint8Array(data.buffer));
    for (let at = TARGET - RAM; at < TARGET - RAM + 32; at += 16) {
      const [a, b, c, d] = [0, 2, 4, 6].map((i) => view(gba).getInt16(at + i, true));
      const [x, y] = [8, 12].map((i) => view(gba).getInt32(at + i, true));
      expect([x + a * 120 + b * 80, y + c * 120 + d * 80]).toEqual([128 << 8, 64 << 8]);
      expect(Math.hypot(a, b)).toBeCloseTo(0x100, -1);
      expect(Math.hypot(c, d)).toBeCloseTo(0x180, -1);
    }
  });
});

// ---- ours and Nintendo's / 自作のものと任天堂のもの ---------------------------------------

const DUMP = romPath("gba/bios.bin");

describe.skipIf(!existsSync(DUMP))("the same calls in Nintendo's BIOS", () => {
  const compare = (number: number, registers: number[], data: Uint8Array, results: readonly number[]) => {
    const [ours, theirs] = [undefined, new Uint8Array(readFileSync(DUMP))].map((bios) => {
      const gba = consoleCalling(number, bios);
      gba.bus.largeRam.set(data);
      gba.cpu.r.set(registers);
      finish(gba);
      return gba;
    });
    const where = `SWI ${number.toString(16)} (${registers})`;
    expect(results.map((i) => ours.cpu.r[i]), where).toEqual(results.map((i) => theirs.cpu.r[i]));
    expect(Buffer.compare(ours.bus.largeRam, theirs.bus.largeRam), `${where}: RAM`).toBe(0);
    expect(Buffer.compare(ours.ppu.memory.vram, theirs.ppu.memory.vram), `${where}: picture memory`).toBe(0);
  };
  const NOTHING = new Uint8Array();

  it("arithmetic", () => {
    const all = numbers(200);
    for (let i = 0; i + 1 < all.length; i++) {
      const [a, b] = [all[i], all[i + 1] || 1];
      compare(0x06, [a, b], NOTHING, [0, 1, 3]);
      compare(0x07, [b, a], NOTHING, [0, 1, 3]);
      compare(0x08, [a], NOTHING, [0]);
      compare(0x09, [a >> 16], NOTHING, [0, 1, 3]);
      compare(0x0a, [a >> 16, b >> 16], NOTHING, [0]);
    }
  });

  it("frequencies", () => {
    const wave = new Uint8Array(new Uint32Array([0, 0x12345678]).buffer);
    for (let key = 0; key < 256; key++) compare(0x1f, [SOURCE, key, (key * 37) & 0xff], wave, [0]);
  });

  it("rotation", () => {
    const all = new Uint8Array(new Int32Array(numbers(1500)).buffer);
    compare(0x0e, [SOURCE, TARGET, 256], all, []);
    compare(0x0f, [SOURCE, TARGET, 256, 2], all, []);
    compare(0x0f, [SOURCE, TARGET, 256, 8], all, []);
  });

  it.each(UNPACKING)("SWI %x, %s", (number, _, packed, forVram) => {
    compare(number, [SOURCE, TARGET], packed, []);
    if (forVram) compare(number, [SOURCE, VRAM], packed, []);
  });

  it("BitUnPack", () => {
    for (const from of [1, 2, 4, 8]) {
      for (const to of [1, 2, 4, 8, 16, 32].filter((bits) => bits >= from)) {
        for (const add of [0, 1, 0x80000001]) {
          const data = PICTURE.slice(0, 0x400);
          data.set(new Uint8Array(new Uint32Array([0x100 | (from << 16) | (to << 24), add]).buffer), 0x200);
          compare(0x10, [SOURCE, TARGET, SOURCE + 0x200], data, []);
        }
      }
    }
  });
});
