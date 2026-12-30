/**
 * Cheats for the GameCube: Gecko and Action Replay codes (src/cores/gamecube/cheats/).
 *
 * Most tests run a code once on a piece of memory without a console around it, and
 * look at what it did. Codes that contain instructions run on a whole console.
 *
 * ゲームキューブのチートのテスト。Gecko コードと Action Replay のコード
 * （src/cores/gamecube/cheats/）。
 *
 * ほとんどのテストは、本体なしの、ただのメモリに対してコードを 1 回実行し、その結果を調べ
 * る。命令を含むコードは、本体全体の上で実行する。
 */

import { describe, expect, it } from "vitest";
import * as A from "../src/cores/gamecube/bench/asm";
import { type CheatMemory, GameCubeCheats, parseGameCubeCheat } from "../src/cores/gamecube/cheats/cheats";
import { decryptActionReplay } from "../src/cores/gamecube/cheats/action-replay";
import { decryptBlock } from "../src/cores/gamecube/cheats/des";
import { GameCube } from "../src/cores/gamecube/gamecube";
import { bootProgram } from "../src/cores/gamecube/boot";
import { Disc } from "../src/cores/gamecube/disc";
import { Session } from "../src/web/gamecube/session";

const hex = (bytes: ArrayLike<number>): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const bytes = (text: string): number[] => text.match(/../g)!.map((b) => parseInt(b, 16));

/** 64 KB from 0x80000000 on. / 0x80000000 からの 64 KB。 */
class Memory implements CheatMemory {
  readonly view = new DataView(new ArrayBuffer(0x10000));
  read(address: number, size: number): number {
    const at = address - 0x80000000;
    return size === 4 ? this.view.getUint32(at) : size === 2 ? this.view.getUint16(at) : this.view.getUint8(at);
  }
  write(address: number, size: number, value: number): void {
    const at = address - 0x80000000;
    if (size === 4) this.view.setUint32(at, value);
    else if (size === 2) this.view.setUint16(at, value);
    else this.view.setUint8(at, value);
  }
  call(): void {
    throw new Error("needs a console");
  }
  /** What is there, in hexadecimal. / その場所の内容を 16 進数で返す。 */
  at(address: number, length = 4): string {
    return hex(new Uint8Array(this.view.buffer, address, length));
  }
}

/** Set some memory, run a cheat, and return the memory.
 *  メモリに値を入れ、チートを実行し、そのメモリを返す。 */
function after(code: string, before: Record<number, string> = {}, times = 1): Memory {
  const memory = new Memory();
  for (const [at, text] of Object.entries(before)) bytes(text).forEach((b, i) => memory.view.setUint8(Number(at) + i, b));
  const cheats = new GameCubeCheats(memory);
  cheats.add(parseGameCubeCheat(code));
  for (let i = 0; i < times; i++) cheats.run();
  return memory;
}

describe("encrypted Action Replay codes", () => {
  it("use DES as in the standard", () => {
    // An example that is in many descriptions of DES.
    // DES の解説によく載っている例。
    expect(hex(decryptBlock(bytes("85e813540f0ab405"), bytes("133457799bbcdff1")))).toBe("0123456789abcdef");
  });

  it("decrypt to what the documentation says", () => {
    // From https://doc.kodewerx.org/hacking_gcn.html
    expect(decryptActionReplay(["G12CTMX0WRT5C", "G2NDC1RJG4TZ1"])).toEqual([0x00690e90, 0x000004ff]);
    const memory = parseGameCubeCheat("G12C-TMX0-WRT5C\nG2ND-C1RJ-G4TZ1", "a label");
    expect(memory).toMatchObject({ label: "a label", address: 0x00690e90, value: 0x000004ff, enabled: true });
  });

  it("notice mistakes", () => {
    // One bit is different, then two: only the checksum over all lines notices that.
    // 1 ビット違う場合と、2 ビット違う場合。後者に気づくのは、全部の行のチェックサムだけ。
    expect(() => parseGameCubeCheat("G12C-TMX0-WRT5C\nG2ND-C1RJ-G4TZ0")).toThrow("mistake in the line G2NDC1RJG4TZ0");
    expect(() => parseGameCubeCheat("G12C-TMX0-WRT5C\nG2ND-C1RJ-G4TZ2")).toThrow("belong together");
    expect(() => parseGameCubeCheat("G12C-TMX0-WRT5C\nG2ND-C1RJ-G4TZL")).toThrow("don't occur");
    expect(() => parseGameCubeCheat("G12C-TMX0-WRT5C")).toThrow("complete");
    expect(() => parseGameCubeCheat("G12C-TMX0")).toThrow("expected");
  });
});

