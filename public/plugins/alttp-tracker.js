/**
 * ALTTP Item Tracker — an EmoTracker-style auto-tracker for A Link to
 * the Past, vanilla or randomizer. A grid of item tiles lights up as
 * Link's inventory grows, with stage badges for progressive items
 * (sword F/M/T/Au, glove 1/2, silver arrows, ½/¼ magic, bottles ×N),
 * plus pendant/crystal pips and heart containers.
 *
 * == Where the data comes from ==
 *
 * ALTTP keeps the live save file mirrored in WRAM at $7EF000-$7EF4FF
 * (it's copied from SRAM on file load and written back at save points),
 * so the whole inventory is plain RAM reads — the same map every
 * community auto-tracker reads over USB2SNES on real hardware:
 *
 *   $7EF340 bow            $7EF34A lamp           $7EF355 boots
 *   $7EF341 boomerang      $7EF34B hammer         $7EF356 flippers
 *   $7EF342 hookshot       $7EF34C shovel/flute   $7EF357 moon pearl
 *   $7EF343 bombs          $7EF34D bug net        $7EF359 sword 0-4
 *   $7EF344 mushroom(1)/   $7EF34E book           $7EF35A shield 0-3
 *           powder(2)      $7EF350 somaria        $7EF35B mail 0-2
 *   $7EF345 fire rod       $7EF351 byrna          $7EF35C-F bottles ×4
 *   $7EF346 ice rod        $7EF352 cape           $7EF36C max HP (×8)
 *   $7EF347 bombos         $7EF353 mirror         $7EF374 pendants bits
 *   $7EF348 ether          $7EF354 glove 0-2      $7EF37A crystals bits
 *   $7EF349 quake                                 $7EF37B ½/¼ magic
 *
 * Recent randomizer versions additionally track "you have owned this"
 * bitfields at $7EF38C (boomerangs: $80 blue, $40 red) and $7EF38E
 * (bow $80, silver bow $40) because those slots can be traded away;
 * we OR them in so the tracker never un-lights a found item.
 *
 * Tracking is gated on the game module byte ($7E0010): on the file
 * select, during the attract demo, or after save-and-quit the mirror
 * holds stale data, so the tracker freezes its last in-game snapshot
 * (exactly what you want mid-seed) and says so in the status line.
 */

const SAVE = 0x7ef000;

/** Game module values ($7E0010) during which the save mirror is live. */
function moduleInGame(m) {
  // $05-$13: loading/dungeon/overworld/menus/death/victory;
  // $15/$16/$18/$19: mirror warp, refill, Ganon emerges, triforce.
  // Excluded: $00-$04 title & file select, $14 attract demo,
  // $17 save-and-quit, $1A+ credits.
  return (m >= 0x05 && m <= 0x13) || m === 0x15 || m === 0x16 || m === 0x18 || m === 0x19;
}

/**
 * The tile table. Each item resolves its display from save bytes via
 * `state(b)` where `b(offset)` reads $7EF000+offset; it returns
 * { lit, badge?, glyph? } (glyph only when it differs from the base).
 */
