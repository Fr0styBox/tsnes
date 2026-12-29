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
 *
 * ゲームから見たメモリーカードの中身。カード自体が知っているのは 8 KB のセクタ
 * だけ（hw/card.ts）。どのゲームも任天堂のライブラリを使っていて、それがセクタ
 * に次の意味を持たせる。ゲームでは、セクタをブロックと呼ぶ。
 *
 *   0       ヘッダ: カードをいつ誰が初期化したかと、容量
 *   1, 2    ディレクトリ: 1 件 64 バイトで 127 ファイル分。コピーが 2 つある
 *   3, 4    マップ: 各ブロックについて、ファイルの中で次に来るブロックの番号。
 *           最後のブロックなら FFFF、空きなら 0。コピーが 2 つある
 *   5...    ファイル
 *
 * コピーが 2 つあるのは、いつ電源が切れるか分からないため。変更は古いほうの
 * コピーに上書きし、より大きい番号と新しいチェックサムを付ける。書き込みが途中
 * で終わるとチェックサムが合わないので、もう一方のコピーが有効なまま残る。
 *
 * 本体のメニューには、カードの間でファイルをコピーする機能があった。ここでも、
 * Dolphin などのプログラムとファイルをやり取りするために、同じ機能が要る。
 * それらのプログラムは、1 つのファイルを「GCI」という形式で保存する。
 * ディレクトリにある 64 バイトの後に、ファイルのブロックを並べたもの。カード
 * 全体は、そのままの形（"raw"）で保存する。
 *
 * ゲームがこのソースファイルの機能を使うことはない。ゲームは、カードのコマンド
 * を通して、これらをすべて自分でこなす。使うのはページのほうで、新しいカードを
 * 作り、カードにあるファイルの表示、インポート、エクスポートをする。
 */

import { CARD_ID_BYTES } from "./hw/settings";
import { isCardSize, SECTOR } from "./hw/card";

/** Blocks that aren't for files: the first five.
 *  ファイル用ではないブロック。先頭の 5 個。 */
const SYSTEM = 5;
/** Bytes per file in the directory, and how many files it can have.
 *  ディレクトリでの 1 ファイル分のバイト数と、登録できるファイルの数。 */
const ENTRY = 64;
const FILES = 127;
/** In the map: the file ends here. / マップの値: ファイルはここで終わり。 */
const LAST = 0xffff;
/** Where the number is that says which copy is newer, and the checksums. The
 *  map also has the number of free blocks, and the block that was given to a
 *  file last.
 *  どちらのコピーが新しいかを示す番号と、チェックサムの位置。マップには、空き
 *  ブロックの数と、最後にファイルに割り当てたブロックの番号もある。 */
const DIRECTORY_COUNT = 0x1ffa;
const DIRECTORY_SUM = 0x1ffc;
const MAP_COUNT = 4;
const MAP_FREE = 6;
const MAP_RECENT = 8;
const HEADER_SUM = 0x1fc;

/** In a file's entry in the directory. It begins with the game's ID.
 *  ディレクトリの中の、1 つのファイルの項目。先頭にはゲームの ID がある。 */
const NAME = 0x08; //   32 letters, with zeros at the end / 32 文字、余りは 0 で埋める
const TIME = 0x28; //   seconds since 2000 / 2000 年からの秒数
const FIRST = 0x36; //  its first block; the map has the others / 最初のブロック。残りはマップにある
const LENGTH = 0x38; // in blocks / 単位はブロック

export interface CardFile {
  /** Its place in the directory. / ディレクトリの中での位置。 */
  index: number;
  /** The game and its publisher, "GALE01". / ゲームと発売元。"GALE01" など。 */
  game: string;
  name: string;
  blocks: number;
  /** Seconds since 2000 when it was last changed.
   *  最後に変更された時刻。2000 年からの秒数。 */
  time: number;
}

const viewOf = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** The sum of all 16-bit numbers and of their opposites, in 16 bits each.
 *  FFFF isn't used: it's what erased memory looks like.
 *  16 ビットの数値すべての合計と、それぞれのビットを反転した値の合計。どちらも
 *  16 ビット。FFFF は消去済みのメモリと見分けがつかないので使わない。 */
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

/** What a checksum covers, and where it is.
 *  チェックサムの対象になる範囲と、その置き場所。 */
