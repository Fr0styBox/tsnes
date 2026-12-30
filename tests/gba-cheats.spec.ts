/**
 * Cheat codes for the Game Boy Advance.
 *
 * Whether the encryption is right can be seen from published lists: their first
 * codes must contain the game's ID and an address in its ROM. If only one bit was
 * wrong, nothing but noise would come out.
 *
 * ゲームボーイアドバンスのチートコード。
 *
 * 暗号が正しいかどうかは、公開されている一覧でわかる。最初のコードには、ゲームの ID と
 * ROM の中のアドレスが入っているはず。1 ビットでも違えば、でたらめな数しか出てこない。
 */

import { describe, expect, it } from "vitest";
import {
  ACTION_REPLAY_KEY, CodeBreakerCipher, decryptTea, encryptTea, GAMESHARK_KEY, type Halves,
} from "../src/cores/gba/cheat-ciphers";
import { parseCodes, parseGbaCheat } from "../src/cores/gba/cheats";
import { Gba } from "../src/cores/gba/gba";
import { GbaButton } from "../src/cores/gba/keypad";

const hex = (n: number, digits = 8) => n.toString(16).toUpperCase().padStart(digits, "0");
const encrypted = (code: string, key: readonly number[]): string =>
  code.split("\n").map((line) => {
    const [a, b] = line.split(" ").map((half) => parseInt(half, 16));
    return encryptTea([a, b], key).map((half) => hex(half)).join(" ");
  }).join("\n");

describe("ciphers", () => {
  it("Action Replay: the first codes for Pokémon Emerald", () => {
    const [hook, id] = ([[0xd8bae4d9, 0x4864dce5], [0xa86cdba5, 0x19ba49b3]] as Halves[]).map((c) => decryptTea(c, ACTION_REPLAY_KEY));
    expect(hook[0] >>> 24).toBe(0xc4);
    expect(id[1]).toBe(0x001dc0de);
    const letters = [0, 8, 16, 24].map((shift) => String.fromCharCode((id[0] >>> shift) & 0xff)).join("");
    expect(letters).toBe("BPEE"); // Pokémon Emerald, English / エメラルドの英語版
  });

  // For GameShark, we have found no encrypted list. The method is the same, and the
  // key is from GBATEK.
  // GameShark については、暗号化された一覧が見つかっていない。方法は同じで、鍵は
  // GBATEK のもの。
  it("encrypting is the reverse", () => {
    for (const key of [GAMESHARK_KEY, ACTION_REPLAY_KEY]) {
      expect(decryptTea(encryptTea([0x12025bc4, 0xffff], key), key)).toEqual([0x12025bc4, 0xffff]);
    }
  });

  it.each([
    // Atari Anniversary Advance
    ["93362A18 89CE", ["71734A24 FC17", "9E060A7D DC68"], ["0000A7D7 000A", "10006828 0007"]],
    // Mega Man Zero
    ["9B1DF0F0 B854", ["66B03AB3 F58C", "5D0CCC2D 680E", "A6D37271 3AEF"], ["000052DC 000A", "10000F4E 0007", "3202B634 0080"]],
  ])("CodeBreaker: the list that begins with %s", (first, codes, plain) => {
    const split = (code: string) => code.split(" ").map((part) => parseInt(part, 16)) as [number, number];
    const cipher = new CodeBreakerCipher(...split(first));
    expect(codes.map((code) => cipher.decrypt(...split(code))).map(([a, v]) => `${hex(a)} ${hex(v, 4)}`)).toEqual(plain);
  });
});

