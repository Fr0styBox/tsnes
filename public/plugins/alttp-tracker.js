/**
 * ALTTP Tracker — an EmoTracker-style auto-tracker for A Link to the
 * Past randomizer (works on vanilla too): an item grid, a dungeon strip
 * showing each dungeon's prize (which one it holds, whether you've won
 * it, boss state), and light/dark world maps with every overworld check
 * colored by open-mode NoGlitches logic and auto-cleared as you pick
 * things up.
 *
 * Art comes from hutchch/ALTTPR-Tracker on GitHub (MIT-licensed
 * tracker; icons and map images are fetched at runtime, so nothing is
 * bundled here). If the images can't load (offline), tiles fall back to
 * text glyphs.
 *
 * == The decode layers (all pure, all tested) ==
 *
 *  1. Inventory — the save mirror at $7EF000 (decodeAlttp): the same
 *     map every community auto-tracker reads over USB2SNES.
 *  2. Dungeon prizes — WHICH pendant/crystal each dungeon holds, read
 *     from the randomizer's own prize table in ROM (decodePrizes): the
 *     bitmask the boss awards at file offset 0x1209D+i and pendant-vs-
 *     crystal at 0x180052+i, plus the MM/TR medallion requirements at
 *     0x180022/23. These are the write addresses in the randomizer's
 *     generator (Rom.py), byte-verified against a real seed. Vanilla
 *     carries the same prize table (the rando merely rewrites it); a
 *     ROM without a plausible table shows "?" instead of guessing.
 *  3. Boss kills — bit 11 of the boss room's save word (decodeDungeons)
 *     and the game-phase counter $7EF3C5 for Agahnim.
 *  4. Overworld checks — room chest flags ($7EF000+room*2 bit $10..),
 *     overworld pickup flags ($7EF280+screen bit $40), and the rando's
 *     NPC bitfields ($7EF410/411), adapted with the map positions and
 *     availability logic from hutchch/ALTTPR-Tracker (MIT). The
 *     prize-dependent rules (pedestal, pyramid fairy, Sahasrahla) use
 *     exact pendant/crystal bits from $7EF374/$7EF37A instead of that
 *     tracker's hand-marked approximations.
 */

const SAVE = 0x7ef000;

/** Where the icons and map images live (fetched at runtime). */
const ART = "https://raw.githubusercontent.com/hutchch/ALTTPR-Tracker/master";

/** Game module values ($7E0010) during which the save mirror is live. */
export function moduleInGame(m) {
  // $05-$13: loading/dungeon/overworld/menus/death/victory;
  // $15/$16/$18/$19: mirror warp, refill, Ganon emerges, triforce.
  // Excluded: $00-$04 title & file select, $14 attract demo,
  // $17 save-and-quit, $1A+ credits, $1B spawn-select.
  return (m >= 0x05 && m <= 0x13) || m === 0x15 || m === 0x16 || m === 0x18 || m === 0x19;
}

function popcount(v) {
  let n = 0;
  for (; v; v &= v - 1) n++;
  return n;
}

// ===========================================================================
// Item grid — save-mirror decode
// ===========================================================================

/**
 * The item grid. `state(b)` reads save bytes via `b(offset)` (offset
 * from $7EF000) and returns { lit, img, badge? } — `img` is a path in
 * the art repo for the item's current stage (silver bow, red boomerang,
 * flute vs shovel…), or null for text-only tiles. Unlit tiles reuse the
 * lit image behind a grayscale filter.
 *
 * The rando's "ever owned" bitfield $7EF38C ($80/$40 boomerangs, $20
 * mushroom handed in, $10 powder, $04 shovel, $03 flute) is OR'd in
 * where slots forget items they once held.
 */
