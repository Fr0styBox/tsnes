/**
 * Cheat codes for the GBA.
 *
 * The devices sat between the console and the cartridge. Each list of codes began
 * with one that wasn't a cheat: the address of an instruction that the game executes
 * in every picture. There, the device slipped in a jump to a program of its own,
 * which went through the list and changed memory as the codes said. Here, the
 * console calls that program itself (gba.ts), so these codes aren't needed, and are
 * skipped.
 *
 * Three kinds of codes are common, and they can be told apart by their length, or
 * by what they say:
 *
 * == CodeBreaker: 8 and 4 digits ==
 *
 *   0....... ....   the game's ID; skipped
 *   1....... ....   where to jump in; skipped
 *   2AAAAAAA VVVV   set the bits VVVV
 *   3AAAAAAA 00VV   write 8 bits
 *   4AAAAAAA VVVV   write 16 bits many times. A second line IIIICCCC SSSS says how
 *                   often (C), how far the address moves each time (S), and by how
 *                   much the value grows (I)
 *   5AAAAAAA CCCC   write C bytes, which follow in the next lines, six in each
 *   6AAAAAAA VVVV   keep only the bits VVVV
 *   7AAAAAAA VVVV   do the next code only if there is VVVV
 *   8AAAAAAA VVVV   write 16 bits
 *   9....... ....   the key for all codes behind it (cheat-ciphers.ts)
 *   A, B, C         like 7, for "not equal", "greater", "less"
 *   D0000020 VVVV   do the next code only while these buttons are held
 *   EAAAAAAA VVVV   add
 *   FAAAAAAA VVVV   do the next code only if one of these bits is set
 *
 * == GameShark, versions 1 and 2: 8 and 8 digits ==
 *
 *   0AAAAAAA 000000VV   write 8 bits
 *   1AAAAAAA 0000VVVV   write 16 bits
 *   2AAAAAAA VVVVVVVV   write 32 bits
 *   60AAAAAA 0000VVVV   change the ROM at 08000000 + 2 * A
 *   DAAAAAAA 0000VVVV   do the next code only if there is VVVV
 *   E0NNVVVV 0AAAAAAA   the same for the next N codes
 *   F....... ........   where to jump in; skipped
 *   ........ 001DC0DE   the game's ID; skipped
 *
 * == Action Replay, version 3: 8 and 8 digits ==
 *
 * The first two digits are a set of bits: what to do, for how many bits, and for a
 * condition, what to compare and what depends on it. The address is shortened to six
 * digits, of which the first is the region: 2 is 02000000, 3 is 03000000. See
 * `actionReplay`.
 *
 * The last two are nearly always encrypted, and with different keys. One can't see
 * which it is. But with the wrong key, only noise comes out, and noise is no valid
 * code. So we try one after the other.
 *
 * == Plain ==
 *
 *   02024EA4:63           write 8 bits (4 digits: 16 bits, 8 digits: 32)
 *   02024EA4?05:63        only while there is 05
 *   08001234:4770         change the ROM
 *
 * GBA のチートコード。
 *
 * チート機器は、本体とカートリッジの間に挿した。コードの一覧の最初には、チートでは
 * ないコードがある。ゲームが毎フレーム実行する命令のアドレスで、機器はそこに自分の
 * プログラムへのジャンプを差し込む。そのプログラムが一覧を順に見て、コードのとおりに
 * メモリを書き換える。ここでは本体のクラスが直接そのプログラムを呼ぶ（gba.ts）ので、
 * このコードは必要なく、読み飛ばす。
 *
 * よく使われるコードは 3 種類。長さか内容で見分けられる。
 *
 * == CodeBreaker: 8 桁と 4 桁 ==
 *
 *   0....... ....   ゲームの ID。読み飛ばす
 *   1....... ....   ジャンプを差し込む場所。読み飛ばす
 *   2AAAAAAA VVVV   ビット VVVV を 1 にする
 *   3AAAAAAA 00VV   8 ビットを書く
 *   4AAAAAAA VVVV   16 ビットを何回も書く。2 行目の IIIICCCC SSSS は、回数（C）、
 *                   1 回ごとにアドレスが進む量（S）、値が増える量（I）
 *   5AAAAAAA CCCC   C バイトを書く。内容は次の行から、1 行に 6 バイトずつ
 *   6AAAAAAA VVVV   ビット VVVV だけを残す
 *   7AAAAAAA VVVV   VVVV があるときだけ、次のコードを実行する
 *   8AAAAAAA VVVV   16 ビットを書く
 *   9....... ....   これより後ろのすべてのコードの鍵（cheat-ciphers.ts）
 *   A、B、C         7 と同じで、「等しくない」、「より大きい」、「より小さい」
 *   D0000020 VVVV   これらのボタンを押している間だけ、次のコードを実行する
 *   EAAAAAAA VVVV   足す
 *   FAAAAAAA VVVV   ビットのどれかが 1 のときだけ、次のコードを実行する
 *
 * == GameShark、バージョン 1 と 2: 8 桁と 8 桁 ==
 *
 *   0AAAAAAA 000000VV   8 ビットを書く
 *   1AAAAAAA 0000VVVV   16 ビットを書く
 *   2AAAAAAA VVVVVVVV   32 ビットを書く
 *   60AAAAAA 0000VVVV   ROM の 08000000 + 2 * A を変える
 *   DAAAAAAA 0000VVVV   VVVV があるときだけ、次のコードを実行する
 *   E0NNVVVV 0AAAAAAA   次の N 個のコードについて同じことをする
 *   F....... ........   ジャンプを差し込む場所。読み飛ばす
 *   ........ 001DC0DE   ゲームの ID。読み飛ばす
 *
 * == Action Replay、バージョン 3: 8 桁と 8 桁 ==
 *
 * 最初の 2 桁は、ビットの集まり。何をするか、何ビット分か、条件なら何を比べて何を
 * 左右するか。アドレスは 6 桁に縮めてあり、その先頭が領域を表す。2 なら 02000000、
 * 3 なら 03000000。`actionReplay` を参照。
 *
 * 後の 2 種類は、ほとんどの場合暗号化されていて、鍵も違う。どちらなのかは見ても
 * わからない。しかし、間違った鍵で戻すとでたらめな数になり、それは正しいコードに
 * ならない。そこで、順に試す。
 *
 * == そのままの書き方 ==
 *
 *   02024EA4:63           8 ビットを書く（4 桁なら 16 ビット、8 桁なら 32 ビット）
 *   02024EA4?05:63        そこが 05 の間だけ
 *   08001234:4770         ROM を変える
 */

