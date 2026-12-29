/**
 * ALTTP Tracker: an auto-tracker in the style of EmoTracker, for the standard A
 * Link to the Past randomizer (open/standard, no glitches; not inverted,
 * entrance or door shuffle).
 *
 * The item grid, map squares, colors and logic follow EmoSaru's official
 * EmoTracker ALTTPR pack (MIT). The art doesn't: item icons and world maps are
 * decoded from the loaded ROM (see "Art" below), so nothing of Nintendo's ships
 * with the tracker.
 *
 * == How it fits together ==
 *
 *   save mirror ($7EF000, 0x500 bytes) ─┐
 *   randomizer tables in ROM ───────────┼─► compute() ─► model ─► render
 *   what you clicked (overrides) ───────┘
 *
 * Everything up to the model is pure and exported for
 * tests/plugins-alttp.spec.ts; tests/alttp-rom.spec.ts checks the addresses
 * against a real seed.
 *
 * == No spoilers ==
 *
 * The ROM contains the whole solution, so the tracker only shows what the game
 * has already told you: dungeon prizes (they're on the in-game map, unless the
 * seed says you need the dungeon's map first), and the Misery Mire / Turtle
 * Rock medallions only once you've stood on that screen.
 *
 * ALTTP Tracker: 「ゼルダの伝説 神々のトライフォース」（A Link to the Past、略
 * して ALTTP）の標準的なランダマイザーに対応した、EmoTracker 風の自動
 * トラッカー。対象は open/standard のグリッチなしで、inverted、entrance
 * shuffle、door shuffle には対応しない。
 *
 * アイテムの並び、マップ上の四角、色、ロジックは、EmoSaru による EmoTracker
 * 公式の ALTTPR パック（MIT ライセンス）に合わせてある。絵だけは別で、アイテム
 * のアイコンとワールドマップは、読み込んだ ROM からデコードする（下の「絵」の節
 * を参照）。そのため、任天堂の素材はトラッカーに一切含まれない。
 *
 * == 全体の流れ ==
 *
 *   セーブデータの写し（$7EF000、0x500 バイト） ─┐
 *   ランダマイザーが ROM に書いた表             ─┼─► compute() ─► model ─► 描画
 *   クリックした内容（自動の値を上書き）        ─┘
 *
 * model までの処理はすべて副作用のない関数で、tests/plugins-alttp.spec.ts から
 * 使えるようにエクスポートしてある。アドレスが正しいかどうかは、
 * tests/alttp-rom.spec.ts が本物のシードで確かめる。
 *
 * == ネタバレをしない ==
 *
 * ROM には答えがすべて入っている。そこで、ゲームがすでにプレイヤーに見せたもの
 * だけを表示する。ダンジョンの賞品は、ゲーム内のマップに載っているので表示する
 * （先にそのダンジョンのマップが必要なシードでは、手に入れるまで表示しない）。
 * 悪魔の沼とカメイワに必要なメダルは、その入口の画面に立ったことがある場合だけ
 * 表示する。
 */

import type { Plugin, PluginApi } from "./tsnes";

const SAVE = 0x7ef000;
const SAVE_LEN = 0x500;

/** Reads a byte, from the bus or from the save mirror.
 *  1 バイト読む関数。バスから読むものと、セーブデータの写しから読むものがある。 */
type Read = (addr: number) => number;

/** Item, setting or key → how many of it there are, or its stage. Rules ask for
 *  these names.
 *  アイテム、設定、カギなど → その数、または段階。ルールの中ではこの名前を使う。 */
type Counts = Record<string, number>;

type DungeonId =
  | "ep" | "dp" | "th" | "pd" | "sp" | "sw" | "tt" | "ip" | "mm" | "tr"
  | "hc" | "ct" | "gt";

/** An item location in a dungeon. Those that aren't chests have the ROM address
 *  of their item.
 *  ダンジョン内でアイテムがある場所。宝箱ではないものには、アイテムの ROM
 *  アドレスも付く。 */
type Spot = readonly [room: number, mask: number, item?: number];

/** A bit in the save data, as an offset from $7EF000 and a mask.
 *  セーブデータの中の 1 ビット。$7EF000 からの位置とマスクで表す。 */
type Flag = readonly [offset: number, mask: number];

/** The light world or the dark world. / 光の世界か、闇の世界か。 */
type World = "lw" | "dw";

/** What the randomizer's tables in the ROM say about this seed.
 *  ランダマイザーが ROM に書いた表からわかる、このシードの内容。 */
export interface AlttpRom {
  valid: boolean;
  prizes: Partial<Record<DungeonId, { crystal: boolean; mask: number; kind: number }>>;
  medallions: [mire: string | null, turtleRock: string | null];
  gtCrystals: number;
  ganonCrystals: number;
  /** Prizes are only shown once you have the dungeon's map.
   *  賞品は、そのダンジョンのマップを手に入れてから表示する。 */
  mapReveals: boolean;
  swordless: boolean;
  keysanity: boolean;
  wildKeys: boolean;
  wildBigKeys: boolean;
  genericKeys: boolean;
  /** The locations to count in each dungeon. / 各ダンジョンで数える場所。 */
  spots: Partial<Record<DungeonId, Spot[]>>;
}

/** See freshUser. / freshUser を参照。 */
export interface AlttpUser {
  tiles: Record<string, { v: number; auto: number }>;
  sections: Record<string, number>;
  pins: string[];
  seen: [mire: boolean, turtleRock: boolean];
  advanced: boolean;
}

/** The colors of a square. / 四角の色を決める状態。 */
export type Status = "ok" | "break" | "partial" | "inspect" | "none" | "cleared";

/** What compute() finds out about a section of a location (see LOCATIONS).
 *  compute() が求める、場所の中のセクション（LOCATIONS を参照）の状態。 */
interface SectionState {
  key: string;
  name: string;
  prize: string | null;
  total: number;
  left: number;
  level: number;
  /** For dungeons: closed chests, and how many of them are in logic.
   *  ダンジョンの場合: 閉じている宝箱の数と、そのうちロジック内の数。 */
  closed?: number;
  inLogic?: number;
}
interface LocationState {
  name: string;
  sections: SectionState[];
  status: Status;
}

export interface AlttpModel {
  /** Values from the game, and the same after your clicks.
   *  ゲームから読んだ値と、それにクリックを反映した値。 */
  auto: Counts;
  val: Counts;
  has: Counts;
  locations: LocationState[];
}

/** What a tile shows. / マスに表示するもの。 */
interface View {
  img?: string;
  text?: string;
  dim?: boolean;
  /** The picture goes to the lower right, to make room for the tag.
   *  タグの場所を空けるため、絵を右下に寄せる。 */
  low?: boolean;
  tag?: string | false;
  badge?: number | string;
  title?: string;
  /** Changed by a click. / クリックで変えられている。 */
  mine?: boolean;
}

interface Item {
  id: string;
  name: string;
  max: number;
  medallion?: boolean;
  read(b: Read): number;
  view(v: number, marks: number, done: (location: string) => boolean, rom: AlttpRom): View;
}

/** Game modules ($7E0010) during which the save mirror is live: not the
 *  title/file select ($00-$04), attract demo ($14), save-and-quit ($17),
 *  credits ($1A) or spawn select ($1B).
 *  セーブデータの写しが有効なときのゲームモジュール（$7E0010）。タイトルと
 *  ファイル選択（$00〜$04）、デモ（$14）、セーブして終了（$17）、エンディング
 *  （$1A）、開始地点の選択（$1B）は含まない。 */
export function moduleInGame(m: number): boolean {
  return (m >= 0x05 && m <= 0x13) || m === 0x15 || m === 0x16 || m === 0x18 || m === 0x19;
}

// ===========================================================================
// Item grid
// アイテム一覧
// ===========================================================================

/**
 * Tiles hold a small integer: 0 = don't have it, 1..max = stage.
 *   read(b)  auto value; b(off) reads the save mirror
 *   view(v)  what to draw: { img, dim, tag, badge }; img names a picture
 *            from decodeArt, tag and badge are corner texts. No img = text.
 * Several slots only remember what is currently *equipped* (flute vs
 * shovel, mushroom vs powder, blue vs red boomerang), so the
 * randomizer's "ever owned" bits at $7EF38C/$38E are OR'd in.
 *
 * 各マスは小さな整数を持つ。0 = 持っていない、1〜max = 段階。
 *   read(b)  自動で決まる値。b(off) でセーブデータの写しを読む
 *   view(v)  描画する内容: { img, dim, tag, badge }。img は decodeArt が
 *            作る絵の名前、tag と badge は隅に出す文字。img がなければ
 *            文字だけになる
 *
 * セーブデータの一部の欄には、いま装備しているほうしか残らない（オカリナと
 * スコップ、キノコと魔法の粉、青と赤のブーメラン）。そのため、ランダマイザーが
 * $7EF38C/$38E に持つ「一度でも手に入れたか」のビットも OR で合わせる。
 */
const toggle = (id: string, name: string, img: string, off: number): Item => ({
  id, name, max: 1,
  read: (b) => (b(off) ? 1 : 0),
  view: (v) => ({ img, dim: !v }),
});
const staged = (id: string, name: string, off: number, imgs: string[]): Item => ({
  id, name, max: imgs.length,
  read: (b) => Math.min(b(off), imgs.length),
  view: (v) => ({ img: imgs[Math.max(v, 1) - 1], dim: !v }),
});
/** `marks`: bit 0 = opens Misery Mire, bit 1 = opens Turtle Rock.
 *  `marks`: ビット 0 = 悪魔の沼を開ける、ビット 1 = カメイワを開ける。 */
const medallion = (id: string, name: string, off: number): Item => ({
  id, name, max: 1, medallion: true,
  read: (b) => (b(off) ? 1 : 0),
  view: (v, marks) => ({ img: id, dim: !v, tag: ["", "MM", "TR", "MM TR"][marks] }),
});

export const ITEMS: readonly Item[] = [
  { id: "bow", name: "Bow", max: 2,
    read: (b) => {
      const bow = b(0x340) > 0 || (b(0x38e) & 0x80) !== 0;
      const silver = b(0x340) >= 3 || (b(0x38e) & 0x40) !== 0;
      return bow ? (silver ? 2 : 1) : silver ? 3 : 0; // 3: arrows but no bow / 3: 銀の矢だけで弓がない
    },
    view: (v) => ({
      img: v >= 2 ? "silverbow" : "bow", dim: !v || v === 3, tag: v === 3 && "silvers",
    }) },
  { id: "boomerangs", name: "Boomerangs", max: 3, // bit 0 blue, bit 1 red / ビット 0 が青、ビット 1 が赤
    read: (b) =>
      (b(0x341) === 1 || b(0x38c) & 0x80 ? 1 : 0) | (b(0x341) === 2 || b(0x38c) & 0x40 ? 2 : 0),
    view: (v) => ({
      img: ["boomerangs", "boomerangblue", "boomerangred", "boomerangs"][v], dim: !v,
    }) },
  toggle("hookshot", "Hookshot", "hookshot", 0x342),
  { id: "bombs", name: "Bombs (✓ = Fat Fairy done)", max: 1,
    read: (b) => (b(0x343) || b(0x38d) & 0x02 ? 1 : 0),
    view: (v, _m, done) => ({ img: "bombs", dim: !v, tag: done("Fat Fairy") && "✓" }) },
  { id: "powder", name: "Magic Powder (✓ = Magic Bat done)", max: 1,
    read: (b) => (b(0x344) === 2 || b(0x38c) & 0x10 ? 1 : 0),
    view: (v, _m, done) => ({ img: "powder", dim: !v, tag: done("Magic Bat") && "✓" }) },
  { id: "mushroom", name: "Mushroom (✓ = turned in)", max: 1,
    read: (b) => (b(0x344) === 1 || b(0x38c) & 0x20 ? 1 : 0),
    view: (v, _m, done) => ({ img: "mushroom", dim: !v, tag: done("Witch's Hut") && "✓" }) },

  toggle("firerod", "Fire Rod", "firerod", 0x345),
  toggle("icerod", "Ice Rod", "icerod", 0x346),
  medallion("bombos", "Bombos", 0x347),
  medallion("ether", "Ether", 0x348),
  medallion("quake", "Quake", 0x349),
  { id: "shovel", name: "Shovel (✓ = flute spot dug)", max: 1,
    read: (b) => (b(0x34c) === 1 || b(0x38c) & 0x04 ? 1 : 0),
    view: (v, _m, done) => ({
      img: "shovel", dim: !v, tag: done("Grove Digging Spot") && "✓",
    }) },

  toggle("lamp", "Lamp", "lamp", 0x34a),
  toggle("hammer", "Hammer", "hammer", 0x34b),
  { id: "flute", name: "Flute (✓ = activated)", max: 2,
    read: (b) => (b(0x34c) === 3 || b(0x38c) & 0x01 ? 2 : b(0x34c) === 2 || b(0x38c) & 0x02 ? 1 : 0),
    view: (v) => ({ img: "flute", dim: !v, tag: v === 2 && "✓" }) },
  toggle("net", "Bug-Catching Net", "net", 0x34d),
  toggle("book", "Book of Mudora", "book", 0x34e),
  toggle("pearl", "Moon Pearl", "pearl", 0x357),

  { id: "bottle", name: "Bottles", max: 4,
    read: (b) => [0, 1, 2, 3].filter((i) => b(0x35c + i)).length,
    view: (v) => ({ img: "bottle", dim: !v, badge: v > 1 ? v : undefined }) },
  toggle("somaria", "Cane of Somaria", "somaria", 0x350),
  toggle("byrna", "Cane of Byrna", "byrna", 0x351),
  toggle("cape", "Magic Cape", "cape", 0x352),
  { id: "mirror", name: "Magic Mirror", max: 1,
    read: (b) => (b(0x353) === 2 ? 1 : 0), // 1 is the scroll: escape only / 1 は巻物で、脱出にしか使えない
    view: (v) => ({ img: "mirror", dim: !v }) },
  { id: "gomode", name: "Go Mode! (click it yourself)", max: 1,
    read: () => 0, view: (v) => ({ text: "GO", dim: !v }) },

  staged("gloves", "Power Glove / Titan's Mitts", 0x354, ["glove", "mitts"]),
  toggle("boots", "Pegasus Boots", "boots", 0x355),
  toggle("flippers", "Flippers", "flippers", 0x356),
  { id: "halfmagic", name: "Half / Quarter Magic", max: 2,
    read: (b) => Math.min(b(0x37b), 2), view: (v) => ({ text: v === 2 ? "¼" : "½", dim: !v }) },
  { id: "sword", name: "Sword", max: 4,
    read: (b) => (b(0x359) <= 4 ? b(0x359) : 0), // $FF = swordless placeholder / $FF = 剣なし設定での仮の値
    view: (v, _m, _d, rom) => ({
      img: `sword${v || 1}`, dim: !v, tag: !v && rom.swordless && "✕",
    }) },
  staged("shield", "Shield", 0x35a, ["shield1", "shield2", "shield3"]),
  { id: "mail", name: "Mail", max: 2,
    read: (b) => Math.min(b(0x35b), 2),
    view: (v) => ({ img: `mail${v + 1}` }) },
  { id: "aga1", name: "Agahnim (Castle Tower)", max: 1,
    read: (b) => (b(0x3c5) >= 3 ? 1 : 0), view: (v) => ({ text: "AGA", dim: !v }) },
];