/** An endless loop. / 無限ループ。 */
function console_(): Gba {
  const rom = new Uint8Array(0x1000);
  new Uint32Array(rom.buffer)[0] = 0xeafffffe; // b .
  rom.set([0x11, 0x22, 0x33, 0x44], 0x800);
  return new Gba(rom);
}
const at = (gba: Gba, address: number, size: number): number => {
  let value = 0;
  for (let i = size - 1; i >= 0; i--) value = value * 256 + gba.peek(address + i);
  return value;
};
/** The memory after one picture with this cheat. / このチートで 1 フレーム動かした後のメモリ。 */
function after(code: string, before: Record<number, number> = {}, buttons = 0): (address: number, size?: number) => number {
  const gba = console_();
  for (const [address, value] of Object.entries(before)) gba.bus.poke(+address, value, 2);
  gba.setButtons(0, buttons);
  gba.cheats.add(gba.parseCheatInput(code));
  gba.runFrame();
  return (address, size = 2) => at(gba, address, size);
}

describe("CodeBreaker", () => {
  it("writes 8 and 16 bits", () => {
    const memory = after("32000101 00AB\n83000200 1234", { 0x02000100: 0x5555 });
    expect(memory(0x02000100)).toBe(0xab55);
    expect(memory(0x03000200)).toBe(0x1234);
  });

  it("sets and clears bits, and adds", () => {
    const memory = after("22000100 00F0 62000102 0FF0 E2000104 FFFF", { 0x02000100: 0x1003, 0x02000102: 0x1234, 0x02000104: 5 });
    expect([0x100, 0x102, 0x104].map((i) => memory(0x02000000 + i))).toEqual([0x10f3, 0x0230, 4]);
  });

  it("writes many values that grow", () => {
    const memory = after("42000100 0010\n00020003 0004");
    expect([0, 2, 4, 6, 8, 10, 12].map((i) => memory(0x02000100 + i))).toEqual([0x10, 0, 0x12, 0, 0x14, 0, 0]);
  });

  it("writes a row of bytes", () => {
    const memory = after("52000100 0008\n11223344 5566\n77880000 0000\n82000200 0001");
    expect(memory(0x02000100, 4)).toBe(0x44332211);
    expect(memory(0x02000104, 4)).toBe(0x88776655);
    expect(memory(0x02000108, 4)).toBe(0);
    expect(memory(0x02000200)).toBe(1);
  });

  it.each([
    ["7", 5, 5, true], ["7", 5, 6, false], ["A", 5, 6, true], ["A", 5, 5, false],
    ["B", 0x0005, 0xffff, true], ["B", 5, 5, false], ["C", 0xfffe, 1, true], ["C", 1, 0xfffe, false],
    ["F", 0x0110, 0x0100, true], ["F", 0x0110, 0x0001, false],
  ])("condition %s: %i and %i", (type, there, value, met) => {
    const memory = after(`${type}2000100 ${hex(value, 4)}\n82000200 0001\n82000202 0001`, { 0x02000100: there });
    expect(memory(0x02000200)).toBe(met ? 1 : 0);
    expect(memory(0x02000202), "the one behind that").toBe(1);
  });

  it("waits for buttons", () => {
    const code = "D0000020 0201\n82000200 0001"; // A and L / A と L
    expect(after(code, {}, GbaButton.A)(0x02000200)).toBe(0);
    expect(after(code, {}, GbaButton.A | GbaButton.L)(0x02000200)).toBe(1);
  });

  it("decrypts what comes behind the key", () => {
    // From the list for Mega Man Zero: 3202B634 0080. / ロックマンゼロの一覧から。
    expect(after("9B1DF0F0B854 66B03AB3F58C 5D0CCC2D680E A6D372713AEF")(0x0202b634, 1)).toBe(0x80);
  });
});