export const ITEMS = [
  { id: "bow", name: "Bow", glyph: "🏹",
    state: (b) => {
      const slot = b(0x340), bits = b(0x38e);
      const silver = slot >= 3 || (bits & 0x40) !== 0;
      return {
        lit: slot >= 1 || (bits & 0xc0) !== 0,
        img: silver ? "items/bow12.png" : "items/bow10.png",
      };
    } },
  { id: "boomerang", name: "Boomerang", glyph: "🪃",
    state: (b) => {
      const slot = b(0x341), bits = b(0x38c);
      const blue = slot === 1 || (bits & 0x80) !== 0;
      const red = slot === 2 || (bits & 0x40) !== 0;
      return {
        lit: blue || red,
        img: blue && red ? "items/boomerang11.png"
          : red ? "items/boomerang01.png" : "items/boomerang10.png",
      };
    } },
  { id: "hookshot", name: "Hookshot", glyph: "🪝",
    state: (b) => ({ lit: b(0x342) !== 0, img: "items/hookshot1.png" }) },
  { id: "bombs", name: "Bombs", glyph: "💣",
    state: (b) => ({
      lit: b(0x343) > 0,
      badge: b(0x343) > 0 ? String(b(0x343)) : "",
      img: "items/bomb10.png",
    }) },
  { id: "powder", name: "Mushroom / Magic Powder", glyph: "✨",
    state: (b) => {
      const v = b(0x344), bits = b(0x38c);
      const powder = v === 2 || (bits & 0x10) !== 0;
      return {
        lit: v !== 0 || (bits & 0x38) !== 0,
        img: powder ? "items/powder10.png" : "items/mushroom1.png",
      };
    } },
  { id: "firerod", name: "Fire Rod", glyph: "🔥",
    state: (b) => ({ lit: b(0x345) !== 0, img: "items/firerod1.png" }) },
  { id: "icerod", name: "Ice Rod", glyph: "❄️",
    state: (b) => ({ lit: b(0x346) !== 0, img: "items/icerod1.png" }) },
  { id: "bombos", name: "Bombos Medallion", glyph: "💥",
    state: (b) => ({ lit: b(0x347) !== 0, img: "items/bombos10.png" }) },
  { id: "ether", name: "Ether Medallion", glyph: "🌀",
    state: (b) => ({ lit: b(0x348) !== 0, img: "items/ether10.png" }) },
  { id: "quake", name: "Quake Medallion", glyph: "⚡",
    state: (b) => ({ lit: b(0x349) !== 0, img: "items/quake10.png" }) },
  { id: "lamp", name: "Lamp", glyph: "🪔",
    state: (b) => ({ lit: b(0x34a) !== 0, img: "items/lamp1.png" }) },
  { id: "hammer", name: "Magic Hammer", glyph: "🔨",
    state: (b) => ({ lit: b(0x34b) !== 0, img: "items/hammer1.png" }) },
  { id: "shovel", name: "Shovel", glyph: "⛏️",
    state: (b) => ({
      lit: b(0x34c) === 1 || (b(0x38c) & 0x04) !== 0,
      img: "items/shovel1.png",
    }) },
  { id: "flute", name: "Flute", glyph: "🪈",
    state: (b) => {
      const v = b(0x34c);
      const woken = v === 3 || (b(0x38c) & 0x01) !== 0;
      return {
        lit: v >= 2 || (b(0x38c) & 0x03) !== 0,
        img: woken ? "items/flute11.png" : "items/flute10.png",
      };
    } },
  { id: "net", name: "Bug-Catching Net", glyph: "🦋",
    state: (b) => ({ lit: b(0x34d) !== 0, img: "items/net1.png" }) },
  { id: "book", name: "Book of Mudora", glyph: "📖",
    state: (b) => ({ lit: b(0x34e) !== 0, img: "items/book1.png" }) },
  { id: "bottles", name: "Bottles", glyph: "🧪",
    state: (b) => {
      let n = 0;
      for (let i = 0; i < 4; i++) if (b(0x35c + i) !== 0) n++;
      // The art pack has a dedicated image per bottle count (1-4).
      return { lit: n > 0, img: `items/bottle${Math.min(n, 4)}.png` };
    } },
  { id: "somaria", name: "Cane of Somaria", glyph: "🪄",
    state: (b) => ({ lit: b(0x350) !== 0, img: "items/caneofsomaria1.png" }) },
  { id: "byrna", name: "Cane of Byrna", glyph: "🌟",
    state: (b) => ({ lit: b(0x351) !== 0, img: "items/caneofbyrna1.png" }) },
  { id: "cape", name: "Magic Cape", glyph: "🧥",
    state: (b) => ({ lit: b(0x352) !== 0, img: "items/cape1.png" }) },
  { id: "mirror", name: "Magic Mirror", glyph: "🪞",
    state: (b) => ({ lit: b(0x353) !== 0, img: "items/mirror1.png" }) },
  { id: "sword", name: "Sword", glyph: "⚔️",
    state: (b) => {
      // 1-4 = fighter/master/tempered/golden; some seeds park $FF in
      // the slot to mean "none yet" — treat anything out of range as 0.
      const v = b(0x359);
      const stage = v >= 1 && v <= 4 ? v : 0;
      return { lit: stage > 0, img: `items/sword${stage || 1}.png` };
    } },
  { id: "shield", name: "Shield", glyph: "🛡️",
    state: (b) => {
      const v = Math.min(b(0x35a), 3);
      return { lit: v > 0, img: `items/shield${v || 1}.png` };
    } },
  { id: "mail", name: "Mail", glyph: "👕",
    state: (b) => {
      // Green mail is the start state: always lit, color shows the tier.
      const v = Math.min(b(0x35b), 2);
      return { lit: true, img: `items/mail${v}.png` };
    } },
  { id: "glove", name: "Power Glove / Titan's Mitt", glyph: "🧤",
    state: (b) => {
      const v = Math.min(b(0x354), 2);
      return { lit: v > 0, img: `items/gloves${v || 1}.png` };
    } },
  { id: "boots", name: "Pegasus Boots", glyph: "👢",
    state: (b) => ({ lit: b(0x355) !== 0, img: "items/boots1.png" }) },
  { id: "flippers", name: "Zora's Flippers", glyph: "🏊",
    state: (b) => ({ lit: b(0x356) !== 0, img: "items/flippers1.png" }) },
  { id: "pearl", name: "Moon Pearl", glyph: "🌕",
    state: (b) => ({ lit: b(0x357) !== 0, img: "items/moonpearl1.png" }) },
  { id: "aga", name: "Agahnim", glyph: "🧙",
    state: (b) => ({ lit: b(0x3c5) >= 3, img: "items/aga11.png" }) },
  { id: "magic", name: "Magic Upgrade", glyph: "🔮",
    state: (b) => {
      const v = Math.min(b(0x37b), 2);
      return { lit: v > 0, badge: v === 2 ? "¼" : "", img: "items/halfmagic1.png" };
    } },
  { id: "hearts", name: "Heart Containers", glyph: "❤️",
    state: (b) => {
      const n = b(0x36c) >> 3; // max HP, 8 units per heart
      return { lit: n > 0, badge: n > 0 ? String(n) : "", img: null };
    } },
];

/**
 * Pure decode of everything RAM-derived: `read(addr)` is any 24-bit
 * byte reader (the plugin passes api.mem.read; tests pass a stub).
 */
export function decodeAlttp(read) {
  const b = (off) => read(SAVE + off);
  const module = read(0x7e0010);
  // A real save always has max HP ≥ 3 hearts; this catches zeroed RAM
  // on fresh power-up even if the module byte happens to look in-game.
  const inGame = moduleInGame(module) && b(0x36c) >= 0x18;
  return {
    module,
    inGame,
    items: ITEMS.map((it) => {
      const s = it.state(b);
      return {
        id: it.id,
        name: it.name,
        glyph: it.glyph,
        lit: !!s.lit,
        badge: s.badge ?? "",
        img: s.img ?? null,
      };
    }),
    pendantBits: b(0x374) & 0x07,
    crystalBits: b(0x37a) & 0x7f,
    pendants: popcount(b(0x374) & 0x07),
    crystals: popcount(b(0x37a) & 0x7f),
    aga: b(0x3c5) >= 3,
  };
}

// ===========================================================================
// Dungeons: prizes (from ROM) + boss kills (from room flags)
// ===========================================================================

/**
 * The ten prize dungeons plus Castle Tower and Ganon's Tower.
 *  - prizeIdx: index into the randomizer's prize tables (file offsets
 *    0x1209D+i bitmask / 0x180052+i kind — the addresses Rom.py writes).
 *  - boss: offset into the $7EF000 room-data words of the boss room's
 *    HIGH byte; bit $08 there (bit 11 of the word) is the boss-kill
 *    flag. Offsets = boss room id * 2 + 1 (EP Armos room $C8 → $191...).
 *  - bossImg: this dungeon's boss in the art pack.
 *  - x/y: map position in % of the world map.
 */