/**
 * The ten prize dungeons, plus where every item inside sits.
 *   prize  index into the ROM's prize tables
 *   bit    its bit in the 16-bit map/compass/big-key fields ($7EF368)
 *   items  non-dungeon items in a standard seed (what EmoTracker counts)
 *   chests [room, how many]; chest n in a room is save bit $10 << n
 *   extra  [room, mask, ROM address of its item]: items that aren't in
 *          chests, i.e. boss drops, torches and the Hera cage
 *
 * 賞品のある 10 個のダンジョンと、中にある全アイテムの場所。
 *   prize  ROM にある賞品の表での番号
 *   bit    マップ、コンパス、大きなカギを表す 16 ビットの欄（$7EF368）での
 *          ビット
 *   items  標準的なシードで、ダンジョン専用品を除いたアイテムの数
 *          （EmoTracker が数えるもの）
 *   chests [部屋, 個数]。部屋の n 番目の宝箱はセーブのビット $10 << n
 *   extra  [部屋, マスク, アイテムの ROM アドレス]。宝箱に入っていない
 *          もの。ボスが落とすもの、燭台、ヘラの塔の檻
 */
interface Dungeon {
  id: DungeonId;
  name: string;
  items: number;
  chests: readonly (readonly [room: number, count: number])[];
  extra: readonly [room: number, mask: number, item: number][];
}
interface PrizeDungeon extends Dungeon {
  prize: number;
  bit: number;
}
export const DUNGEONS: readonly PrizeDungeon[] = [
  { id: "ep", name: "Eastern Palace", prize: 0, bit: 0x2000, items: 3,
    chests: [[0xa8, 1], [0xa9, 1], [0xaa, 1], [0xb8, 1], [0xb9, 1]],
    extra: [[0xc8, 0x800, 0x180150]] },
  { id: "dp", name: "Desert Palace", prize: 1, bit: 0x1000, items: 2,
    chests: [[0x73, 1], [0x74, 1], [0x75, 1], [0x85, 1]],
    extra: [[0x33, 0x800, 0x180151], [0x73, 0x400, 0x180160]] },
  { id: "th", name: "Tower of Hera", prize: 8, bit: 0x0020, items: 2,
    chests: [[0x27, 2], [0x77, 1], [0x87, 1]],
    extra: [[0x07, 0x800, 0x180152], [0x87, 0x400, 0x180162]] },
  { id: "pd", name: "Palace of Darkness", prize: 4, bit: 0x0200, items: 5,
    chests: [[0x09, 1], [0x0a, 1], [0x19, 2], [0x1a, 3], [0x2a, 2], [0x2b, 1], [0x3a, 1], [0x6a, 2]],
    extra: [[0x5a, 0x800, 0x180153]] },
  { id: "sp", name: "Swamp Palace", prize: 3, bit: 0x0400, items: 6,
    chests: [[0x28, 1], [0x34, 1], [0x35, 1], [0x36, 1], [0x37, 1], [0x46, 1], [0x66, 1], [0x76, 2]],
    extra: [[0x06, 0x800, 0x180154]] },
  { id: "sw", name: "Skull Woods", prize: 6, bit: 0x0080, items: 2,
    chests: [[0x57, 2], [0x58, 2], [0x59, 1], [0x67, 1], [0x68, 1]],
    extra: [[0x29, 0x800, 0x180155]] },
  { id: "tt", name: "Thieves' Town", prize: 9, bit: 0x0010, items: 4,
    chests: [[0x44, 1], [0x45, 1], [0x65, 1], [0xcb, 1], [0xdb, 2], [0xdc, 1]],
    extra: [[0xac, 0x800, 0x180156]] },
  { id: "ip", name: "Ice Palace", prize: 7, bit: 0x0040, items: 3,
    chests: [[0x1f, 1], [0x2e, 1], [0x3f, 1], [0x5f, 1], [0x7e, 1], [0x9e, 1], [0xae, 1]],
    extra: [[0xde, 0x800, 0x180157]] },
  { id: "mm", name: "Misery Mire", prize: 5, bit: 0x0100, items: 2,
    chests: [[0xa2, 1], [0xb3, 1], [0xc1, 1], [0xc2, 1], [0xc3, 2], [0xd1, 1]],
    extra: [[0x90, 0x800, 0x180158]] },
  { id: "tr", name: "Turtle Rock", prize: 10, bit: 0x0008, items: 5,
    chests: [[0x04, 1], [0x14, 1], [0x24, 1], [0xb6, 1], [0xb7, 2], [0xd5, 4], [0xd6, 1]],
    extra: [[0xa4, 0x800, 0x180159]] },
];
/** Dungeons with items to find but no prize. / アイテムはあるが賞品はないダンジョン。 */
export const PRIZELESS: readonly Dungeon[] = [
  { id: "hc", name: "Hyrule Castle & Sanctuary", items: 6, extra: [],
    chests: [[0x11, 3], [0x12, 1], [0x32, 1], [0x71, 1], [0x72, 1], [0x80, 1]] },
  // Nothing but its two keys, until those are shuffled out.
  // カギが外に混ぜられていないかぎり、中にあるのは自分のカギ 2 個だけ。
  { id: "ct", name: "Castle Tower", items: 0, extra: [], chests: [[0xe0, 1], [0xd0, 1]] },
  { id: "gt", name: "Ganon's Tower", items: 20, extra: [[0x8c, 0x400, 0x180161]],
    chests: [[0x1c, 3], [0x3d, 3], [0x4d, 1], [0x7b, 4], [0x7c, 4], [0x7d, 1], [0x8b, 1],
      [0x8c, 4], [0x8d, 1], [0x9d, 4]] },
];
const ALL_DUNGEONS: readonly Dungeon[] = [...DUNGEONS, ...PRIZELESS];

/**
 * Keys, for seeds that shuffle them out of their dungeons.
 *   slot  index of its counter at $7EF4E0: small keys *found*, which
 *         unlike the on-hand count at $7EF37C doesn't drop on use
 *   small how many small keys the item pool holds for it
 *   big   its big key's bit at $7EF366 (0: has none)
 *
 * カギ。カギをダンジョンの外にも混ぜるシードで使う。
 *   slot  $7EF4E0 にあるカウンタの番号。見つけた小さなカギの数で、
 *         $7EF37C の手持ちの数と違い、使っても減らない
 *   small アイテム全体の中にある、このダンジョン用の小さなカギの数
 *   big   大きなカギを表す $7EF366 のビット（0 なら大きなカギはない）
 */
interface DungeonKeys {
  id: DungeonId;
  label: string;
  name: string;
  slot: number;
  small: number;
  big: number;
}
export const KEYS: readonly DungeonKeys[] = [
  { id: "hc", label: "HC", name: "Hyrule Castle", slot: 1, small: 1, big: 0 },
  { id: "ct", label: "CT", name: "Castle Tower", slot: 4, small: 2, big: 0 },
  { id: "ep", label: "EP", name: "Eastern Palace", slot: 2, small: 0, big: 0x2000 },
  { id: "dp", label: "DP", name: "Desert Palace", slot: 3, small: 1, big: 0x1000 },
  { id: "th", label: "TH", name: "Tower of Hera", slot: 10, small: 1, big: 0x0020 },
  { id: "pd", label: "PD", name: "Palace of Darkness", slot: 6, small: 6, big: 0x0200 },
  { id: "sp", label: "SP", name: "Swamp Palace", slot: 5, small: 1, big: 0x0400 },
  { id: "sw", label: "SW", name: "Skull Woods", slot: 8, small: 3, big: 0x0080 },
  { id: "tt", label: "TT", name: "Thieves' Town", slot: 11, small: 1, big: 0x0010 },
  { id: "ip", label: "IP", name: "Ice Palace", slot: 9, small: 2, big: 0x0040 },
  { id: "mm", label: "MM", name: "Misery Mire", slot: 7, small: 3, big: 0x0100 },
  { id: "tr", label: "TR", name: "Turtle Rock", slot: 12, small: 4, big: 0x0008 },
  { id: "gt", label: "GT", name: "Ganon's Tower", slot: 13, small: 4, big: 0x0004 },
];

/** Rows exactly as in the pack's layouts/items.json.
 *  パックの layouts/items.json と同じ並び。 */
export const GRID = [
  ["bow", "boomerangs", "hookshot", "bombs", "powder", "mushroom", "ep"],
  ["firerod", "icerod", "bombos", "ether", "quake", "shovel", "dp"],
  ["lamp", "hammer", "flute", "net", "book", "pearl", "th"],
  ["bottle", "somaria", "byrna", "cape", "mirror", "gomode", "aga1"],
  ["gloves", "boots", "flippers", "halfmagic", "sword", "shield", "mail"],
  ["pd", "sp", "sw", "tt", "ip", "mm", "tr"],
];
/** The same for its keysanity variant, where each dungeon gets a row of
 *  its own (prize, small keys, big key) beside this grid.
 *  同じくキーサニティ（keysanity）版の並び。ダンジョンごとの行（賞品、小さな
 *  カギ、大きなカギ）が、この一覧の横に付く。 */
export const KEY_GRID: readonly (string | null)[][] = [
  [...GRID[0].slice(0, 6), "gt_crystals"],
  [...GRID[1].slice(0, 6), "ganon_crystals"],
  [...GRID[2].slice(0, 6), null],
  GRID[3],
  GRID[4],
];

// ===========================================================================
// ROM tables written by the randomizer
// ランダマイザーが ROM に書き込んだ表
// ===========================================================================

/** LoROM: file offset → 24-bit bus address.
 *  LoROM: ファイル内の位置 → 24 ビットのバスアドレス。 */
const lorom = (off: number): number => ((off >> 15) << 16) | 0x8000 | (off & 0x7fff);

/** Every item location in a dungeon as [room, mask, itemAddress?].
 *  ダンジョン内でアイテムがある場所をすべて、[room, mask, itemAddress?] の形で
 *  返す。 */
function dungeonSpots(d: Dungeon): Spot[] {
  const out: Spot[] = [];
  for (const [room, n] of d.chests) for (let i = 0; i < n; i++) out.push([room, 0x10 << i]);
  return [...out, ...d.extra];
}

/** Maps, compasses and keys: generic ids, or the per-dungeon $70-$AE.
 *  マップ、コンパス、カギの ID。共通のものと、ダンジョン別の $70〜$AE がある。 */
const isDungeonItem = (id: number): boolean =>
  id === 0x24 || id === 0x25 || id === 0x32 || id === 0x33 || (id >= 0x70 && id <= 0xae);

/** Before a ROM loads, or for one that isn't a randomizer seed.
 *  ROM を読み込む前、またはランダマイザーのシードではない ROM のときに使う。 */
export const NO_ROM: AlttpRom = {
  valid: false, prizes: {}, medallions: [null, null], gtCrystals: 7, ganonCrystals: 7,
  mapReveals: false, swordless: false,
  keysanity: false, wildKeys: false, wildBigKeys: false, genericKeys: false, spots: {},
};

/**
 * `read` is any 24-bit byte reader. Addresses are those the randomizer's
 * generator writes (sporchia/alttp_vt_randomizer, app/Rom.php).
 *
 * `read` は 24 ビットのアドレスから 1 バイト読む関数なら何でもよい。アドレス
 * は、ランダマイザーの生成プログラム（sporchia/alttp_vt_randomizer の
 * app/Rom.php）が書き込む場所。
 */
export function decodeRom(read: Read): AlttpRom {
  const rom = (off: number): number => read(lorom(off));

  // Prizes: award bitmask at 0x1209D+i, pendant ($00) / crystal ($40) at
  // 0x180052+i. A real seed is a permutation of 3 pendants + 7 crystals;
  // anything else isn't a seed and we'd be showing noise.
  // 賞品。0x1209D+i に、もらえるもののビットマスク、0x180052+i に紋章（$00）か
  // クリスタル（$40）かの区別がある。本物のシードなら、紋章 3 個とクリスタル 7
  // 個の並べ替えになっている。そうでなければシードではなく、表示しても意味の
  // ない値になる。
  const prizes: AlttpRom["prizes"] = {};
  const PENDANT_KIND: Counts = { 4: 3, 2: 2, 1: 4 };
  let pendants = 0, crystals = 0, count = 0;
  for (const d of DUNGEONS) {
    const mask = rom(0x1209d + d.prize);
    if (rom(0x180052 + d.prize) === 0x40) {
      crystals |= mask;
      count++;
      // Crystals 5 and 6, the red ones the Fat Fairy wants.
      // クリスタル 5 と 6。太った妖精（Fat Fairy）に必要な、赤いクリスタル。
      prizes[d.id] = { crystal: true, mask, kind: mask === 0x04 || mask === 0x01 ? 1 : 0 };
    } else {
      pendants |= mask;
      prizes[d.id] = { crystal: false, mask, kind: PENDANT_KIND[mask] };
    }
  }
  if (count !== 7 || pendants !== 0x07 || crystals !== 0x7f) return NO_ROM;

  // The game's chest table: 168 × (room word, item). A room's nth entry
  // is its nth chest, hence save bit $10 << n.
  // ゲームが持つ宝箱の表。（部屋番号のワード, アイテム）が 168 個並ぶ。同じ部屋
  // の n 番目の項目が n 番目の宝箱なので、セーブのビットは $10 << n になる。
  const chestItem = new Map<string, number>(), seen = new Map<number, number>();
  for (let i = 0; i < 168; i++) {
    const at = 0xe96c + i * 3;
    const room = (rom(at) | (rom(at + 1) << 8)) & 0x7fff; // bit 15 = big chest / ビット 15 = 大きな宝箱
    const n = seen.get(room) ?? 0;
    seen.set(room, n + 1);
    chestItem.set(`${room}:${0x10 << n}`, rom(at + 2));
  }

  // EmoTracker counts a dungeon's *useful* chests and has you click off
  // each non-key item. Knowing what an already-opened chest held gives the
  // same number automatically. If dungeon items are shuffled out (or the
  // item table is scrambled, as in race ROMs) the totals won't match and
  // we count every location instead.
  // EmoTracker はダンジョンの役に立つ宝箱だけを数え、カギ以外のアイテムを取る
  // たびにクリックで減らしてもらう。ここでは、すでに開けた宝箱の中身がわかる
  // ので、同じ数を自動で出せる。ダンジョン専用のアイテムが外に混ぜられている
  // 場合や、レース用 ROM のようにアイテムの表が暗号化されている場合は、合計が合
  // わない。そのときは全部の場所を数える。
  const spots: AlttpRom["spots"] = {};
  for (const d of ALL_DUNGEONS) {
    const all = dungeonSpots(d);
    const useful = all.filter(([room, mask, at]) =>
      !isDungeonItem(at ? rom(at) : chestItem.get(`${room}:${mask}`) ?? 0));
    if (useful.length === d.items) spots[d.id] = useful;
  }
  const standard = ALL_DUNGEONS.every((d) => spots[d.id]);
  if (!standard) for (const d of ALL_DUNGEONS) spots[d.id] = dungeonSpots(d);

  // Which dungeon items the seed lets out of their dungeon: bit 0 small
  // keys, 3 big keys. Generic small keys open any dungeon's doors.
  // ダンジョンの外に出してよいアイテムをシードが指定する。ビット 0 が小さな
  // カギ、ビット 3 が大きなカギ。共通の小さなカギ（generic small key）は、どの
  // ダンジョンの扉にも使える。
  const wild = rom(0x18016a), genericKeys = rom(0x180172) === 1;
  const wildKeys = (wild & 1) !== 0 && !genericKeys, wildBigKeys = (wild & 8) !== 0;

  const med = (v: number) => (v <= 2 ? ["bombos", "ether", "quake"][v] : null);
  // Older bases have no configurable crystal counts and always want 7.
  // 古い版の ROM では必要なクリスタルの数を変えられず、常に 7 個。
  const need = (mode: boolean, v: number) => (mode && v <= 7 ? v : 7);
  return {
    valid: true, prizes, spots,
    medallions: [med(rom(0x180022)), med(rom(0x180023))], // Mire, Turtle Rock / 悪魔の沼、カメイワ
    gtCrystals: need(rom(0x18019c) === 1, rom(0x18019a)),
    ganonCrystals: need(rom(0x1801a8) === 3 || rom(0x1801a8) === 4, rom(0x1801a6)),
    mapReveals: (rom(0x18003b) & 1) !== 0,
    swordless: (rom(0x180041) & 1) !== 0,
    keysanity: wildKeys || wildBigKeys, wildKeys, wildBigKeys, genericKeys,
  };
}

