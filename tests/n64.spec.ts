/**
 * What the N64 needs around its processors: recognizing ROMs and bringing them
 * into one byte order, the Machine interface, savestates, and GameShark codes.
 *
 * N64 のプロセッサ以外の土台となる部分のテスト。ROM の判別とバイト順の統一、
 * Machine インターフェース、ステートセーブ、GameShark コードを調べる。
 */

import { describe, expect, it } from "vitest";
import { createMachine } from "../src/cores/factory";
import {
  N64,
  N64Button,
  packPad,
  padStickX,
  padStickY,
} from "../src/cores/n64/n64";
import { parseN64Rom, sniffN64 } from "../src/cores/n64/rom";

/** Minimal synthetic .z64 image: PI config word, entry PC, CRCs,
 *  internal name, game code, version, and some payload to peek at.
 *  最小限の内容で作った.z64 イメージ。PI の設定ワード、開始 PC、CRC、内部名、
 *  ゲームコード、バージョンと、peek で読むためのデータが入っている。 */
function makeZ64(): Uint8Array {
  const rom = new Uint8Array(0x2000);
  rom.set([0x80, 0x37, 0x12, 0x40], 0x00); // PI BSD DOM1 config / PI BSD DOM1 の設定
  rom.set([0x80, 0x00, 0x04, 0x00], 0x08); // boot address / ブートアドレス
  rom.set([0xde, 0xad, 0xbe, 0xef], 0x10); // CRC1
  rom.set([0xca, 0xfe, 0xf0, 0x0d], 0x14); // CRC2
  const name = "TSNES TEST CART";
  for (let i = 0; i < 20; i++) {
    rom[0x20 + i] = i < name.length ? name.charCodeAt(i) : 0x20;
  }
  rom.set([0x4e, 0x54, 0x53, 0x45], 0x3b); // game code "NTSE" / ゲームコード"NTSE"
  rom[0x3f] = 2; // version / バージョン
  for (let i = 0x1000; i < 0x2000; i++) rom[i] = (i * 7) & 0xff;
  return rom;
}

function toV64(z64: Uint8Array): Uint8Array {
  const out = new Uint8Array(z64.length);
  for (let i = 0; i < z64.length; i += 2) {
    out[i] = z64[i + 1];
    out[i + 1] = z64[i];
  }
  return out;
}

function toN64Order(z64: Uint8Array): Uint8Array {
  const out = new Uint8Array(z64.length);
  for (let i = 0; i < z64.length; i += 4) {
    out[i] = z64[i + 3];
    out[i + 1] = z64[i + 2];
    out[i + 2] = z64[i + 1];
    out[i + 3] = z64[i];
  }
  return out;
}

describe("n64 rom sniffing and normalization", () => {
  const z64 = makeZ64();

  it("identifies all three dump byte orders", () => {
    expect(sniffN64(z64)).toBe("z64");
    expect(sniffN64(toV64(z64))).toBe("v64");
    expect(sniffN64(toN64Order(z64))).toBe("n64");
    expect(sniffN64(new Uint8Array(0x2000))).toBeNull();
  });

  it("normalizes every byte order to the same big-endian image", () => {
    const a = parseN64Rom(z64);
    const b = parseN64Rom(toV64(z64));
    const c = parseN64Rom(toN64Order(z64));
    expect(b.data).toEqual(a.data);
    expect(c.data).toEqual(a.data);
    expect(a.name).toBe("TSNES TEST CART");
    expect(a.gameCode).toBe("NTSE");
    expect(a.version).toBe(2);
    expect(a.entryPC).toBe(0x80000400);
    expect(a.crc1).toBe(0xdeadbeef);
    expect(a.crc2).toBe(0xcafef00d);
  });

  it("factory routes N64 images by magic regardless of file name", () => {
    const m = createMachine(toV64(z64), "whatever.bin");
    expect(m.system).toBe("n64");
    expect(m.screenWidth).toBe(320);
    expect(m.screenHeight).toBe(240);
    expect(m.framebuffer.length).toBe(320 * 240);
  });

  it("rejects a .z64-named file without the magic", () => {
    expect(() => createMachine(new Uint8Array(0x2000), "junk.z64")).toThrow();
  });
});