import type { Cheat } from "../shared/cheats";
import { ACTION_REPLAY_KEY, CodeBreakerCipher, decryptTea, GAMESHARK_KEY, type Halves } from "./cheat-ciphers";

/** Bytes. / バイト数。 */
export type Size = 1 | 2 | 4;

const enum Test {
  Equal,
  NotEqual,
  Less,
  Greater,
  /** The same for numbers without a sign. / 符号なしの数について同じもの。 */
  Below,
  Above,
  /** At least one of the bits is set. / ビットのどれかが 1。 */
  SomeBits,
  NoBits,
}

/** What a code asks for, whichever device it was made for.
 *  コードが求めていること。どの機器用のものでも同じ形にする。 */
type Operation =
  /** `count` times, with address and value going up by a step each time.
   *  `count` 回書く。1 回ごとに、アドレスと値が決まった量だけ増える。 */
  | { do: "write"; size: Size; address: number; value: number; count: number; far: number; more: number }
  | { do: "bytes"; address: number; bytes: readonly number[] }
  /** The address is in memory, at `pointer`. / アドレスが、メモリの `pointer` にある。 */
  | { do: "follow"; size: Size; pointer: number; offset: number; value: number }
  | { do: "add" | "or" | "and"; size: Size; address: number; value: number }
  /** Change the ROM, all the time. `old`: only if there is this.
   *  ROM を変えたままにする。`old`: そこがこの値の場合だけ。 */
  | { do: "patch"; size: Size; address: number; value: number; old: number | null }
  /** If not, leave out the next `codes`. ALL: everything up to `else` or `end`.
   *  STOP: everything there is.
   *  そうでなければ、次の `codes` 個を飛ばす。ALL なら `else` か `end` まで。STOP
   *  なら残りすべて。 */
  | { do: "if"; size: Size; address: number; test: Test; value: number; codes: number }
  | { do: "else" | "end" };

