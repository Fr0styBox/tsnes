/**
 * What's on a memory card, as games see it. The card itself only knows
 * sectors of 8 KB (hw/card.ts). Games all use Nintendo's library, which gives
 * them this meaning. They call them BLOCKS:
 *
 *   0       header: who formatted the card, when, and its size
 *   1, 2    directory: 127 files of 64 bytes each, two copies
 *   3, 4    map: for each block the number of the one that follows it in its
 *           file, FFFF for the last one, 0 if it's free; two copies
 *   5...    files
 *
 * There are two copies because power may fail at any time. A change is
 * written over the older copy, with a higher number and a new checksum. If
 * that isn't completed, its checksum is wrong, and the other one still counts.
 *
 * The console's own menu could copy files between cards. We need the same, to
 * exchange them with Dolphin and other programs. They store a single file as
 * "GCI": its 64 bytes from the directory, then its blocks. A whole card is
 * stored as it is ("raw").
 *
 * Games don't need this file: they do all of that themselves, through the
 * card's commands. It's for the page, which makes new cards and shows, imports
 * and exports what is on them.
 */

import { CARD_ID_BYTES } from "./hw/settings";
import { isCardSize, SECTOR } from "./hw/card";

/** Blocks that aren't for files: the first five. */
const SYSTEM = 5;
/** Bytes per file in the directory, and how many files it can have. */
const ENTRY = 64;
const FILES = 127;
/** In the map: the file ends here. */
const LAST = 0xffff;
/** Where the number is that says which copy is newer, and the checksums. The
 *  map also has the number of free blocks, and the block that was given to a
 *  file last. */
const DIRECTORY_COUNT = 0x1ffa;
const DIRECTORY_SUM = 0x1ffc;
const MAP_COUNT = 4;
const MAP_FREE = 6;
const MAP_RECENT = 8;
const HEADER_SUM = 0x1fc;

/** In a file's entry in the directory. It begins with the game's ID. */
const NAME = 0x08; //   32 letters, with zeros at the end
const TIME = 0x28; //   seconds since 2000
const FIRST = 0x36; //  its first block; the map has the others
const LENGTH = 0x38; // in blocks

export interface CardFile {
  /** Its place in the directory. */
  index: number;
  /** The game and its publisher, "GALE01". */
  game: string;
  name: string;
  blocks: number;
  /** Seconds since 2000 when it was last changed. */
  time: number;
}

const viewOf = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** The sum of all 16-bit numbers and of their opposites, in 16 bits each.
 *  FFFF isn't used: it's what erased memory looks like. */
function sums(b: Uint8Array): [number, number] {
  const view = viewOf(b);
  let sum = 0;
  let inverse = 0;
  for (let i = 0; i < b.length; i += 2) {
    const v = view.getUint16(i);
    sum = (sum + v) & 0xffff;
    inverse = (inverse + (v ^ 0xffff)) & 0xffff;
  }
  return [sum === 0xffff ? 0 : sum, inverse === 0xffff ? 0 : inverse];
}

/** What a checksum covers, and where it is. */
type Part = { from: number; to: number; at: number };
const HEADER: Part = { from: 0, to: HEADER_SUM, at: HEADER_SUM };
const DIRECTORY: Part = { from: 0, to: DIRECTORY_SUM, at: DIRECTORY_SUM };
const MAP: Part = { from: 4, to: SECTOR, at: 0 };

/** Write the checksum. */
function seal(block: Uint8Array, { from, to, at }: Part): void {
  const [sum, inverse] = sums(block.subarray(from, to));
  viewOf(block).setUint16(at, sum);
  viewOf(block).setUint16(at + 2, inverse);
}
/** Is the checksum right? */
function isSealed(block: Uint8Array, { from, to, at }: Part): boolean {
  const [sum, inverse] = sums(block.subarray(from, to));
  return viewOf(block).getUint16(at) === sum && viewOf(block).getUint16(at + 2) === inverse;
}

const blockOf = (card: Uint8Array, n: number): Uint8Array => card.subarray(n * SECTOR, (n + 1) * SECTOR);

// ---- the header ----------------------------------------------------------------------

/**
 * The header has the 12 bytes that identify a card, but not openly: numbers
 * are added that follow from the time it was formatted. The library compares
 * them with what unlocking the card has told it. That's how it notices a card
 * whose contents were copied from another one.
 *
 * The numbers come from the random numbers of C's old standard library: each is
 * the one before * 1103515245 + 12345, without its lowest 16 bits. `use` is
 * called with each number for the 12 bytes.
 */