describe("Action Replay codes", () => {
  it.each([
    ["write bytes", "00001000 000003AB", "abababab00"],
    ["write halfwords", "02001000 0001ABCD", "abcdabcd00"],
    ["write a word", "04001000 12345678", "1234567800"],
    ["fill with steps", "00000000 82001000\n00001000 FF030001", "10000fff0ffe000000"],
    ["fill with gaps", "00000000 80001000\n00000001 01030002", "010002000300"],
  ])("%s", (_, code, expected) => {
    expect(after(`AR ${code}`).at(0x1000, expected.length / 2)).toBe(expected);
  });

  it("write through a pointer", () => {
    expect(after("AR 42002000 0003ABCD", { 0x2000: "80001000" }).at(0x1006, 2)).toBe("abcd");
    expect(after("AR 44002000 12345678", { 0x2000: "80001000" }).at(0x1000)).toBe("12345678");
  });

  it("add", () => {
    expect(after("AR 80001000 000000FF", { 0x1000: "0505" }).at(0x1000, 2)).toBe("0405");
    expect(after("AR 84001000 00000002", { 0x1000: "000000ff" }).at(0x1000)).toBe("00000101");
    // 1.5 + 2 = 3.5
    expect(after("AR 86001000 00000002", { 0x1000: "3fc00000" }).at(0x1000)).toBe("40600000");
  });

  it("copy", () => {
    expect(after("AR 00000000 86001000\n80002000 00000003", { 0x2000: "aabbccdd" }).at(0x1000)).toBe("aabbcc00");
    expect(after("AR 00000000 86001000\n80002000 01000003", { 0x1000: "80003000", 0x2000: "80004000", 0x4000: "aabbccdd" }).at(0x3000)).toBe("aabbcc00");
  });

  // 0x2000 holds the byte FE, which is 254 or -2.
  // 0x2000 にあるバイトは FE で、254 とも -2 とも読める。
  it.each([
    ["=", 0x08, "FE", "01"], ["!=", 0x10, "01", "FE"], ["< with a sign", 0x18, "01", "FD"], ["> with a sign", 0x20, "FD", "01"],
    ["<", 0x28, "FF", "01"], [">", 0x30, "01", "FF"], ["a common bit", 0x38, "02", "01"],
  ])("ask: %s", (_, type, yes, no) => {
    const line = (value: string): string => `AR ${type.toString(16).padStart(2, "0")}002000 000000${value}\n00001000 00000011\n00001001 00000022`;
    expect(after(line(yes), { 0x2000: "fe" }).at(0x1000, 2)).toBe("1122");
    expect(after(line(no), { 0x2000: "fe" }).at(0x1000, 2)).toBe("0022");
  });

  it("leave out as many lines as they say", () => {
    const rest = "00001000 00000011\n00001001 00000022\n00001002 00000033\n00000000 40000000\n00001003 00000044";
    // 0x2000 is 0 and not 1. / 0x2000 は 0 で、1 ではない。
    expect(after(`AR 08002000 00000001\n${rest}`).at(0x1000)).toBe("00223344");
    expect(after(`AR 48002000 00000001\n${rest}`).at(0x1000)).toBe("00003344");
    expect(after(`AR 88002000 00000001\n${rest}`).at(0x1000)).toBe("00000044");
    expect(after(`AR C8002000 00000001\n${rest}`).at(0x1000)).toBe("00000000");
  });

  it("don't need a master code", () => {
    expect(() => parseGameCubeCheat("AR C4001000 0000FF00")).toThrow("master code");
  });
});