const ALL = -1;
const STOP = -2;

/** Thrown for what is a code, but one we can't carry out. It says why.
 *  コードではあるが、実行できないもの。理由を伝える。 */
class Unsupported extends Error {}

const BUTTON = "codes for the button on the cheat device are not supported";
const NEW_KEY = "codes with a changed key (DEADFACE) are not supported";
const MANY_ADDRESSES = "codes for a list of addresses (3000) are not supported";
const ID = 0x001dc0de;
const DEADFACE = 0xdeadface;
const KEYS = 0x04000130;

function write(size: Size, address: number, value: number, count = 1, far: number = size, more = 0): Operation {
  return { do: "write", size, address, value, count, far, more };
}

/** Can a code mean this address? RAM and registers, and only where they are first,
 *  although they repeat. That makes noise easier to recognize.
 *  コードがこのアドレスを指すことがあるか。RAM とレジスタ。同じものが繰り返し現れる
 *  が、最初の場所だけを認める。でたらめな数を見分けやすくするため。 */
function isMemory(address: number, size: Size): boolean {
  if (address % size !== 0) return false;
  const offset = address & 0xffffff;
  switch (address >>> 24) {
    case 2: return offset < 0x40000;
    case 3: return offset < 0x8000;
    case 4: return offset < 0x400;
    case 5: case 7: return offset < 0x400;
    case 6: return offset < 0x18000;
    default: return false;
  }
}

function isRom(address: number): boolean {
  return address >>> 24 >= 8 && address >>> 24 < 0x0e;
}

/** The codes of a list, one by one. / 一覧のコードを順に渡すもの。 */
class Lines {
  private at = 0;
  constructor(private readonly lines: readonly Halves[]) {}
  get more(): boolean {
    return this.at < this.lines.length;
  }
  next(): Halves {
    if (!this.more) throw new Error("the last code needs another line behind it");
    return this.lines[this.at++];
  }
}

// ---- CodeBreaker ---------------------------------------------------------------------

function codeBreaker(codes: readonly Halves[]): Operation[] {
  const operations: Operation[] = [];
  let cipher: CodeBreakerCipher | null = null;
  const lines = new Lines(codes);
  const next = (): Halves => {
    const [address, value] = lines.next();
    return cipher ? cipher.decrypt(address, value) : [address, value];
  };
  while (lines.more) {
    const [first, value] = next();
    const type = first >>> 28;
    const address = first & 0x0fffffff;
    const condition = (test: Test): Operation => ({ do: "if", size: 2, address, test, value, codes: 1 });
    let operation: Operation;
    switch (type) {
      case 0x0: case 0x1: continue;
      case 0x9: cipher = new CodeBreakerCipher(first, value); continue;
      case 0x2: operation = { do: "or", size: 2, address, value }; break;
      case 0x3: operation = write(1, address, value & 0xff); break;
      case 0x4: {
        const [growth, step] = next();
        operation = write(2, address, value, growth & 0xffff, step, growth >>> 16);
        break;
      }
      case 0x5: {
        const bytes: number[] = [];
        while (bytes.length < value) {
          const [four, two] = next();
          bytes.push(four >>> 24, (four >>> 16) & 0xff, (four >>> 8) & 0xff, four & 0xff, two >>> 8, two & 0xff);
        }
        operation = { do: "bytes", address, bytes: bytes.slice(0, value) };
        break;
      }
      case 0x6: operation = { do: "and", size: 2, address, value }; break;
      case 0x7: operation = condition(Test.Equal); break;
      case 0x8: operation = write(2, address, value); break;
      case 0xa: operation = condition(Test.NotEqual); break;
      case 0xb: operation = condition(Test.Greater); break;
      case 0xc: operation = condition(Test.Less); break;
      case 0xd:
        if (address !== 0x20) throw new Error("a code that begins with D must be D0000020");
        // A button that is held reads as 0. / 押しているボタンは 0 と読める。
        operation = { do: "if", size: 2, address: KEYS, test: Test.NoBits, value, codes: 1 };
        break;
      case 0xe: operation = { do: "add", size: 2, address, value }; break;
      default: operation = condition(Test.SomeBits);
    }
    if ("address" in operation) {
      const size = "size" in operation ? operation.size : 1;
      const valid = isMemory(operation.address, size) || (operation.do === "if" && isRom(operation.address));
      if (!valid) throw new Error(`there is no memory at ${hex(operation.address)}`);
    }
    operations.push(operation);
  }
  return operations;
}