// ===========================================================================
// Art, decoded from the ROM
// 絵（ROM からデコードする）
// ===========================================================================

/**
 * Inventory icons: file offsets into the item menu's tilemap table. Each
 * entry is four BG tilemap words (top left, top right, bottom left,
 * bottom right): vhopppcc cccccccc, i.e. flips, palette and tile number.
 *
 * 持ち物のアイコン。アイテム画面のタイルマップの表の中での、ファイル内の位置。1
 * つの項目は背景のタイルマップ 4 ワード（左上、右上、左下、右下）。各ワードは
 * vhopppcc cccccccc、つまり反転、パレット、タイル番号でできている。
 */
const ICONS: Readonly<Record<string, number>> = {
  bow: 0x6f651, silverbow: 0x6f669, boomerangblue: 0x6f679, boomerangred: 0x6f681,
  hookshot: 0x6f691, bombs: 0x6f6a1, mushroom: 0x6f6b1, powder: 0x6f6b9,
  firerod: 0x6f6c9, icerod: 0x6f6d9, bombos: 0x6f6e9, ether: 0x6f6f9, quake: 0x6f709,
  lamp: 0x6f719, hammer: 0x6f729, shovel: 0x6f739, flute: 0x6f741, net: 0x6f759,
  book: 0x6f769, bottle: 0x6f781, somaria: 0x6f7c1, byrna: 0x6f7d1, cape: 0x6f7e1,
  mirror: 0x6f7f9, glove: 0x6f811, mitts: 0x6f819, boots: 0x6f829, flippers: 0x6f839,
  pearl: 0x6f849, bigkey: 0x6f8d1, sword1: 0x6f861, sword2: 0x6f869, sword3: 0x6f871, sword4: 0x6f879,
  shield1: 0x6f889, shield2: 0x6f891, shield3: 0x6f899,
  mail1: 0x6f8a1, mail2: 0x6f8a9, mail3: 0x6f8b1,
  redpendant: 0x6f8f9, bluependant: 0x6f909, greenpendant: 0x6f919,
};

/** 15-bit BGR → [r, g, b], each 5-bit channel stretched to 8.
 *  15 ビットの BGR → [r, g, b]。5 ビットの各成分を 8 ビットに広げる。 */
const bgr = (c: number): number[] => [c & 31, (c >> 5) & 31, (c >> 10) & 31].map((v) => (v << 3) | (v >> 2));

/**
 * The game's LZ format. A command byte holds the operation (top 3 bits)
 * and length - 1; operation 7 is an escape to a 10-bit length. $FF ends.
 * `next` returns the next compressed byte.
 *
 * ゲームで使われている LZ 圧縮の形式。コマンドのバイトは、上位 3 ビットが操作、
 * 残りが長さ - 1。操作 7 は、長さを 10 ビットに延ばすための特別な値。$FF で
 * 終わる。`next` は圧縮データの次の 1 バイトを返す。
 */
function decompress(next: () => number, limit: number): number[] {
  const out: number[] = [];
  while (out.length <= limit) {
    const head = next();
    if (head === 0xff) return out;
    let op = head >> 5, n = (head & 31) + 1;
    if (op === 7) {
      op = (head >> 2) & 7;
      n = (((head & 3) << 8) | next()) + 1;
    }
    if (op === 0) while (n--) out.push(next()); // literal bytes / そのままのバイト列
    else if (op <= 3) { // one byte repeated, two alternating, or counting up
                        // 1 バイトの繰り返し、2 バイトの交互、または 1 ずつ増える列
      const a = next(), b = op === 2 ? next() : a;
      for (let i = 0; i < n; i++) out.push(op === 3 ? (a + i) & 0xff : i & 1 ? b : a);
    } else { // copy from earlier output / すでに出力した部分からコピー
      let from = next() | (next() << 8);
      while (n--) out.push(out[from++] ?? 0);
    }
  }
  return [];
}

/** A square of RGBA pixels. / 正方形の RGBA ピクセル。 */
interface Picture {
  size: number;
  px: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * All pictures as { size, px } (square RGBA), or null if the graphics
 * aren't where the randomizer's base ROM has them.
 *
 * すべての絵を { size, px }（正方形の RGBA）で返す。グラフィックが、
 * ランダマイザーの元になる ROM と同じ場所にない場合は null。
 */
export function decodeArt(read: Read): Record<string, Picture> | null {
  const rom = (off: number): number => read(lorom(off));
  const word = (off: number): number => rom(off) | (rom(off + 1) << 8);

  // Tiles are stored as compressed sheets, found through pointer tables
  // (bank, high and low bytes stored apart, one byte per sheet).
  // タイルは圧縮されたシートとして入っていて、ポインタの表から場所がわかる。表
  // はバンク、上位バイト、下位バイトに分かれていて、それぞれシート 1 枚につき 1
  // バイト。
  const sheet = (n: number, [bank, high, low]: readonly [number, number, number], size: number) => {
    const ptr = (rom(bank + n) << 16) | (rom(high + n) << 8) | rom(low + n);
    let at = ((ptr & 0x7f0000) >> 1) | (ptr & 0x7fff);
    const tiles = decompress(() => rom(at++), size);
    return tiles.length === size ? tiles : null;
  };
  // The HUD and item menu: three sheets of 128 2bpp tiles.
  // HUD とアイテム画面: 2bpp のタイル 128 枚のシートが 3 つ。
  const SPRITES = [0x5033, 0x5112, 0x51f1] as const, BACKGROUNDS = [0x4fc0, 0x509f, 0x517e] as const;
  const menu = [0x6a, 0x6b, 0x69].map((n) => sheet(n, SPRITES, 0x800));
  // Dungeon furniture, chests included: 64 3bpp tiles.
  // ダンジョンの家具（宝箱を含む）: 3bpp のタイル 64 枚。
  const furniture = sheet(0x0f, BACKGROUNDS, 0x600);
  if (!furniture || !menu.every((tiles) => tiles !== null)) return null;
  const hud = menu.flat();

  const art: Record<string, Picture> = {};
  for (const [name, at] of Object.entries(ICONS)) {
    const px = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < 256; i++) {
      const x = i & 15, y = i >> 4;
      const entry = word(at + ((y >> 3) * 2 + (x >> 3)) * 2);
      const col = entry & 0x4000 ? x & 7 : 7 - (x & 7);
      const row = (entry & 0x3ff) * 16 + (entry & 0x8000 ? 7 - (y & 7) : y & 7) * 2;
      const c = ((hud[row] >> col) & 1) | (((hud[row + 1] >> col) & 1) << 1);
      const color = word(0xdd660 + (((entry >> 10) & 7) * 4 + c) * 2);
      // The menu's backdrop is opaque black; leave it out along with color 0.
      // アイテム画面の背景は不透明な黒。色 0 と一緒に取り除く。
      if (c && color) px.set([...bgr(color), 255], i * 4);
    }
    art[name] = { size: 16, px };
  }
  // Pictures one tile big, as [name, tile, HUD palette, x offset]. The
  // menu's crystals straddle the seam between tiles $144 and $145.
  // タイル 1 枚分の大きさの絵。[名前, タイル, HUD のパレット, x のずれ]。
  // アイテム画面のクリスタルは、タイル $144 と $145 の境目をまたいでいる。
  for (const [name, tile, palette, shift] of [
    ["crystal", 0x144, 3, 4], ["redcrystal", 0x144, 1, 4], ["smallkey", 0x10, 2, 0],
  ] as const) {
    const px = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < 64; i++) {
      const x = (i & 7) + shift, row = (tile + (x >> 3)) * 16 + (i >> 3) * 2, bit = 7 - (x & 7);
      const c = ((hud[row] >> bit) & 1) | (((hud[row + 1] >> bit) & 1) << 1);
      const color = word(0xdd660 + (palette * 4 + c) * 2);
      if (c && color) px.set([...bgr(color), 255], i * 4);
    }
    art[name] = { size: 8, px };
  }
  // Chests are one column of two tiles and its mirror image. 3bpp tiles
  // interleave planes 0 and 1, then store plane 2. Colors: the palette of
  // Link's house (it differs per dungeon).
  // 宝箱は、縦に並んだタイル 2 枚と、それを左右反転したものでできている。3bpp
  // のタイルは、プレーン 0 と 1 を交互に並べたあとにプレーン 2 を置く。色は
  // リンクの家のパレットを使う（ダンジョンごとに違う）。
  for (const [name, top] of [["chest", 0x21], ["openchest", 0x22]] as const) {
    const px = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < 256; i++) {
      const x = i & 15, y = i >> 4, line = y & 7;
      const tile = (top + (y >> 3) * 16) * 24, bit = x < 8 ? 7 - x : x - 8;
      const plane = (at: number) => (furniture[tile + at] >> bit) & 1;
      const c = plane(line * 2) | (plane(line * 2 + 1) << 1) | (plane(16 + line) << 2);
      if (c) px.set([...bgr(word(0xdd914 + (c - 1) * 2)), 255], i * 4);
    }
    art[name] = { size: 16, px };
  }
  // Both boomerangs in one tile, red in front.
  // 2 つのブーメランを 1 つのマスに描く。手前が赤。
  const both = new Uint8ClampedArray(20 * 20 * 4);
  for (const [{ px }, shift] of [[art.boomerangblue, 0], [art.boomerangred, 4]] as const) {
    for (let i = 0; i < 256; i++) {
      if (px[i * 4 + 3]) {
        both.set(px.subarray(i * 4, i * 4 + 4), (((i >> 4) + shift) * 20 + (i & 15) + shift) * 4);
      }
    }
  }
  art.boomerangs = { size: 20, px: both };

  // The world map is a Mode 7 picture: uncompressed 8bpp tiles, and one
  // byte per map cell in 32x32 blocks. The light world's is 2x2 blocks
  // with a border of clouds; its middle 256x256 pixels cover the same
  // ground as the single dark world block.
  // ワールドマップはモード 7 の絵で、圧縮されていない 8bpp のタイルと、32x32 の
  // ブロックごとに 1 マス 1 バイトの表でできている。光の世界は 2x2 ブロックで、
  // まわりを雲が囲む。その中央の 256x256 ピクセルが、1 ブロックだけの闇の世界と
  // 同じ範囲に当たる。
  const map = (cells: number, blocks: number, crop: number, palette: number): Picture => {
    const colors = Array.from({ length: 128 }, (_, i) => bgr(word(palette + i * 2)));
    const px = new Uint8ClampedArray(256 * 256 * 4);
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const tx = (x + crop) >> 3, ty = (y + crop) >> 3;
        const block = (ty >> 5) * blocks + (tx >> 5);
        const tile = rom(cells + block * 0x400 + (ty & 31) * 32 + (tx & 31));
        const c = rom(0xc4000 + tile * 64 + (y & 7) * 8 + (x & 7));
        px.set([...colors[c & 127], 255], (y * 256 + x) * 4);
      }
    }
    return { size: 256, px };
  };
  art.lw = map(0x54739, 2, 128, 0x55b39);
  art.dw = map(0x55739, 1, 0, 0x55c39);
  return art;
}

// ===========================================================================
// Logic: EmoTracker's rule language
// ロジック（EmoTracker のルールの書き方）
// ===========================================================================

/** Accessibility levels, worst to best. / 行けるかどうかの段階。悪いものから順に並ぶ。 */
export const LEVEL = { NONE: 0, INSPECT: 1, BREAK: 2, OK: 3 };

/**
 * A rule list is alternatives; a rule is comma-separated requirements:
 *   hammer      must have it
 *   [lamp]      logic wants it, but it's possible without → "out of logic"
 *   crystal56:2 must have at least 2
 *   {book}      (whole rule) enough to *see* the item, not to take it
 *
 * ルールのリストは、どれか 1 つを満たせばよい。1 つのルールは、カンマで区切った
 * 条件の並び。
 *   hammer      持っていなければならない
 *   [lamp]      ロジックでは必要だが、なくても可能 → 「ロジック外」
 *   crystal56:2 2 個以上必要
 *   {book}      （ルール全体を囲む）アイテムが見えるだけで、取れはしない
 */
export function evalRules(rules: readonly string[], has: Counts): number {
  let best = rules.length ? LEVEL.NONE : LEVEL.OK;
  for (const rule of rules) {
    const inspect = rule.startsWith("{");
    let level = LEVEL.OK;
    for (let term of (inspect ? rule.slice(1, -1) : rule).split(",")) {
      if (!term) continue; // "{}" = always visible / "{}" = いつでも見える
      const optional = term.startsWith("[");
      if (optional) term = term.slice(1, -1);
      const [code, n] = term.split(":");
      if ((has[code] ?? 0) >= Number(n ?? 1)) continue;
      level = Math.min(level, optional ? LEVEL.BREAK : LEVEL.NONE);
    }
    if (inspect) level = Math.min(level, LEVEL.INSPECT);
    best = Math.max(best, level);
  }
  return best;
}

/** Regions, shared by the locations inside them.
 *  地域ごとの条件。その中の場所が共通で使う。 */
const NW_DARK = ["lift2,pearl", "lift1,hammer,pearl", "aga1,hookshot,flippers,pearl",
  "aga1,hookshot,lift1,pearl", "aga1,hookshot,hammer,pearl"];
