/**
 * ALTTP tracker plugin — decode-layer tests. The plugin separates its
 * WRAM decoding (pure, exported) from its panel (DOM), so the part
 * that encodes the ALTTP save-mirror map is testable headlessly: feed
 * a fake memory, assert which tiles light and what the badges say.
 */

import { describe, expect, it } from "vitest";
// Plugins are plain ES modules — importable directly.
import { decodeAlttp, ITEMS } from "../public/plugins/alttp-tracker.js";

/** Fake console RAM: a sparse map of 24-bit address → byte. */
function memory(bytes: Record<number, number>): (addr: number) => number {
  return (addr) => bytes[addr] ?? 0;
}

/** Decode with the module byte set to "overworld" and a sane max HP. */
function decode(saveBytes: Record<number, number>) {
  return decodeAlttp(
    memory({ 0x7e0010: 0x09, 0x7ef36c: 3 * 8, ...saveBytes }),
  );
}

function item(d: ReturnType<typeof decodeAlttp>, id: string) {
  const found = d.items.find((i: { id: string }) => i.id === id);
  if (!found) throw new Error(`no tile ${id}`);
  return found;
}

describe("ALTTP tracker decode", () => {
  it("a fresh save lights nothing but the starting hearts", () => {
    const d = decode({});
    expect(d.inGame).toBe(true);
    for (const i of d.items) {
      if (i.id === "hearts") continue;
      expect(i.lit, i.id).toBe(false);
    }
    expect(item(d, "hearts").badge).toBe("3");
    expect(d.pendants).toBe(0);
    expect(d.crystals).toBe(0);
  });

  it("gates on the game module and a plausible save", () => {
    // File select: module $01.
    expect(decodeAlttp(memory({ 0x7e0010: 0x01, 0x7ef36c: 24 })).inGame).toBe(false);
    // Attract demo: module $14 (a demo save IS loaded — still excluded).
    expect(decodeAlttp(memory({ 0x7e0010: 0x14, 0x7ef36c: 24 })).inGame).toBe(false);
    // In a dungeon with zeroed save RAM (fresh power-on): not a save.
    expect(decodeAlttp(memory({ 0x7e0010: 0x07 })).inGame).toBe(false);
    expect(decodeAlttp(memory({ 0x7e0010: 0x07, 0x7ef36c: 24 })).inGame).toBe(true);
  });

  it("progressive items report their stage", () => {
    const d = decode({
      0x7ef359: 2, // master sword
      0x7ef354: 1, // power glove
      0x7ef35a: 3, // mirror shield
      0x7ef35b: 2, // red mail
      0x7ef37b: 1, // half magic
    });
    expect(item(d, "sword")).toMatchObject({ lit: true, badge: "M" });
    expect(item(d, "glove")).toMatchObject({ lit: true, badge: "1" });
    expect(item(d, "shield")).toMatchObject({ lit: true, badge: "M" });
    expect(item(d, "mail")).toMatchObject({ lit: true, badge: "R" });
    expect(item(d, "magic")).toMatchObject({ lit: true, badge: "½" });
  });

  it("the sword slot tolerates the randomizer's $FF placeholder", () => {
    expect(item(decode({ 0x7ef359: 0xff }), "sword").lit).toBe(false);
  });

  it("bow goes silver from the slot or the rando bitfield", () => {
    expect(item(decode({ 0x7ef340: 1 }), "bow")).toMatchObject({ lit: true, badge: "" });
    expect(item(decode({ 0x7ef340: 3 }), "bow")).toMatchObject({ lit: true, badge: "AG" });
    // v31+ tracks ownership in $7EF38E even when the slot is empty.
    expect(item(decode({ 0x7ef38e: 0x40 }), "bow")).toMatchObject({ lit: true, badge: "AG" });
  });

  it("boomerangs combine the slot with the rando ownership bits", () => {
    expect(item(decode({ 0x7ef341: 1 }), "boomerang").badge).toBe("B");
    expect(item(decode({ 0x7ef341: 2, 0x7ef38c: 0x80 }), "boomerang").badge).toBe("B+R");
  });

  it("mushroom and powder swap the tile glyph", () => {
    expect(item(decode({ 0x7ef344: 1 }), "powder").glyph).toBe("🍄");
    expect(item(decode({ 0x7ef344: 2 }), "powder").glyph).toBe("✨");
  });

  it("shovel, flute, and the woken bird share a slot", () => {
    expect(item(decode({ 0x7ef34c: 1 }), "flute").glyph).toBe("⛏️");
    expect(item(decode({ 0x7ef34c: 3 }), "flute")).toMatchObject({ glyph: "🪈", badge: "♪" });
  });

  it("bottles count non-empty slots", () => {
    const d = decode({ 0x7ef35c: 2, 0x7ef35e: 6 }); // two bottles
    expect(item(d, "bottles")).toMatchObject({ lit: true, badge: "×2" });
  });

  it("pendants and crystals are popcounts of their bitmasks", () => {
    const d = decode({ 0x7ef374: 0b101, 0x7ef37a: 0b1011011 });
    expect(d.pendants).toBe(2);
    expect(d.crystals).toBe(5);
  });

  it("every tile id is unique (the panel keys on them)", () => {
    const ids = ITEMS.map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