describe("Gecko codes", () => {
  it.each([
    ["00: bytes", "00001000 000300AB", "abababab00"],
    ["02: halfwords", "02001000 0001ABCD", "abcdabcd00"],
    ["04: a word", "04001000 12345678", "1234567800"],
    ["06: text", "06001000 00000005\n0102030405060708\n04001008 00000001", "010203040500000000000001"],
    ["08: a row", "08001000 00000010\n10020004 00000003", "0010000000130000001600"],
    ["40: load the base address", "40000000 80002000\n04001000 00000001\n42010000 00000000", "00000001"],
    ["48: load the pointer", "48000000 80002000\n14000010 000000AA", "00".repeat(16) + "000000aa"],
    ["58: load the pointer through itself", "48000000 80002000\n58010000 00000100\n14000000 000000BB", "000000bb"],
    ["4C: store the pointer", "4A000000 80001234\n4C000000 80001000", "80001234"],
    ["4E: where the next line is", "4E000008 00000000\n4C000000 80001000", "80001810"],
    ["60, 62: repeat", "80000001 00000000\n60000003 00000002\n80100001 00000005\n62000000 00000002\n84200001 80001000", "00000014"],
    ["66: jump", "66000001 00000000\n04001000 00000001\n04001004 00000002", "0000000000000002"],
    ["68, 64: call and return", "68000001 00000001\n66000002 00000000\n04001000 00000001\n64000000 00000001\n04001004 00000002", "0000000100000002"],
    ["82, 84: registers", "82200003 80002000\n84100013 80001000", "1000100000"],
    ["8A: copy to", "80000001 80002000\n8A00031F 00001000", "800010"],
    ["8C: copy from", "80000001 80001000\n8C0003F1 00002000", "800010"],
    ["CE: is the base address there?", "CE000000 80008100\n04001000 00000001\nE2000001 00000000\nCE000000 81008200\n04001004 00000001", "0000000100000000"],
    ["C6: write a jump", "C6001000 80001100", "48000100"],
  ])("%s", (_, code, expected) => {
    expect(after(code, { 0x2000: "80001000", 0x1100: "80001000" }).at(0x1000, expected.length / 2)).toBe(expected);
  });

  it.each([
    [0x0, "0000000a"], [0x1, "00000015"], [0x2, "00000007"], [0x3, "00000003"], [0x4, "00000004"], [0x5, "00000038"], [0x6, "00000000"],
    [0x7, "00000038"], [0x8, "00000000"],
  ])("86: operation %i of 7 and 3", (operation, expected) => {
    const code = `80000001 00000007\n86${operation.toString(16)}00001 00000003\n84200001 80001000`;
    expect(after(code).at(0x1000)).toBe(expected);
    // The same with numbers in memory, at addresses that are in registers.
    // 同じ計算を、レジスタの示すアドレスにあるメモリの値で行う。
    const other = `80000001 80001000\n80000002 80002000\n88${operation.toString(16)}30001 00000002`;
    expect(after(other, { 0x1000: "00000007", 0x2000: "00000003" }).at(0x1000)).toBe(expected);
  });

  it("86: shift like the processor, and calculate with floats", () => {
    const calculate = (operation: string, a: string, b: string): string =>
      after(`80000001 ${a}\n86${operation}00001 ${b}\n84200001 80001000`).at(0x1000);
    expect(calculate("5", "FFFFFFFF", "00000020")).toBe("00000000");
    expect(calculate("8", "80000000", "00000020")).toBe("ffffffff");
    expect(calculate("7", "80000001", "00000000")).toBe("80000001");
    expect(calculate("9", "3FC00000", "40000000")).toBe("40600000"); // 1.5 + 2
    expect(calculate("A", "3FC00000", "40000000")).toBe("40400000"); // 1.5 * 2
  });

  const asked = { 0x2000: "00001234", 0x2004: "00000001" };
  it.each([
    ["20 =", "20002000 00001234", "20002000 00001235"], ["22 !=", "22002000 00001235", "22002000 00001234"],
    ["24 >", "24002000 00001233", "24002000 00001234"], ["26 <", "26002000 00001235", "26002000 00001234"],
    ["28 = in 16 bits", "28002002 00001234", "28002002 00001235"], ["28 = without some bits", "28002002 FF000034", "28002002 0F000034"],
    ["2C >", "2C002002 00001233", "2C002002 00001234"],
  ])("ask: %s", (_, yes, no) => {
    const then = "04001000 00000001\nE2000001 00000000\n04001004 00000002";
    expect(after(`${yes}\n${then}`, asked).at(0x1000, 8)).toBe("0000000100000002");
    expect(after(`${no}\n${then}`, asked).at(0x1000, 8)).toBe("0000000000000002");
  });

  it("ask one thing inside of another", () => {
    // A: 1234 at 2000? B: 1 at 2004? Then "else" for B, and the end of both.
    // A: 2000 が 1234 か。B: 2004 が 1 か。続いて B の else と、両方の終わり。
    const code = (a: string, b: string): string =>
      `20002000 ${a}\n20002004 ${b}\n00001000 00000011\nE2100000 00000000\n00001001 00000022\nE2000001 00000000\n00001002 00000033\nE0000000 80008000\n00001003 00000044`;
    expect(after(code("00001234", "00000001"), asked).at(0x1000)).toBe("11003344");
    expect(after(code("00001234", "00000002"), asked).at(0x1000)).toBe("00223344");
    expect(after(code("00000000", "00000001"), asked).at(0x1000)).toBe("00000044");
    expect(after(code("00000000", "00000002"), asked).at(0x1000)).toBe("00000044");
    // A 1 at the end of the address ends the condition before it first.
    // アドレスの末尾が 1 なら、先に前の条件を終わらせる。
    expect(after("20002000 00000000\n20002005 00000001\n00001000 00000011", asked).at(0x1000)).toBe("11000000");
  });

  it("A0: compare what registers point to", () => {
    const code = (type: string): string => `80000001 80002002\n80000002 80002006\n${type}000000 21000000\n00001000 00000011`;
    expect(after(code("A4"), asked).at(0x1000)).toBe("11000000"); // 1234 > 0001
    expect(after(code("A0"), asked).at(0x1000)).toBe("00000000");
  });

  it("A8: count how often they were reached", () => {
    // Every third time. / 3 回に 1 回。
    const code = "A8000008 00000003\n86000001 00000001\n84200001 80001000";
    expect([1, 2, 3, 5, 6, 9].map((times) => after(code, {}, times).at(0x1000))).toEqual(
      ["00000000", "00000000", "00000001", "00000001", "00000002", "00000003"]);
  });

  it("CC: switch on and off with a button", () => {
    const memory = new Memory();
    const cheats = new GameCubeCheats(memory);
    cheats.add(parseGameCubeCheat("28002000 00000100\nCC000000 00000000\n04001000 00000001\nE0000000 80008000"));
    const pressed = [0, 1, 1, 0, 0, 1, 0, 1].map((button) => {
      memory.write(0x80002000, 2, button << 8);
      memory.write(0x80001000, 4, 0);
      cheats.run();
      return memory.read(0x80001000, 4);
    });
    expect(pressed).toEqual([0, 1, 1, 1, 1, 0, 0, 1]);
  });

  it("are switched off if they don't end", () => {
    // The first one jumps to itself. The second one writes 32,768 values each time round.
    // 1 つ目は自分自身にジャンプする。2 つ目は、1 周ごとに 32,768 個の値を書き込む。
    for (const code of ["6620FFFF 00000000", "00003000 7FFF0000\n6620FFFE 00000000"]) {
      const memory = new Memory();
      const cheats = new GameCubeCheats(memory);
      const failed: string[] = [];
      cheats.onFailure = (cheat, reason) => void failed.push(`${cheat.label}: ${reason}`);
      cheats.add(parseGameCubeCheat(code, "endless"));
      cheats.add(parseGameCubeCheat("04001000 00000001"));
      cheats.run();
      cheats.run();
      expect(failed).toEqual(["endless: it doesn't come to an end"]);
      expect(cheats.cheats.map((c) => c.enabled)).toEqual([false, true]);
      expect(memory.at(0x1000)).toBe("00000001"); // the others go on / ほかのチートは続く
    }
  });

  it("are refused if something is wrong", () => {
    expect(() => parseGameCubeCheat("04001000 0000000")).toThrow("expected");
    expect(() => parseGameCubeCheat("04001000 000000XX")).toThrow("expected");
    expect(() => parseGameCubeCheat("F2001000 00000001\n60000000 00000000")).toThrow("type F2");
    expect(() => parseGameCubeCheat("C2001000 00000002\n60000000 00000000")).toThrow("missing");
    expect(() => parseGameCubeCheat("$One\n04001000 00000001\n$Two\n04001000 00000001")).toThrow("one by one");
  });

  it("may be written as in Dolphin's files, or without any spaces", () => {
    expect(parseGameCubeCheat("$Many Lives [somebody]\n*Needs version 1.02\n04001000 00000063")).toMatchObject({ label: "Many Lives [somebody]", value: 0x63 });
    expect(parseGameCubeCheat("04001000000000630400100400000063").address).toBe(0x04001000);
    expect(parseGameCubeCheat("00D0C0DE 00D0C0DE\n04001000 00000001\nF0000000 00000000").address).toBe(0x04001000);
  });

  it("have limited room", () => {
    const long = (n: number): string => Array.from({ length: 500 }, (_, i) => `0400${(0x4000 + 4 * i).toString(16)} 0000000${n}`).join("\n");
    const first = parseGameCubeCheat(long(1));
    expect(() => parseGameCubeCheat(long(2), "", [first])).toThrow("no room");
    // But if the first one is taken away, there is.
    // ただし、最初のものを外せば入る。
    const memory = new Memory();
    const cheats = new GameCubeCheats(memory);
    cheats.add(first);
    cheats.run();
    cheats.remove(0);
    cheats.add(parseGameCubeCheat(long(2)));
    cheats.run();
    expect(memory.at(0x47cc)).toBe("00000002");
  });
});