export const ITEMS = [
  { id: "bow", name: "Bow", glyph: "🏹",
    state: (b) => {
      const slot = b(0x340), bits = b(0x38e);
      const silver = slot >= 3 || (bits & 0x40) !== 0;
      return { lit: slot >= 1 || (bits & 0xc0) !== 0, badge: silver ? "AG" : "" };
    } },
  { id: "boomerang", name: "Boomerang", glyph: "🪃",
    state: (b) => {
      const slot = b(0x341), bits = b(0x38c);
      const blue = slot === 1 || (bits & 0x80) !== 0;
      const red = slot === 2 || (bits & 0x40) !== 0;
      return { lit: blue || red, badge: blue && red ? "B+R" : red ? "R" : blue ? "B" : "" };
    } },
  { id: "hookshot", name: "Hookshot", glyph: "🪝",
    state: (b) => ({ lit: b(0x342) !== 0 }) },
  { id: "bombs", name: "Bombs", glyph: "💣",
    state: (b) => ({ lit: b(0x343) > 0, badge: b(0x343) > 0 ? String(b(0x343)) : "" }) },
  { id: "powder", name: "Mushroom / Magic Powder", glyph: "✨",
    state: (b) => {
      const v = b(0x344);
      return { lit: v !== 0, glyph: v === 1 ? "🍄" : "✨" };
    } },
  { id: "firerod", name: "Fire Rod", glyph: "🔥",
    state: (b) => ({ lit: b(0x345) !== 0 }) },
  { id: "icerod", name: "Ice Rod", glyph: "❄️",
    state: (b) => ({ lit: b(0x346) !== 0 }) },
  { id: "bombos", name: "Bombos Medallion", glyph: "💥",
    state: (b) => ({ lit: b(0x347) !== 0 }) },
  { id: "ether", name: "Ether Medallion", glyph: "🌀",
    state: (b) => ({ lit: b(0x348) !== 0 }) },
  { id: "quake", name: "Quake Medallion", glyph: "⚡",
    state: (b) => ({ lit: b(0x349) !== 0 }) },
  { id: "lamp", name: "Lamp", glyph: "🪔",
    state: (b) => ({ lit: b(0x34a) !== 0 }) },
  { id: "hammer", name: "Magic Hammer", glyph: "🔨",
    state: (b) => ({ lit: b(0x34b) !== 0 }) },
  { id: "flute", name: "Shovel / Flute", glyph: "🪈",
    state: (b) => {
      const v = b(0x34c); // 1 shovel, 2 flute, 3 flute with the bird woken
      return { lit: v !== 0, glyph: v === 1 ? "⛏️" : "🪈", badge: v === 3 ? "♪" : "" };
    } },
  { id: "net", name: "Bug-Catching Net", glyph: "🦋",
    state: (b) => ({ lit: b(0x34d) !== 0 }) },
  { id: "book", name: "Book of Mudora", glyph: "📖",
    state: (b) => ({ lit: b(0x34e) !== 0 }) },
  { id: "bottles", name: "Bottles", glyph: "🧪",
    state: (b) => {
      let n = 0;
      for (let i = 0; i < 4; i++) if (b(0x35c + i) !== 0) n++;
      return { lit: n > 0, badge: n > 0 ? `×${n}` : "" };
    } },
  { id: "somaria", name: "Cane of Somaria", glyph: "🪄",
    state: (b) => ({ lit: b(0x350) !== 0 }) },
  { id: "byrna", name: "Cane of Byrna", glyph: "🌟",
    state: (b) => ({ lit: b(0x351) !== 0 }) },
  { id: "cape", name: "Magic Cape", glyph: "🧥",
    state: (b) => ({ lit: b(0x352) !== 0 }) },
  { id: "mirror", name: "Magic Mirror", glyph: "🪞",
    state: (b) => ({ lit: b(0x353) !== 0 }) },
  { id: "sword", name: "Sword", glyph: "⚔️",
    state: (b) => {
      // 1-4 = fighter/master/tempered/golden; some seeds park $FF in
      // the slot to mean "none yet" — treat anything out of range as 0.
      const v = b(0x359);
      const stage = v >= 1 && v <= 4 ? v : 0;
      return { lit: stage > 0, badge: ["", "F", "M", "T", "Au"][stage] };
    } },
  { id: "shield", name: "Shield", glyph: "🛡️",
    state: (b) => {
      const v = Math.min(b(0x35a), 3);
      return { lit: v > 0, badge: ["", "F", "R", "M"][v] };
    } },
  { id: "mail", name: "Mail", glyph: "👕",
    state: (b) => {
      const v = Math.min(b(0x35b), 2);
      return { lit: v > 0, badge: ["", "B", "R"][v] }; // green is the start
    } },
  { id: "glove", name: "Power Glove / Titan's Mitt", glyph: "🧤",
    state: (b) => {
      const v = Math.min(b(0x354), 2);
      return { lit: v > 0, badge: ["", "1", "2"][v] };
    } },
  { id: "boots", name: "Pegasus Boots", glyph: "👢",
    state: (b) => ({ lit: b(0x355) !== 0 }) },
  { id: "flippers", name: "Zora's Flippers", glyph: "🏊",
    state: (b) => ({ lit: b(0x356) !== 0 }) },
  { id: "pearl", name: "Moon Pearl", glyph: "🌕",
    state: (b) => ({ lit: b(0x357) !== 0 }) },
  { id: "magic", name: "Magic Upgrade", glyph: "🔮",
    state: (b) => {
      const v = Math.min(b(0x37b), 2);
      return { lit: v > 0, badge: ["", "½", "¼"][v] };
    } },
  { id: "hearts", name: "Heart Containers", glyph: "❤️",
    state: (b) => {
      const n = b(0x36c) >> 3; // max HP, 8 units per heart
      return { lit: n > 0, badge: n > 0 ? String(n) : "" };
    } },
];

function popcount(v) {
  let n = 0;
  for (; v; v &= v - 1) n++;
  return n;
}