const S_DARK = [...NW_DARK, "aga1,hammer,pearl"];
const E_DARK = ["aga1,pearl", "hammer,lift1,pearl", "lift2,flippers,pearl", "lift2,boots,pearl,[hammer]"];
const PYRAMID = ["aga1", ...E_DARK];
const MIRE = ["flute,lift2"];
const ZORA = ["lift1", "[flippers]"];
const DM = ["lift1,[lamp]", "flute"];
const EAST_DM = ["mirror,hammer", "hookshot"];
const MM_OPEN = ["mm_medallion,medallions", "bombos,ether,quake,medallions"];
const TR_OPEN = ["tr_medallion,medallions", "bombos,ether,quake,medallions"];
const TURTLE = [DM, EAST_DM, ["pearl,hammer,lift2,somaria"], TR_OPEN];

// ===========================================================================
// Dungeon logic, chest by chest
// ダンジョン内のロジック（宝箱ごと）
// ===========================================================================

/**
 * What each spot in a dungeon takes once you're inside, from the
 * generator's own logic (sporchia/alttp_vt_randomizer, app/Region/
 * Standard; Open for the castle). The EmoTracker pack only has one rule
 * per dungeon, for clearing all of it, which calls Eastern Palace out of
 * logic for want of a lamp that a single chest needs.
 *
 * Spots are "room.nth chest", "boss" or "item" (torch, Hera's cage);
 * those not listed are free. On top of evalRules' language:
 *   bigkey        this dungeon's big key
 *   keys:n:w:s    n small keys, counting doors you could waste one on;
 *                 w in keysanity, s if this very chest holds a key
 *
 * ダンジョンに入ったあと、中の各場所に何が必要か。生成プログラム自身のロジック
 * （sporchia/alttp_vt_randomizer の app/Region/Standard、ハイラル城は Open）
 * から取った。EmoTracker のパックには、ダンジョン全体を取り尽くすためのルールが
 * ダンジョンごとに 1 つあるだけ。それだと、カンテラが必要な宝箱は 1 つなのに、
 * カンテラがないだけで東の神殿全体がロジック外になる。
 *
 * 場所の名前は「部屋.何番目の宝箱」、"boss"、"item"（燭台、ヘラの塔の檻）。ここ
 * に載っていない場所には条件がない。evalRules の書き方に、次の 2 つが加わる。
 *   bigkey        このダンジョンの大きなカギ
 *   keys:n:w:s    小さなカギ n 個。無駄に使ってしまえる扉の分も数える。
 *                 キーサニティでは w 個、この宝箱自身にカギが入っている
 *                 なら s 個
 */
const GT_SIDES = (rest: string) => [`hammer,hookshot,${rest}`, `firerod,somaria,${rest}`];
const EYE_BRIDGE = ["advanced", "[cape]", "[byrna]", "[mirrorshield]"]
  .map((safe) => `[lamp],bigkey,keys:3,${safe}`);
const DUNGEON_LOGIC: Record<DungeonId, Record<string, readonly string[]>> = {
  hc: {
    "11.0 11.1 11.2": ["lift1", "[lamp],keys:1", "firerod,advanced,keys:1"], // secret room / 秘密の部屋
    "32.0": ["[lamp]", "firerod,advanced"], // dark cross / 暗い十字路
    "71.0 80.0": ["keys:1"], // boomerang chest, Zelda's cell / ブーメランの宝箱、ゼルダの牢屋
  },
  ct: {
    "d0.0": ["[lamp],keys:1"], // dark maze / 暗い迷路
    boss: ["[lamp],curtains,sword,keys:2", "[lamp],curtains,hammer,keys:2", "[lamp],curtains,net,keys:2"],
  },
  ep: {
    "a9.0": ["bigkey"],
    "b8.0": ["[lamp]"], // big key chest, past the dark room / 大きなカギの宝箱（暗い部屋の先）
    boss: ["bow,[lamp],bigkey", "bow,[firerod],advanced,bigkey"],
  },
  dp: {
    "73.0": ["bigkey"],
    "75.0 85.0": ["keys:1"],
    item: ["boots"], // torch / 燭台
    boss: ["sword", "hammer", "firerod", "icerod", "bow", "somaria", "byrna", "[sword]"]
      .map((w) => `lift1,firesource,bigkey,keys:1,${w}`),
  },
  th: {
    "87.0": ["firesource,keys:1"], // big key chest, behind the torches / 大きなカギの宝箱（燭台の先）
    "27.0 27.1": ["bigkey"],
    boss: ["sword,bigkey", "hammer,bigkey"],
  },
  pd: {
    "2a.0 2b.0": ["[bow]"], // arena ledge, map chest / 闘技場の高台、マップの宝箱
    "2a.1 0a.0": ["keys:1", "bow,hammer"], // arena bridge, stalfos basement
                                           // 闘技場の橋、スタルフォスの地下室
    "3a.0": ["keys:5:6:1"], // big key chest / 大きなカギの宝箱
    "1a.1": ["keys:3:4"], // compass chest / コンパスの宝箱
    "1a.2": ["keys:5:6:3"], // harmless hellway / 通称 harmless hellway の部屋
    "6a.0 6a.1": ["[lamp],keys:3:4", "firerod,advanced,keys:3:4"], // dark basement / 暗い地下室
    "19.0 19.1": ["[lamp],keys:5:6"], // dark maze / 暗い迷路
    "1a.0": ["[lamp],bigkey,keys:5:6"],
    boss: ["bow,hammer,[lamp],bigkey,keys:6"],
  },
  sp: {
    "37.0": ["keys:1"], // map chest / マップの宝箱
    "34.0 35.0 46.0": ["hammer,keys:1"], // west, big key, compass / 西、大きなカギ、コンパス
    "36.0": ["hammer,bigkey,keys:1"],
    "76.0 76.1 66.0": ["hammer,hookshot,keys:1"], // flooded and waterfall rooms / 水没した部屋と滝の部屋
    boss: ["hammer,hookshot,keys:1"],
  },
  sw: {
    "58.0": ["bigkey"],
    "59.0": ["firerod"], // bridge room / 橋の部屋
    boss: ["firerod,curtains,keys:3"],
  },
  tt: {
    "65.0": ["bigkey,keys:1"], // attic / 屋根裏
    "44.0": ["hammer,bigkey,keys:1:1:0"],
    "45.0": ["bigkey"], // Blind's cell / ブラインドの牢屋
    boss: ["sword", "hammer", "somaria", "byrna"].map((w) => `bigkey,keys:1,${w}`),
  },
  ip: {
    "5f.0": ["[hookshot]"], // spike room / トゲの部屋
    "1f.0 3f.0": ["hammer,lift1,[hookshot]"], // big key and map chests / 大きなカギとマップの宝箱
    "9e.0": ["bigkey"],
    boss: ["hammer,lift1,bigkey,somaria,keys:1", "hammer,lift1,bigkey,keys:2"],
  },
  mm: {
    "c3.0": ["bigkey"],
    "c2.0 c3.1": ["keys:1", "bigkey"], // lobby, map chest / 入口の広間、マップの宝箱
    "c1.0 d1.0": ["firesource,keys:3:3:2"], // compass and big key chests / コンパスと大きなカギの宝箱
    boss: ["somaria,[lamp],bigkey"],
  },
  tr: {
    "b6.0": ["keys:1"], // chain chomps / ワンワンの部屋
    "b7.0 b7.1": ["firerod"], // roller room / ローラーの部屋
    "24.0 04.0": ["bigkey,keys:2"], // big chest, crystaroller room / 大きな宝箱、crystaroller の部屋
    "14.0": ["keys:2:4"], // big key chest / 大きなカギの宝箱
    "d5.0 d5.1 d5.2 d5.3": EYE_BRIDGE,
    boss: ["firerod,icerod,[lamp],bigkey,keys:4"],
  },
  gt: {
    item: ["boots"], // Bob's torch / Bob の燭台
    "7b.0 7b.1 7b.2 7b.3": ["hammer,hookshot"], // DMs room / 通称 DMs room
    "7c.0 7c.1 7c.2 7c.3": ["hammer,hookshot,keys:4:4:3"], // randomizer room / 通称 randomizer room
    "7d.0": ["hammer,hookshot,keys:3:3:2"], // firesnakes / 火のヘビの部屋
    "8b.0": ["hammer,hookshot,keys:4:4:3", "hammer,boots,advanced,keys:4:4:3"], // map chest / マップの宝箱
    "8d.0": ["somaria"], // tile room / タイルの部屋
    "9d.0 9d.1 9d.2 9d.3": ["firerod,somaria,keys:4:4:3"], // compass room / コンパスの部屋
    "8c.0": GT_SIDES("bigkey,keys:3"),
    "8c.3 1c.0 1c.1 1c.2": GT_SIDES("keys:3"), // Bob's chest, big key room / Bob の宝箱、大きなカギの部屋
    "3d.0 3d.1 3d.2": ["bow,firesource,bigkey,keys:3"], // mini Helmasaur, pre-Moldorm
                                                        // mini Helmasaur の部屋、デグテールの手前
    "4d.0": ["bow,firesource,hookshot,bigkey,keys:4"], // Moldorm / デグテール
  },
};
const spotName = ([room, mask]: Spot): string =>
  mask === 0x800 ? "boss" : mask === 0x400 ? "item" : `${room.toString(16)}.${Math.log2(mask) - 4}`;
const spotRules = (d: DungeonId, name: string): readonly string[] =>
  Object.entries(DUNGEON_LOGIC[d]).find(([names]) => names.split(" ").includes(name))?.[1] ?? [];

/** An inventory with everything, to ask what keys alone hold up.
 *  何でも持っている持ち物。カギだけが理由で進めない場所を調べるために使う。 */
const EVERYTHING: Counts = new Proxy({}, { get: () => 99 });
const withKeys = (has: Counts, keys: number, bigkey: number): Counts =>
  new Proxy(has, { get: (h, c: string) => (c === "keys" ? keys : c === "bigkey" ? bigkey : h[c]) });

interface DungeonState {
  level: Counts;
  keys: number;
}

/**
 * Which unopened spots of a dungeon are in logic?
 *
 * Missing keys that are still in the dungeon can be fetched on the way,
 * but we mustn't say where they are. So: try every way the generator
 * could have spread them (one that lets a full inventory clear the
 * place), walk each as far as your items go, and call in logic only what
 * is reached in all of them. Spots with the same needs are
 * interchangeable, which keeps the number of ways small.
 *
 * Returns { level: spot name → LEVEL, keys: small keys you're sure of }.
 *
 * ダンジョンのまだ開けていない場所のうち、ロジック内なのはどれか。
 *
 * まだダンジョンの中にあるカギは途中で拾えるが、どこにあるかを教えてはいけ
 * ない。そこで、生成プログラムがカギを置けた配置（全部の持ち物があれば
 * ダンジョンを取り尽くせる配置）をすべて試す。それぞれについて、いまの持ち物で
 * 行けるところまで進み、どの配置でも必ず届く場所だけをロジック内とする。必要な
 * ものが同じ場所は入れ替えても結果が同じなので、まとめて扱う。これで試す配置の
 * 数が少なくて済む。
 *
 * 戻り値は { level: 場所の名前 → LEVEL, keys: 確実に手に入る小さなカギの数 }。
 */
export function solveDungeon(
  id: DungeonId, spots: readonly Spot[], has: Counts, rom: AlttpRom, held: number, heldBig: number,
): DungeonState {
  const k = KEYS.find((x) => x.id === id)!;
  if (rom.genericKeys) held = k.small;
  const variant = rom.wildKeys ? 2 : 1;
  const rulesFor = (name: string, which?: "self") => spotRules(id, name).map((rule) =>
    rule.replace(/keys:[\d:]+/, (t) => {
      const [, n, w = n, self = n] = t.split(":");
      return `keys:${which === "self" ? self : variant === 2 ? w : n}`;
    }));

  // Group spots by what opens them: bit (small keys * 2 + big key) says
  // whether they open with that many, for [you, everything] × [holding
  // no key, holding one].
  // 場所を、何があれば開くかで分類する。ビット（小さなカギの数 * 2 + 大きな
  // カギ）は、その数のカギで開くかどうかを表す。これを［プレイヤーの持ち物、
  // 全部の持ち物］×［その場所にカギがない場合、ある場合］の組み合わせごとに
  // 作る。
  interface SpotClass {
    t: number[];
    names: string[];
    /** Keys that are in these spots, in the way being tried.
     *  いま試している配置で、これらの場所に入っているカギの数。 */
    small: number;
    big: number;
    /** Reached in every way so far. / これまでのどの配置でも届いた。 */
    sure: boolean;
  }
  const classes = new Map<string, SpotClass>();
  for (const spot of spots) {
    const name = spotName(spot);
    const table = (rules: string[], inventory: Counts) => {
      let bits = 0;
      for (let i = 0; i < (k.small + 1) * 2; i++) {
        if (evalRules(rules, withKeys(inventory, i >> 1, i & 1)) === LEVEL.OK) bits |= 1 << i;
      }
      return bits;
    };
    const plain = rulesFor(name), self = rulesFor(name, "self");
    const t = [table(plain, has), table(self, has), table(plain, EVERYTHING), table(self, EVERYTHING)];
    const c = classes.get(t.join());
    if (c) c.names.push(name);
    else classes.set(t.join(), { t, names: [name], small: 0, big: 0, sure: true });
  }
  const all = [...classes.values()];
  const missing = rom.wildKeys ? 0 : k.small - held;
  const missingBig = rom.wildBigKeys || !k.big ? 0 : 1 - heldBig;

  /** Collect keys until nothing new opens; returns the bit to test.
   *  新しく開く場所がなくなるまでカギを集める。調べるべきビットの番号を返す。 */
  const walk = (full: 0 | 2): number => {
    for (let small = held, big = heldBig; ;) {
      let s = held, b = heldBig;
      for (const c of all) {
        const keyed = c.small || c.big ? 1 : 0;
        if ((c.t[full + keyed] >> (small * 2 + big)) & 1) {
          s += c.small;
          b += c.big;
        }
      }
      if (s === small && b === big) return small * 2 + big;
      small = s;
      big = b;
    }
  };
  let keys = Infinity;
  const judge = () => {
    if ((missing || missingBig) && walk(2) !== (held + missing) * 2 + heldBig + missingBig) return;
    const end = walk(0);
    keys = Math.min(keys, end >> 1);
    for (const c of all) if (!((c.t[c.small || c.big ? 1 : 0] >> end) & 1)) c.sure = false;
  };
  const spread = (i: number, small: number): void => {
    if (i === all.length) {
      if (!small) judge();
      return;
    }
    const c = all[i];
    for (c.small = Math.min(small, c.names.length - c.big); c.small >= 0; c.small--) spread(i + 1, small - c.small);
    c.small = 0;
  };
  if (missingBig) {
    for (const c of all) {
      c.big = 1;
      spread(0, missing);
      c.big = 0;
    }
  } else spread(0, missing);

  // Out of logic for want of a key: possible if it may be in here, or if
  // you have one to spend; otherwise that door stays shut.
  // カギが足りずロジック外の場所。そのカギがこのダンジョンの中にあるかもしれ
  // ないか、使えるカギを持っているなら、可能性がある。どちらでもなければ、その
  // 扉は開かない。
  const soft = (rule: string) => {
    if (!rom.wildKeys || held > 0) rule = rule.replace(/keys:\d+/, "[$&]");
    return rom.wildBigKeys ? rule : rule.replace("bigkey", "[bigkey]");
  };
  const inventory = withKeys(has, held, heldBig), level: Counts = {};
  for (const c of all) {
    for (const name of c.names) {
      level[name] = c.sure ? LEVEL.OK
        : Math.min(LEVEL.BREAK, evalRules(rulesFor(name).map(soft), inventory));
    }
  }
  return { level, keys: keys === Infinity ? held : keys };
}