describe("n64 machine plumbing (N0 skeleton)", () => {
  const z64 = makeZ64();

  it("peeks ROM through the PI window and RDRAM through KSEG0/KSEG1", () => {
    const m = new N64(z64);
    // ROM payload at physical 0x10000000 + offset.
    // ROM のデータは、物理アドレス 0x10000000 + オフセットにある。
    expect(m.peek(0x10001000)).toBe((0x1000 * 7) & 0xff);
    // Virtual views strip to the same physical byte.
    // どの仮想アドレスも、同じ物理アドレスのバイトを指す。
    m.pokeRam(0x80001234, 0x5a);
    expect(m.peek(0x00001234)).toBe(0x5a);
    expect(m.peek(0xa0001234)).toBe(0x5a);
  });

  it("savestate roundtrip reproduces frame count and RDRAM", () => {
    const m = new N64(z64);
    for (let i = 0; i < 5; i++) m.runFrame();
    m.pokeRam(0x100, 0x42);
    const state = m.saveState();
    for (let i = 0; i < 3; i++) m.runFrame();
    m.pokeRam(0x100, 0x99);
    m.loadState(state);
    expect(m.frameCount()).toBe(5);
    expect(m.peek(0x100)).toBe(0x42);
    // A state must load into a brand-new console too.
    // ステートは新しい本体にも読み込めなければならない。
    const fresh = new N64(z64);
    fresh.loadState(state);
    // (toEqual would take half a minute over these 9 MB.)
    // （この 9 MB を toEqual で比べると 30 秒かかる。）
    expect(Buffer.compare(fresh.saveState(), state)).toBe(0);
  });

  it("pads store full 32-bit packed words for four ports", () => {
    const m = new N64(z64);
    const word = packPad(N64Button.A | N64Button.Z, -84, 127);
    m.setButtons(0, word);
    m.setButtons(3, packPad(0, 10, -10));
    expect(m.getButtons(0)).toBe(word);
    expect(padStickX(m.getButtons(0))).toBe(-84);
    expect(padStickY(m.getButtons(0))).toBe(127);
    expect(padStickX(m.getButtons(3))).toBe(10);
    expect(padStickY(m.getButtons(3))).toBe(-10);
  });

  it("packPad keeps words unsigned even with a negative stick Y", () => {
    const word = packPad(0xffff, -1, -1);
    expect(word).toBeGreaterThan(0);
    expect(word).toBe(0xffff_ffff);
  });
});