// ---- on a console / 本体の上で --------------------------------------------------------

const START = 0x80004000;
/** Adds 1 to r6 again and again, and stores it at 0x80010000. In between, the processor
 *  sleeps for a while (as in gamecube-states.spec.ts), or this would take long.
 *  r6 に 1 を足し続け、0x80010000 に保存する。合間にプロセッサはしばらく眠る
 *  （gamecube-states.spec.ts と同じ）。そうしないと時間がかかる。 */
const LOOP = [
  A.lis(4, 0x8001), A.li(6, 0), A.lis(7, 0x80), A.mtspr(1008, 7), A.lis(10, 4), A.ori(10, 10, 0xb032),
  A.addi(6, 6, 1), A.stw(6, 0, 4), A.li(7, 1500), A.mtspr(22, 7), A.xform(31, 10, 0, 0, 146), A.b(-5), // mtmsr
];
/** The first instruction of the loop. / ループの最初の命令。 */
const ADD = START + 4 * 6;
const PROGRAM = (() => {
  const out = new DataView(new ArrayBuffer(0x100 + 4 * LOOP.length));
  [[0, 0x100], [0x48, START], [0x90, 4 * LOOP.length], [0xe0, START]].forEach(([at, v]) => out.setUint32(at, v));
  LOOP.forEach((op, i) => out.setUint32(0x100 + 4 * i, op));
  return new Uint8Array(out.buffer);
})();
const word = (v: number): string => (v >>> 0).toString(16).padStart(8, "0");

