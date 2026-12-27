/**
 * ALTTP tracker plugin — tests for its pure layers: save + ROM + clicks
 * in, tracker model out. The addresses themselves are checked against a
 * real seed by tests/alttp-rom.spec.ts when one is in the repo root.
 */

import { describe, expect, it } from "vitest";
// Plugins are plain ES modules — importable directly.
import {
  type AlttpRom,
  type AlttpUser,
  compute,
  decodeRom,
  DUNGEONS,
  evalRules,
  freshUser,
  GRID,
  ITEMS,
  KEY_GRID,
  KEYS,
  LEVEL,
  LOCATIONS,
  moduleInGame,
  NO_ROM,
} from "../public/plugins/alttp-tracker.js";

/** A save mirror with the given offsets (from $7EF000) filled in. */
function save(bytes: Record<number, number> = {}): Uint8Array {
  const s = new Uint8Array(0x500);
  for (const [off, v] of Object.entries(bytes)) s[Number(off)] = v;
  return s;
}

/** Prizes: EP green, DP/TH pendants, PD + SP the red crystals. */
const ROM: AlttpRom = {
  ...NO_ROM,
  valid: true,
  prizes: {
    ep: { crystal: false, mask: 4, kind: 3 },
    dp: { crystal: false, mask: 2, kind: 2 },
    th: { crystal: false, mask: 1, kind: 4 },
    pd: { crystal: true, mask: 0x04, kind: 1 },
    sp: { crystal: true, mask: 0x01, kind: 1 },
    sw: { crystal: true, mask: 0x40, kind: 0 },
    tt: { crystal: true, mask: 0x20, kind: 0 },
    ip: { crystal: true, mask: 0x10, kind: 0 },
    mm: { crystal: true, mask: 0x08, kind: 0 },
    tr: { crystal: true, mask: 0x02, kind: 0 },
  },
  medallions: ["ether", "quake"],
};

const run = (bytes: Record<number, number> = {}, user: Partial<AlttpUser> = {}, rom = ROM) =>
  compute(save(bytes), rom, { ...freshUser(), ...user });
const at = (m: ReturnType<typeof compute>, name: string) => {
  const l = m.locations.find((x) => x.name === name);
  if (!l) throw new Error(`no location ${name}`);
  return l;
};

describe("ALTTP tracker: items", () => {
  it("a fresh save has nothing", () => {
    const m = run();
    for (const it of ITEMS) expect(m.val[it.id], it.id).toBe(0);
  });

  it("only tracks while a save is loaded", () => {
    for (const m of [0x07, 0x09, 0x0e, 0x13, 0x15, 0x18]) expect(moduleInGame(m)).toBe(true);
    for (const m of [0x00, 0x01, 0x04, 0x14, 0x17, 0x1a, 0x1b]) expect(moduleInGame(m)).toBe(false);
  });

  it("shared slots remember what is not equipped", () => {
    // Flute equipped, shovel owned; powder equipped, mushroom owned.
    const m = run({ 0x34c: 2, 0x344: 2, 0x38c: 0x04 | 0x02 | 0x10 | 0x20 | 0x80, 0x341: 2 });
    expect(m.val).toMatchObject({ flute: 1, shovel: 1, powder: 1, mushroom: 1, boomerangs: 3 });
    expect(run({ 0x38c: 0x01 }).val.flute).toBe(2);
  });

  it("silver arrows without a bow don't count as a bow", () => {
    expect(run({ 0x38e: 0x40 })).toMatchObject({ val: { bow: 3 }, has: { bow: 0 } });
    expect(run({ 0x38e: 0xc0 })).toMatchObject({ val: { bow: 2 }, has: { bow: 1 } });
  });

  it("stages, placeholders and the mirror scroll", () => {
    expect(run({ 0x359: 3, 0x35a: 2, 0x35b: 1, 0x354: 2, 0x37b: 2 }).val)
      .toMatchObject({ sword: 3, shield: 2, mail: 1, gloves: 2, halfmagic: 2 });
    expect(run({ 0x359: 0xff }).val.sword).toBe(0);
    expect(run({ 0x353: 1 }).val.mirror).toBe(0); // the escape-only scroll
    expect(run({ 0x353: 2 }).val.mirror).toBe(1);
    expect(run({ 0x35c: 2, 0x35d: 3, 0x35f: 8 }).val.bottle).toBe(3);
  });

  it("every grid cell resolves to a tile, and every tile is on the grid", () => {
    const ids = [...ITEMS, ...DUNGEONS].map((x) => x.id);
    expect(GRID.flat().sort()).toEqual(ids.sort());
    expect(GRID.every((r) => r.length === 7)).toBe(true);
  });
});