// ---- GameShark and Action Replay -----------------------------------------------------
//
// These two return null for something that isn't a code of theirs.
// この 2 つは、その機器のコードでなければ null を返す。

function gameShark(codes: readonly Halves[]): Operation[] | null {
  const operations: Operation[] = [];
  for (const [first, value] of codes) {
    const address = first & 0x0fffffff;
    if (value === ID) continue;
    if (first === DEADFACE) throw new Unsupported(NEW_KEY);
    const condition = (at: number, wanted: number, count: number): boolean => {
      if (!isMemory(at, 2) && !isRom(at)) return false;
      operations.push({ do: "if", size: 2, address: at, test: Test.Equal, value: wanted, codes: count });
      return true;
    };
    switch (first >>> 28) {
      case 0x0: case 0x1: case 0x2: {
        const size = (1 << (first >>> 28)) as Size;
        if (!isMemory(address, size) || (size < 4 && value >= 1 << (8 * size))) return null;
        operations.push(write(size, address, value));
        break;
      }
      case 0x3:
        if (first >>> 16 !== 0x3000) return null;
        throw new Unsupported(MANY_ADDRESSES);
      case 0x6:
        // Bits 28-31 say when the device begins with it. Always, here.
        // ビット 28〜31 は、いつから効かせるか。ここでは常に効く。
        if ((first & 0x0f000000) !== 0 || (value & 0x0fff0000) !== 0 || value >>> 28 > 2) return null;
        operations.push({ do: "patch", size: 2, address: 0x08000000 + 2 * address, value: value & 0xffff, old: null });
        break;
      case 0x8:
        if (value > 0xffff) return null;
        throw new Unsupported(BUTTON);
      case 0xd:
        if (value > 0xffff || !condition(address, value, 1)) return null;
        break;
      case 0xe:
        if ((first & 0x0f000000) !== 0 || value >>> 28 !== 0) return null;
        if (!condition(value, first & 0xffff, (first >>> 16) & 0xff)) return null;
        break;
      case 0xf:
        if (value > 0xffff || address >>> 25 !== 4) return null;
        break;
      default: return null;
    }
  }
  return operations;
}

/**
 * The first 8 bits of a code for the Action Replay:
 *
 *   bits 1-2   size: 8, 16 or 32 bits
 *   bits 3-5   0: write. Otherwise a condition: =, not =, <, >, below, above, AND
 *   bits 6-7   for writing     0 fill  1 at an address that is in memory  2 add
 *                              3 a register
 *              for conditions  what is left out if it isn't met: 0 the next code,
 *                              1 the next two, 2 all up to ELSE or END, 3 everything
 *
 * A line that begins with 00000000 is something special, and what it is can be read
 * from its second half in the same way. Most of them need another line.
 *
 * Action Replay のコードの、最初の 8 ビット。
 *
 *   ビット 1〜2   大きさ。8、16、32 ビット
 *   ビット 3〜5   0 なら書き込み。それ以外は条件で、順に =、≠、<、>、符号なしの
 *                 < と >、AND
 *   ビット 6〜7   書き込みでは  0 埋める  1 メモリにあるアドレスへ書く  2 足す
 *                               3 レジスタに書く
 *                 条件では      成り立たないときに飛ばすもの。0 次のコード、1 次の
 *                               2 つ、2 ELSE か END まで、3 残りすべて
 *
 * 00000000 で始まる行は特別なもの。何なのかは、後半から同じように読み取れる。
 * ほとんどは、もう 1 行必要とする。
 */
