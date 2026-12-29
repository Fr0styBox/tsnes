/**
 * Game Genie decoder + cheat engine behavior.
 *
 * "GOSSIP" is the worked example from the classic Game Genie decoding
 * document: it must decode to address $D1DD, value $14.
 *
 * Game Genie コードのデコーダと、チートエンジンの動作。
 *
 * "GOSSIP"は、よく知られた Game Genie の解読資料にある例題。アドレス $D1DD、値
 * $14 にデコードされなければならない。
 */

import { describe, expect, it } from "vitest";
import { CheatEngine } from "../src/cores/shared/cheats";
import { decodeGameGenie, parseCheat } from "../src/cores/nes/cheats";

describe("Game Genie decoding", () => {
  it("decodes the canonical GOSSIP example", () => {
    const { address, value, compare } = decodeGameGenie("GOSSIP");
    expect(address).toBe(0xd1dd);
    expect(value).toBe(0x14);
    expect(compare).toBeNull();
  });

  it("8-letter codes carry a compare byte", () => {
    const code = decodeGameGenie("ZEXPYGLA");
    expect(code.compare).not.toBeNull();
    expect(code.address).toBeGreaterThanOrEqual(0x8000);
    expect(code.value).toBeLessThan(0x100);
  });

  it("rejects garbage", () => {
    expect(() => decodeGameGenie("HELLO!")).toThrow();
    expect(() => decodeGameGenie("WWWWWW")).toThrow(); // W not in alphabet / W は使えない文字
    expect(() => decodeGameGenie("APZLG")).toThrow(); // wrong length / 長さが違う
  });
});

describe("cheat engine", () => {
  it("ROM patches substitute on matching reads", () => {
    const e = new CheatEngine();
    e.add(parseCheat("GOSSIP"));
    expect(e.filterRead(0xd1dd, 0xab)).toBe(0x14);
    expect(e.filterRead(0xd1de, 0xab)).toBe(0xab); // other addresses pass / ほかのアドレスはそのまま
  });

  it("compare-gated patches only fire on the expected ROM byte", () => {
    const e = new CheatEngine();
    e.add(parseCheat("D000?5A:99"));
    expect(e.filterRead(0xd000, 0x5a)).toBe(0x99);
    expect(e.filterRead(0xd000, 0x5b)).toBe(0x5b); // wrong bank: untouched / 別のバンクなので変えない
  });

  it("disabling a cheat restores pass-through", () => {
    const e = new CheatEngine();
    e.add(parseCheat("GOSSIP"));
    e.toggle(0, false);
    expect(e.filterRead(0xd1dd, 0xab)).toBe(0xab);
  });

  it("RAM addresses become per-frame freezes, not read patches", () => {
    const e = new CheatEngine();
    e.add(parseCheat("0075:09", "lives"));
    expect(e.cheats[0].isRamFreeze).toBe(true);
    expect(e.filterRead(0x0075, 3)).toBe(3); // not a read filter / 読み取りは変えない
    const ram = new Uint8Array(0x800);
    e.applyRamFreezes((a, v) => (ram[a & 0x7ff] = v));
    expect(ram[0x75]).toBe(9);
  });
});