// ===========================================================================
// Locations
// 場所
// ===========================================================================

/** Save flags as [offset from $7EF000, mask].
 *  セーブのフラグを [$7EF000 からの位置, マスク] で表す。 */
const room = (r: number, mask: number): Flag => (mask < 0x100 ? [r * 2, mask] : [r * 2 + 1, mask >> 8]);
const chests = (r: number, from: number, n: number): Flag[] => Array.from({ length: n }, (_, i) => room(r, 0x10 << (from + i)));
const screen = (s: number): Flag[] => [[0x280 + s, 0x40]]; // overworld pickup on screen s / 地上の画面 s に落ちているアイテム
const npc = (mask: number): Flag[] => [mask < 0x100 ? [0x410, mask] : [0x411, mask >> 8]];

type Place = readonly [world: World, x: number, y: number];
const lw = (x: number, y: number): Place => ["lw", x, y];
const dw = (x: number, y: number): Place => ["dw", x, y];

/**
 * Map squares. `gates` are rule lists that must all pass (region first); each
 * section adds its own `rules`. Sections are one of
 *   flags    overworld checks, counted off by save flags
 *   dungeon  the item count of that dungeon
 *   prize    the boss: cleared with that dungeon's (or Agahnim's) tile;
 *            `lair` is the dungeon it's in
 * Positions are pixels on the pack's 2007×2007 maps.
 *
 * マップ上の四角。`gates` はルールのリストの並びで、全部を満たす必要がある
 * （最初が地域の条件）。各セクションは、さらに自分の `rules` を持つ。セクション
 * は次のどれか。
 *   flags    地上のチェック場所。セーブのフラグで残りを数える
 *   dungeon  そのダンジョンに残るアイテムの数
 *   prize    ボス。そのダンジョン（またはアグニム）のマスが付くと
 *            クリアになる。`lair` はボスがいるダンジョン
 * 位置は、パックの 2007×2007 ピクセルのマップでの座標。
 */
interface MapLocation {
  name: string;
  at: Place[];
  gates: string[][];
  sections: Section[];
}
type Section = { name: string; rules: string[] } & (
  | { flags: Flag[]; dungeon?: undefined; prize?: undefined }
  | { flags?: undefined; dungeon: DungeonId; prize?: undefined }
  | { flags?: undefined; dungeon?: undefined; prize: string; lair: DungeonId }
);
const loc = (name: string, at: Place[], gates: string[][], ...sections: Section[]): MapLocation =>
  ({ name, at, gates, sections });
const sec = (name: string, flags: Flag[], rules: string[] = []): Section => ({ name, flags, rules });
const inside = (dungeon: DungeonId): Section => ({ name: "Dungeon", dungeon, rules: [] });
/** Its prize belongs to the dungeon it is in, except for Agahnim's.
 *  賞品はボスのいるダンジョンのもの。ただし、アグニムは別。 */
const boss = (name: string, lair: DungeonId, prize: string = lair): Section => ({ name, prize, lair, rules: [] });

export const LOCATIONS: readonly MapLocation[] = [
  // -- Dungeons (gates only: the insides are DUNGEON_LOGIC's) / ダンジョン（入る条件だけ。中は DUNGEON_LOGIC） ---
  loc("Hyrule Castle & Sanctuary", [lw(1003, 906), lw(925, 536)], [], inside("hc")),
  loc("Agahnim's Tower", [lw(1003, 807)], [["barrier"]], inside("ct"), boss("Agahnim", "ct", "aga1")),
  loc("Eastern Palace", [lw(1925, 791)], [], inside("ep"), boss("Armos Knights", "ep")),
  loc("Desert Palace", [lw(146, 1584)], [["book", "flute,lift2,mirror"]],
    inside("dp"), boss("Lanmolas", "dp")),
  loc("Tower of Hera", [lw(1126, 68)], [DM, ["mirror", "hookshot,hammer"]],
    inside("th"), boss("Moldorm", "th")),
  loc("Palace of Darkness", [dw(1924, 800)], [E_DARK], inside("pd"), boss("Helmasaur King", "pd")),
  loc("Swamp Palace", [dw(940, 1880)], [S_DARK, ["mirror,flippers"]],
    inside("sp"), boss("Arrghus", "sp")),
  loc("Skull Woods", [dw(79, 121)], [NW_DARK], inside("sw"), boss("Mothula", "sw")),
  loc("Thieves' Town", [dw(251, 971)], [NW_DARK], inside("tt"), boss("Blind", "tt")),
  loc("Ice Palace", [dw(1600, 1735)],
    [["pearl,lift2,firerod,[flippers]", "pearl,lift2,bombos,medallions,[flippers]"]],
    inside("ip"), boss("Kholdstare", "ip")),
  loc("Misery Mire", [dw(150, 1670)],
    [MIRE, MM_OPEN, ["pearl,hookshot", "pearl,boots,[hookshot]", "pearl,boots,advanced"]],
    inside("mm"), boss("Vitreous", "mm")),
  loc("Turtle Rock", [dw(1890, 144)], TURTLE, inside("tr"), boss("Trinexx", "tr")),
  loc("Ganon's Tower", [dw(1126, 68)], [DM, EAST_DM, ["lift2,pearl"], ["gt_open"]], inside("gt")),

  // -- Light World / 光の世界 -----------------------------------------------
  loc("Master Sword Pedestal", [lw(83, 101)], [],
    sec("Pedestal", screen(0x80),
      ["greenpendant,pendant:2,advanced", "greenpendant,pendant:2,[book]", "{book}"])),
  loc("Lumberjack Cave", [lw(633, 117)], [], sec("Cave", [room(0xe2, 0x200)], ["aga1,boots", "{}"])),
  loc("Lost Woods", [lw(320, 260)], [],
    sec("Mushroom Spot", npc(0x1000)), sec("Forest Hideout", [room(0xe1, 0x200)])),
  loc("Blind's House", [lw(307, 840)], [],
    sec("Basement", chests(0x11d, 1, 4)), sec("Bombable Wall", chests(0x11d, 0, 1))),
  loc("The Well", [lw(47, 833)], [],
    sec("Cave", chests(0x2f, 1, 4)), sec("Bombable Wall", chests(0x2f, 0, 1))),
  loc("Bottle Vendor", [lw(190, 933)], [], sec("This Jerk", [[0x3c9, 0x02]])),
  loc("Chicken House", [lw(197, 1066)], [], sec("Bombable Wall", chests(0x108, 0, 1))),
  loc("Tavern", [lw(320, 1145)], [], sec("Back Room", chests(0x103, 0, 1))),
  loc("Sick Kid", [lw(314, 1060)], [], sec("By The Bed", npc(0x04), ["bottle"])),
  loc("Magic Bat", [lw(650, 1127)], [["hammer", "lift2,pearl,mirror"]],
    sec("Magic Bowl", npc(0x8000), ["powder", "somaria,mushroom,[powder]"])),
  loc("Race Game", [lw(111, 1354)], [], sec("Take This Trash", screen(0x28))),
  loc("Library", [lw(313, 1310)], [], sec("On The Shelf", npc(0x80), ["boots", "{}"])),
  loc("Castle Secret Entrance", [lw(1196, 834)], [],
    sec("Uncle", [[0x3c6, 0x01]]), sec("Hallway", chests(0x55, 0, 1))),
  loc("Link's House", [lw(1097, 1366)], [], sec("By The Door", chests(0x104, 0, 1))),
  loc("Grove Digging Spot", [lw(600, 1350)], [], sec("Hidden Treasure", screen(0x2a), ["shovel"])),
  loc("Witch's Hut", [lw(1607, 670)], [], sec("Assistant", npc(0x2000), ["mushroom"])),
  loc("Waterfall Fairy", [lw(1806, 286)], [ZORA],
    sec("Waterfall Cave", chests(0x114, 0, 2), ["flippers", "pearl,[flippers]", "boots,[flippers]"])),
  loc("Zora Area", [lw(1920, 273)], [ZORA],
    sec("King Zora", npc(0x02)),
    sec("Ledge", screen(0x81), ["flippers", "[flippers],boots", "{}"])),
  loc("Sahasrahla's Hut", [lw(1625, 900)], [],
    sec("Back Room", chests(0x105, 0, 3)), sec("Shabbadoo", npc(0x10), ["greenpendant"])),
  loc("Bonk Rocks", [lw(777, 590)], [], sec("Cave", chests(0x124, 0, 1), ["boots"])),
  loc("King's Tomb", [lw(1207, 598)], [["lift2", ...NW_DARK.map((r) => `${r},mirror`)]],
    sec("The Crypt", chests(0x113, 0, 1), ["boots"])),
  loc("Graveyard Ledge", [lw(1132, 549), dw(1132, 530)], [NW_DARK, ["mirror"]],
    sec("Cave", [room(0x11b, 0x200)])),
  loc("Desert Ledge", [lw(40, 1835)], [],
    sec("Ledge", screen(0x30), ["book", "flute,lift2,mirror", "{}"])),
  loc("Aginah's Cave", [lw(400, 1655)], [], sec("Cave", chests(0x10a, 0, 1))),
  loc("Dam", [lw(942, 1880)], [],
    sec("Inside", chests(0x10b, 0, 1)), sec("Outside", screen(0x3b))),
  loc("Mini Moldorm Cave", [lw(1309, 1887)], [],
    sec("Cave", [...chests(0x123, 0, 4), room(0x123, 0x400)])),
  loc("Ice Rod Cave", [lw(1795, 1547)], [], sec("Cave", chests(0x120, 0, 1))),
  loc("Lake Hylia Island", [lw(1450, 1666), dw(1450, 1666)], [],
    sec("Island", screen(0x35), ["flippers,pearl,mirror,hammer,lift1", "flippers,pearl,mirror,lift2",
      "flippers,mirror,aga1,[pearl]", "{}"])),
  loc("Hobo", [lw(1390, 1390)], [], sec("Under The Bridge", [[0x3c9, 0x01]], ["[flippers]"])),
  loc("Bombos Tablet", [lw(440, 1845), dw(440, 1845)], [S_DARK],
    sec("Tablet", npc(0x200), ["mirror,book,tablets", "{mirror,book}"])),
  loc("South of Grove", [lw(552, 1693), dw(552, 1693)], [S_DARK, ["mirror"]],
    sec("Circle of Bushes", [room(0x11b, 0x400)])),
  loc("Checkerboard Cave", [lw(354, 1560), dw(334, 1557)], [MIRE, ["mirror"]],
    sec("Cave", [room(0x126, 0x200)])),

  // -- Death Mountain / ヘブラ山 --------------------------------------------
  loc("Old Man", [lw(816, 378)], [DM], sec("Bring Him Home", npc(0x01), ["[lamp]"])),
  loc("Spectacle Rock", [lw(980, 178)], [DM],
    sec("Cave", [room(0xea, 0x400)]), sec("Up On Top", screen(0x03), ["mirror", "{}"])),
  loc("Ether Tablet", [lw(844, 38)], [DM, ["mirror", "hookshot,hammer"]],
    sec("Tablet", npc(0x100), ["book,tablets", "{book}"])),
  loc("Spiral Cave", [lw(1598, 180)], [DM, EAST_DM], sec("Cave", chests(0xfe, 0, 1))),
  loc("Paradox Cave", [lw(1731, 434), lw(1714, 293)], [DM, EAST_DM],
    sec("Lower", chests(0xef, 0, 5)), sec("Upper", chests(0xff, 0, 2))),
  loc("Floating Island", [lw(1627, 40), dw(1627, 40)], [DM, EAST_DM],
    sec("Island", screen(0x05), ["pearl,lift2,mirror", "{}"])),
  loc("Mimic Cave", [lw(1694, 190), dw(1693, 205)], [...TURTLE, ["mirror"], ["[tr_keys:2]"]],
    sec("Cave", chests(0x10c, 0, 1))),

  // -- Dark World / 闇の世界 ------------------------------------------------
  loc("Spike Cave", [dw(1151, 294)], [DM],
    sec("Cave", chests(0x117, 0, 1), ["pearl,hammer,lift1,[byrna]",
      "pearl,hammer,lift1,[cape],[halfmagic]", "pearl,hammer,lift1,[cape],[bottle]"])),
  loc("Super-Bunny Cave", [dw(1695, 290)], [DM, EAST_DM, ["lift2,[pearl]"]],
    sec("Cave", chests(0xf8, 0, 2))),
  loc("Hookshot Cave", [dw(1670, 126)], [DM, EAST_DM, ["lift2,pearl"]],
    sec("Bonkable Chest", chests(0x3c, 3, 1), ["hookshot", "boots,advanced", "boots,[hookshot]"]),
    sec("Back", chests(0x3c, 0, 3), ["hookshot"])),
  loc("Catfish", [dw(1813, 347)], [["pearl,lift2,flippers", "pearl,lift1,hammer", "pearl,aga1,lift1",
    "pearl,lift2,boots,[flippers]"]], sec("Ring of Stones", npc(0x20))),
  loc("Pyramid Ledge", [dw(1164, 922)], [PYRAMID], sec("Ledge", screen(0x5b))),
  loc("Fat Fairy", [dw(940, 976)], [["crystal56:2"], ["lift1,hammer,pearl", "aga1,hammer,pearl",
    "aga1,pearl,hookshot,flippers,mirror", "aga1,pearl,hookshot,lift1,mirror",
    "aga1,lift2,pearl,mirror", "lift2,pearl,[hammer]"]],
    sec("Big Bomb Spot", chests(0x116, 0, 2))),
  loc("Haunted Grove", [dw(620, 1371)], [S_DARK], sec("Stumpy", npc(0x08))),
  loc("Hype Cave", [dw(1200, 1560)], [S_DARK],
    sec("Cave", [...chests(0x11e, 0, 4), room(0x11e, 0x400)])),
  loc("Digging Game", [dw(100, 1385)], [S_DARK], sec("Dig For Treasure", screen(0x68))),
  loc("C-Shaped House", [dw(414, 969)], [NW_DARK], sec("House", chests(0x11c, 0, 1))),
  loc("Treasure Game", [dw(100, 936)], [NW_DARK], sec("Prize", [room(0x106, 0x400)])),
  loc("Bombable Shack", [dw(219, 1171)], [NW_DARK], sec("Downstairs", chests(0x106, 0, 1))),
  loc("Dwarven Smiths", [lw(616, 1054), dw(295, 1325)], [["lift2,pearl,advanced", "lift2,pearl,[mirror]"]],
    sec("Bring Him Home", npc(0x400))),
  loc("Purple Chest", [lw(680, 1805), dw(601, 1050)], [["lift2,pearl"]],
    sec("Show To Gary", [[0x3c9, 0x10]])),
  loc("Hammer Pegs", [dw(636, 1214)], [["lift2,pearl,hammer"]], sec("Cave", [room(0x127, 0x400)])),
  loc("Bumper Cave", [dw(687, 340)], [NW_DARK],
    sec("Ledge", screen(0x4a), ["lift1,cape,[hookshot]", "lift1,cape,advanced", "{}"])),
  loc("Mire Shack", [dw(77, 1600)], [MIRE, ["pearl", "mirror,[pearl]"]],
    sec("Shack", chests(0x10d, 0, 2))),
];