describe("ALTTP tracker: dungeons", () => {
  it("the keysanity layout still shows every item and dungeon", () => {
    const shown = [...KEY_GRID.flat(), ...KEYS.map((k) => k.id)];
    for (const id of [...GRID.flat(), "gt_crystals", "ganon_crystals"]) {
      expect(shown.filter((x) => x === id), id).toHaveLength(1);
    }
  });

  it("counts keys per dungeon", () => {
    const m = run({ 0x4e6: 5, 0x382: 1, 0x4e1: 1, 0x4e0: 1, 0x367: 0x02 | 0x20, 0x366: 0x04 });
    // Found, not on hand ($7EF382): using one doesn't lower it.
    expect(m.val).toMatchObject({ "pd:keys": 5, "hc:keys": 1, "tr:keys": 0 });
    expect(m.val).toMatchObject({ "pd:bigkey": 1, "ep:bigkey": 1, "gt:bigkey": 1, "dp:bigkey": 0 });
  });

  it("blue and red pendants both count towards the pedestal", () => {
    const m = run({ 0x374: 0x03 });
    expect(m.val).toMatchObject({ dp: 1, th: 1, "dp:kind": 2, "th:kind": 4 });
    expect(m.has).toMatchObject({ pendant: 2, greenpendant: 0 });
  });

  it("prizes light from the award bit, by kind", () => {
    const m = run({ 0x374: 0x04, 0x37a: 0x04 | 0x01 | 0x40 });
    expect(m.val).toMatchObject({ ep: 1, dp: 0, pd: 1, sp: 1, sw: 1, tt: 0, "ep:kind": 3, "pd:kind": 1 });
    expect(m.has).toMatchObject({ greenpendant: 1, pendant: 0, crystal: 3, crystal56: 2 });
  });

  it("hides prizes when the seed wants the dungeon map first", () => {
    const rom = { ...ROM, mapReveals: true };
    expect(run({}, {}, rom).val["ep:kind"]).toBe(-1);
    expect(run({ 0x369: 0x20 }, {}, rom).val["ep:kind"]).toBe(3); // EP's map
    expect(run({ 0x374: 0x04 }, {}, rom).val["ep:kind"]).toBe(3); // already won it
  });

  it("medallion requirements stay secret until you've been there", () => {
    expect(run().val).toMatchObject({ "ether:mark": 0, "quake:mark": 0 });
    expect(run({}, { seen: [true, false] }).val).toMatchObject({ "ether:mark": 1, "quake:mark": 0 });
    expect(run({}, { seen: [true, true] }, { ...ROM, medallions: ["ether", "ether"] }).val["ether:mark"]).toBe(3);
  });

  it("counts useful chests only", () => {
    // A seed where only EP's big chest and boss are worth opening.
    const rom = { ...ROM, spots: { ep: [[0xa9, 0x10], [0xc8, 0x800, 0]] as Array<[number, number, number?]> } };
    const left = (b: Record<number, number>) => at(run(b, {}, rom), "Eastern Palace").sections[0].left;
    expect(left({})).toBe(2);
    expect(left({ [0xa8 * 2]: 0x10 })).toBe(2); // opened the compass chest
    expect(left({ [0xa9 * 2]: 0x10 })).toBe(1);
    expect(left({ [0xa9 * 2]: 0x10, [0xc8 * 2 + 1]: 0x08 })).toBe(0);
  });

  it("rejects a ROM without a prize table", () => {
    expect(decodeRom(() => 0).valid).toBe(false);
    expect(decodeRom(() => 0xff).valid).toBe(false);
  });
});