export const DUNGEONS = [
  { id: "ep", name: "Eastern Palace", world: "lw", x: 94.5, y: 38.8, prizeIdx: 0, boss: 0x191, bossImg: "boss/boss0.png" },
  { id: "dp", name: "Desert Palace", world: "lw", x: 7.6, y: 78.4, prizeIdx: 1, boss: 0x067, bossImg: "boss/boss1.png" },
  { id: "th", name: "Tower of Hera", world: "lw", x: 57.0, y: 5.0, prizeIdx: 8, boss: 0x00f, bossImg: "boss/boss2.png" },
  { id: "ct", name: "Castle Tower", world: "lw", x: 50.0, y: 52.6, prizeIdx: -1, boss: -1, bossImg: "map/agahnim0.png" },
  { id: "pod", name: "Palace of Darkness", world: "dw", x: 94.5, y: 40.0, prizeIdx: 4, boss: 0x0b5, bossImg: "boss/boss3.png" },
  { id: "sp", name: "Swamp Palace", world: "dw", x: 47.0, y: 91.0, prizeIdx: 3, boss: 0x00d, bossImg: "boss/boss4.png" },
  { id: "sw", name: "Skull Woods", world: "dw", x: 8.0, y: 7.2, prizeIdx: 6, boss: 0x053, bossImg: "boss/boss5.png" },
  { id: "tt", name: "Thieves' Town", world: "dw", x: 12.8, y: 47.9, prizeIdx: 9, boss: 0x159, bossImg: "boss/boss6.png" },
  { id: "ip", name: "Ice Palace", world: "dw", x: 79.6, y: 85.8, prizeIdx: 7, boss: 0x1bd, bossImg: "boss/boss7.png" },
  { id: "mm", name: "Misery Mire", world: "dw", x: 9.5, y: 82.5, prizeIdx: 5, boss: 0x121, bossImg: "boss/boss8.png" },
  { id: "tr", name: "Turtle Rock", world: "dw", x: 92.8, y: 7.2, prizeIdx: 10, boss: 0x149, bossImg: "boss/boss9.png" },
  { id: "gt", name: "Ganon's Tower", world: "dw", x: 57.0, y: 5.0, prizeIdx: -1, boss: 0x01b, bossImg: "boss/boss10.png" },
];

/** LoROM: headerless file offset → 24-bit bus address. */
function lorom(fileOff) {
  return ((fileOff >> 15) << 16) | 0x8000 | (fileOff & 0x7fff);
}

/**
 * Read which prize each dungeon holds from the ROM's own prize table.
 * Returns per-dungeon { kind, mask } where kind is "green"|"blue"|"red"
 * (pendants) or "crystal"|"redCrystal", plus the MM/TR medallion
 * requirements (0 unknown, 1 bombos, 2 ether, 3 quake).
 *
 * The whole table is validated as a permutation (3 distinct pendant
 * masks + 7 distinct crystal bits): a ROM that doesn't carry the table
 * (headered dump, non-ALTTP…) yields valid=false and the panel shows
 * "?" prizes instead of lies.
 */
export function decodePrizes(read) {
  const prizes = {};
  let pendantMask = 0, crystalMask = 0, pendantCount = 0, crystalCount = 0;
  for (const d of DUNGEONS) {
    if (d.prizeIdx < 0) continue;
    const mask = read(lorom(0x1209d + d.prizeIdx));
    const isCrystal = (read(lorom(0x180052 + d.prizeIdx)) & 0x40) !== 0;
    if (isCrystal) {
      crystalMask |= mask;
      crystalCount++;
      // Crystals 5 and 6 (the red ones, needed for the pyramid fairy)
      // carry bits $04 and $01 in $7EF37A — from the item table in the
      // randomizer source (Crystal 5: [0x04,...], Crystal 6: [0x01,...]).
      prizes[d.id] = { kind: mask === 0x04 || mask === 0x01 ? "redCrystal" : "crystal", mask };
    } else {
      pendantMask |= mask;
      pendantCount++;
      prizes[d.id] = { kind: { 4: "green", 2: "red", 1: "blue" }[mask] ?? "green", mask };
    }
  }
  const valid =
    pendantCount === 3 && crystalCount === 7 &&
    pendantMask === 0x07 && crystalMask === 0x7f;
  const med = (v) => (v <= 2 ? v + 1 : 0); // ROM 0/1/2 = bombos/ether/quake
  return {
    valid,
    prizes: valid ? prizes : {},
    mmMedallion: valid ? med(read(lorom(0x180022))) : 0,
    trMedallion: valid ? med(read(lorom(0x180023))) : 0,
  };
}

/** Boss-kill state per dungeon from the save's room-data words
 *  (CT uses the game-phase counter $7EF3C5 ≥ 3 = Agahnim 1 beaten). */
export function decodeDungeons(read) {
  const b = (off) => read(SAVE + off);
  const out = {};
  for (const d of DUNGEONS) {
    out[d.id] = d.id === "ct" ? b(0x3c5) >= 3 : d.boss >= 0 && (b(d.boss) & 0x08) !== 0;
  }
  return out;
}

// ===========================================================================
// Overworld checks — flag addresses + map positions
// (adapted from hutchch/ALTTPR-Tracker, MIT license)
// ===========================================================================

/**
 * Each location: save-flag(s) that mark it done (offsets from $7EF000;
 * room chests are bit(s) $10.. of the room word, overworld pickups bit
 * $40 of $7EF280+screen, NPC gifts live in the rando's $7EF410/411
 * bitfields), a map position in %, and a `logic` key evaluated against
 * the item context (missing = always accessible). Multi-flag entries
 * are "done" only when ALL flags are set.
 */