// ===========================================================================
// The model
// モデル
// ===========================================================================

/** What you've clicked, plus what the game has shown you. Saved per ROM.
 *  クリックした内容と、ゲームが見せてくれたもの。ROM ごとに保存する。 */
export const freshUser = (): AlttpUser => ({
  tiles: {},      // id → { v, auto }: holds until the game changes that item
                  // id → { v, auto }: ゲーム側でそのアイテムが変わるまで有効
  sections: {},   // "Location/Section" → items left: holds until undone
                  // 「場所/セクション」→ 残りのアイテム数。取り消すまで有効
  pins: [],       // pinned location names / ピン留めした場所の名前
  seen: [false, false], // been to Misery Mire / Turtle Rock's entrance
                        // 悪魔の沼、カメイワの入口に行ったことがあるか
  advanced: true, // "advanced" item placement, the pack's default
                  // アイテム配置が"advanced"か（パックの初期値）
});

/** A tile's value after your clicks. The game wins as soon as it moves.
 *  クリックを反映したあとのマスの値。ゲーム側の値が変わったら、すぐそちらを優先
 *  する。 */
function effective(user: AlttpUser, key: string, auto: number): number {
  const o = user.tiles[key];
  return o && o.auto === auto ? o.v : auto;
}

/** The last result for each dungeon, and what it was made from.
 *  ダンジョンごとの前回の結果と、そのときの入力。 */
const solved = new Map<DungeonId, { inputs: string; result: DungeonState }>();

/**
 * The whole tracker state from a save snapshot. `save` is a byte array of
 * $7EF000.., `rom` from decodeRom, `user` from freshUser.
 *
 * セーブデータの写しから、トラッカーの状態をすべて求める。`save` は $7EF000
 * からのバイト配列、`rom` は decodeRom の結果、`user` は freshUser の結果。
 */
export function compute(save: ArrayLike<number>, rom: AlttpRom, user: AlttpUser): AlttpModel {
  const b = (off: number): number => save[off] ?? 0;
  const auto: Counts = {}, val: Counts = {};
  const put = (key: string, a: number): void => {
    auto[key] = a;
    val[key] = effective(user, key, a);
  };

  for (const it of ITEMS) put(it.id, it.read(b));
  for (const id of ["bombos", "ether", "quake"]) {
    const known = (d: 0 | 1) => (user.seen[d] && rom.medallions[d] === id ? 1 << d : 0);
    put(`${id}:mark`, known(0) | known(1));
  }
  put("gt_crystals", rom.gtCrystals);
  put("ganon_crystals", rom.ganonCrystals);

  const maps = b(0x368) | (b(0x369) << 8);
  for (const d of DUNGEONS) {
    const p = rom.prizes[d.id];
    const got = p ? (b(p.crystal ? 0x37a : 0x374) & p.mask) !== 0 : false;
    put(d.id, got ? 1 : 0);
    // kind: 0 crystal, 1 red crystal, 2 blue pendant, 3 green, 4 red, -1 unknown
    // kind: 0 クリスタル、1 赤いクリスタル、2 青の紋章、3 緑の紋章、4 赤の
    // 紋章、-1 不明
    put(`${d.id}:kind`, p && (got || !rom.mapReveals || maps & d.bit) ? p.kind : -1);
  }

  const bigKeys = b(0x366) | (b(0x367) << 8);
  for (const k of KEYS) {
    put(`${k.id}:keys`, Math.min(b(0x4e0 + k.slot), k.small));
    put(`${k.id}:bigkey`, bigKeys & k.big ? 1 : 0);
  }

  // The codes rules can ask for.
  // ルールの中で使える名前。
  const has: Counts = { ...val, advanced: user.advanced ? 1 : 0 };
  has.bow = val.bow === 1 || val.bow === 2 ? 1 : 0; // silvers alone don't shoot / 銀の矢だけでは撃てない
  has.lift1 = val.gloves;
  has.lift2 = val.gloves === 2 ? 1 : 0;
  has.firesource = val.lamp || val.firerod;
  has.mirrorshield = val.shield === 3 ? 1 : 0;
  has.medallions = has.curtains = val.sword || rom.swordless ? 1 : 0;
  has.tablets = rom.swordless ? val.hammer : val.sword >= 2 ? 1 : 0;
  has.barrier = val.cape || has.tablets;
  const opens = (bit: number) => (["bombos", "ether", "quake"].some((m) => val[m] && val[`${m}:mark`] & bit) ? 1 : 0);
  has.mm_medallion = opens(1);
  has.tr_medallion = opens(2);
  const won = (...kinds: number[]) => DUNGEONS.filter((d) => val[d.id] && kinds.includes(val[`${d.id}:kind`])).length;
  has.crystal = won(0, 1);
  has.crystal56 = won(1);
  has.pendant = won(2, 4);
  has.greenpendant = won(3);
  has.gt_open = has.crystal >= val.gt_crystals ? 1 : 0;

  const dungeons = {} as Record<DungeonId, DungeonState>;
  for (const d of ALL_DUNGEONS) {
    const all = dungeonSpots(d);
    if (d.id === "ct") all.push([0, 0x800]); // Agahnim, who drops nothing / アグニム。何も落とさない
    const closed = all.filter(([r, m]) => {
      const [off, bit] = room(r, m);
      return !(b(off) & bit) || (m === 0x800 && !val[d.id === "ct" ? "aga1" : d.id]);
    });
    // The save changes all the time (hearts, rupees); this rarely does.
    // セーブデータはハートやルピーで絶えず変わるが、この入力はめったに変わら
    // ない。
    const inputs = [closed.map(spotName), Object.values(has), val[`${d.id}:keys`], val[`${d.id}:bigkey`],
      rom.wildKeys, rom.wildBigKeys, rom.genericKeys].join("|");
    let last = solved.get(d.id);
    if (last?.inputs !== inputs) {
      last = { inputs,
        result: solveDungeon(d.id, closed, has, rom, val[`${d.id}:keys`], val[`${d.id}:bigkey`]) };
      solved.set(d.id, last);
    }
    dungeons[d.id] = last.result;
  }
  has.tr_keys = dungeons.tr.keys;

  const locations = LOCATIONS.map((l) => {
    const gate = Math.min(LEVEL.OK, ...l.gates.map((g) => evalRules(g, has)));
    const sections = l.sections.map((s): SectionState => {
      const key = `${l.name}/${s.name}`;
      let total = 1, left: number;
      if (s.prize !== undefined) left = val[s.prize] ? 0 : 1;
      else {
        const flags = s.dungeon
          ? (rom.spots[s.dungeon] ?? dungeonSpots(ALL_DUNGEONS.find((d) => d.id === s.dungeon)!))
            .map(([r, m]) => room(r, m))
          : s.flags;
        total = flags.length;
        left = user.sections[key] ?? flags.filter(([off, m]) => !(b(off) & m)).length;
      }
      const base = { key, name: s.name, prize: s.prize ?? null, total, left };
      if (s.prize !== undefined) return { ...base, level: Math.min(gate, dungeons[s.lair].level.boss ?? LEVEL.OK) };
      if (!s.dungeon) return { ...base, level: Math.min(gate, evalRules(s.rules, has)) };
      // Judge by every closed chest, not just the ones we know hold
      // something useful: that would give away which those are.
      // 役に立つものが入っているとわかっている宝箱だけでなく、閉じている宝箱
      // すべてで判定する。そうしないと、どの宝箱が当たりなのかがわかって
      // しまう。
      const levels = Object.entries(dungeons[s.dungeon].level)
        .filter(([name]) => s.dungeon !== "ct" || name !== "boss")
        .map(([, v]) => Math.min(gate, v));
      return { ...base, level: Math.max(LEVEL.NONE, ...levels), closed: levels.length,
        inLogic: levels.filter((v) => v === LEVEL.OK).length };
    }).filter((s) => s.total > 0); // Castle Tower when it holds only keys
                                   // カギしか入っていないときのアグニムの塔
    return { name: l.name, sections, status: squareStatus(sections) };
  });
  return { auto, val, has, locations };
}

/** One color for a square: what's left there, and can you get it?
 *  四角 1 つ分の色。何が残っていて、それを取れるか。 */
function squareStatus(sections: SectionState[]): Status {
  const open = sections.filter((s) => s.left > 0).map((s) => s.level);
  if (sections.some((s) => s.left > 0 && sectionStatus(s) === "partial")) return "partial";
  if (!open.length) return "cleared";
  const best = Math.max(...open), worst = Math.min(...open);
  if (best === LEVEL.OK && worst < LEVEL.OK) return "partial";
  return LEVEL_STATUS[best];
}
const LEVEL_STATUS: readonly Status[] = ["none", "inspect", "break", "ok"];
const sectionStatus = ({ left, level, inLogic = 0, closed = 0 }: SectionState): Status =>
  !left ? "cleared" : inLogic && inLogic < closed ? "partial" : LEVEL_STATUS[level];

// ===========================================================================
// Panel
// パネル
// ===========================================================================

const STATUS_TEXT: Readonly<Record<Status, string>> = {
  ok: "available", break: "possible, but out of logic", partial: "partly in logic",
  inspect: "visible only", none: "out of reach", cleared: "cleared",
};

/** The panel moves between the plugin column and its own window, so it
 *  carries its stylesheet along and sizes itself by container query.
 *  パネルはプラグイン欄と専用ウィンドウの間を移動する。そのためスタイルシートを
 *  自分で持ち歩き、大きさはコンテナクエリで決める。 */