/**
 * Pure decode: `read(addr)` is any 24-bit-address byte reader (the
 * plugin passes api.mem.read; tests pass a stub). Returns everything
 * the panel renders.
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
        glyph: s.glyph ?? it.glyph,
        lit: !!s.lit,
        badge: s.badge ?? "",
      };
    }),
    pendants: popcount(b(0x374) & 0x07),
    crystals: popcount(b(0x37a) & 0x7f),
  };
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

const TILE_BASE =
  "position:relative;aspect-ratio:1;display:flex;align-items:center;" +
  "justify-content:center;font-size:1.3rem;border-radius:6px;" +
  "background:rgba(255,255,255,.06);transition:filter .15s,opacity .15s;";
const TILE_OFF = "filter:grayscale(1);opacity:.25;";
const BADGE =
  "position:absolute;right:2px;bottom:0;font-size:.6rem;font-weight:700;" +
  "color:#ffd75e;text-shadow:0 1px 2px #000,0 0 3px #000;";

export default {
  name: "ALTTP Tracker",
  description: "EmoTracker-style auto-tracker for Zelda: A Link to the Past (vanilla & randomizer)",

  onLoad(api) {
    const ui = api.ui;
    this.status = ui.el("div", { className: "plugin-big" }, "—");
    this.sub = ui.el("div", {
      style: "margin:2px 0 8px;color:var(--color-ink-dim);font-size:0.72rem",
    }, "expects an SNES ALTTP (randomizer) ROM");

    this.grid = ui.el("div", {
      style: "display:grid;grid-template-columns:repeat(5,1fr);gap:4px",
    });
    this.tiles = new Map();
    for (const it of ITEMS) {
      const tile = ui.el("div", { title: it.name });
      tile.style.cssText = TILE_BASE + TILE_OFF;
      const glyph = ui.el("span", {}, it.glyph);
      const badge = ui.el("span");
      badge.style.cssText = BADGE;
      tile.append(glyph, badge);
      this.grid.append(tile);
      this.tiles.set(it.id, { tile, glyph, badge, key: "" });
    }

    // Pendant / crystal pips.
    const pipRow = (label, count, glyph, color) => {
      const row = ui.el("div", {
        style: "display:flex;align-items:center;gap:3px;margin-top:6px;font-size:0.72rem",
      });
      const lab = ui.el("span", {
        style: "color:var(--color-ink-dim);width:62px",
      }, label);
      row.append(lab);
      const pips = [];
      for (let i = 0; i < count; i++) {
        const p = ui.el("span", {}, glyph);
        p.style.cssText = `font-size:0.85rem;color:${color};filter:grayscale(1);opacity:.25`;
        row.append(p);
        pips.push(p);
      }
      return { row, pips };
    };
    this.pendants = pipRow("pendants", 3, "▲", "#58d68d");
    this.crystals = pipRow("crystals", 7, "◆", "#6fc4ff");

    ui.panel.append(this.status, this.sub, this.grid, this.pendants.row, this.crystals.row);
    this.lastCounts = { pendants: -1, crystals: -1 };
  },

  onRomLoad(api) {
    // New ROM (or reset): drop the held snapshot so a fresh seed starts dark.
    for (const t of this.tiles.values()) t.key = "";
    this.lastCounts = { pendants: -1, crystals: -1 };
    this.status.textContent = api.romName() || "—";
  },

  onFrame(api) {
    if (api.frame() % 10 !== 0 || !this.tiles) return;

    // SNES pads have L/R; an empty table means no ROM yet.
    if (!("L" in api.input.BUTTON)) {
      this.sub.textContent = "expects an SNES ALTTP (randomizer) ROM";
      return;
    }

    const d = decodeAlttp((a) => api.mem.read(a));
    if (!d.inGame) {
      // File select / attract / save-and-quit: the save mirror is stale,
      // so hold the last in-game state rather than flickering it dark.
      this.sub.textContent = "waiting for a save file… (holding last state)";
      return;
    }
    this.sub.textContent = `tracking ${api.romName()}`;

    for (const item of d.items) {
      const t = this.tiles.get(item.id);
      const key = `${item.lit}|${item.glyph}|${item.badge}`;
      if (t.key === key) continue; // touch the DOM only on change
      t.key = key;
      t.glyph.textContent = item.glyph;
      t.badge.textContent = item.badge;
      t.tile.style.cssText = TILE_BASE + (item.lit ? "" : TILE_OFF);
    }

    const setPips = (group, n, name) => {
      if (this.lastCounts[name] === n) return;
      this.lastCounts[name] = n;
      group.pips.forEach((p, i) => {
        p.style.filter = i < n ? "none" : "grayscale(1)";
        p.style.opacity = i < n ? "1" : ".25";
      });
    };
    setPips(this.pendants, d.pendants, "pendants");
    setPips(this.crystals, d.crystals, "crystals");
  },
};
