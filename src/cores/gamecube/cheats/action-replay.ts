/**
 * Action Replay codes. That was a disc by Datel, to be started before the game.
 * It hooks itself into the game's program, and from then on it goes through a
 * list of codes once per picture. A code is two words of 32 bits. The first says
 * what to do and where:
 *
 *     bits   31..30   29..27      26..25              24..0
 *            group    condition   size of the value   address (from 0x80000000)
 *
 *   size       0: 8 bits, 1: 16 bits, 2: 32 bits, 3: a float
 *   condition  0: none, change something. Which way, the group says:
 *       group 0   write the value, several times in a row if there are bits
 *                 left for a number. 02001000 0003ABCD: 4 times ABCD
 *       group 1   the same through a pointer: at the address is another one,
 *                 and the bits left say how far behind it to write
 *       group 2   add the value to what is there
 *       group 3   a master code, see below
 *   condition  1 to 7: compare what is there with the value. If it isn't =, !=,
 *              < or > (both with a sign), < or > (without), or has none of the
 *              value's bits, then leave out what the group says:
 *       group 0   the next line
 *       group 1   the next two lines
 *       group 2   all lines until 00000000 40000000
 *       group 3   all lines until the end
 *
 * If the first word is 0, the second one is a command: the end of the condition
 * just mentioned, the end of the code, or something that needs another line:
 *
 *   00000000 8rrrrrrr  VVVVVVVV XXCCYYYY   Write the value V to the address r
 *            C times, with the address going up by Y values and the value by X
 *            each time. The size is in r, as above.
 *   00000000 86rrrrrr  SSSSSSSS PP00NNNN   Copy N bytes from S to r. If P isn't
 *            0, these are the addresses of pointers.
 *
 * == How they are published ==
 *
 * The disc only accepts codes that are encrypted, like G12C-TMX0-WRT5C. That's
 * a number with 32 digits (I, L, O and S are missing, as they can be mistaken
 * for others): 13 digits of 5 bits are the two words, and a bit that makes
 * mistakes in typing noticeable. The cipher is DES (des.ts), with the same key
 * for all codes. The first line isn't a code itself: it says which game and
 * which cheat this is, and has a checksum over all lines.
 *
 * Every game also has a "master code", marked (M). It tells the disc at which
 * place of this game's program it can hook itself in. Nothing has to be hooked
 * in here, so it isn't needed.
 *
 * Action Replay のコード。Action Replay は Datel 社の製品で、ゲームより先に起動するディ
 * スク。ゲームのプログラムに入り込み、それ以降、1 フレームに 1 回、コードの一覧を順に実
 * 行する。コードは 32 ビットのワード 2 つからなり、最初のワードが、何をどこに対して行う
 * かを表す。
 *
 *     ビット  31..30      29..27  26..25      24..0
 *             グループ    条件    値の大きさ  アドレス（0x80000000 からの位置）
 *
 *   大きさ  0: 8 ビット、1: 16 ビット、2: 32 ビット、3: 浮動小数点数
 *   条件    0: 条件なし。何かを変える。変え方はグループで決まる
 *       グループ 0   値を書き込む。ビットが余っていれば回数を表し、続けて書き込む。
 *                    02001000 0003ABCD なら、ABCD を 4 回
 *       グループ 1   ポインタを通して書き込む。アドレスには別のアドレスが入っていて、余
 *                    ったビットは、その何個後ろに書き込むかを表す
 *       グループ 2   そこにある値に足す
 *       グループ 3   マスターコード。下を参照
 *   条件    1〜7: そこにある値と比べる。順に、等しい、等しくない、小さい、大きい（ここ
 *           までの 2 つは符号付き）、小さい、大きい（符号なし）、共通のビットがある。成
 *           り立たなければ、グループの示す範囲を飛ばす
 *       グループ 0   次の 1 行
 *       グループ 1   次の 2 行
 *       グループ 2   00000000 40000000 までのすべての行
 *       グループ 3   最後までのすべての行
 *
 * 最初のワードが 0 なら、2 つ目のワードはコマンドになる。いま述べた条件の終わり、コード
 * の終わり、または、もう 1 行を必要とする次の 2 つがある。
 *
 *   00000000 8rrrrrrr  VVVVVVVV XXCCYYYY   値 V を、アドレス r から C 回書き込む。1 回
 *            ごとに、アドレスは値 Y 個分、値は X だけ増える。大きさは、上と同じ形で r
 *            に入っている
 *   00000000 86rrrrrr  SSSSSSSS PP00NNNN   S から r へ N バイトをコピーする。P が 0 で
 *            なければ、どちらもポインタの入っているアドレス
 *
 * == 公開されている形 ==
 *
 * ディスクが受け付けるのは、G12C-TMX0-WRT5C のように暗号化されたコードだけ。これは 32
 * 種類の数字を使う数で（I、L、O、S は、ほかと間違えやすいので使わない）、5 ビットの数字
 * 13 個が、2 つのワードと、入力ミスを見つけるための 1 ビットになる。暗号は DES（des.ts）
 * で、鍵はどのコードでも同じ。最初の行はコードそのものではなく、どのゲームのどのチートか
 * を示し、全部の行のチェックサムも含む。
 *
 * どのゲームにも、(M) の付いた「マスターコード」がある。これは、そのゲームのプログラムの
 * どこに入り込めばよいかを、ディスクに教えるもの。ここでは入り込む必要がないので、マスタ
 * ーコードは要らない。
 */