type Part = { from: number; to: number; at: number };
const HEADER: Part = { from: 0, to: HEADER_SUM, at: HEADER_SUM };
const DIRECTORY: Part = { from: 0, to: DIRECTORY_SUM, at: DIRECTORY_SUM };
const MAP: Part = { from: 4, to: SECTOR, at: 0 };

/** Write the checksum. / チェックサムを書き込む。 */
function seal(block: Uint8Array, { from, to, at }: Part): void {
  const [sum, inverse] = sums(block.subarray(from, to));
  viewOf(block).setUint16(at, sum);
  viewOf(block).setUint16(at + 2, inverse);
}
/** Is the checksum right? / チェックサムは正しいか。 */
function isSealed(block: Uint8Array, { from, to, at }: Part): boolean {
  const [sum, inverse] = sums(block.subarray(from, to));
  return viewOf(block).getUint16(at) === sum && viewOf(block).getUint16(at + 2) === inverse;
}

const blockOf = (card: Uint8Array, n: number): Uint8Array => card.subarray(n * SECTOR, (n + 1) * SECTOR);

// ---- the header / ヘッダ -------------------------------------------------------------

/**
 * The header has the 12 bytes that identify a card, but not openly: numbers
 * are added that follow from the time it was formatted. The library compares
 * them with what unlocking the card has told it. That's how it notices a card
 * whose contents were copied from another one.
 *
 * The numbers come from the random numbers of C's old standard library: each is
 * the one before * 1103515245 + 12345, without its lowest 16 bits. `use` is
 * called with each number for the 12 bytes.
 *
 * ヘッダには、カードを識別する 12 バイトがある。ただし、そのままの値ではなく、
 * 初期化した時刻から決まる数を足してある。ライブラリは、これをカードのロックを
 * 解除したときに得た値と比べる。中身を別のカードからコピーしたカードは、
 * こうして見つかる。
 *
 * 足す数は、C 言語の古い標準ライブラリの乱数から作る。1 つ前の数 * 1103515245 +
 * 12345 を計算し、下位 16 ビットを捨てたものが次の数になる。`use` は、12 バイト
 * のそれぞれについて、足す数を渡して呼ばれる。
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

/** Which card is this? Zeros if it isn't formatted.
 *  どのカードか。初期化されていなければ、すべて 0。 */
export function cardId(card: Uint8Array): Uint8Array {
  const id = new Uint8Array(CARD_ID_BYTES);
  if (isSealed(blockOf(card, 0), HEADER)) disguise(viewOf(card).getBigInt64(12), (i, add) => (id[i] = card[i] - add));
  return id;
}

/** A new card, formatted, so that games needn't ask whether they should.
 *  `time` is in seconds since 2000.
 *  初期化済みの新しいカードを作る。これなら、初期化するかどうかをゲームに聞かれ
 *  ずに済む。`time` は 2000 年からの秒数。 */