export const LOCATIONS = [
  // -- Light World ----------------------------------------------------------
  { id: "kings-tomb", name: "King's Tomb", world: "lw", x: 61.6, y: 29.6, flags: [[0x226, 0x10]], logic: "kingsTomb" },
  { id: "dam", name: "Dam", world: "lw", x: 46.8, y: 93.4, flags: [[0x2bb, 0x40], [0x216, 0x10]] },
  { id: "links-house", name: "Link's House", world: "lw", x: 54.8, y: 67.9, flags: [[0x208, 0x10]] },
  { id: "spiral-cave", name: "Spiral Cave", world: "lw", x: 79.8, y: 9.3, flags: [[0x1fc, 0x10]], logic: "eastDM" },
  { id: "mimic-cave", name: "Mimic Cave", world: "lw", x: 85.2, y: 9.3, flags: [[0x218, 0x10]], logic: "mimicCave" },
  { id: "tavern", name: "Tavern", world: "lw", x: 16.2, y: 57.8, flags: [[0x206, 0x10]] },
  { id: "chicken-house", name: "Chicken House", world: "lw", x: 8.8, y: 54.2, flags: [[0x210, 0x10]] },
  { id: "aginah", name: "Aginah's Cave", world: "lw", x: 20.0, y: 83.6, flags: [[0x20c, 0x10]] },
  { id: "sahasrahla-hut", name: "Sahasrahla's Hut (3)", world: "lw", x: 81.4, y: 41.4, flags: [[0x20a, 0x10], [0x20a, 0x20], [0x20a, 0x40]] },
  { id: "kak-well", name: "Kakariko Well (5)", world: "lw", x: 3.4, y: 41.0, flags: [[0x05e, 0x10], [0x05e, 0x20], [0x05e, 0x40], [0x05e, 0x80], [0x05f, 0x01]] },
  { id: "blinds-hut", name: "Blind's Hut (5)", world: "lw", x: 13.4, y: 41.0, flags: [[0x23a, 0x10], [0x23a, 0x20], [0x23a, 0x40], [0x23a, 0x80], [0x23b, 0x01]] },
  { id: "paradox", name: "Paradox Cave (7)", world: "lw", x: 82.8, y: 17.1, flags: [[0x23c, 0x10], [0x23c, 0x20], [0x23c, 0x40], [0x23c, 0x80], [0x23d, 0x04]], logic: "eastDM" },
  { id: "bonk-rocks", name: "Bonk Rock Cave", world: "lw", x: 39.0, y: 29.3, flags: [[0x248, 0x10]], logic: "boots" },
  { id: "mini-moldorm", name: "Mini Moldorm Cave (5)", world: "lw", x: 65.2, y: 93.4, flags: [[0x246, 0x10], [0x246, 0x20], [0x246, 0x40], [0x246, 0x80], [0x247, 0x04]] },
  { id: "ice-rod-cave", name: "Ice Rod Cave", world: "lw", x: 89.8, y: 76.9, flags: [[0x240, 0x10]] },
  { id: "bottle-merchant", name: "Bottle Merchant", world: "lw", x: 9.0, y: 47.3, flags: [[0x3c9, 0x02]] },
  { id: "sahasrahla", name: "Sahasrahla", world: "lw", x: 81.4, y: 45.0, flags: [[0x410, 0x10]], logic: "greenPendant" },
  { id: "sick-kid", name: "Sick Kid", world: "lw", x: 16.2, y: 51.1, flags: [[0x410, 0x04]], logic: "bottle" },
  { id: "hobo", name: "Hobo", world: "lw", x: 70.8, y: 69.7, flags: [[0x3c9, 0x01]], logic: "flippers" },
  { id: "ether-tablet", name: "Ether Tablet", world: "lw", x: 42.0, y: 3.4, flags: [[0x411, 0x01]], logic: "etherTablet" },
  { id: "king-zora", name: "King Zora", world: "lw", x: 96.0, y: 14.0, flags: [[0x410, 0x02]], logic: "kingZora" },
  { id: "old-man", name: "Old Man", world: "lw", x: 41.6, y: 20.4, flags: [[0x410, 0x01]], logic: "oldMan" },
  { id: "potion-shop", name: "Potion Shop", world: "lw", x: 81.6, y: 32.5, flags: [[0x411, 0x20]], logic: "mushroom" },
  { id: "lost-woods", name: "Lost Woods Hideout", world: "lw", x: 18.8, y: 13.0, flags: [[0x1c3, 0x02]] },
  { id: "lumberjack", name: "Lumberjack Tree", world: "lw", x: 30.2, y: 7.6, flags: [[0x1c5, 0x02]], logic: "lumberjack" },
  { id: "spec-rock-cave", name: "Spectacle Rock Cave", world: "lw", x: 48.6, y: 14.8, flags: [[0x1d5, 0x04]], logic: "climbDM" },
  { id: "cave-45", name: "Cave 45", world: "lw", x: 28.2, y: 84.1, flags: [[0x237, 0x04]], logic: "cave45" },
  { id: "graveyard-ledge", name: "Graveyard Ledge", world: "lw", x: 56.2, y: 27.0, flags: [[0x237, 0x02]], logic: "graveyardLedge" },
  { id: "checkerboard", name: "Checkerboard Cave", world: "lw", x: 18.6, y: 77.3, flags: [[0x24d, 0x02]], logic: "checkerboard" },
  { id: "library", name: "Library", world: "lw", x: 15.4, y: 65.9, flags: [[0x410, 0x80]], logic: "library" },
  { id: "mushroom-spot", name: "Mushroom", world: "lw", x: 12.4, y: 8.6, flags: [[0x411, 0x10]] },
  { id: "spec-rock", name: "Spectacle Rock", world: "lw", x: 50.8, y: 8.5, flags: [[0x283, 0x40]], logic: "specRock" },
  { id: "floating-island", name: "Floating Island", world: "lw", x: 80.4, y: 3.4, flags: [[0x285, 0x40]], logic: "floatingIsland" },
  { id: "race-game", name: "Race Minigame", world: "lw", x: 3.6, y: 67.0, flags: [[0x2a8, 0x40]] },
  { id: "desert-ledge", name: "Desert West Ledge", world: "lw", x: 3.6, y: 91.0, flags: [[0x2b0, 0x40]], logic: "desertLedge" },
  { id: "lake-island", name: "Lake Hylia Island", world: "lw", x: 72.2, y: 82.9, flags: [[0x2b5, 0x40]], logic: "lakeIsland" },
  { id: "zora-ledge", name: "Zora's Ledge", world: "lw", x: 95.4, y: 17.3, flags: [[0x301, 0x40]], logic: "flippers" },
  { id: "flute-spot", name: "Flute Boy Spot", world: "lw", x: 28.8, y: 66.2, flags: [[0x2aa, 0x40]], logic: "shovel" },
  { id: "sewers", name: "Escape Sewers (3)", world: "lw", x: 53.6, y: 32.4, flags: [[0x022, 0x10], [0x022, 0x20], [0x022, 0x40]], logic: "darkRoom" },
  { id: "uncle", name: "Uncle + Passage (2)", world: "lw", x: 59.6, y: 41.8, flags: [[0x3c6, 0x01], [0x0aa, 0x10]] },
  { id: "castle", name: "Hyrule Castle (3)", world: "lw", x: 50.0, y: 44.1, flags: [[0x0e4, 0x10], [0x0e2, 0x10], [0x100, 0x10]] },
  { id: "sanctuary", name: "Sanctuary", world: "lw", x: 45.4, y: 27.0, flags: [[0x024, 0x10]] },
  { id: "magic-bat", name: "Magic Bat", world: "lw", x: 32.0, y: 58.0, flags: [[0x411, 0x80]], logic: "magicBat" },
  { id: "pedestal", name: "Master Sword Pedestal", world: "lw", x: 5.0, y: 3.4, flags: [[0x300, 0x40]], logic: "pedestal" },
  { id: "dark-cross", name: "Castle Dark Cross", world: "lw", x: 51.2, y: 38.2, flags: [[0x064, 0x10]], logic: "darkRoom" },
  { id: "waterfall-fairy", name: "Waterfall Fairy (2)", world: "lw", x: 89.8, y: 15.2, flags: [[0x228, 0x10], [0x228, 0x20]], logic: "flippers" },
  { id: "bombos-tablet", name: "Bombos Tablet", world: "lw", x: 22.0, y: 92.2, flags: [[0x411, 0x02]], logic: "bombosTablet" },
  { id: "blacksmith", name: "Blacksmith", world: "lw", x: 30.4, y: 51.8, flags: [[0x411, 0x04]], logic: "smith" },
  // -- Dark World -----------------------------------------------------------
  { id: "spike-cave", name: "Spike Cave", world: "dw", x: 57.2, y: 10.5, flags: [[0x22e, 0x10]], logic: "spikeCave" },
  { id: "hookshot-cave-b", name: "Hookshot Cave Bottom", world: "dw", x: 83.2, y: 11.4, flags: [[0x078, 0x80]], logic: "hookCaveBottom" },
  { id: "hookshot-cave", name: "Hookshot Cave (3)", world: "dw", x: 83.2, y: 6.0, flags: [[0x078, 0x10], [0x078, 0x20], [0x078, 0x40]], logic: "hookCave" },
  { id: "brewery", name: "Brewery", world: "dw", x: 10.8, y: 57.8, flags: [[0x22c, 0x10], [0x22c, 0x20]], logic: "dwNW" },
  { id: "c-house", name: "C-Shaped House", world: "dw", x: 19.7, y: 47.9, flags: [[0x238, 0x10]], logic: "dwNW" },
  { id: "mire-shed", name: "Mire Shed (2)", world: "dw", x: 3.4, y: 79.5, flags: [[0x21a, 0x10], [0x21a, 0x20]], logic: "mireArea" },
  { id: "super-bunny", name: "Super Bunny Cave (2)", world: "dw", x: 83.6, y: 15.7, flags: [[0x1f0, 0x10], [0x1f0, 0x20]], logic: "darkEastDM" },
  { id: "hype-cave", name: "Hype Cave (5)", world: "dw", x: 60.0, y: 77.1, flags: [[0x23e, 0x10], [0x23e, 0x20], [0x23e, 0x40], [0x23e, 0x80], [0x23f, 0x04]], logic: "dwSouth" },
  { id: "stumpy", name: "Stumpy", world: "dw", x: 31.0, y: 68.6, flags: [[0x410, 0x08]], logic: "dwSouth" },
  { id: "purple-chest", name: "Purple Chest", world: "dw", x: 30.4, y: 52.2, flags: [[0x3c9, 0x10]], logic: "smith" },
  { id: "chest-game", name: "Chest Game", world: "dw", x: 4.2, y: 46.4, flags: [[0x410, 0x20]], logic: "dwNW" },
  { id: "catfish", name: "Catfish", world: "dw", x: 92.0, y: 17.2, flags: [[0x410, 0x40]], logic: "catfish" },
  { id: "hammer-pegs", name: "Hammer Pegs", world: "dw", x: 31.6, y: 59.1, flags: [[0x24f, 0x04]], logic: "hammerPegs" },
  { id: "bumper-ledge", name: "Bumper Cave Ledge", world: "dw", x: 34.2, y: 15.2, flags: [[0x2ca, 0x40]], logic: "bumperLedge" },
  { id: "pyramid", name: "Pyramid Ledge", world: "dw", x: 58.0, y: 43.5, flags: [[0x2db, 0x40]], logic: "dwEast" },
  { id: "digging-game", name: "Digging Game", world: "dw", x: 5.8, y: 69.2, flags: [[0x2e8, 0x40]], logic: "dwSouth" },
  { id: "pyramid-fairy", name: "Pyramid Fairy (2)", world: "dw", x: 47.0, y: 48.5, flags: [[0x22a, 0x10], [0x22a, 0x20]], logic: "pyramidFairy" },
];