function actionReplay(codes: readonly Halves[]): Operation[] | null {
  const operations: Operation[] = [];
  const lines = new Lines(codes);
  while (lines.more) {
    const [first, value] = lines.next();
    if (value === ID) continue;
    if (first === DEADFACE) throw new Unsupported(NEW_KEY);
    const special = first === 0;
    const code = special ? value : first;
    if (special && code === 0) continue; // the end of a list / 一覧の終わり
    if (special && code === 0x40000000) { operations.push({ do: "end" }); continue; }
    if (special && code === 0x60000000) { operations.push({ do: "else" }); continue; }

    const type = code >>> 24;
    const address = ((code & 0x00f00000) << 4) | (code & 0x000fffff);
    const size = (1 << ((type >>> 1) & 3)) as Size | 8;
    const what = type >>> 6;
    const test = (type >>> 3) & 7;
    const fits = size === 4 || value < 1 << (8 * size);

    if (special) {
      if (!lines.more) return null;
      const [data, more] = lines.next();
      if (type >= 0x18 && type <= 0x1e && (type & 1) === 0) {
        if (data > 0xffff || more !== 0) return null;
        operations.push({ do: "patch", size: 2, address: 0x08000000 + 2 * (code & 0xffffff), value: data, old: null });
      } else if (type === 0x10 || type === 0x12 || type === 0x14) {
        throw new Unsupported(BUTTON);
      } else if (type === 0x80 || type === 0x82 || type === 0x84) {
        // SSCCDDDD: the value grows by S, C times, and the address by D units.
        // SSCCDDDD: 値は S ずつ増え、C 回繰り返し、アドレスは D 個分ずつ進む。
        if (size === 8 || !isMemory(address, size)) return null;
        operations.push(write(size, address, data, (more >>> 16) & 0xff, (more & 0xffff) * size, more >>> 24));
      } else {
        return null;
      }
      continue;
    }

    if (type === 0xc4 || type === 0xc5) continue; // where to jump in / ジャンプを差し込む場所
    if (type === 0xc6 || type === 0xc7) {
      const wide = type === 0xc7 ? 4 : 2;
      const register = 0x04000000 | (code & 0xffffff);
      if (!isMemory(register, wide) || (wide === 2 && value > 0xffff)) return null;
      operations.push(write(wide, register, value));
      continue;
    }
    if (type & 1 || size === 8 || !isMemory(address, size)) return null;
    if (test !== 0) {
      if (!fits) return null;
      const tests = [Test.Equal, Test.NotEqual, Test.Less, Test.Greater, Test.Below, Test.Above, Test.SomeBits];
      operations.push({ do: "if", size, address, test: tests[test - 1], value, codes: [1, 2, ALL, STOP][what] });
    } else if (what === 0) {
      // What the value doesn't need is how many more to write.
      // 値に使わない残りの部分は、あと何個書くか。
      const count = size === 4 ? 1 : (value >>> (8 * size)) + 1;
      operations.push(write(size, address, size === 4 ? value : value & (size === 1 ? 0xff : 0xffff), count));
    } else if (what === 1) {
      const offset = size === 4 ? 0 : (value >>> (8 * size)) * size;
      if (address % 4 !== 0) return null;
      operations.push({ do: "follow", size, pointer: address, offset, value: size === 4 ? value : value & (size === 1 ? 0xff : 0xffff) });
    } else if (what === 2) {
      if (!fits) return null;
      operations.push({ do: "add", size, address, value });
    } else {
      return null;
    }
  }
  return operations;
}

// ---- reading what was typed / 入力を読み取る -----------------------------------------

const PLAIN = /^([0-9A-F]{8})(?:\?([0-9A-F]{2}|[0-9A-F]{4}|[0-9A-F]{8}))?:([0-9A-F]{2}|[0-9A-F]{4}|[0-9A-F]{8})$/;
const CODEBREAKER = /^(?:[0-9A-F]{8}\s?[0-9A-F]{4}(?:\s+|$))+$/;
const LONG = /^(?:[0-9A-F]{8}\s?[0-9A-F]{8}(?:\s+|$))+$/;