const CSS = `
.zt{container-type:inline-size;position:relative;background:#877373;color:#fff;
  font:12px/1.3 system-ui,sans-serif;user-select:none;-webkit-user-select:none}
.zt *{box-sizing:border-box}
.zt-main{display:grid;gap:4px;padding:4px}
.zt-group{background:#212121;box-shadow:0 1px 4px #0008}
.zt-head{background:#3e4b57;padding:3px 6px;font-weight:600;display:flex;gap:8px;align-items:center}
.zt-head span{flex:1}
.zt-head button{all:unset;cursor:pointer;padding:0 5px;border-radius:2px;background:#0004;font-weight:400}
.zt-head button:hover{background:#0008}
.zt-head button:focus-visible{outline:1px solid #fff}
.zt-items{display:flex;justify-content:center;gap:6px;padding:5px}
.zt-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:4px 3px}
.zt-side{display:flex;flex-direction:column;gap:4px}
.zt-icon{position:relative;width:36px;height:36px;cursor:pointer;display:flex;
  align-items:center;justify-content:center;text-align:center;font-size:9px;line-height:1;overflow:hidden}
.zt-icon img{position:absolute;inset:0;width:100%;height:100%;image-rendering:pixelated;pointer-events:none}
.zt-icon.mine::after{content:"";position:absolute;left:1px;bottom:1px;width:6px;height:6px;
  border-radius:50%;background:#ffc94d;box-shadow:0 0 2px 1px #000}
.zt-icon.low img{inset:auto 0 0 auto;width:76%;height:76%}
.zt-icon .big{font-size:17px;font-weight:700}
.zt-icon em{position:absolute;left:0;top:0;font:700 10px/1 system-ui,sans-serif;
  text-shadow:0 0 2px #000,0 0 2px #000,0 0 3px #000}
.zt-icon.dim>:first-child{filter:saturate(0) brightness(.5)}
.zt-icon b{position:absolute;right:1px;bottom:0;font-size:15px;text-shadow:0 0 2px #000,0 0 2px #000,0 0 3px #000}
.zt-dungeons{display:none}
.keysanity .zt-side{display:none}
.keysanity .zt-body{display:grid;grid-template-columns:1fr auto;align-items:start}
.keysanity .zt-items{padding:5px 2px 5px 5px}
.keysanity .zt-grid{flex:1;gap:6px 2px}
.keysanity .zt-grid .zt-icon{width:auto;height:auto;aspect-ratio:1}
.keysanity .zt-opts{grid-area:2/1;padding:0 4px 6px 8px}
.keysanity .zt-note{grid-area:3/1}
/* One row per dungeon; the first holds the two without prize or big key.
   ダンジョンごとに 1 行。最初の行には、報酬も大きなカギもない 2 つを入れる。 */
.keysanity .zt-dungeons{--k:20px;display:grid;grid-template-columns:auto auto;gap:3px 2px;
  grid-area:1/2/span 3;padding:5px 5px 5px 2px}
.zt-key{display:flex;align-items:center;gap:2px;font:600 11px/1 system-ui,sans-serif}
.zt-key:nth-child(n+3){grid-column:span 2}
.zt-key>span{width:20px}
.zt-key .zt-icon{width:var(--k);height:var(--k)}
.zt-key .zt-icon.small{width:36px}
.zt-key .small img{inset:calc(50% - 8px) auto auto 0;width:16px;height:16px}
.zt-key .small b{right:auto;left:15px;bottom:calc(50% - 6px);font-size:12px;line-height:1}
.zt-key em{display:none}
.zt-key .low img{inset:0;width:100%;height:100%} /* no label to make room for / ラベルがないので場所を空けなくてよい */
.keysanity .zt-grid em{left:auto;right:0;font-size:9px}
.keysanity:not(.compact) .zt-grid .big{font-size:11px}
.keysanity:not(.compact) .zt-grid em{font-size:8px}
.zt-key .zt-icon .big{font-size:11px}
.zt-opts{display:flex;gap:10px;align-items:center;padding:0 8px 6px;color:#bbb}
.zt-opts label{flex:1;display:flex;gap:5px;align-items:center;cursor:pointer}
.zt-note{padding:0 8px 6px;color:#ffc94d}
.zt-note:empty{display:none}
.zt-maps{display:grid;gap:4px;align-content:start}
.zt-map{position:relative;aspect-ratio:1;background:#2b3a2b;overflow:hidden}
.zt-map.dw{background:#3a3245}
.zt-map>img{position:absolute;inset:0;width:100%;height:100%;image-rendering:pixelated;pointer-events:none}
.zt-sq{position:absolute;width:3.7%;aspect-ratio:1;transform:translate(-50%,-50%);
  border:1.5px solid #000;cursor:pointer}
.zt-sq.big{width:5.4%;z-index:1}
.zt-sq:hover,.zt-sq.hot{outline:2px solid #fff;z-index:3}
.zt .ok{background:#0f0}.zt .break{background:#ff0}.zt .partial{background:#ff9200}
.zt .inspect{background:#2f9bff}.zt .none{background:#e01515}
.zt .cleared{background:#4a4a4a}
.zt-sq.cleared{opacity:.6}
.zt-pins{padding:4px;display:grid;gap:4px;grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}
.zt-pins:empty::after{content:"Click a square on the map to pin it here.";color:#999;padding:2px 4px}
.zt-card{background:#333;border-left:5px solid #000}
.zt-card h4{margin:0;padding:3px 6px;background:#0004;font-size:12px;display:flex;cursor:pointer}
.zt-card h4 span{flex:1}
.zt-secs{display:flex;flex-wrap:wrap;gap:4px 10px;padding:4px 6px}
.zt-sec{display:flex;flex-direction:column;align-items:center;gap:2px}
.zt-sec i{display:block;height:3px;width:100%}
.zt-tip{position:absolute;z-index:9;pointer-events:none;width:210px;box-shadow:0 2px 10px #000;display:none}
.zt-tip small{display:block;padding:0 6px 4px;color:#bbb}
/* Compact (phone): one tab at a time, filling the panel.
   コンパクト表示（スマートフォン）: タブを 1 つずつ、パネルいっぱいに表示する。 */
.zt-tabs{display:none}
.zt.compact{height:100%;container-type:size;overflow:hidden;background:#212121;
  -webkit-touch-callout:none;touch-action:manipulation}
.compact .zt-tabs{display:flex;height:34px}
.zt-tabs button{all:unset;flex:1;text-align:center;font-weight:600;background:#3e4b57;color:#cfd6dc}
.zt-tabs button.on{background:#212121;color:#fff}
.compact .zt-main{display:block;padding:0;height:calc(100% - 34px);overflow-y:auto}
.compact .zt-head{display:none}
.compact .zt-group{box-shadow:none}
.compact[data-tab=items] .zt-maps,.compact:not([data-tab=items]) .zt-col,
.compact[data-tab=lw] .zt-map.dw,.compact[data-tab=dw] .zt-map.lw{display:none}
.compact .zt-items{gap:4px;padding:4px;max-width:420px;margin:auto}
.compact .zt-grid{flex:7;gap:2px}
.compact .zt-side{flex:1;gap:2px}
.compact .zt-items .zt-icon{width:auto;height:auto;aspect-ratio:1}
.compact .zt-opts{padding:2px 8px}
.compact.keysanity .zt-grid{gap:4px 2px}
.compact.keysanity .zt-dungeons{--k:min(28px,(100cqh - 34px - 8px)/12 - 2px);gap:2px;padding:4px 4px 4px 0}
.compact .zt-key .zt-icon.small{width:42px}
.compact .zt-key .small b{left:17px;font-size:13px}
@container (max-width:359px){ /* too narrow side by side: dungeons go below / 横に並べるには狭いので、ダンジョンは下に置く */
  .compact.keysanity .zt-body{grid-template-columns:1fr}
  .compact.keysanity .zt-items{width:100%;box-sizing:border-box;padding:3px 4px}
  .compact.keysanity .zt-grid{gap:2px}
  .compact.keysanity .zt-grid .zt-icon{aspect-ratio:auto;height:30px}
  .compact.keysanity .zt-grid img{object-fit:contain}
  .compact.keysanity .zt-dungeons{--k:24px;grid-area:2/1;grid-template-columns:1fr 1fr;gap:1px 6px;padding:0 6px}
  .compact .zt-key:nth-child(n){grid-column:auto}
  .compact.keysanity .zt-opts{grid-area:3/1}
  .compact.keysanity .zt-note{grid-area:4/1}
}
.compact .zt-pins:empty{display:none}
.zt-opts button{all:unset;padding:5px 8px;background:#3e4b57;border-radius:3px;color:#fff}
.compact .zt-map{width:min(100cqw,100cqh - 34px);margin:auto;touch-action:manipulation}
.compact .zt-sq{width:5.2%;pointer-events:none}
.compact .zt-sq.big{width:7%}
.compact .zt-tip{pointer-events:auto}
.zt-tip footer{display:flex;align-items:center;padding:0 6px 6px;color:#bbb}
.zt-tip footer span{flex:1}
.zt-tip footer button{all:unset;padding:6px 10px;background:#3e4b57;border-radius:3px;color:#fff}
@container (min-width:700px){
  .zt-main{grid-template-columns:336px 1fr}
  .zt-col{display:flex;flex-direction:column;gap:4px}
  .zt-maps{grid-template-columns:repeat(auto-fit,minmax(340px,1fr))}
}`;



/** Picture → data URL. Each picture object is converted once.
 *  絵 → data URL。変換は絵のオブジェクトごとに 1 回だけ。 */
const urls = new WeakMap<Picture, string>();
function pictureUrl(pic: Picture): string {
  let url = urls.get(pic);
  if (!url) {
    const c = document.createElement("canvas");
    c.width = c.height = pic.size;
    c.getContext("2d")!.putImageData(new ImageData(pic.px, pic.size, pic.size), 0, 0);
    url = c.toDataURL();
    urls.set(pic, url);
  }
  return url;
}

/** A tile on the page. / ページ上のマス。 */
interface Tile {
  readonly el: HTMLElement;
  set(view: View): void;
}
/** A square on a map. `i` is its place in LOCATIONS.
 *  マップ上の四角。`i` は LOCATIONS での番号。 */
interface Square {
  readonly el: HTMLElement;
  readonly i: number;
  readonly world: World;
  readonly big: boolean;
}
type Timer = ReturnType<typeof setTimeout>;

/** The panel, and what it shows. There is a new one each time the plugin is
 *  switched on.
 *  パネルと、そこに表示する内容。プラグインを有効にするたびに新しく作られる。 */
class Tracker {
  private save: Uint8Array = new Uint8Array(SAVE_LEN);
  private rom = NO_ROM;
  private art: Partial<Record<string, Picture>> = {};
  private user = freshUser();
  private model = compute(this.save, this.rom, this.user);
  private live = false;

  private readonly root: HTMLElement;
  private readonly tiles = new Map<string, Tile>();
  private readonly squares: Square[] = [];
  private readonly mapImages: Readonly<Record<World, HTMLImageElement>>;
  private readonly advancedBox: HTMLInputElement;
  private readonly note: HTMLElement;
  private readonly pins: HTMLElement;
  private readonly tip: HTMLElement;
  /** Which location the tip shows. / ツールチップに表示している場所。 */
  private tipFor: number | undefined;
  /** Which layout the tiles are in; undefined: none yet.
   *  マスの今の並べ方。undefined なら、まだ並べていない。 */
  private keysanity: boolean | undefined;
  private readonly arrange: (keysanity: boolean) => void;

  private readonly popButton: HTMLElement;
  private popup: Window | null = null;
  private watch: Timer | undefined;

  // ---- building the DOM / DOM の組み立て ----------------------------------

  constructor(private readonly api: PluginApi) {
    const { el, panel, compact } = api.ui;
    const { div } = this;
    const group = (title: string, body: HTMLElement, ...buttons: HTMLElement[]) =>
      div("zt-group", div("zt-head", el("span", {}, title), ...buttons), body);

    // Items
    // アイテム
    const grid = div("zt-grid");
    for (const id of GRID.flat()) {
      const it = ITEMS.find((i) => i.id === id);
      const tile = this.icon();
      // What the right button changes: [key, by, lowest, highest].
      // 右クリックで変えるもの: [キー, 増減, 最小, 最大]。
      const [key, by, lo, hi]: [string, number, number, number] =
        !it ? [`${id}:kind`, 1, -1, 4]
        : it.medallion ? [`${id}:mark`, 1, 0, 3]
        : [id, -1, 0, it.max];
      this.onClick(tile.el, () => this.step(id, 1, 0, it?.max ?? 1), () => this.step(key, by, lo, hi));
      this.tiles.set(id, tile);
    }
    for (const id of ["gt_crystals", "ganon_crystals"]) {
      const tile = this.icon();
      this.onClick(tile.el, () => this.step(id, -1, 0, 7), () => this.step(id, 1, 0, 7));
      this.tiles.set(id, tile);
    }
    for (const k of KEYS) {
      for (const [key, max] of [[`${k.id}:keys`, k.small], [`${k.id}:bigkey`, k.big ? 1 : 0]] as const) {
        if (!max) continue;
        const tile = this.icon();
        this.onClick(tile.el, () => this.step(key, 1, 0, max), () => this.step(key, -1, 0, max));
        this.tiles.set(key, tile);
      }
    }
    // Which tile goes where; update() switches when the seed calls for it.
    // どのマスをどこに置くか。シードに応じて update()が切り替える。
    const side = div("zt-side"), dungeons = div("zt-dungeons");
    const at = (id: string | null) => (id !== null && this.tiles.get(id)?.el) || div("zt-icon"); // or a gap / なければ空きにする
    this.arrange = (keysanity) => {
      this.keysanity = keysanity;
      this.root.classList.toggle("keysanity", keysanity);
      grid.replaceChildren(...(keysanity ? KEY_GRID : GRID).flat().map(at));
      side.replaceChildren(...(keysanity ? [] : ["gt_crystals", "ganon_crystals"].map(at)));
      dungeons.replaceChildren(...(keysanity ? KEYS : []).map((k) => {
        const small = at(`${k.id}:keys`);
        small.classList.add("small");
        const row = div("zt-key", el("span", { title: k.name }, k.label));
        // Castle and tower have only small keys.
        // ハイラル城とアグニムの塔には、小さなカギしかない。
        row.append(...(k.big ? [at(k.id), small, at(`${k.id}:bigkey`)] : [small]));
        return row;
      }));
    };

    this.advancedBox = el("input", { type: "checkbox", checked: true });
    this.advancedBox.onchange = () => {
      this.user.advanced = this.advancedBox.checked;
      this.changed();
    };
    const label = el("label", { title: "The seed's “item placement” setting" },
      this.advancedBox, "Advanced item placement");
    this.note = div("zt-note");
    this.popButton = el("button", { title: "Open the tracker in its own window" }, "Pop out");
    this.popButton.onclick = () => this.popOut();
    const reset = el("button", { title: "Forget everything you clicked; keep auto-tracking" }, "Reset clicks");
    reset.onclick = () => {
      this.user = { ...freshUser(), seen: this.user.seen, advanced: this.user.advanced };
      this.changed();
    };
    const opts = div("zt-opts", label);
    if (compact) opts.append(reset); // the header it normally sits in is hidden
                                     // 普段このボタンがある見出しは隠れている
    const items = group("Items",
      div("zt-body", div("zt-items", grid, side), dungeons, opts, this.note),
      ...(compact ? [] : [reset, this.popButton]));

    // Maps. Their pictures are filled in from the ROM.
    // マップ。絵は ROM から読んだものを後で入れる。
    this.mapImages = { lw: el("img", { alt: "", hidden: true }), dw: el("img", { alt: "", hidden: true }) };
    const maps: Record<World, HTMLElement> = {
      lw: div("zt-map lw", this.mapImages.lw),
      dw: div("zt-map dw", this.mapImages.dw),
    };
    for (const [i, l] of LOCATIONS.entries()) {
      for (const [world, x, y] of l.at) {
        const sq = div("zt-sq");
        // Keep edge squares fully on the map.
        // 端にある四角もマップからはみ出さないようにする。
        const pct = (v: number) => Math.min(97.5, Math.max(2.5, (v / 2007) * 100));
        sq.style.left = `${pct(x)}%`;
        sq.style.top = `${pct(y)}%`;
        if (!compact) {
          this.onClick(sq, () => this.togglePin(l.name), () => this.toggleCleared(i));
          sq.onmouseenter = () => this.showTip(i, sq);
          sq.onmouseleave = () => this.hideTip();
        }
        this.squares.push({ el: sq, i, world, big: l.sections.some((s) => s.dungeon || s.prize) });
        maps[world].append(sq);
      }
    }

    this.pins = div("zt-pins");
    this.tip = div("zt-card zt-tip");
    const main = div("zt-main",
      div("zt-col", items, group("Pinned Locations", this.pins)),
      div("zt-maps", maps.lw, maps.dw));
    const tabs = div("zt-tabs");
    this.root = div(compact ? "zt compact" : "zt", el("style", {}, CSS), tabs, main, this.tip);
    if (compact) {
      // Squares are too small for fingers: the map takes the tap and picks
      // the nearest one, whose card then does what hover and clicks do.
      // 四角は指で押すには小さすぎる。そこで、タップはマップが受け取り、
      // いちばん近い四角を選ぶ。マウスを重ねたりクリックしたりする代わりは、
      // その四角のカードが務める。
      for (const world of ["lw", "dw"] as const) {
        this.onClick(maps[world],
          (e) => {
            const sq = this.nearest(world, e);
            if (sq && sq.i !== this.tipFor) this.showTip(sq.i, sq.el);
            else this.hideTip();
          },
          (e) => {
            const sq = this.nearest(world, e);
            if (sq) this.toggleCleared(sq.i);
          });
      }
      const buttons = ([["items", "Items"], ["lw", "Light World"], ["dw", "Dark World"]] as const).map(([id, text]) => {
        const button = el("button", {}, text);
        button.onclick = () => show(id);
        return { id, button };
      });
      const show = (tab: string) => {
        this.root.dataset.tab = tab;
        for (const { id, button } of buttons) button.className = id === tab ? "on" : "";
        this.hideTip();
      };
      tabs.append(...buttons.map(({ button }) => button));
      show("items");
    }
    panel.append(this.root);
    this.update();
  }

  private readonly div = (className: string, ...children: (Node | string)[]): HTMLElement =>
    this.api.ui.el("div", { className }, ...children);