/** Decode which locations are already checked. `read` as in decodeAlttp. */
export function decodeChecks(read) {
  const done = {};
  for (const loc of LOCATIONS) {
    done[loc.id] = loc.flags.every(([off, mask]) => (read(SAVE + off) & mask) !== 0);
  }
  return done;
}

// ===========================================================================
// Availability logic (open mode, NoGlitches)
// ===========================================================================

/**
 * Normalize the save into the booleans/levels the rules read, straight
 * from RAM (`read` as in decodeAlttp). `prizeCtx` is decodePrizes'
 * result, for the medallion requirements.
 */
export function logicContext(read, prizeCtx) {
  const b = (off) => read(SAVE + off);
  const bits38c = b(0x38c);
  const swordRaw = b(0x359);
  return {
    bow: b(0x340) >= 1 || (b(0x38e) & 0xc0) !== 0,
    hookshot: b(0x342) !== 0,
    bomb: b(0x343) > 0,
    mushroom: b(0x344) === 1 || (bits38c & 0x20) !== 0,
    powder: b(0x344) === 2 || (bits38c & 0x10) !== 0,
    firerod: b(0x345) !== 0,
    icerod: b(0x346) !== 0,
    bombos: b(0x347) !== 0,
    ether: b(0x348) !== 0,
    quake: b(0x349) !== 0,
    lamp: b(0x34a) !== 0,
    hammer: b(0x34b) !== 0,
    shovel: b(0x34c) === 1 || (bits38c & 0x04) !== 0,
    flute: b(0x34c) >= 2 || (bits38c & 0x03) !== 0,
    net: b(0x34d) !== 0,
    book: b(0x34e) !== 0,
    bottle: [0, 1, 2, 3].some((i) => b(0x35c + i) !== 0),
    somaria: b(0x350) !== 0,
    byrna: b(0x351) !== 0,
    cape: b(0x352) !== 0,
    mirror: b(0x353) !== 0,
    gloves: Math.min(b(0x354), 2),
    boots: b(0x355) !== 0,
    flippers: b(0x356) !== 0,
    pearl: b(0x357) !== 0,
    swordLevel: swordRaw >= 1 && swordRaw <= 4 ? swordRaw : 0,
    aga: b(0x3c5) >= 3,
    crystals: popcount(b(0x37a) & 0x7f),
    pendantBits: b(0x374) & 0x07,
    crystalBits: b(0x37a) & 0x7f,
    mmMedallion: prizeCtx?.mmMedallion ?? 0,
    trMedallion: prizeCtx?.trMedallion ?? 0,
  };
}

/**
 * Region + per-location rules, ported from ALTTPR-Tracker's checklogic
 * (MIT) for open-mode NoGlitches. Colors: green = in logic now,
 * yellow = doable but dark/sequence-y, orange = visible only,
 * red = not reachable.
 */