export function newCard(bytes: number, id: Uint8Array, time: number): Uint8Array {
  if (!isCardSize(bytes)) throw new Error("no memory card has this size");
  const card = new Uint8Array(bytes).fill(0xff); // like erased flash memory / 消去したフラッシュメモリと同じ
  const header = blockOf(card, 0);
  header.fill(0, 0, 0x26);
  // In ticks, a 12th of the processor's clock.
  // 単位はティック。プロセッサのクロックの 12 分の 1 の速さで進む。
  const ticks = BigInt(Math.floor(time)) * 40_500_000n;
  viewOf(header).setBigInt64(12, ticks);
  disguise(ticks, (i, add) => (header[i] = id[i] + add));
  viewOf(header).setUint16(0x22, bytes / 0x20000); // its size in megabits / 容量（メガビット）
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

// ---- files / ファイル --------------------------------------------------------------

/** Of two copies, the one that counts. / 2 つのコピーのうち、有効なほう。 */
function current(card: Uint8Array, first: number, part: Part, count: number): Uint8Array {
  const copies = [blockOf(card, first), blockOf(card, first + 1)].filter((b) => isSealed(b, part));
  if (!copies.length) throw new Error("this memory card is damaged or not formatted");
  // The numbers are signed, and may wrap around.
  // 番号は符号付きで、折り返すことがある。
  const number = (b: Uint8Array): number => viewOf(b).getInt16(count);
  return copies.length === 2 && ((number(copies[1]) - number(copies[0])) << 16) >> 16 > 0 ? copies[1] : copies[0];
}
const directoryOf = (card: Uint8Array): Uint8Array => current(card, 1, DIRECTORY, DIRECTORY_COUNT);
const mapOf = (card: Uint8Array): Uint8Array => current(card, 3, MAP, MAP_COUNT);

/** Write both copies, so that no old one is left to go back to. (Games write
 *  one at a time. Here, the power can't fail halfway.)
 *  両方のコピーに書き込み、以前の状態に戻る古いコピーを残さない。（ゲームは 1
 *  つずつ書く。ここでは、途中で電源が切れることはない。） */
function replace(card: Uint8Array, first: number, part: Part, count: number, block: Uint8Array): void {
  for (const copy of [0, 1]) {
    viewOf(block).setInt16(count, viewOf(block).getInt16(count) + 1);
    seal(block, part);
    blockOf(card, first + copy).set(block);
  }
}

/** An entry that was never used, or erased, is all ones.
 *  一度も使われていない項目と消去された項目は、すべてのビットが 1 になって
 *  いる。 */
const isUsed = (entry: Uint8Array): boolean => entry[0] !== 0xff;
const entryOf = (directory: Uint8Array, i: number): Uint8Array => directory.subarray(ENTRY * i, ENTRY * (i + 1));

/** Texts end with a 0, unless they fill their whole space.
 *  文字列は 0 で終わる。ただし、領域をいっぱいに使っている場合は 0 がない。 */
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

/** Is this a whole card? / カード全体のデータか。 */
export function isCard(bytes: Uint8Array): boolean {
  if (!isCardSize(bytes.length) || !isSealed(blockOf(bytes, 0), HEADER)) return false;
  try {
    return Boolean(directoryOf(bytes) && mapOf(bytes));
  } catch {
    return false;
  }
}

/** Is this one file, as GCI? / GCI 形式の、1 つのファイルか。 */
export function isGci(bytes: Uint8Array): boolean {
  if (bytes.length < ENTRY + SECTOR || !isUsed(bytes)) return false;
  return bytes.length === ENTRY + SECTOR * viewOf(bytes).getUint16(LENGTH);
}

/** What's on the card, in the order of its directory.
 *  カードにあるファイル。ディレクトリの順に並べる。 */
export function files(card: Uint8Array): CardFile[] {
  const directory = directoryOf(card);
  const list: CardFile[] = [];
  for (let i = 0; i < FILES; i++) if (isUsed(entryOf(directory, i))) list.push(describe(entryOf(directory, i), i));
  return list;
}

/** The numbers of a file's blocks, in order. The card may come from anywhere, so
 *  this doesn't trust it: a chain could go round in circles, or lead out of
 *  the card.
 *  ファイルのブロックの番号を順に返す。カードがどこから来たものか分からない
 *  ので、中身を信用しない。つながりが輪になっていたり、カードの外を指していたり
 *  するかもしれない。 */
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

/** Copy a file from the card, as GCI. / カードのファイルを、GCI 形式でコピーして返す。 */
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
 *  replaced. If it doesn't fit, the card stays as it is.
 *  GCI 形式のファイルをカードにコピーする。同じゲームの同じ名前のファイルは
 *  置き換える。入りきらなければ、カードは元のまま変わらない。 */
export function putFile(card: Uint8Array, gci: Uint8Array): CardFile {
  if (!isGci(gci)) throw new Error("this isn't a GameCube save");
  // Work on copies until it's certain that it fits.
  // 入りきると分かるまでは、コピーのほうで作業する。
  const directory = directoryOf(card).slice();
  const map = mapOf(card).slice();
  const view = viewOf(map);
  const same = (entry: Uint8Array): boolean =>
    isUsed(entry) && entry.subarray(0, 6).every((b, i) => b === gci[i]) && text(entry.subarray(NAME, TIME)) === text(gci.subarray(NAME, TIME));
  // Its place in the directory: that of the old one, whose blocks become free,
  // or else the first that isn't used.
  // ディレクトリの中での位置。古いファイルがあればその位置を使い、そのブロック
  // は空きにする。なければ、最初の未使用の位置を使う。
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
  // 空いているブロックを、場所に関係なく先頭から順に取る。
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
  // ブロックにデータを入れ、マップで次のブロックを指すようにする。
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