function disguise(time: bigint, use: (i: number, add: number) => void): void {
  let r = time;
  const next = (): bigint => BigInt.asIntN(64, r * 1103515245n + 12345n) >> 16n;
  for (let i = 0; i < CARD_ID_BYTES; i++) {
    r = next();
    use(i, Number(r & 0xffn));
    r = next() & 0x7fffn;
  }
}

/** Which card is this? Zeros if it isn't formatted. */
export function cardId(card: Uint8Array): Uint8Array {
  const id = new Uint8Array(CARD_ID_BYTES);
  if (isSealed(blockOf(card, 0), HEADER)) disguise(viewOf(card).getBigInt64(12), (i, add) => (id[i] = card[i] - add));
  return id;
}

/** A new card, formatted, so that games needn't ask whether they should.
 *  `time` is in seconds since 2000. */
export function newCard(bytes: number, id: Uint8Array, time: number): Uint8Array {
  if (!isCardSize(bytes)) throw new Error("no memory card has this size");
  const card = new Uint8Array(bytes).fill(0xff); // like erased flash memory
  const header = blockOf(card, 0);
  header.fill(0, 0, 0x26);
  // In ticks, a 12th of the processor's clock.
  const ticks = BigInt(Math.floor(time)) * 40_500_000n;
  viewOf(header).setBigInt64(12, ticks);
  disguise(ticks, (i, add) => (header[i] = id[i] + add));
  viewOf(header).setUint16(0x22, bytes / 0x20000); // its size in megabits
  seal(header, HEADER);
  for (const copy of [0, 1]) {
    const directory = blockOf(card, 1 + copy);
    viewOf(directory).setUint16(DIRECTORY_COUNT, copy);
    seal(directory, DIRECTORY);
    const map = blockOf(card, 3 + copy);
    map.fill(0);
    viewOf(map).setUint16(MAP_COUNT, copy);
    viewOf(map).setUint16(MAP_FREE, bytes / SECTOR - SYSTEM);
    viewOf(map).setUint16(MAP_RECENT, SYSTEM - 1);
    seal(map, MAP);
  }
  return card;
}

// ---- files -------------------------------------------------------------------------

/** Of two copies, the one that counts. */
function current(card: Uint8Array, first: number, part: Part, count: number): Uint8Array {
  const copies = [blockOf(card, first), blockOf(card, first + 1)].filter((b) => isSealed(b, part));
  if (!copies.length) throw new Error("this memory card is damaged or not formatted");
  // The numbers are signed, and may wrap around.
  const number = (b: Uint8Array): number => viewOf(b).getInt16(count);
  return copies.length === 2 && ((number(copies[1]) - number(copies[0])) << 16) >> 16 > 0 ? copies[1] : copies[0];
}
const directoryOf = (card: Uint8Array): Uint8Array => current(card, 1, DIRECTORY, DIRECTORY_COUNT);
const mapOf = (card: Uint8Array): Uint8Array => current(card, 3, MAP, MAP_COUNT);

/** Write both copies, so that no old one is left to go back to. (Games write
 *  one at a time. Here, the power can't fail halfway.) */
function replace(card: Uint8Array, first: number, part: Part, count: number, block: Uint8Array): void {
  for (const copy of [0, 1]) {
    viewOf(block).setInt16(count, viewOf(block).getInt16(count) + 1);
    seal(block, part);
    blockOf(card, first + copy).set(block);
  }
}

/** An entry that was never used, or erased, is all ones. */
const isUsed = (entry: Uint8Array): boolean => entry[0] !== 0xff;
const entryOf = (directory: Uint8Array, i: number): Uint8Array => directory.subarray(ENTRY * i, ENTRY * (i + 1));

/** Texts end with a 0, unless they fill their whole space. */
function text(b: Uint8Array): string {
  const end = b.indexOf(0);
  return String.fromCharCode(...(end < 0 ? b : b.subarray(0, end)));
}

function describe(entry: Uint8Array, index: number): CardFile {
  const view = viewOf(entry);
  return {
    index, game: text(entry.subarray(0, 6)), name: text(entry.subarray(NAME, TIME)), blocks: view.getUint16(LENGTH), time: view.getUint32(TIME),
  };
}

/** Is this a whole card? */
export function isCard(bytes: Uint8Array): boolean {
  if (!isCardSize(bytes.length) || !isSealed(blockOf(bytes, 0), HEADER)) return false;
  try {
    return Boolean(directoryOf(bytes) && mapOf(bytes));
  } catch {
    return false;
  }
}