export function locationColor(key, it) {
  const glove = it.gloves >= 1, titan = it.gloves >= 2;
  const climbDM = glove || it.flute;
  const eastDM = climbDM && (it.hookshot || (it.mirror && it.hammer));
  const DMlight = it.lamp || it.flute;
  const dwNW = it.pearl && (titan || (glove && it.hammer) ||
    (it.aga && it.hookshot && (it.hammer || glove || it.flippers)));
  const dwEast = it.pearl && (it.aga || (it.hammer && glove) || (titan && it.flippers));
  const dwSouth = dwNW || (it.aga && it.pearl && it.hammer);
  const darkEastDM = eastDM && it.pearl && titan;
  const dmShade = (ok) => (ok ? (DMlight ? "green" : "yellow") : "red");

  const medallion = (req) => {
    if (it.swordLevel < 1) return "red";
    if (req === 0) {
      if (it.bombos && it.ether && it.quake) return "green";
      return it.bombos || it.ether || it.quake ? "yellow" : "red";
    }
    return [null, it.bombos, it.ether, it.quake][req] ? "green" : "red";
  };
  const worst = (a, b) => (({ red: 0, orange: 1, yellow: 2, green: 3 })[a] < ({ red: 0, orange: 1, yellow: 2, green: 3 })[b] ? a : b);

  switch (key) {
    case undefined: return "green";
    case "boots": return it.boots ? "green" : "red";
    case "flippers": return it.flippers ? "green" : "red";
    case "mushroom": return it.mushroom ? "green" : "red";
    case "shovel": return it.shovel ? "green" : "red";
    case "bottle": return it.bottle ? "green" : "red";
    case "climbDM": return dmShade(climbDM);
    case "eastDM": return dmShade(eastDM);
    case "darkEastDM": return dmShade(darkEastDM);
    case "darkRoom": return it.lamp ? "green" : "yellow";
    case "dwNW": return dwNW ? "green" : "red";
    case "dwEast": return dwEast ? "green" : "red";
    case "dwSouth": return dwSouth ? "green" : "red";
    case "kingsTomb":
      if (!it.boots) return "red";
      return titan || (dwNW && it.mirror) ? "green" : "red";
    case "mimicCave": {
      if (!it.pearl || !it.hammer || !titan || !it.somaria || !it.mirror) return "red";
      const med = medallion(it.trMedallion);
      if (med === "red") return "red";
      return worst(med, it.firerod && DMlight ? "green" : "yellow");
    }
    case "greenPendant": return (it.pendantBits & 0x04) !== 0 ? "green" : "red";
    case "etherTablet":
      if (!it.book || !climbDM || !(it.mirror || (it.hookshot && it.hammer))) return "red";
      if (it.swordLevel < 2) return "orange";
      return DMlight ? "green" : "yellow";
    case "bombosTablet":
      if (!it.book || !it.mirror || !dwSouth) return "red";
      return it.swordLevel >= 2 ? "green" : "orange";
    case "kingZora": return it.flippers || glove ? "green" : "red";
    case "oldMan": return climbDM ? (it.lamp ? "green" : "yellow") : "red";
    case "lumberjack": return it.aga && it.boots ? "green" : "orange";
    case "cave45": return it.mirror && dwSouth ? "green" : "red";
    case "graveyardLedge": return dwNW && it.mirror ? "green" : "red";
    case "checkerboard": return it.flute && titan && it.mirror ? "green" : "red";
    case "library": return it.boots ? "green" : "orange";
    case "specRock": return climbDM ? (it.mirror ? dmShade(true) : "orange") : "red";
    case "floatingIsland":
      if (!eastDM) return "red";
      return it.mirror && it.pearl && titan ? dmShade(true) : "orange";
    case "desertLedge":
      return it.book || (titan && it.flute && it.mirror) ? "green" : "orange";
    case "lakeIsland":
      if (!it.flippers) return "orange";
      return it.pearl && it.mirror && (it.aga || titan || (glove && it.hammer)) ? "green" : "orange";
    case "magicBat":
      if (!it.powder) return "red";
      return it.hammer || (dwNW && it.mirror) ? "green" : "red";
    case "pedestal":
      if (it.pendantBits === 0x07) return "green";
      return it.book ? "orange" : "red";
    case "smith": return it.pearl && titan ? "green" : "red";
    case "spikeCave":
      if (!it.pearl || !glove || !it.hammer || (!it.byrna && !it.cape)) return "red";
      return dmShade(true);
    case "hookCave": return it.pearl && titan && it.hookshot ? dmShade(true) : "red";
    case "hookCaveBottom":
      if (!it.pearl || !titan) return "red";
      return it.hookshot || (it.mirror && it.hammer && it.boots) ? dmShade(true) : "red";
    case "mireArea": return it.pearl && it.flute && titan ? "green" : "red";
    case "catfish": return dwEast && glove ? "green" : "red";
    case "hammerPegs": return it.pearl && titan && it.hammer ? "green" : "red";
    case "bumperLedge":
      if (!dwNW) return "red";
      return it.cape && glove ? "green" : "orange";
    case "pyramidFairy":
      // Needs crystals 5+6 (bits $04|$01 of $7EF37A) — exact, because
      // we track the real crystal bits rather than a hand-marked count.
      if ((it.crystalBits & 0x05) !== 0x05) return "red";
      return it.aga || dwEast ? "green" : "red";
    default: return "green";
  }
}