  /** Left and right click, EmoTracker style. On touch, holding is the
   *  right click; done by timer because iOS sends no contextmenu event.
   *  左クリックと右クリック（EmoTracker と同じ操作）。タッチでは長押しが右
   *  クリックになる。iOS は contextmenu イベントを送らないので、タイマーで判定
   *  する。 */
  private onClick(node: HTMLElement, left: (e: MouseEvent) => void, right: (e: MouseEvent) => void): void {
    let timer: Timer | undefined, held = false, touch = false, from: PointerEvent | null = null;
    node.onpointerdown = (e) => {
      touch = e.pointerType === "touch";
      held = false;
      from = e;
      clearTimeout(timer);
      if (touch) timer = setTimeout(() => {
        held = true;
        right(e);
      }, 450);
    };
    node.onpointermove = (e) => {
      if (from && Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) > 10) clearTimeout(timer);
    };
    node.onpointerup = node.onpointercancel = node.onpointerleave = () => clearTimeout(timer);
    node.onclick = (e) => {
      if (!held) left(e);
      held = false;
    };
    node.oncontextmenu = (e) => {
      e.preventDefault();
      if (!touch) right(e); // Android also sends this for a hold / Android は長押しでもこれを送る
    };
  }

  /** The square closest to a tap, within a fingertip.
   *  タップした位置にいちばん近い四角。指先ほどの範囲内だけを探す。 */
  private nearest(world: World, e: MouseEvent): Square | null {
    let best: Square | null = null, reach = 24;
    for (const sq of this.squares) {
      if (sq.world !== world) continue;
      const r = sq.el.getBoundingClientRect();
      const d = Math.hypot(e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
      if (d < reach) {
        reach = d;
        best = sq;
      }
    }
    return best;
  }

  /** A tile: picture (or text), corner texts. set() only touches the DOM
   *  when something changed.
   *  マス。絵（または文字）と、隅の文字でできている。set()は、何かが変わった
   *  ときだけ DOM に触る。 */
  private icon(): Tile {
    const { el } = this.api.ui;
    const node = el("div", { className: "zt-icon" });
    let key = "", shown: Picture | undefined;
    return {
      el: node,
      set: ({ img, dim, low, tag, badge, title, text, mine }) => {
        const pic = img === undefined ? undefined : this.art[img];
        const k = [img, dim, tag, badge, title, text, mine].join("|");
        if (k === key && pic === shown) return;
        key = k;
        shown = pic;
        node.title = (title ?? "") + (mine ? " (set by you)" : "");
        node.classList.toggle("mine", !!mine);
        node.classList.toggle("dim", !!dim);
        node.classList.toggle("low", !!low);
        node.replaceChildren(pic
          ? el("img", { src: pictureUrl(pic), alt: "" })
          : el("span", { className: text && text.length <= 3 ? "big" : "" }, text ?? title ?? img ?? ""));
        if (tag && (pic || !low)) node.append(el("em", {}, tag)); // else the text says it
                                                                  // なければ本文の文字でわかる
        if (badge !== undefined) node.append(el("b", {}, String(badge)));
      },
    };
  }

  // ---- called by the plugin's hooks / プラグインのフックから呼ばれるもの ----

  romLoaded(): void {
    const { api } = this;
    this.save = new Uint8Array(SAVE_LEN);
    this.live = false;
    const read: Read = (a) => api.mem.read(a);
    this.rom = api.system() === "snes" ? decodeRom(read) : NO_ROM;
    this.art = (this.rom.valid && decodeArt(read)) || {};
    for (const world of ["lw", "dw"] as const) {
      const picture = this.art[world];
      const img = this.mapImages[world];
      img.hidden = !picture; // the tinted background remains / 色を付けた背景だけが残る
      if (picture) img.src = pictureUrl(picture);
    }
    this.user = { ...freshUser(), ...api.storage.get<Partial<AlttpUser>>(this.key()) };
    this.advancedBox.checked = this.user.advanced;
    this.update();
    this.poll(); // don't wait for a frame: the game may be paused
                 // フレームを待たない（ゲームが一時停止中かもしれない）
  }

  poll(): void {
    if (!this.rom.valid) return;
    const { mem } = this.api;
    // A real save has ≥ 3 hearts; that rejects zeroed RAM on power-up.
    // 本物のセーブデータならハートが 3 個以上ある。これで、電源投入直後の 0 で
    // 埋まった RAM を除外できる。
    const live = moduleInGame(mem.read(0x7e0010)) && mem.read(SAVE + 0x36c) >= 0x18;
    let dirty = live !== this.live;
    this.live = live;
    if (live) {
      const now = mem.readRange(SAVE, SAVE_LEN);
      if (now.some((v, i) => v !== this.save[i])) {
        this.save = now;
        dirty = true;
      }
      // Standing on the entrance screen shows you its medallion.
      // 入口の画面に立つと、必要なメダルが見える。
      if (mem.read(0x7e001b) === 0) {
        const at = [0x70, 0x47].indexOf(mem.read(0x7e008a));
        if (at >= 0 && !this.user.seen[at]) {
          this.user.seen[at] = true;
          this.persist();
          dirty = true;
        }
      }
    }
    if (dirty) this.update(); // otherwise the DOM is left alone / 変化がなければ DOM には触らない
  }

  close(): void {
    clearInterval(this.watch);
    this.popup?.close();
  }

  // ---- clicks / クリック --------------------------------------------------

  private key(): string {
    return `state:${this.api.romHash()}`;
  }
  private persist(): void {
    if (this.rom.valid) this.api.storage.set(this.key(), this.user);
  }
  /** After a click: remember it and redraw (works while paused too).
   *  クリックのあとに、内容を保存して描き直す（一時停止中でも動く）。 */
  private changed(): void {
    this.persist();
    this.update();
  }

  /** Advance a tile's value, wrapping within lo..hi.
   *  マスの値を進める。lo〜hi の範囲で折り返す。 */
  private step(key: string, by: number, lo: number, hi: number): void {
    const span = hi - lo + 1;
    const v = ((((this.model.val[key] + by - lo) % span) + span) % span) + lo;
    this.setTile(key, v);
    this.changed();
  }
  private setTile(key: string, v: number): void {
    const auto = this.model.auto[key];
    if (v === auto) delete this.user.tiles[key];
    else this.user.tiles[key] = { v, auto };
  }

  private togglePin(name: string): void {
    const at = this.user.pins.indexOf(name);
    if (at >= 0) this.user.pins.splice(at, 1);
    else this.user.pins.unshift(name);
    this.changed();
  }

  /** Right-click a square: clear it, or go back to auto-tracking it.
   *  四角を右クリックしたとき: クリア済みにするか、自動追跡に戻す。 */
  private toggleCleared(i: number): void {
    const { sections, status } = this.model.locations[i];
    for (const s of sections) {
      if (s.prize) {
        if (status !== "cleared" ? s.left : this.user.tiles[s.prize]) this.flipPrize(s.prize);
      } else if (status !== "cleared") this.user.sections[s.key] = 0;
      else delete this.user.sections[s.key];
    }
    this.changed();
  }
  private flipPrize(id: string): void {
    this.setTile(id, this.model.val[id] ? 0 : 1);
  }

  /** Click a chest in a card: one fewer left; right-click: one more.
   *  カードの宝箱をクリックすると残りが 1 つ減り、右クリックすると 1 つ増える。 */
  private stepSection(s: SectionState, by: number): void {
    if (s.prize) this.flipPrize(s.prize);
    else this.user.sections[s.key] = Math.min(s.total, Math.max(0, s.left + by));
    this.changed();
  }

  // ---- drawing / 描画 -----------------------------------------------------

  private update(): void {
    const m = (this.model = compute(this.save, this.rom, this.user));
    if (this.keysanity !== this.rom.keysanity) this.arrange(this.rom.keysanity);
    // Cleared places unpin themselves.
    // クリアした場所は、自動でピン留めを外す。
    this.user.pins = this.user.pins.filter((n) =>
      m.locations.some((l) => l.name === n && l.status !== "cleared"));

    const find = (name: string) => m.locations.find((l) => l.name === name)!;
    const done = (name: string) => find(name).status === "cleared";
    // Dot whatever a click has changed, so it can't pass for tracking.
    // クリックで変えたものには点を付け、自動追跡の結果と見分けられるように
    // する。
    const mine = (...keys: string[]) => keys.some((k) => m.val[k] !== m.auto[k]);
    const show = (id: string, view: View) => this.tiles.get(id)?.set(view);
    for (const it of ITEMS) {
      const view = it.view(m.val[it.id], m.val[`${it.id}:mark`], done, this.rom);
      show(it.id, { ...view, title: it.name,
        mine: mine(it.id, ...(it.medallion ? [`${it.id}:mark`] : [])) });
    }
    for (const d of DUNGEONS) {
      show(d.id, { ...this.prizeView(d), mine: mine(d.id, `${d.id}:kind`) });
    }
    for (const k of KEYS) {
      const small = `${k.id}:keys`, big = `${k.id}:bigkey`;
      const n = m.val[small];
      show(small, { img: "smallkey", dim: !n, badge: `${n}/${k.small}`, text: "key",
        title: `${k.name}: small keys found`, mine: mine(small) });
      show(big, { img: "bigkey", dim: !m.val[big], text: "BK",
        title: `${k.name}: big key`, mine: mine(big) });
    }
    show("gt_crystals", {
      img: "crystal", tag: "GT", low: true, badge: m.val.gt_crystals, title: "Crystals to enter Ganon's Tower", text: "GT",
      mine: mine("gt_crystals") });
    show("ganon_crystals", {
      img: "crystal", tag: "Ganon", low: true, badge: m.val.ganon_crystals, title: "Crystals to hurt Ganon", text: "Ganon",
      mine: mine("ganon_crystals") });

    for (const sq of this.squares) {
      sq.el.className = `zt-sq ${sq.big ? "big " : ""}${m.locations[sq.i].status}`;
    }
    this.pins.replaceChildren(...this.user.pins.map((n) => this.card(find(n))));
    this.fillTip();
    this.renderNote();
  }

  private prizeView(d: Dungeon): View {
    const kind = this.model.val[`${d.id}:kind`];
    const label = d.id.toUpperCase();
    return {
      img: ["crystal", "redcrystal", "bluependant", "greenpendant", "redpendant"][kind], // none if unknown
                                                                                         // 不明なら undefined
      low: true,
      tag: kind < 0 ? undefined : label,
      dim: !this.model.val[d.id],
      title: `${d.name}: ${["prize unknown", "crystal", "red crystal", "blue pendant", "green pendant", "red pendant"][kind + 1]}`,
      text: label,
    };
  }

  private renderNote(): void {
    this.note.textContent = !this.api.romHash() ? "Load an ALTTP randomizer seed to start tracking."
      : !this.rom.valid ? "This doesn't look like an ALTTP randomizer seed."
      : !this.live ? "Waiting for a save file to be loaded…" : "";
  }

  /** A location's name and its chests, as pinned or hovered. `corner` is what
   *  stands behind the name.
   *  場所の名前とその宝箱。ピン留めしたとき、またはマウスを重ねたときに表示
   *  する。`corner` は名前の後ろに置く文字。 */
  private card(l: LocationState, corner = "✕"): HTMLElement {
    const { el } = this.api.ui;
    const head = el("h4", { title: "Unpin" }, el("span", {}, l.name), corner);
    head.onclick = () => this.togglePin(l.name);
    const secs = this.div("zt-secs");
    for (const s of l.sections) {
      const icon = this.icon();
      const dungeon = DUNGEONS.find((d) => d.id === s.prize);
      if (dungeon) icon.set(this.prizeView(dungeon));
      else if (s.prize) icon.set({ text: "AGA", dim: !s.left, title: s.name });
      else {
        icon.set({ img: s.left ? "chest" : "openchest", title: s.name, text: s.left ? "▣" : "□",
          badge: s.total > 1 && s.left ? s.left : undefined });
      }
      this.onClick(icon.el, () => this.stepSection(s, -1), () => this.stepSection(s, 1));
      secs.append(this.div("zt-sec", el("span", {}, s.name), icon.el,
        el("i", { className: sectionStatus(s) }),
        ...(sectionStatus(s) === "partial" ? [el("small", {}, `${s.inLogic} of ${s.closed} in logic`)] : [])));
    }
    return this.div("zt-card", head, secs);
  }

  private showTip(i: number, square: HTMLElement): void {
    this.tipFor = i;
    this.fillTip();
    this.tip.style.display = "block";
    const r = this.root.getBoundingClientRect(), s = square.getBoundingClientRect();
    const w = this.tip.offsetWidth, h = this.tip.offsetHeight;
    const x = s.left - r.left + s.width / 2 - w / 2;
    const above = s.top - r.top - h - 6;
    this.tip.style.left = `${Math.max(2, Math.min(r.width - w - 2, x))}px`;
    // Above if it fits (below the tabs, on a phone), else below.
    // 入るなら上（スマートフォンではタブより下）、入らなければ下に出す。
    const top = this.api.ui.compact ? 34 : 0;
    const y = above > top ? above : s.bottom - r.top + 6;
    this.tip.style.top = `${this.api.ui.compact ? Math.max(top, Math.min(r.height - h - 2, y)) : y}px`;
  }
  private fillTip(): void {
    const i = this.tipFor;
    if (i === undefined) return;
    const { el, compact } = this.api.ui;
    const l = this.model.locations[i];
    if (!compact) {
      this.tip.replaceChildren(...this.card(l, "").childNodes, el("small", {}, STATUS_TEXT[l.status]));
      return;
    }
    const clear = el("button", {}, l.status === "cleared" ? "Undo" : "Clear");
    clear.onclick = () => this.toggleCleared(i);
    this.tip.replaceChildren(
      ...this.card(l, this.user.pins.includes(l.name) ? "Unpin" : "Pin").childNodes,
      el("footer", {}, el("span", {}, STATUS_TEXT[l.status]), clear),
    );
  }
  private hideTip(): void {
    this.tipFor = undefined;
    this.tip.style.display = "none";
  }

  /** Move the live panel into its own window, and back when it closes.
   *  動いているパネルを専用ウィンドウに移し、ウィンドウが閉じたら元に戻す。 */
  private popOut(): void {
    if (this.popup && !this.popup.closed) {
      this.popup.focus();
      return;
    }
    const w = window.open("", "alttp-tracker", "popup,width=1440,height=570");
    if (!w) {
      this.note.textContent = "The browser blocked the window: allow popups for this page.";
      return;
    }
    this.popup = w;
    w.document.title = "ALTTP Tracker";
    w.document.body.style.cssText = "margin:0;background:#877373";
    w.document.body.replaceChildren(this.root);
    this.popButton.style.display = "none";
    const home = this.api.ui.panel;
    // Poll rather than listen: this also catches the window being
    // reloaded, which throws its document (but not our panel) away.
    // イベントを待たず、定期的に調べる。こうすると、ウィンドウの再読み込みにも
    // 気づける。再読み込みではウィンドウの document が捨てられるが、パネルは
    // 残る。
    this.watch = setInterval(() => {
      if (!w.closed && w.document.contains(this.root)) return;
      clearInterval(this.watch);
      w.close();
      this.popup = null;
      this.popButton.style.display = "";
      home.append(this.root);
    }, 300);
    // Closing or reloading the emulator shouldn't leave a dead window.
    // エミュレーターを閉じたり再読み込みしたりしたとき、動かなくなった
    // ウィンドウを残さない。
    window.addEventListener("pagehide", () => w.close(), { once: true });
  }
}

export default {
  name: "ALTTP Tracker",
  description: "EmoTracker-style auto-tracker for the A Link to the Past randomizer",

  setup(api) {
    const tracker = new Tracker(api);
    api.onCleanup(() => tracker.close());
    return {
      onRomLoad: () => tracker.romLoaded(),
      onFrame() {
        if (api.frame() % 10 === 0) tracker.poll();
      },
      onStateLoad: () => tracker.poll(),
    };
  },
} satisfies Plugin;