describe("n64 GameShark cheats", () => {
  const z64 = makeZ64();

  it("8-bit constant writes freeze a byte every frame", () => {
    const m = new N64(z64);
    m.cheats.add(m.parseCheatInput("8010AABB 00FF"));
    m.runFrame();
    expect(m.peek(0x8010aabb)).toBe(0xff);
  });

  it("16-bit codes write big-endian pairs", () => {
    const m = new N64(z64);
    m.cheats.add(m.parseCheatInput("8110AABC 1234", "moon jump"));
    m.runFrame();
    expect(m.peek(0x10aabc)).toBe(0x12);
    expect(m.peek(0x10aabd)).toBe(0x34);
  });

  /** RAM after a frame with these codes.
   *  これらのコードを有効にして 1 フレーム動かした後の RAM。 */
  function run(codes: string, before: Record<number, number> = {}, pad = 0): (address: number) => number {
    const m = new N64(z64);
    for (const [address, value] of Object.entries(before)) m.pokeRam(Number(address), value);
    m.cheats.add(m.parseCheatInput(codes));
    m.setButtons(0, pad);
    m.runFrame();
    return (address) => m.peek(address);
  }

  it("does a code only if the condition before it is true", () => {
    const at = 0x10aabb;
    const write = "8010AABB 0055";
    for (const [condition, ram, met] of [
      ["D0100001 0012", { 0x100001: 0x12 }, true], ["D0100001 0012", { 0x100001: 0x13 }, false],
      ["D2100001 0012", { 0x100001: 0x12 }, false], ["D2100001 0012", { 0x100001: 0x13 }, true],
      ["D1100002 1234", { 0x100002: 0x12, 0x100003: 0x34 }, true], ["D1100002 1234", { 0x100003: 0x34 }, false],
      ["D3100002 1234", { 0x100002: 0x12, 0x100003: 0x34 }, false], ["D3100002 1234", { 0x100003: 0x34 }, true],
    ] as const) {
      expect(run(`${condition}\n${write}`, ram)(at), condition).toBe(met ? 0x55 : 0);
    }
    // Only the one code; and two conditions have to be true both.
    // 条件が効くのは次の 1 つのコードだけ。条件が 2 つあれば、両方が成り立つ
    // 必要がある。
    const both = "D0100001 0001 D0100002 0001 8010AABB 0055 8010AABC 0066";
    expect([run(both)(at), run(both)(at + 1)]).toEqual([0, 0x66]);
    expect(run(both, { 0x100001: 1 })(at)).toBe(0);
    expect(run(both, { 0x100002: 1 })(at)).toBe(0);
    expect(run(both, { 0x100001: 1, 0x100002: 1 })(at)).toBe(0x55);
  });

  it("repeats a code with rising address and value", () => {
    const ram = run("50000304 0101 81100000 1020 80100020 0009");
    expect([0, 1, 2, 4, 5, 8, 9, 12].map((i) => ram(0x100000 + i))).toEqual([0x10, 0x20, 0, 0x11, 0x21, 0x12, 0x22, 0]);
    expect(ram(0x100020)).toBe(9);
    // A condition before it is about all of it.
    // 前に置いた条件は、繰り返し全体に効く。
    expect(run("D0100100 0001 50000304 0000 80100000 0001")(0x100004)).toBe(0);
  });

  it("has a button, which the game doesn't notice", () => {
    expect(run("88100000 0007")(0x100000)).toBe(0);
    expect(run("88100000 0007", {}, N64Button.GameShark)(0x100000)).toBe(7);
    expect(run("89100000 1234", {}, N64Button.GameShark | N64Button.A)(0x100001)).toBe(0x34);
    const m = new N64(z64);
    m.setButtons(2, N64Button.GameShark | N64Button.B);
    expect(m.bus.readPad(2)).toBe(N64Button.B);
  });

  it("writes F0 and F1 codes only when the console starts", () => {
    const m = new N64(z64);
    m.cheats.add(m.parseCheatInput("F1100000 2400"));
    m.runFrame();
    expect(m.peek(0x100000)).toBe(0);
    m.reset();
    expect(m.peek(0x100000)).toBe(0x24);
    m.pokeRam(0x100000, 0x11);
    m.runFrame();
    expect(m.peek(0x100000)).toBe(0x11);
  });

  it("takes several codes however they are separated, and says what is wrong", () => {
    const m = new N64(z64);
    for (const text of ["8010AABB 00018010AABC 0002", "8010aabb0001, 8010aabc 0002", "8010AABB:0001 + 8010AABC:0002\r\n"]) {
      m.cheats.cheats = [m.parseCheatInput(text)];
      m.pokeRam(0x10aabc, 0);
      m.runFrame();
      expect([m.peek(0x10aabb), m.peek(0x10aabc)]).toEqual([1, 2]);
    }
    expect(() => m.parseCheatInput("DE000400 0000")).toThrow(/type DE.*not supported/);
    expect(() => m.parseCheatInput("80XYZ")).toThrow();
    expect(() => m.parseCheatInput("")).toThrow();
    expect(() => m.parseCheatInput("8010AABB 0123")).toThrow(/over FF/);
    expect(() => m.parseCheatInput("D010AABB 0001")).toThrow(/another one/);
    expect(() => m.parseCheatInput("50000304 0000 D010AABB 0001 8010AABB 0001")).toThrow(/50 code/);
  });
});