/** Dungeon entrance/completion availability (same palette of colors). */
export function dungeonColor(id, it) {
  const glove = it.gloves >= 1, titan = it.gloves >= 2;
  const DMlight = it.lamp || it.flute;
  const fire = it.lamp || it.firerod;
  const medallion = (req) => {
    if (it.swordLevel < 1) return false;
    if (req === 0) return it.bombos || it.ether || it.quake;
    return [null, it.bombos, it.ether, it.quake][req];
  };
  switch (id) {
    case "ep": return fire ? "green" : "yellow";
    case "dp": {
      if (!(it.book || (it.mirror && it.flute && titan))) return "red";
      return it.boots && glove && fire ? "green" : "yellow";
    }
    case "th": {
      const up = (it.flute || (glove && DMlight)) && (it.mirror || (it.hookshot && it.hammer));
      if (!up) return "red";
      return fire ? "green" : "yellow";
    }
    case "ct": return it.lamp && (it.swordLevel >= 2 || it.cape) ? "green" : "red";
    case "pod": {
      if (!it.pearl) return "red";
      const access = it.aga || (titan && it.flippers) || (it.hammer && glove);
      if (!access) return "red";
      return it.hammer && it.lamp && it.bow ? "green" : "yellow";
    }
    case "sp": {
      if (!it.pearl || !it.mirror || !it.flippers) return "red";
      const south = it.aga || (it.hammer && glove) || titan;
      if (!south) return "red";
      return it.hammer && it.hookshot ? "green" : "yellow";
    }
    case "sw": {
      const nw = it.pearl && (titan || (it.hammer && glove) ||
        (it.aga && it.hookshot && (it.hammer || glove || it.flippers)));
      if (!nw) return "red";
      return it.firerod ? "green" : "yellow";
    }
    case "tt": {
      const nw = it.pearl && (titan || (it.hammer && glove) ||
        (it.aga && it.hookshot && (it.hammer || glove || it.flippers)));
      if (!nw) return "red";
      return it.hammer ? "green" : "yellow";
    }
    case "ip":
      if (!it.pearl || !it.flippers || !titan || (!it.bombos && !it.firerod)) return "red";
      return it.hammer ? "green" : "yellow";
    case "mm": {
      if (!it.pearl || !it.flute || !titan || (!it.boots && !it.hookshot)) return "red";
      if (!medallion(it.mmMedallion)) return "red";
      return it.somaria && fire ? "green" : "yellow";
    }
    case "tr": {
      if (!it.pearl || !it.hammer || !titan || !it.somaria) return "red";
      if (!medallion(it.trMedallion)) return "red";
      return it.firerod && it.lamp ? "green" : "yellow";
    }
    case "gt": return it.crystals >= 7 ? "green" : "red";
    default: return "green";
  }
}

// ===========================================================================
// Panel
// ===========================================================================

const TILE_PX = 27;
const TILE_BASE =
  "position:relative;width:" + TILE_PX + "px;height:" + TILE_PX + "px;" +
  "display:flex;align-items:center;justify-content:center;font-size:1rem;" +
  "border-radius:4px;background:rgba(255,255,255,.05);" +
  "transition:filter .15s,opacity .15s;";
const TILE_OFF = "filter:grayscale(1) brightness(.45);opacity:.5;";
const BADGE =
  "position:absolute;right:0;bottom:-2px;font-size:.58rem;font-weight:700;" +
  "color:#ffd75e;text-shadow:0 1px 2px #000,0 0 3px #000;pointer-events:none;";
const STATUS_COLORS = {
  green: "#41d97c", yellow: "#e8d54a", orange: "#f59a23", red: "#e4574d",
};
// Prize art: <kind>1.png = not yet won, <kind>0.png = won.
const PRIZE_IMG = {
  green: "greenpendant", red: "pendant", blue: "pendant",
  crystal: "crystal", redCrystal: "redcrystal",
};
const MEDALLION_GLYPH = ["?", "💥", "🌀", "⚡"]; // bombos/ether/quake