import type { CheatMemory, Size } from "./cheats";
import { decryptBlock } from "./des";

const DIGITS = "0123456789ABCDEFGHJKMNPQRTUVWXYZ";
/** The key that all codes are encrypted with.
 *  すべてのコードの暗号化に使われている鍵。 */
const KEY = [0x34, 0x1c, 0x84, 0x9e, 0xfd, 0xa4, 0xb6, 0x7b];

/** A checksum (CRC-16, with the polynomial 0x1021 and the lowest bit first) of
 *  words whose lowest byte comes first.
 *  チェックサム。多項式 0x1021 の CRC-16 で、最下位ビットから処理する。ワードは下位のバイ
 *  トが先。 */
function checksum(words: readonly number[]): number {
  let crc = 0;
  for (const word of words) {
    for (let i = 0; i < 32; i++) {
      const bit = (crc ^ (word >>> i)) & 1;
      crc = (crc >> 1) ^ (bit ? 0x8408 : 0); // 0x1021, read backwards / 0x1021 を逆から読んだ値
    }
  }
  return crc;
}

/** One line, from "G12C-TMX0-WRT5C" to its two words.
 *  1 行を、"G12C-TMX0-WRT5C" のような形から 2 つのワードにする。 */
function decryptLine(line: string): [number, number] {
  const digits = [...line].map((c) => DIGITS.indexOf(c));
  if (digits.includes(-1)) throw new Error(`${line} isn't an Action Replay code: I, L, O and S don't occur in them`);
  const bits = digits.flatMap((digit) => [16, 8, 4, 2, 1].map((bit) => (digit & bit ? 1 : 0)));
  // All 65 bits together have an even number of ones.
  // 65 ビット全体で、1 の個数は偶数になる。
  if (bits.reduce((sum: number, bit) => sum ^ bit, 0)) throw new Error(`there is a mistake in the line ${line}`);
  // Both words have their lowest byte first, before and after.
  // 復号の前も後も、2 つのワードは下位のバイトから並ぶ。
  const block = new DataView(new ArrayBuffer(8));
  for (const at of [0, 4]) {
    block.setUint32(at, bits.slice(8 * at, 8 * at + 32).reduce((word: number, bit) => 2 * word + bit, 0), true);
  }
  const plain = new DataView(decryptBlock(new Uint8Array(block.buffer), KEY).buffer);
  return [plain.getUint32(0, true), plain.getUint32(4, true)];
}

/** Decrypt the lines of a cheat. The first one, about the game, isn't in the result.
 *  チートの各行を復号する。ゲームについての最初の行は、結果に含まれない。 */
export function decryptActionReplay(lines: readonly string[]): number[] {
  const words = lines.flatMap(decryptLine);
  // The checksum's four digits are combined into one, and that is the first digit
  // of all. It's 0 while the checksum is calculated.
  // チェックサムの 4 桁を 1 桁にまとめた値が、全体の最初の桁に入っている。チェックサムの
  // 計算中、その桁は 0 とみなす。
  const expected = words[0] >>> 28;
  words[0] &= 0x0fffffff;
  const sum = checksum(words);
  if (((sum ^ (sum >> 4) ^ (sum >> 8) ^ (sum >> 12)) & 15) !== expected) {
    throw new Error("these lines don't belong together, or one is missing: an Action Replay code has to be complete, with its first line");
  }
  return words.slice(2);
}

const enum Group { Write, Pointer, Add, Master }
const enum Skip { Nothing = 0, Line = 1, Two = 2, UntilMark = -1 }
/** The second word, if the first is 0: bits 31 to 29.
 *  最初のワードが 0 のときの、2 つ目のワードのビット 31〜29。 */
const enum Command { End = 0, Resume = 2, Fill = 4 }

const groupOf = (word: number): Group => word >>> 30;
const conditionOf = (word: number): number => (word >>> 27) & 7;
const addressOf = (word: number): number => (0x80000000 | (word & 0x1ffffff)) >>> 0;
/** In bytes. A float is 4, too. / バイト数。浮動小数点数も 4 バイト。 */
const sizeOf = (word: number): Size => [1, 2, 4, 4][(word >>> 25) & 3] as Size;
const isFloat = (word: number): boolean => ((word >>> 25) & 3) === 3;
const isMaster = (word: number): boolean => groupOf(word) === Group.Master && conditionOf(word) === 0;