/** Throws if it makes no sense. / 意味をなさなければ例外を投げる。 */
export function parseCodes(input: string): Operation[] {
  const text = input.trim().toUpperCase().replace(/[+,;]/g, " ");
  const operations = parsePlain(text) ?? parseList(text);
  if (operations.length === 0) throw new Error("this only switches a cheat device on, which isn't needed here: enter the codes behind it");
  if (operations.at(-1)!.do === "if") throw new Error("the last code is a condition, and needs another one behind it");
  return operations;
}

function parsePlain(text: string): Operation[] | null {
  const match = PLAIN.exec(text);
  if (!match) return null;
  const [address, old, value] = [match[1], match[2], match[3]].map((digits) => (digits ? parseInt(digits, 16) : null));
  const size = (match[3].length / 2) as Size;
  if (match[2] && match[2].length !== match[3].length) throw new Error("both values need the same number of digits");
  if (isRom(address!)) return [{ do: "patch", size, address: address!, value: value!, old }];
  if (!isMemory(address!, size)) throw new Error(`${8 * size} bits can't be written to ${match[1]}`);
  const change = write(size, address!, value!);
  return old === null ? [change] : [{ do: "if", size, address: address!, test: Test.Equal, value: old, codes: 1 }, change];
}

function parseList(text: string): Operation[] {
  const digits = text.replace(/\s/g, "");
  const split = (length: number): Halves[] =>
    Array.from({ length: digits.length / length }, (_, i) => {
      const code = digits.slice(i * length, (i + 1) * length);
      return [parseInt(code.slice(0, 8), 16), parseInt(code.slice(8), 16)];
    });
  if (CODEBREAKER.test(text)) return codeBreaker(split(12));
  if (!LONG.test(text)) {
    throw new Error("expected codes like 82025BC4 FFFF (CodeBreaker), 12025BC4 0000FFFF (GameShark, Action Replay) or 02025BC4:FFFF");
  }
  const codes = split(16);
  const decrypt = (key: readonly number[]) => codes.map((code) => decryptTea(code, key));
  // Of what is possible, the first that makes sense. / ありうる読み方のうち、最初に意味の通るもの。
  const readings = [
    () => gameShark(codes),
    () => gameShark(decrypt(GAMESHARK_KEY)),
    () => actionReplay(decrypt(ACTION_REPLAY_KEY)),
    () => actionReplay(codes),
  ];
  let problem = new Error("these are neither GameShark nor Action Replay codes; is there a mistake in them?");
  for (const read of readings) {
    try {
      const operations = read();
      if (operations) return operations;
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
      problem = error;
    }
  }
  throw problem;
}

export function parseGbaCheat(input: string, label?: string): Cheat {
  const [first] = parseCodes(input);
  const source = input.trim();
  return {
    source,
    label: label || source,
    // As on the N64, there is only room for one address and value. The rest is in
    // the text, from which CheatDevice gets everything.
    // N64 と同じく、アドレスと値は 1 組しか入らない。残りは文字列のほうにあり、
    // CheatDevice はそこからすべてを読み取る。
    address: "address" in first ? first.address : 0,
    value: "value" in first ? first.value : 0,
    compare: null,
    enabled: true,
    isRamFreeze: true,
  };
}

// ---- carrying them out / 実行する ----------------------------------------------------

/** What the device needs from the console. / 機器が本体に求めるもの。 */
export interface CheatTarget {
  read(address: number): number;
  write(address: number, value: number, size: Size): void;
  /** Change a byte of the ROM. / ROM の 1 バイトを変える。 */
  patch(address: number, value: number): void;
}

export class CheatDevice {
  /** Texts that were taken apart before. / 一度解析した文字列。 */
  private readonly parsed = new Map<string, Operation[]>();
  /** Bytes of the ROM that are changed at the moment, with what was there.
   *  今変えてある ROM のバイトと、元の値。 */
  private readonly patched = new Map<number, number>();
  /** For which cheats that is right. / それがどのチートに対応しているか。 */
  private patchedFor = "";

  constructor(private readonly target: CheatTarget) {}

  private operationsOf(cheat: Cheat): Operation[] {
    let operations = this.parsed.get(cheat.source);
    if (!operations) this.parsed.set(cheat.source, (operations = parseCodes(cheat.source)));
    return operations;
  }