/** Is this one file, as GCI? */
export function isGci(bytes: Uint8Array): boolean {
  if (bytes.length < ENTRY + SECTOR || !isUsed(bytes)) return false;
  return bytes.length === ENTRY + SECTOR * viewOf(bytes).getUint16(LENGTH);
}

/** What's on the card, in the order of its directory. */
export function files(card: Uint8Array): CardFile[] {
  const directory = directoryOf(card);
  const list: CardFile[] = [];
  for (let i = 0; i < FILES; i++) if (isUsed(entryOf(directory, i))) list.push(describe(entryOf(directory, i), i));
  return list;
}

/** The numbers of a file's blocks, in order. The card may come from anywhere, so
 *  this doesn't trust it: a chain could go round in circles, or lead out of
 *  the card. */
function chain(map: Uint8Array, first: number, length: number): number[] {
  const blocks: number[] = [];
  const view = viewOf(map);
  const seen = new Set<number>();
  for (let n = first; n !== LAST && blocks.length < length; n = view.getUint16(2 * n)) {
    if (n < SYSTEM || n >= SECTOR / 2 || seen.has(n)) throw new Error("this memory card is damaged");
    seen.add(n);
    blocks.push(n);
  }
  if (blocks.length !== length) throw new Error("this memory card is damaged");
  return blocks;
}

/** Copy a file from the card, as GCI. */
export function takeFile(card: Uint8Array, index: number): Uint8Array {
  const entry = entryOf(directoryOf(card), index);
  if (!isUsed(entry)) throw new Error("there is no such file");
  const view = viewOf(entry);
  const blocks = chain(mapOf(card), view.getUint16(FIRST), view.getUint16(LENGTH));
  const out = new Uint8Array(ENTRY + SECTOR * blocks.length);
  out.set(entry);
  blocks.forEach((n, i) => out.set(blockOf(card, n), ENTRY + SECTOR * i));
  return out;
}

/** Copy a file, as GCI, to the card. One of the same game and name is
 *  replaced. If it doesn't fit, the card stays as it is. */
export function putFile(card: Uint8Array, gci: Uint8Array): CardFile {
  if (!isGci(gci)) throw new Error("this isn't a GameCube save");
  // Work on copies until it's certain that it fits.
  const directory = directoryOf(card).slice();
  const map = mapOf(card).slice();
  const view = viewOf(map);
  const same = (entry: Uint8Array): boolean =>
    isUsed(entry) && entry.subarray(0, 6).every((b, i) => b === gci[i]) && text(entry.subarray(NAME, TIME)) === text(gci.subarray(NAME, TIME));
  // Its place in the directory: that of the old one, whose blocks become free,
  // or else the first that isn't used.
  let index = -1;
  for (let i = 0; i < FILES; i++) {
    const entry = entryOf(directory, i);
    if (same(entry)) {
      const old = viewOf(entry);
      for (const n of chain(map, old.getUint16(FIRST), old.getUint16(LENGTH))) view.setUint16(2 * n, 0);
      index = i;
      break;
    }
    if (index < 0 && !isUsed(entry)) index = i;
  }
  // Take the first blocks that are free, wherever they are.
  const need = (gci.length - ENTRY) / SECTOR;
  const total = card.length / SECTOR;
  const free: number[] = [];
  let left = 0;
  for (let n = SYSTEM; n < total; n++) {
    if (view.getUint16(2 * n) !== 0) continue;
    if (free.length < need) free.push(n);
    else left++;
  }
  if (index < 0 || free.length < need) throw new Error("there isn't enough space on the memory card");
  // Fill them, and have each point to the next one in the map.
  free.forEach((n, i) => {
    view.setUint16(2 * n, free[i + 1] ?? LAST);
    blockOf(card, n).set(gci.subarray(ENTRY + SECTOR * i, ENTRY + SECTOR * (i + 1)));
  });
  view.setUint16(MAP_FREE, left);
  view.setUint16(MAP_RECENT, free[need - 1]);
  const entry = entryOf(directory, index);
  entry.set(gci.subarray(0, ENTRY));
  viewOf(entry).setUint16(FIRST, free[0]);
  replace(card, 1, DIRECTORY, DIRECTORY_COUNT, directory);
  replace(card, 3, MAP, MAP_COUNT, map);
  return describe(entry, index);
}