describe("GameShark", () => {
  const plain = "02000101 000000AB\n12000102 00001234\n22000104 89ABCDEF";
  it.each([["plain", plain], ["encrypted", encrypted(plain, GAMESHARK_KEY)]])("writes 8, 16 and 32 bits (%s)", (_, code) => {
    const memory = after(code);
    expect(memory(0x02000100)).toBe(0xab00);
    expect(memory(0x02000102)).toBe(0x1234);
    expect(memory(0x02000104, 4)).toBe(0x89abcdef);
  });

  it("has conditions for one code, or for more", () => {
    const codes = "12000200 00000001\n12000202 00000001\n12000204 00000001";
    const written = (condition: string) => {
      const memory = after(`${condition}\n${codes}`, { 0x02000100: 7 });
      return [0, 2, 4].map((i) => memory(0x02000200 + i));
    };
    expect(written("D2000100 00000007")).toEqual([1, 1, 1]);
    expect(written("D2000100 00000008")).toEqual([0, 1, 1]);
    expect(written("E0020008 02000100")).toEqual([0, 0, 1]);
  });

  it("skips what is only for the device", () => {
    expect(after("F80003B4 00000101\n45415141 001DC0DE\n12000100 00000005")(0x02000100)).toBe(5);
    expect(() => parseCodes("F80003B4 00000101\n45415141 001DC0DE")).toThrow(/isn't needed/);
  });
});

describe("Action Replay", () => {
  const run = (code: string, before?: Record<number, number>) => after(encrypted(code, ACTION_REPLAY_KEY), before);

  it("fills memory", () => {
    const memory = run("00200101 000002AB\n02300200 00011234\n04200300 89ABCDEF");
    expect([memory(0x02000100, 4), memory(0x02000104, 1)]).toEqual([0xababab00, 0]);
    expect([memory(0x03000200, 4), memory(0x03000204)]).toEqual([0x12341234, 0]);
    expect(memory(0x02000300, 4)).toBe(0x89abcdef);
  });

  it("writes to an address that is in memory, with an offset", () => {
    const pointer = { 0x02000100: 0x0200, 0x02000102: 0x0300 }; // 03000200
    expect(run("40200100 000003AB", pointer)(0x03000200, 4)).toBe(0xab000000);
    expect(run("42200100 00011234", pointer)(0x03000200, 4)).toBe(0x12340000);
    expect(run("44200100 89ABCDEF", pointer)(0x03000200, 4)).toBe(0x89abcdef);
  });

  it("adds", () => {
    const memory = run("80200100 000000FF\n82200102 00000003\n84200104 00000001", { 0x02000100: 5, 0x02000102: 7, 0x02000104: 0xffff });
    expect([memory(0x02000100), memory(0x02000102), memory(0x02000104, 4)]).toEqual([4, 10, 0x10000]);
  });

  it("writes many values that grow", () => {
    const memory = run("00000000 82200100\n00000010 02030002");
    expect([0, 2, 4, 6, 8, 10, 12].map((i) => memory(0x02000100 + i))).toEqual([0x10, 0, 0x12, 0, 0x14, 0, 0]);
  });

  it("has seven conditions, for signed and unsigned numbers", () => {
    const met = (type: string, there: number, value: number) =>
      run(`${type}200100 ${hex(value)}\n02200200 00000001`, { 0x02000100: there })(0x02000200) === 1;
    expect([met("0A", 5, 5), met("0A", 5, 6), met("12", 5, 6), met("12", 5, 5)]).toEqual([true, false, true, false]);
    expect([met("1A", 0xffff, 1), met("22", 0xffff, 1), met("2A", 0xffff, 1), met("32", 0xffff, 1)]).toEqual([true, false, false, true]);
    expect([met("3A", 0x11, 0x10), met("3A", 0x11, 0x22)]).toEqual([true, false]);
  });

  it("leaves out one code, two, a branch, or everything", () => {
    const written = (code: string) => {
      const memory = run(code, { 0x02000100: 1 });
      return [0, 2, 4, 6].map((i) => memory(0x02000200 + i)).join("");
    };
    const [a, b, c, d] = [0, 2, 4, 6].map((i) => `0220020${i} 00000001`);
    expect(written(["0A200100 00000009", a, b, c, d].join("\n"))).toBe("0111");
    expect(written(["4A200100 00000009", a, b, c, d].join("\n"))).toBe("0011");
    expect(written(["CA200100 00000009", a, b, c, d].join("\n"))).toBe("0000");
    const branches = (value: string) => ["8A200100 " + value, a, "00000000 60000000", b, "00000000 40000000", c].join("\n");
    expect(written(branches("00000001"))).toBe("1010");
    expect(written(branches("00000009"))).toBe("0110");
    // One within the other. / 入れ子にしたもの。
    const inner = ["8A200100 00000009", b, "00000000 60000000", c, "00000000 40000000"];
    expect(written(["8A200100 00000001", a, ...inner, "00000000 60000000", d, "00000000 40000000"].join("\n"))).toBe("1010");
    expect(written(["8A200100 00000009", a, ...inner, "00000000 60000000", d, "00000000 40000000"].join("\n"))).toBe("0001");
  });

  it("writes to registers", () => {
    expect(run("C6000004 00004508")(0x04000004) & 0xff38).toBe(0x4508);
  });

  it("is recognized without encryption, too", () => {
    expect(after("02200100 00001234")(0x02000100)).toBe(0x1234);
    // As a GameShark code, this would need the device's button.
    // GameShark のコードとして読むと、機器のボタンが必要なコードになる。
    expect(after("82200100 00000003", { 0x02000100: 7 })(0x02000100)).toBe(10);
  });
});

describe("changing the ROM", () => {
  const WHERE = 0x08000800;
  it.each([
    ["08000800:AA", 0x443322aa], ["08000800:ABCD", 0x4433abcd], ["08000800?2211:ABCD", 0x4433abcd], ["08000800?2212:ABCD", 0x44332211],
    ["60000400 0000ABCD", 0x4433abcd], [encrypted("00000000 18000400\n0000ABCD 00000000", ACTION_REPLAY_KEY), 0x4433abcd],
  ])("%s", (code, expected) => {
    const gba = console_();
    gba.cheats.add(gba.parseCheatInput(code));
    gba.runFrame();
    expect(at(gba, WHERE, 4)).toBe(expected);
    expect(gba.bus.read32(WHERE, 0) >>> 0).toBe(expected);
    gba.cheats.toggle(0, false);
    gba.runFrame();
    expect(at(gba, WHERE, 4), "switched off").toBe(0x44332211);
  });

  it("goes with the savestate", () => {
    const gba = console_();
    const without = gba.saveState();
    gba.cheats.add(gba.parseCheatInput("08000800:AA"));
    gba.runFrame();
    const state = gba.saveState();
    gba.loadState(without);
    expect(at(gba, WHERE, 1)).toBe(0x11);
    const other = console_();
    other.loadState(state);
    expect(at(other, WHERE, 1)).toBe(0xaa);
  });
});

describe("what is typed", () => {
  it("can be plain, with a condition", () => {
    expect(after("02000100:12345678")(0x02000100, 4)).toBe(0x12345678);
    expect(after("02000100?07:09", { 0x02000100: 7 })(0x02000100)).toBe(9);
    expect(after("02000100?07:09", { 0x02000100: 8 })(0x02000100)).toBe(8);
  });

  it("can have a name, and several lines", () => {
    expect(parseGbaCheat("82025BC4 FFFF", "money")).toMatchObject({ source: "82025BC4 FFFF", label: "money", address: 0x02025bc4, value: 0xffff, enabled: true });
    expect(parseCodes("82025BC4E0FF + 82025BC605F5")).toHaveLength(2);
  });

  it.each([
    ["GOSSIP", /expected codes like/],
    ["82025BC4", /expected codes like/],
    ["88025BC4 FFFF", /no memory at 08025BC4/],
    ["72000100 0001", /needs another one/],
    ["42000100 0001", /needs another line/],
    ["12345678 9ABCDEF0", /is there a mistake/],
    ["02000101:1234", /can't be written/],
    ["02000100?12:1234", /same number of digits/],
    ["DEADFACE 00001234", /changed key/],
    ["82125BC4 00000001", /button/],
  ])("%s: says what is wrong", (code, message) => {
    expect(() => parseCodes(code)).toThrow(message);
  });
});