/** Throws if they make no sense. / 意味をなさないコードなら例外を投げる。 */
export function checkActionReplay(words: readonly number[]): void {
  let useful = false;
  for (let i = 0; i < words.length; i += 2) {
    if (words[i] !== 0) {
      useful ||= !isMaster(words[i]);
      continue;
    }
    const command = words[i + 1] >>> 29;
    if (command === Command.Fill) {
      if ((i += 2) >= words.length) throw new Error("the last line needs another one behind it");
      useful = true;
    } else if (command !== Command.End && command !== Command.Resume) {
      throw new Error(`there are no Action Replay codes like 00000000 ${words[i + 1].toString(16).toUpperCase().padStart(8, "0")}`);
    }
  }
  if (!useful) throw new Error("this is only a master code, which isn't needed here");
}

const signed = (value: number, size: Size): number => (value << (32 - 8 * size)) >> (32 - 8 * size);

function holds(condition: number, there: number, value: number, size: Size): boolean {
  switch (condition) {
    case 1: return there === value;
    case 2: return there !== value;
    case 3: return signed(there, size) < signed(value, size);
    case 4: return signed(there, size) > signed(value, size);
    case 5: return there < value;
    case 6: return there > value;
    default: return (there & value) !== 0;
  }
}

/** Go through a cheat's lines once. / チートの各行を 1 回実行する。 */
export function runActionReplay(words: readonly number[], memory: CheatMemory): void {
  let skip: number = Skip.Nothing;
  for (let i = 0; i < words.length; i += 2) {
    const [first, second] = [words[i], words[i + 1]];
    if (skip === Skip.UntilMark) {
      if (first === 0 && second >>> 29 === Command.Resume) skip = Skip.Nothing;
      continue;
    }
    if (skip > 0) {
      skip--;
      continue;
    }
    if (first === 0) {
      const command = second >>> 29;
      if (command === Command.End) return;
      if (command === Command.Fill) {
        i += 2;
        if (((second >>> 25) & 3) === 3) copy(second, words[i], words[i + 1], memory);
        else fill(second, words[i], words[i + 1], memory);
      }
      continue;
    }
    const size = sizeOf(first);
    const address = addressOf(first);
    // Bits above the value are a number of their own, if there are any.
    // 値より上にビットが余っていれば、それは別の数を表す。
    const value = size === 4 ? second : second & (size === 1 ? 0xff : 0xffff);
    const rest = size === 4 ? 0 : second >>> (8 * size);
    const condition = conditionOf(first);
    if (condition !== 0) {
      if (holds(condition, memory.read(address, size), value, size)) continue;
      switch (groupOf(first)) {
        case 0: skip = Skip.Line; break;
        case 1: skip = Skip.Two; break;
        case 2: skip = Skip.UntilMark; break;
        default: return;
      }
      continue;
    }
    switch (groupOf(first)) {
      case Group.Write:
        // Bytes can be repeated 16 million times. RAM isn't bigger than that.
        // バイトは 1,600 万回まで繰り返せる。RAM の大きさは、それとあまり変わらない。
        for (let n = 0; n <= rest; n++) memory.write(address + n * size, size, value);
        break;
      case Group.Pointer:
        memory.write((memory.read(address, 4) + rest * size) >>> 0, size, value);
        break;
      case Group.Add: {
        const there = memory.read(address, size);
        memory.write(address, size, isFloat(first) ? floatBits(bitsToFloat(there) + (value | 0)) : there + value);
        break;
      }
      case Group.Master:
    }
  }
}

/** See the head of this file. / ファイルの先頭のコメントを参照。 */
function fill(where: number, value: number, how: number, memory: CheatMemory): void {
  const size = sizeOf(where);
  const step = signed(how & 0xffff, 2) * size;
  const increase = how >> 24;
  for (let n = 0; n < ((how >>> 16) & 0xff); n++) memory.write(addressOf(where) + n * step, size, value + n * increase);
}

function copy(where: number, source: number, how: number, memory: CheatMemory): void {
  // Bits 26 and 25 are the size, which isn't a part of the address.
  // ビット 26 と 25 は大きさで、アドレスの一部ではない。
  let [from, to] = [source, addressOf(where)];
  if (how >>> 24) [from, to] = [memory.read(from, 4), memory.read(to, 4)];
  for (let n = 0; n < (how & 0x7fff); n++) memory.write(to + n, 1, memory.read(from + n, 1));
}

const scratch = new DataView(new ArrayBuffer(4));
/** The number that 32 bits mean as a float, and the other way round.
 *  32 ビットを浮動小数点数として読んだ値と、その逆。 */
export function bitsToFloat(bits: number): number {
  scratch.setUint32(0, bits);
  return scratch.getFloat32(0);
}
export function floatBits(value: number): number {
  scratch.setFloat32(0, value);
  return scratch.getUint32(0);
}