describe("ALTTP tracker: logic", () => {
  it("evaluates EmoTracker's rule syntax", () => {
    const has = { hammer: 1, crystal56: 1 };
    expect(evalRules([], has)).toBe(LEVEL.OK);
    expect(evalRules(["hammer"], has)).toBe(LEVEL.OK);
    expect(evalRules(["hammer,[lamp]"], has)).toBe(LEVEL.BREAK);
    expect(evalRules(["lamp,[hammer]"], has)).toBe(LEVEL.NONE);
    expect(evalRules(["crystal56:2"], has)).toBe(LEVEL.NONE);
    expect(evalRules(["lamp", "{hammer}"], has)).toBe(LEVEL.INSPECT);
    expect(evalRules(["lamp", "{}"], has)).toBe(LEVEL.INSPECT);
    expect(evalRules(["lamp", "hammer,[lamp]", "hammer"], has)).toBe(LEVEL.OK);
  });

  it("start of seed", () => {
    const m = run();
    const status = (n: string) => at(m, n).status;
    expect(status("Link's House")).toBe("ok");
    expect(status("Eastern Palace")).toBe("partial"); // dark without the lamp
    expect(status("Library")).toBe("inspect");
    expect(status("Sahasrahla's Hut")).toBe("partial"); // chests yes, the man no
    expect(status("Pyramid Ledge")).toBe("none");
    expect(status("Ganon's Tower")).toBe("none");
  });

  it("opens up regions", () => {
    const mitts = { 0x354: 2, 0x357: 1 };
    expect(at(run(mitts), "Hype Cave").status).toBe("ok");
    expect(at(run({ 0x354: 2 }), "Hype Cave").status).toBe("none"); // a bunny
    expect(at(run({ 0x354: 1 }), "Spectacle Rock").status).toBe("break"); // dark climb
    expect(at(run({ 0x354: 1, 0x34a: 1 }), "Old Man").status).toBe("ok");
    expect(at(run(mitts), "Fat Fairy").status).toBe("none");
    expect(at(run({ ...mitts, 0x34b: 1, 0x37a: 0x05 }), "Fat Fairy").status).toBe("ok");
  });

  it("Misery Mire wants the right medallion once it is known", () => {
    const kit = { 0x354: 2, 0x357: 1, 0x34c: 3, 0x342: 1, 0x359: 1, 0x34a: 1, 0x350: 1 };
    const seen = [true, false];
    const mire = (b: object, u = {}) => at(run({ ...kit, ...b }, u), "Misery Mire").status;
    expect(mire({ 0x348: 1 })).toBe("none"); // has ether, doesn't know it's ether
    expect(mire({ 0x348: 1 }, { seen })).toBe("ok");
    expect(mire({ 0x347: 1 }, { seen })).toBe("none");
    expect(mire({ 0x347: 1, 0x348: 1, 0x349: 1 })).toBe("ok"); // any will do
  });

  /** "3 of 6" and the boss, for a dungeon. */
  const inside = (name: string, bytes: Record<number, number>, rom = ROM) => {
    const [d, boss] = at(run(bytes, {}, rom), name).sections;
    return { chests: `${d!.inLogic} of ${d!.closed}`, boss: boss?.level };
  };

  it("Eastern Palace only wants the lamp for what's past the dark room", () => {
    // Without it: map, compass and cannonball chests. Not the big chest:
    // its key may be the one in the dark.
    expect(inside("Eastern Palace", { 0x359: 1 }).chests).toBe("3 of 6");
    expect(inside("Eastern Palace", { 0x34a: 1 }).chests).toBe("5 of 6");
    expect(inside("Eastern Palace", { 0x34a: 1, 0x340: 2 })).toEqual({ chests: "6 of 6", boss: LEVEL.OK });
    // Big key in hand, still no lamp.
    expect(inside("Eastern Palace", { 0x367: 0x20 }).chests).toBe("4 of 6");
    // Those three opened: what's left really is out of logic.
    const open = { [0xa8 * 2]: 0x10, [0xb9 * 2]: 0x10, [0xaa * 2]: 0x10 };
    expect(at(run(open), "Eastern Palace").status).toBe("break");
  });

  it("a key could be on the torch you can't bonk", () => {
    const desert = { 0x34e: 1, 0x359: 1 };
    expect(inside("Desert Palace", desert).chests).toBe("1 of 6");
    expect(inside("Desert Palace", { ...desert, 0x37f: 1, 0x4e3: 1 }).chests).toBe("3 of 6");
    expect(inside("Desert Palace", { ...desert, 0x355: 1, 0x354: 1, 0x34a: 1 }))
      .toEqual({ chests: "6 of 6", boss: LEVEL.OK });
  });

  it("in keysanity a locked door needs the key in hand", () => {
    const rom = { ...ROM, keysanity: true, wildKeys: true, wildBigKeys: true };
    const lamp = { 0x34a: 1 };
    expect(inside("Eastern Palace", lamp, rom)).toEqual({ chests: "4 of 6", boss: LEVEL.NONE });
    expect(inside("Eastern Palace", { ...lamp, 0x367: 0x20 }, rom).chests).toBe("5 of 6");
    // Castle Tower's chests can hold anything now, so they get counted.
    const tower = at(run({ ...lamp, 0x359: 2, 0x3c5: 2 }, {}, rom), "Agahnim's Tower").sections;
    expect(tower).toMatchObject([{ inLogic: 1, closed: 2 }, { name: "Agahnim", level: LEVEL.NONE }]);
    expect(at(run(lamp), "Agahnim's Tower").sections.map((s) => s.name)).toContain("Agahnim");
  });

  it("Ganon's Tower respects the seed's crystal count", () => {
    const kit = { 0x354: 2, 0x357: 1, 0x34c: 3, 0x342: 1, 0x37a: 0x05 };
    expect(at(run(kit), "Ganon's Tower").status).toBe("none");
    expect(at(run(kit, {}, { ...ROM, gtCrystals: 2 }), "Ganon's Tower").status).toBe("partial");
  });

  it("rules only mention codes that exist", () => {
    const known = run().has;
    for (const l of LOCATIONS) {
      for (const rule of [...l.gates, ...l.sections.map((s) => s.rules)].flat()) {
        for (const term of rule.replace(/[[\]{}]/g, "").split(",").filter(Boolean)) {
          expect(known, `${l.name}: ${rule}`).toHaveProperty([term.split(":")[0]]);
        }
      }
    }
  });
});