export default {
  name: "ALTTP Tracker",
  description:
    "EmoTracker-style ALTTP randomizer auto-tracker: items, dungeon prizes, and check maps with logic",

  onLoad(api) {
    const ui = api.ui;
    this.sub = ui.el("div", {
      style: "margin:0 0 6px;color:var(--color-ink-dim);font-size:0.7rem",
    }, "expects an SNES ALTTP (randomizer) ROM");

    // Art <img> with emoji fallback if the network image can't load.
    const art = (path, size, glyph) => {
      const img = ui.el("img", { src: `${ART}/${path}` });
      img.style.cssText =
        `width:${size}px;height:${size}px;image-rendering:pixelated;object-fit:contain`;
      img.onerror = () => {
        const span = ui.el("span", {}, glyph ?? "?");
        img.replaceWith(span);
      };
      return img;
    };

    // ---- item grid ----
    this.grid = ui.el("div", {
      style: "display:grid;grid-template-columns:repeat(6,1fr);gap:3px;justify-items:center",
    });
    this.tiles = new Map();
    for (const it of ITEMS) {
      const tile = ui.el("div", { title: it.name });
      tile.style.cssText = TILE_BASE + TILE_OFF;
      const glyph = ui.el("span", {}, it.glyph);
      const img = ui.el("img");
      img.style.cssText =
        "width:100%;height:100%;image-rendering:pixelated;object-fit:contain;display:none";
      img.onerror = () => {
        // Offline / renamed asset: keep the emoji for this tile.
        img.dataset.dead = "1";
        img.style.display = "none";
        glyph.style.display = "";
      };
      img.onload = () => {
        if (img.dataset.dead) return;
        img.style.display = "block";
        glyph.style.display = "none";
      };
      const badge = ui.el("span");
      badge.style.cssText = BADGE;
      tile.append(glyph, img, badge);
      this.grid.append(tile);
      this.tiles.set(it.id, { tile, glyph, img, badge, key: "" });
    }

    // ---- dungeon strip ----
    this.dgnRow = ui.el("div", {
      style: "display:grid;grid-template-columns:repeat(6,1fr);gap:3px;margin-top:8px",
    });
    this.dgns = new Map();
    for (const d of DUNGEONS) {
      const cell = ui.el("div", { title: d.name });
      cell.style.cssText =
        "display:flex;flex-direction:column;align-items:center;gap:1px;" +
        "padding:2px 0;border-radius:4px;background:rgba(255,255,255,.05);font-size:.62rem";
      const label = ui.el("span", {}, d.id.toUpperCase());
      label.style.cssText = "font-weight:700;letter-spacing:.02em";
      const prize = ui.el("span");
      prize.style.cssText = "min-height:16px;display:flex;align-items:center";
      cell.append(label, prize);
      this.dgnRow.append(cell);
      this.dgns.set(d.id, { cell, label, prize, key: "" });
    }
    this.counts = ui.el("div", {
      style: "margin-top:4px;color:var(--color-ink-dim);font-size:0.65rem",
    }, "");

    // ---- maps ----
    const mkMap = (world) => {
      const wrap = ui.el("div", {
        style: "position:relative;margin-top:8px;border-radius:6px;overflow:hidden;" +
          "background:" + (world === "lw" ? "#233524" : "#2a2333"),
      });
      wrap.style.aspectRatio = "1 / 1";
      const bg = ui.el("img", { src: `${ART}/map/map_${world}.png` });
      bg.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;image-rendering:pixelated";
      bg.onerror = () => bg.remove(); // tinted background remains
      wrap.append(bg);
      return { wrap, markers: new Map() };
    };
    this.maps = { lw: mkMap("lw"), dw: mkMap("dw") };

    // Location + dungeon markers are DOM dots/images (free tooltips).
    for (const loc of LOCATIONS) {
      const dot = ui.el("div", { title: loc.name });
      dot.style.cssText =
        `position:absolute;left:${loc.x}%;top:${loc.y}%;width:8px;height:8px;` +
        "transform:translate(-50%,-50%);border-radius:50%;" +
        "border:1px solid #000c;box-shadow:0 0 2px #000;z-index:3;background:#666";
      this.maps[loc.world].wrap.append(dot);
      this.maps[loc.world].markers.set(loc.id, { dot, key: "" });
    }
    this.dgnMarkers = new Map();
    for (const d of DUNGEONS) {
      const box = ui.el("div", { title: d.name });
      box.style.cssText =
        `position:absolute;left:${d.x}%;top:${d.y}%;width:20px;height:20px;` +
        "transform:translate(-50%,-50%);z-index:4;border-radius:3px;" +
        "display:flex;align-items:center;justify-content:center;" +
        "background:#000a;outline:2px solid #888";
      box.append(art(d.bossImg, 18, "▣"));
      this.maps[d.world].wrap.append(box);
      this.dgnMarkers.set(d.id, { box, key: "" });
    }

    this.legend = ui.el("div", {
      style: "margin-top:4px;font-size:.6rem;color:var(--color-ink-dim)",
    });
    this.legend.innerHTML =
      `<span style="color:${STATUS_COLORS.green}">●</span> in logic · ` +
      `<span style="color:${STATUS_COLORS.yellow}">●</span> dark/maybe · ` +
      `<span style="color:${STATUS_COLORS.orange}">●</span> visible · ` +
      `<span style="color:${STATUS_COLORS.red}">●</span> out · dim = done`;

    ui.panel.append(
      this.sub, this.grid, this.dgnRow, this.counts,
      this.maps.lw.wrap, this.maps.dw.wrap, this.legend,
    );
    this.resetState();
  },

  resetState() {
    for (const t of this.tiles.values()) t.key = "";
    for (const d of this.dgns.values()) d.key = "";
    for (const m of this.dgnMarkers.values()) m.key = "";
    for (const w of ["lw", "dw"]) {
      for (const mk of this.maps[w].markers.values()) mk.key = "";
    }
    this.prizeCtx = null;
    this.countsKey = "";
  },

  onRomLoad() {
    this.resetState();
  },

  onFrame(api) {
    if (api.frame() % 10 !== 0 || !this.tiles) return;

    // SNES pads have L/R; an empty table means no ROM yet.
    if (!("L" in api.input.BUTTON)) {
      this.sub.textContent = "expects an SNES ALTTP (randomizer) ROM";
      return;
    }

    const read = (a) => api.mem.read(a);
    const d = decodeAlttp(read);
    if (!d.inGame) {
      this.sub.textContent = "waiting for a save file… (holding last state)";
      return;
    }
    if (!this.prizeCtx) this.prizeCtx = decodePrizes(read);
    this.sub.textContent = `tracking ${api.romName()}`;

    // ---- item grid ----
    for (const item of d.items) {
      const t = this.tiles.get(item.id);
      const key = `${item.lit}|${item.img}|${item.badge}`;
      if (t.key === key) continue; // touch the DOM only on change
      t.key = key;
      if (item.img && !t.img.dataset.dead) {
        const src = `${ART}/${item.img}`;
        if (t.img.src !== src) t.img.src = src;
      }
      t.badge.textContent = item.badge;
      t.tile.style.cssText = TILE_BASE + (item.lit ? "" : TILE_OFF);
    }

    // ---- dungeons ----
    const it = logicContext(read, this.prizeCtx);
    const beaten = decodeDungeons(read);
    for (const dgn of DUNGEONS) {
      const cell = this.dgns.get(dgn.id);
      const marker = this.dgnMarkers.get(dgn.id);
      const prize = this.prizeCtx?.prizes[dgn.id];
      // "Gotten" is the real award bit in the save, not an inference.
      const gotten = prize
        ? ((prize.kind === "green" || prize.kind === "red" || prize.kind === "blue"
          ? d.pendantBits : d.crystalBits) & prize.mask) !== 0
        : beaten[dgn.id];
      const color = dungeonColor(dgn.id, it);
      const med = dgn.id === "mm" ? it.mmMedallion : dgn.id === "tr" ? it.trMedallion : 0;
      const key = `${prize?.kind}|${gotten}|${beaten[dgn.id]}|${color}|${med}`;
      if (cell.key === key) continue;
      cell.key = key;

      cell.label.textContent = dgn.id.toUpperCase() + (beaten[dgn.id] ? " ✓" : "");
      cell.label.style.color = STATUS_COLORS[color];
      cell.prize.innerHTML = "";
      if (dgn.prizeIdx >= 0) {
        if (prize) {
          const img = document.createElement("img");
          img.src = `${ART}/items/${PRIZE_IMG[prize.kind]}${gotten ? 0 : 1}.png`;
          img.style.cssText = "width:16px;height:16px;image-rendering:pixelated";
          cell.prize.append(img);
        } else {
          cell.prize.textContent = "?"; // no plausible prize table in ROM
        }
      } else {
        cell.prize.textContent = beaten[dgn.id] ? "✓" : "·";
      }
      cell.cell.title =
        dgn.name +
        (prize ? ` — ${prize.kind}${gotten ? " (got)" : ""}` : "") +
        (med ? ` — needs ${["", "Bombos", "Ether", "Quake"][med]}` : "");

      marker.key = key;
      marker.box.style.outline = `2px solid ${STATUS_COLORS[color]}`;
      marker.box.style.opacity = beaten[dgn.id] ? "0.4" : "1";
      marker.box.style.filter = beaten[dgn.id] ? "grayscale(1)" : "";
      marker.box.title = cell.cell.title;
    }

    const countsKey = `${d.pendants}|${d.crystals}|${it.mmMedallion}|${it.trMedallion}`;
    if (this.countsKey !== countsKey) {
      this.countsKey = countsKey;
      const meds = this.prizeCtx?.valid
        ? ` · MM ${MEDALLION_GLYPH[it.mmMedallion]} TR ${MEDALLION_GLYPH[it.trMedallion]}`
        : "";
      this.counts.textContent =
        `pendants ${d.pendants}/3 · crystals ${d.crystals}/7${meds}`;
    }

    // ---- map checks ----
    const done = decodeChecks(read);
    for (const loc of LOCATIONS) {
      const mk = this.maps[loc.world].markers.get(loc.id);
      const color = done[loc.id] ? "done" : locationColor(loc.logic, it);
      if (mk.key === color) continue;
      mk.key = color;
      if (color === "done") {
        mk.dot.style.background = "#333";
        mk.dot.style.opacity = "0.4";
      } else {
        mk.dot.style.background = STATUS_COLORS[color];
        mk.dot.style.opacity = "1";
      }
    }
  },
};
