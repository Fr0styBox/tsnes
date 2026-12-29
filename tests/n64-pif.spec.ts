/**
 * The serial side: four controllers, what is plugged into them, EEPROM, and
 * the security chip's riddle.
 *
 * シリアル側のテスト。4 つのコントローラー、そこに差し込むもの、EEPROM、
 * セキュリティチップの問答。
 */

import { describe, expect, it } from "vitest";
import type { Hardware } from "../src/cores/n64/library";
import { N64, N64Button, packPad } from "../src/cores/n64/n64";
import { PAK_BYTES } from "../src/cores/n64/pif";

function makeRom(): Uint8Array {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40, 0, 0, 0, 0, 0x80, 0x00, 0x04, 0x00]);
  return rom;
}
const n64 = (hardware: Partial<Hardware> = {}) =>
  new N64(makeRom(), false, { save: "none", paks: ["controller", "rumble", "none", "none"], ...hardware });

/** Send a list of commands by SI DMA and get the answers, as a game would.
 *  ゲームと同じように、SI DMA でコマンドのリストを送り、応答を受け取る。 */
function ask(m: N64, list: number[]): number[] {
  const { bus } = m;
  const at = 0x3000;
  for (let i = 0; i < 64; i++) m.pokeRam(at + i, i === 63 ? 1 : (list[i] ?? 0xfe));
  bus.write32(0x04800000, at);
  bus.write32(0x04800010, 0);
  while (bus.read32(0x04800018) & 1) bus.tick(1000);
  bus.write32(0x04800004, 0);
  while (bus.read32(0x04800018) & 1) bus.tick(1000);
  return Array.from({ length: 64 }, (_, i) => m.peek(at + i));
}

/** The CRC that a controller sends after 32 bytes, one byte at a time.
 *  コントローラーが 32 バイトの後に送る CRC。1 バイトずつ計算する。 */
function crc(bytes: number[]): number {
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x85) & 0xff : c << 1;
  }
  return c;
}

/** Addresses carry a checksum in their lower five bits. We send none.
 *  アドレスの下位 5 ビットはチェックサムになっている。ここでは付けない。 */
const readPak = (port: number, addr: number) => [...new Array(port).fill(0), 3, 33, 2, addr >> 8, addr & 0xff];
const writePak = (port: number, addr: number, bytes: number[]) =>
  [...new Array(port).fill(0), 35, 1, 3, addr >> 8, addr & 0xff, ...bytes];
const block = Array.from({ length: 32 }, (_, i) => (i * 37 + 5) & 255);

describe("n64 controllers", () => {
  it("answers for all four, each with its own buttons", () => {
    const m = n64();
    for (let i = 0; i < 4; i++) m.setButtons(i, packPad(N64Button.A | (i + 1), 10 * i, -10 * i));
    const got = ask(m, [0, 1, 2, 3].flatMap(() => [1, 4, 1, 0, 0, 0, 0]));
    for (let i = 0; i < 4; i++) {
      expect(got.slice(7 * i, 7 * i + 7)).toEqual([1, 4, 1, 0x80, i + 1, 10 * i, (-10 * i) & 0xff]);
    }
  });

  it("tells what they are, and whether there is a pak in them", () => {
    const m = n64();
    const got = ask(m, [0, 1, 2, 3].flatMap(() => [1, 3, 0, 0, 0, 0]));
    expect([0, 1, 2, 3].map((i) => got.slice(6 * i + 3, 6 * i + 6))).toEqual(
      [[5, 0, 1], [5, 0, 1], [5, 0, 2], [5, 0, 2]]);
  });

  it("skips ports and filler, and marks what nobody answers", () => {
    const m = n64();
    m.setButtons(2, packPad(N64Button.Start, 0, 0));
    const got = ask(m, [0xff, 0, 0xff, 0xfd, 1, 4, 1, 0, 0, 0, 0, 1, 4, 0x77, 0, 0, 0, 0, 2, 8, 4, 0]);
    expect(got.slice(4, 11)).toEqual([1, 4, 1, 0x10, 0, 0, 0]);
    expect(got[12]).toBe(0x84); // no such command / そのコマンドはない
    expect(got[19]).toBe(0x88); // no EEPROM / EEPROM はない
  });

  it("asking again doesn't need a new list", () => {
    const m = n64();
    ask(m, [1, 4, 1, 0, 0, 0, 0]);
    m.setButtons(0, packPad(N64Button.B, 0, 0));
    m.bus.write32(0x04800004, 0);
    m.bus.tick(300000);
    expect(m.peek(0x3003)).toBe(0x40);
  });
});