describe("ALTTP tracker: checks and clicks", () => {
  it("clears overworld, NPC and cave checks from their flags", () => {
    const m = run({
      0x2a8: 0x40, // race game
      0x410: 0x20, // catfish
      0x411: 0x80, // magic bat
      [0x106 * 2 + 1]: 0x04, // treasure game
      [0xef * 2]: 0xf0, // 4 of Paradox Cave's lower 5
    });
    for (const n of ["Race Game", "Catfish", "Magic Bat", "Treasure Game"]) {
      expect(at(m, n).status, n).toBe("cleared");
    }
    expect(at(m, "Paradox Cave").sections.map((s) => s.left)).toEqual([1, 2]);
    expect(at(m, "Hype Cave").sections[0].left).toBe(5);
  });

  it("a clicked tile holds until the game changes that item", () => {
    const user = { tiles: { hammer: { v: 1, auto: 0 }, sword: { v: 4, auto: 1 } } };
    expect(run({ 0x359: 1 }, user).val).toMatchObject({ hammer: 1, sword: 4 });
    expect(run({ 0x359: 2 }, user).val.sword).toBe(2);
  });

  it("clicked prizes and sections feed the model", () => {
    const m = run({}, {
      tiles: { ep: { v: 1, auto: 0 } },
      sections: { "Hype Cave/Cave": 0 },
    });
    expect(m.has.greenpendant).toBe(1);
    expect(at(m, "Sahasrahla's Hut").status).toBe("ok");
    expect(at(m, "Hype Cave").status).toBe("cleared");
  });

  it("names are unique (they key saved clicks) and squares are on the map", () => {
    const names = LOCATIONS.map((l) => l.name);
    expect(new Set(names).size).toBe(names.length);
    for (const [, x, y] of LOCATIONS.flatMap((l) => l.at)) {
      expect(x > 0 && x < 2007 && y > 0 && y < 2007).toBe(true);
    }
  });
});