/** Instead of 1, this adds 1 and writes 0x77 to 0x80010010.
 *  1 を足すほかに、0x80010010 に 0x77 を書き込む。 */
const INSERT = `C2${word(ADD).slice(2)} 00000002\n${word(A.addi(6, 6, 1))} ${word(A.li(8, 0x77))}\n${word(A.stw(8, 0x10, 4))} 00000000`;

const consoles: Array<[string, () => Promise<GameCube>]> = [
  ["compiled", async () => (await Session.start({ program: PROGRAM }, null)).gc],
  ["on the interpreter", async () => {
    const gc = new GameCube(Disc.none());
    bootProgram(gc, PROGRAM);
    return gc;
  }],
];

describe.each(consoles)("codes with instructions, %s", (_, make) => {
  const at = (gc: GameCube, address: number): number => gc.mem.readPhysical(address) >>> 0;

  it("C2: are inserted, and taken out again", async () => {
    const gc = await make();
    gc.runField();
    gc.cheats.add(parseGameCubeCheat(INSERT));
    gc.runField(); // the codes are executed at its end / コードはこの終わりに実行される
    expect(at(gc, 0x10010)).toBe(0);
    gc.runField();
    expect(at(gc, 0x10010)).toBe(0x77);
    expect(at(gc, 0x4018)).not.toBe(LOOP[6]);
    const count = at(gc, 0x10000);
    gc.runField();
    expect(at(gc, 0x10000)).toBeGreaterThan(count);
    gc.cheats.toggle(0, false);
    gc.runField();
    expect(at(gc, 0x4018)).toBe(LOOP[6]);
    gc.runField(); // it may have been in the middle of the inserted ones
                   // 差し込んだ命令の途中だったかもしれない
    gc.mem.writePhysical(0x10010, 0);
    gc.runField();
    expect(at(gc, 0x10010)).toBe(0);
    gc.cheats.toggle(0, true);
    gc.runField();
    gc.runField();
    expect(at(gc, 0x10010)).toBe(0x77);
  });

  it("04: change an instruction that is already in use", async () => {
    const gc = await make();
    gc.runField();
    gc.cheats.add(parseGameCubeCheat(`04${word(ADD).slice(2)} ${word(A.li(6, 5))}`));
    gc.runField();
    gc.runField();
    expect(at(gc, 0x10000)).toBe(5);
  });

  it("C0: run without the game noticing", async () => {
    const [gc, other] = [await make(), await make()];
    // Changes registers that the game uses, and writes to memory.
    // ゲームが使うレジスタを変え、メモリに書き込む。
    gc.cheats.add(parseGameCubeCheat(`C0000000 00000002\n${word(A.lis(4, 0x8001))} ${word(A.li(6, 0x55))}\n${word(A.stw(6, 0x20, 4))} ${word(A.BLR)}`));
    for (const console of [gc, other]) for (let i = 0; i < 3; i++) console.runField();
    expect(at(gc, 0x10020)).toBe(0x55);
    expect(at(gc, 0x10000)).toBe(at(other, 0x10000));
    expect(gc.now).toBe(other.now);
  });

  it("C2: two at the same place, and then none", async () => {
    const gc = await make();
    const other = INSERT.replace(word(A.li(8, 0x77)), word(A.li(8, 0x88)));
    gc.cheats.add(parseGameCubeCheat(INSERT));
    gc.cheats.add(parseGameCubeCheat(other));
    for (let i = 0; i < 3; i++) gc.runField();
    expect(at(gc, 0x10010)).toBe(0x88); // the later one wins / 後のほうが有効になる
    gc.cheats.remove(1);
    for (let i = 0; i < 2; i++) gc.runField();
    expect(at(gc, 0x10010)).toBe(0x77);
    gc.cheats.remove(0);
    gc.runField();
    expect(at(gc, 0x4018)).toBe(LOOP[6]);
  });

  it.each([
    ["don't come back", word(A.b(0)), "come to an end"],
    ["have no end", word(A.li(6, 5)), "unknown instruction"], // what follows is 0 / 続きは 0
  ])("C0: are switched off if they %s", async (_, instruction, reason) => {
    const [gc, other] = [await make(), await make()];
    const failed: string[] = [];
    gc.cheats.onFailure = (_, why) => void failed.push(why);
    gc.cheats.add(parseGameCubeCheat(`C0000000 00000001\n${instruction} 00000000`));
    for (const console of [gc, other]) for (let i = 0; i < 3; i++) console.runField();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain(reason);
    // And the game hasn't noticed. / そして、ゲームは気づいていない。
    expect(at(gc, 0x10000)).toBe(at(other, 0x10000));
    expect(gc.now).toBe(other.now);
  });

  it("are a part of save states", async () => {
    const gc = await make();
    gc.cheats.add(parseGameCubeCheat(INSERT));
    // Counts fields in a register, which only the state knows.
    // レジスタでフィールドを数える。その値はステートにしか入っていない。
    gc.cheats.add(parseGameCubeCheat("86000001 00000001\n84200001 80010030"));
    for (let i = 0; i < 3; i++) gc.runField();
    const state = gc.saveState();
    for (let i = 0; i < 2; i++) gc.runField();
    const then = [0x10000, 0x10010, 0x10030].map((a) => at(gc, a));
    expect(then[2]).toBe(5);
    const other = await make();
    other.loadState(state);
    expect(other.cheats.cheats).toEqual(gc.cheats.cheats);
    for (let i = 0; i < 2; i++) other.runField();
    expect([0x10000, 0x10010, 0x10030].map((a) => at(other, a))).toEqual(then);
    // Taking it out works there, too: the state knows what was there before.
    // そちらでも取り外せる。元の命令が何だったかも、ステートに入っている。
    other.cheats.remove(0);
    other.runField();
    expect(at(other, 0x4018)).toBe(LOOP[6]);
  });
});

describe("switching off and on, as for a movie", () => {
  it("keeps the cheats, and starts them anew", async () => {
    const session = await Session.start({ program: PROGRAM }, null);
    const { gc } = session;
    const count = (): number => gc.mem.readPhysical(0x10030);
    gc.cheats.add(parseGameCubeCheat("86000001 00000001\n84200001 80010030")); // counts fields / フィールドを数える
    for (let i = 0; i < 4; i++) gc.runField();
    expect(count()).toBe(4);
    session.powerOn(() => {});
    expect(gc.cheats.cheats).toHaveLength(1);
    for (let i = 0; i < 2; i++) gc.runField();
    expect(count()).toBe(2);
  });
});