describe("n64 paks", () => {
  it("Controller Pak: remembers, checks, and is saved once it has been used", () => {
    const m = n64({ save: "eeprom4k" });
    expect(m.batteryRam()!.length).toBe(512);
    const sent = ask(m, writePak(0, 0x4000, block));
    expect(sent[5 + 32]).toBe(crc(block));
    const got = ask(m, readPak(0, 0x4000));
    expect(got.slice(5, 37)).toEqual(block);
    expect(got[37]).toBe(crc(block));

    expect(m.hasSaved()).toBe(true);
    const saved = m.batteryRam()!.slice();
    expect(saved.length).toBe(512 + 4 * PAK_BYTES);
    const next = n64({ save: "eeprom4k" });
    next.loadBattery(saved);
    expect(ask(next, readPak(0, 0x4000)).slice(5, 37)).toEqual(block);
    expect(next.batteryRam()).toEqual(saved);

    // A save from before there were paks still fits.
    // パックがなかったころのセーブデータも読み込める。
    const old = n64({ save: "eeprom4k" });
    old.loadBattery(new Uint8Array(512).fill(3));
    expect(old.batteryRam()).toEqual(new Uint8Array(512).fill(3));
    old.loadBattery(new Uint8Array(100));
    expect(old.batteryRam()![0]).toBe(3);
  });

  it("Controller Pak: is formatted", () => {
    const m = n64();
    const page = (n: number) =>
      [0, 32, 64, 96, 128, 160, 192, 224].flatMap((i) => ask(m, readPak(0, n * 256 + i)).slice(5, 37));
    const id = page(0);
    const half = (from: number[], at: number) => (from[at] << 8) | from[at + 1];
    for (const at of [0x20, 0x60, 0x80, 0xc0]) {
      let sum = 0;
      for (let i = 0; i < 28; i += 2) sum += half(id, at + i);
      expect(half(id, at + 28)).toBe(sum & 0xffff);
      expect(half(id, at + 30)).toBe((0xfff2 - sum) & 0xffff);
      expect(id[at + 25] & 1).toBe(1);
      expect(id[at + 26]).toBe(1); // one bank / バンクは 1 つ
    }
    const table = page(1);
    expect(page(2)).toEqual(table);
    const entries = table.slice(10);
    expect(entries.every((b, i) => b === (i & 1 ? 3 : 0))).toBe(true); // all free / すべて空き
    expect(table[1]).toBe(entries.reduce((a, b) => a + b) & 0xff);
  });

  it("Rumble Pak: identifies itself and runs its motor", () => {
    const m = n64();
    expect(ask(m, readPak(1, 0x8000)).slice(6, 38)).toEqual(new Array(32).fill(0x80));
    expect(m.rumble).toBe(0);
    ask(m, writePak(1, 0xc000, new Array(32).fill(1)));
    expect(m.rumble).toBe(2);
    const copy = n64();
    copy.loadState(m.saveState());
    expect(copy.rumble).toBe(2);
    ask(m, writePak(1, 0xc000, new Array(32).fill(0)));
    expect(m.rumble).toBe(0);
    expect(m.batteryRam()).toBeNull();
  });

  it("no pak: the checksum comes back inverted", () => {
    const m = n64();
    const got = ask(m, readPak(2, 0x8000));
    expect(got[7 + 32]).toBe(0xff);
    expect(ask(m, writePak(2, 0, block))[7 + 32]).toBe(crc(block) ^ 0xff);
  });
});

describe("n64 EEPROM", () => {
  it.each([["eeprom4k", 512, 0x80], ["eeprom16k", 2048, 0xc0]] as const)("%s", (save, size, id) => {
    const m = n64({ save });
    const none = [0, 0, 0, 0];
    expect(m.batteryRam()!.length).toBe(size);
    expect(ask(m, [...none, 1, 3, 0, 0, 0, 0]).slice(7, 10)).toEqual([0, id, 0]);
    const last = size / 8 - 1;
    const bytes = [1, 2, 3, 4, 5, 6, 7, 8];
    ask(m, [...none, 10, 1, 5, last, ...bytes, 0xff]);
    expect(m.hasSaved()).toBe(true);
    expect([...m.batteryRam()!.subarray(size - 8)]).toEqual(bytes);
    expect(ask(m, [...none, 2, 8, 4, last]).slice(8, 16)).toEqual(bytes);
  });
});

describe("n64 security chip", () => {
  /** Riddle a 6105 or another chip with 30 digits.
   *  6105 か別のチップに、30 桁の問いを出す。 */
  function riddle(question: string, chip: string): string {
    const m = n64();
    if (chip === "6105") Object.assign(m.bus.pif, { security: true });
    const { bus } = m;
    const at = (i: number) => parseInt(question.slice(i, i + 2), 16);
    for (let i = 0; i < 64; i++) m.pokeRam(0x3000 + i, i >= 48 && i < 63 ? at(2 * (i - 48)) : i === 63 ? 2 : 0xff);
    bus.write32(0x04800000, 0x3000);
    bus.write32(0x04800010, 0);
    bus.tick(10000);
    bus.write32(0x04800004, 0);
    bus.tick(300000);
    const answer = Array.from({ length: 15 }, (_, i) => m.peek(0x3000 + 48 + i).toString(16).padStart(2, "0"));
    expect([m.peek(0x302e), m.peek(0x302f), m.peek(0x303f)]).toEqual([0, 0, 0]);
    return answer.join("");
  }

  it("most chips invert everything", () => {
    expect(riddle("0123456789abcdef0123456789abcd", "6102")).toBe("fedcba9876543210fedcba98765432");
  });

  it("the 6105 scrambles each digit by the one before", () => {
    // By hand, for a question of zeros: each answer is the key itself, and
    // the next key is looked up with it: b -> f -> 9 ...
    // 問いがすべて 0 の場合を手で計算したもの。どの応答も鍵そのもので、次の鍵は
    // その鍵を使って表から引く。b -> f -> 9 …
    const answer = riddle("0".repeat(30), "6105");
    expect(answer.slice(0, 2)).toBe("bf");
    // One digit changes that digit, by 5 for each 1, and only later ones.
    // 1 桁を変えると、その桁の応答が 1 につき 5 ずつ変わり、ほかに変わるのは
    // 後ろの桁だけ。
    const other = riddle("0".repeat(10) + "1" + "0".repeat(19), "6105");
    expect(other.slice(0, 10)).toBe(answer.slice(0, 10));
    expect(parseInt(other[10], 16)).toBe((parseInt(answer[10], 16) + 5) & 15);
    expect(other).not.toBe(answer);
  });
});