  /**
   * Make the ROM what the cheats say. This happens before a picture begins, and
   * after loading a savestate, since the ROM isn't in there, but the cheats are.
   *
   * ROM を、チートの求める内容にする。フレームが始まる前と、ステートを読み込んだ後に
   * 行う。ステートに ROM は入っていないが、チートは入っているため。
   */
  patchRom(cheats: readonly Cheat[]): void {
    if (cheats.length === 0 && this.patched.size === 0) return;
    const enabled = cheats.filter((cheat) => cheat.enabled);
    const key = enabled.map((cheat) => cheat.source).join("\n");
    if (key === this.patchedFor) return;
    this.patchedFor = key;
    for (const [address, original] of this.patched) this.target.patch(address, original);
    this.patched.clear();
    for (const cheat of enabled) {
      for (const operation of this.operationsOf(cheat)) {
        if (operation.do !== "patch") continue;
        const { address, value, size, old } = operation;
        if (old !== null && this.valueAt(address, size) !== old) continue;
        for (let i = 0; i < size; i++) {
          if (!this.patched.has(address + i)) this.patched.set(address + i, this.target.read(address + i));
          this.target.patch(address + i, (value >>> (8 * i)) & 0xff);
        }
      }
    }
  }

  /** Once per picture. / 1 フレームに 1 回。 */
  run(cheats: readonly Cheat[]): void {
    for (const cheat of cheats) if (cheat.enabled) this.carryOut(this.operationsOf(cheat));
  }

  private carryOut(operations: readonly Operation[]): void {
    const { target } = this;
    for (let i = 0; i < operations.length; i++) {
      const operation = operations[i];
      switch (operation.do) {
        case "write": {
          let { address, value } = operation;
          for (let n = 0; n < operation.count; n++) {
            target.write(address, value, operation.size);
            address += operation.far;
            value += operation.more;
          }
          break;
        }
        case "bytes":
          operation.bytes.forEach((byte, n) => target.write(operation.address + n, byte, 1));
          break;
        case "follow":
          target.write((this.valueAt(operation.pointer, 4) + operation.offset) >>> 0, operation.value, operation.size);
          break;
        case "add": case "or": case "and": {
          const { address, size, value } = operation;
          const now = this.valueAt(address, size);
          target.write(address, operation.do === "add" ? now + value : operation.do === "or" ? now | value : now & value, size);
          break;
        }
        case "if":
          if (isMet(operation.test, this.valueAt(operation.address, operation.size), operation.value, operation.size)) break;
          if (operation.codes === STOP) return;
          i = operation.codes === ALL ? otherBranch(operations, i) : i + operation.codes;
          break;
        case "else": // the first part was done, so leave out the second / 前半を実行したので、後半は飛ばす
          i = otherBranch(operations, i);
          break;
      }
    }
  }

  private valueAt(address: number, size: Size): number {
    let value = 0;
    for (let i = size - 1; i >= 0; i--) value = value * 0x100 + this.target.read(address + i);
    return value;
  }
}

/** The position of the ELSE or END that belongs to this one.
 *  これに対応する ELSE か END の位置。 */
function otherBranch(operations: readonly Operation[], from: number): number {
  let depth = 0;
  for (let i = from + 1; i < operations.length; i++) {
    const operation = operations[i];
    if (operation.do === "if" && operation.codes === ALL) depth++;
    else if (operation.do === "end" && depth-- === 0) return i;
    else if (operation.do === "else" && depth === 0) return i;
  }
  return operations.length;
}

function isMet(test: Test, now: number, wanted: number, size: Size): boolean {
  const unused = 32 - 8 * size;
  const signed = (value: number) => (value << unused) >> unused;
  switch (test) {
    case Test.Equal: return now === wanted;
    case Test.NotEqual: return now !== wanted;
    case Test.Less: return signed(now) < signed(wanted);
    case Test.Greater: return signed(now) > signed(wanted);
    case Test.Below: return now < wanted;
    case Test.Above: return now > wanted;
    case Test.SomeBits: return (now & wanted) !== 0;
    case Test.NoBits: return (now & wanted) === 0;
  }
}

function hex(address: number): string {
  return address.toString(16).toUpperCase().padStart(8, "0");
}
