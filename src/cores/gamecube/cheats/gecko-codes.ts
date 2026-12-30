/**
 * Gecko codes, the format in which most cheats for the GameCube and the Wii are
 * published today. (They have nothing to do with Gekko, the processor.)
 *
 * They come from Gecko OS, a program for the Wii that starts games and puts a
 * "code handler" next to them in memory. Once per picture, the handler goes
 * through its list of codes. A code is a line of two words, and some have more
 * lines behind them. The first byte says what it is:
 *
 *     bits   31..29   28              27..25     24..0
 *            group    pointer or base command    address
 *
 *   00  write one value several times       40  the base address and the pointer
 *       02 (16 bits), 04 (32), 06 (text),   60  jump, repeat
 *       08 (a row of values)                80  16 registers to calculate with
 *   20  go on only if a value in memory     A0  the same as 20, for registers and
 *       is =, !=, >, < (28: 16 bits)            counters
 *   C0  run instructions                    E0  the end of a condition
 *   C2  insert instructions into the game   F0  the end of the list
 *
 * It's a small programming language. These are its variables:
 *
 * - The base address and the pointer. An address in a code is relative to one of
 *   them; bit 28 chooses the pointer. Both start at 0x80000000, where RAM is.
 *   They are for things that aren't always at the same place: a code loads the
 *   pointer from memory, and the next ones write relative to it.
 * - The status: are codes executed at the moment? A condition can be inside of
 *   another one, so it's a stack of bits, kept in one number. The lowest bit is
 *   the innermost condition, and 1 means that it isn't met. A condition moves
 *   all bits up, its end moves them down.
 * - 16 registers, and 16 places to jump back to with a counter each. Unlike the
 *   others, they keep their values until the next picture.
 *
 * == Why the lines are in the console's memory ==
 *
 * Our handler isn't there, as it's written in TypeScript. But its list is, at
 * the same place as Gecko OS has it: some codes contain instructions for the
 * processor, which has to find them somewhere. C2 replaces an instruction of the
 * game by a jump to those behind the code, and the last of them jumps back.
 * There are also codes that count something in their own line, and codes that ask
 * where they are.
 *
 * Gecko コード。現在、ゲームキューブと Wii のチートの多くはこの形式で公開されている。
 * （プロセッサの Gekko とは関係がない。）
 *
 * もとは Wii 用のプログラム Gecko OS のもの。Gecko OS はゲームを起動し、そのメモリの一
 * 角に「コードハンドラ」を置く。ハンドラは、1 フレームに 1 回、コードの一覧を順に実行す
 * る。コードは 2 つのワードからなる行で、後ろに行が続くものもある。最初のバイトが種類を
 * 表す。
 *
 *     ビット  31..29      28                  27..25    24..0
 *             グループ    ポインタかベースか  コマンド  アドレス
 *
 *   00  1 つの値を何回か書き込む            40  ベースアドレスとポインタ
 *       02（16 ビット）、04（32 ビット）、  60  ジャンプ、繰り返し
 *       06（文字列）、08（値の列）          80  計算用の 16 個のレジスタ
 *   20  メモリの値が条件（=、!=、>、<）を   A0  20 と同じ。ただしレジスタと
 *       満たすときだけ続ける                    カウンタ用
 *       （28 からは 16 ビット）             E0  条件の終わり
 *   C0  命令を実行する                      F0  一覧の終わり
 *   C2  ゲームに命令を差し込む
 *
 * これは小さなプログラミング言語で、次の変数を持つ。
 *
 * - ベースアドレスとポインタ。コードの中のアドレスは、このどちらかからの相対位置で、
 *   ビット 28 が立っていればポインタを使う。どちらも最初は、RAM のある 0x80000000。場所
 *   がいつも同じとは限らないもののためにある。あるコードでポインタをメモリから読み込み、
 *   続くコードでは、そこからの相対位置に書き込む。
 * - 状態。いまコードを実行するかどうか。条件の中に別の条件があることもあるので、ビット
 *   のスタックになっていて、1 つの数に収まる。最下位ビットがいちばん内側の条件で、1 は
 *   成り立っていないことを表す。条件に入ると全体を上にずらし、終わると下にずらす。
 * - 16 個のレジスタと、16 個の戻り先。戻り先にはカウンタも 1 つずつ付いている。ほかの変
 *   数と違い、値は次のフレームまで残る。
 *
 * == 行を本体のメモリに置く理由 ==
 *
 * このハンドラは TypeScript で書かれているので、本体のメモリにはない。しかし一覧は、
 * Gecko OS と同じ場所に置く。プロセッサ用の命令を含むコードがあり、プロセッサがそれを
 * 読めなければならないからだ。C2 は、ゲームの 1 つの命令を、コードの後ろに続く命令への
 * ジャンプに置き換える。その最後の命令で、元の場所に戻る。ほかに、自分の行の中で何かを
 * 数えるコードや、自分のある場所を調べるコードもある。
 */

import type { StateReader, StateWriter } from "../../shared/serialize";
import { bitsToFloat, floatBits } from "./action-replay";
import type { CheatMemory, Size } from "./cheats";

/** The first byte without the pointer's bit and the one that belongs to the
 *  address (bit 24).
 *  最初のバイトから、ポインタのビットと、アドレスの一部であるビット 24 を除いたもの。 */
const enum Type {
  Write8 = 0x00, Write16 = 0x02, Write32 = 0x04, Text = 0x06, Row = 0x08,
  IfEqual = 0x20, If16 = 0x28, If16Last = 0x2e,
  Base = 0x40, NextLine = 0x46, PointerNextLine = 0x4e,
  SetRepeat = 0x60, Repeat = 0x62, Return = 0x64, Goto = 0x66, Gosub = 0x68,
  SetRegister = 0x80, Load = 0x82, Store = 0x84, Calculate = 0x86, CalculateTwo = 0x88, CopyTo = 0x8a, CopyFrom = 0x8c,
  IfRegister = 0xa0, IfCounter = 0xa8, IfCounterLast = 0xae,
  Execute = 0xc0, Insert = 0xc2, Branch = 0xc6, Switch = 0xcc, IfInRange = 0xce,
  /** With the pointer's bit, this is F0, the end of the list.
   *  ポインタのビットが立っていれば F0 で、一覧の終わりを表す。 */
  End = 0xe0, EndIf = 0xe2,
}
const POINTER = 0x10000000;
const typeOf = (word: number): number => (word >>> 24) & 0xee;

/** Those that exist, here. F2 to F6 are of later versions of Gecko OS: they
 *  search for the place where to insert something.
 *  ここで使える種類。F2〜F6 は後の版の Gecko OS のもので、差し込む場所を探す。 */
const KNOWN: ReadonlySet<number> = new Set([
  0x00, 0x02, 0x04, 0x06, 0x08, 0x20, 0x22, 0x24, 0x26, 0x28, 0x2a, 0x2c, 0x2e, 0x40, 0x42, 0x44, 0x46, 0x48, 0x4a, 0x4c, 0x4e,
  0x60, 0x62, 0x64, 0x66, 0x68, 0x80, 0x82, 0x84, 0x86, 0x88, 0x8a, 0x8c, 0xa0, 0xa2, 0xa4, 0xa6, 0xa8, 0xaa, 0xac, 0xae,
  0xc0, 0xc2, 0xc6, 0xcc, 0xce, 0xe0, 0xe2,
]);

/** How many lines behind this one belong to it. / この行に付随する、後ろの行の数。 */
function linesBehind(first: number, second: number): number {
  switch (typeOf(first)) {
    case Type.Text: return Math.ceil(second / 8);
    case Type.Row: return 1;
    case Type.Execute:
    case Type.Insert: return second;
    default: return 0;
  }
}

/** Throws if there is a line that isn't known or not complete. Returns the words
 *  without those at the end that don't do anything.
 *  未知の行や、途中で切れている行があれば例外を投げる。末尾の、何もしない行を除いた
 *  ワードを返す。 */
export function checkGecko(words: readonly number[]): number[] {
  for (let i = 0; i < words.length; ) {
    const [first, second] = [words[i], words[i + 1]];
    if (first >>> 24 === 0xf0) return words.slice(0, i);
    const type = first >>> 24;
    if (!KNOWN.has(typeOf(first)) || type >= 0xf0) {
      throw new Error(`Gecko codes of type ${type.toString(16).toUpperCase().padStart(2, "0")} are not supported`);
    }
    const behind = linesBehind(first, second);
    i += 2 * (1 + behind);
    if (i > words.length || (typeOf(first) === Type.Insert && behind === 0)) throw new Error("the code isn't complete: the last lines are missing");
  }
  return [...words];
}

/** An instruction that jumps from one address to another: b, opcode 18, with
 *  the distance.
 *  あるアドレスから別のアドレスへジャンプする命令。b（オペコード 18）で、距離を含む。 */
const jump = (from: number, to: number): number => (0x48000000 | ((to - from) & 0x03fffffc)) >>> 0;

/** More steps than any list needs. One that never ends must not stop the console. A line
 *  is a step, and so is every value that it writes.
 *  どの一覧にも十分なステップ数。終わらない一覧があっても、本体を止めてはならない。1 行
 *  を 1 ステップと数え、行が書き込む値も 1 つずつ数える。 */
const MOST_STEPS = 1_000_000;

/** An instruction of the game that was replaced by a jump.
 *  ジャンプに置き換えられた、ゲームの命令。 */
interface Replaced {
  readonly address: number;
  readonly was: number;
  readonly jump: number;
}

export class GeckoHandler {
  private readonly registers = new Uint32Array(16);
  /** 16 places to jump back to: an address and a counter each.
   *  16 個の戻り先。それぞれアドレスとカウンタからなる。 */
  private readonly places = new Uint32Array(32);
  private replaced: Replaced[] = [];
  /** Those of the current run. / 今回の実行でのステップ数。 */
  private steps = 0;

  constructor(private readonly memory: CheatMemory) {}

  private count(steps: number): void {
    if ((this.steps += steps) > MOST_STEPS) throw new Error("it doesn't come to an end");
  }

  /** Go through the lines between two addresses, once. Throws if that takes too long.
   *  2 つのアドレスの間にある行を、1 回実行する。時間がかかりすぎれば例外を投げる。 */
  run(start: number, end: number): void {
    const { memory, registers, places } = this;
    let base = 0x80000000;
    let pointer = 0x80000000;
    let status = 0;
    /** A condition begins, and `met` says whether it holds. If the one around it
     *  doesn't, neither does this one.
     *  条件に入る。`met` は、それが成り立つかどうか。外側の条件が成り立っていなければ、
     *  こちらも成り立たない。 */
    const begin = (met: () => boolean): void => {
      const outside = status & 1;
      status = (status << 1) | (outside || !met() ? 1 : 0);
    };
    const endOne = (): void => void (status >>>= 1);

    let at = start;
    this.steps = 0;
    while (at >= start && at < end) {
      this.count(1);
      const first = memory.read(at, 4);
      const second = memory.read(at + 4, 4);
      const line = at;
      const data = at + 8;
      at = data + 8 * linesBehind(first, second);
      const type = typeOf(first);
      const on = (status & 1) === 0;
      const origin = first & POINTER ? pointer : base;
      // Of the base address, only the highest bits count here: which memory it is.
      // ここでは、ベースアドレスのうち、どのメモリかを表す上位のビットだけを使う。
      const address = ((first & POINTER ? pointer : base & 0xfe000000) + (first & 0x01ffffff)) >>> 0;
      // Digits of the first word, by their usual names. ("82UY000N")
      // 最初のワードの各桁。名前は一般に使われているもの。（"82UY000N"）
      const t = (first >>> 20) & 15;
      const y = (first >>> 16) & 15;
      const n = first & 15;

      if (type <= Type.Row) {
        if (on) this.write(type, address, second, data);
      } else if (type >= Type.IfEqual && type <= Type.If16Last) {
        if (first & 1) endOne();
        const from = (address & ~1) >>> 0;
        begin(() => (type < Type.If16
          ? compare(type, memory.read(from, 4), second)
          : compare(type, memory.read(from, 2) & ~(second >>> 16), second & 0xffff)));
      } else if (type >= Type.Base && type <= Type.PointerNextLine) {
        if (!on) continue;
        // 40 to 46 are about the base address, 48 to 4E about the pointer.
        // 40〜46 はベースアドレス、48〜4E はポインタを扱う。
        const own = type & 8 ? pointer : base;
        let value = (second + (y ? origin : 0) + ((first >>> 12) & 15 ? registers[n] : 0)) >>> 0;
        switch (type & 6) {
          case 0: value = memory.read(value, 4); break;
          case 4: memory.write(value, 4, own); continue;
          case 6: value = (data + ((first << 16) >> 16)) >>> 0;
        }
        if (t && (type & 6) < 4) value = (value + own) >>> 0;
        if (type & 8) pointer = value;
        else base = value;
      } else if (type >= Type.SetRepeat && type <= Type.Gosub) {
        const place = 2 * (second & 15);
        if (type === Type.SetRepeat) {
          if (on) places.set([data, first & 0xffff], place);
        } else if (type === Type.Repeat) {
          if (on && places[place + 1] > 0) {
            places[place + 1]--;
            at = places[place];
          }
        } else if (t === 2 || (t === 1) !== on) {
          // 0: jump if codes are executed, 1: if they aren't, 2: always.
          // 0: 実行中ならジャンプする、1: 実行中でなければ、2: いつでも。
          if (type === Type.Return) at = places[place];
          else {
            if (type === Type.Gosub) places[place] = data;
            at = data + 8 * ((first << 16) >> 16);
          }
        }
      } else if (type >= Type.SetRegister && type <= Type.CopyFrom) {
        if (on) this.calculate(type, first, second, origin);
      } else if (type >= Type.IfRegister && type < Type.IfCounter) {
        if (first & 1) endOne();
        const mask = ~second & 0xffff;
        const value = (which: number): number => memory.read(which === 15 ? (address & ~1) >>> 0 : registers[which], 2) & mask;
        begin(() => compare(type, value((second >>> 24) & 15), value(second >>> 28)));
      } else if (type >= Type.IfCounter && type <= Type.IfCounterLast) {
        // Counts how often it was reached in a row, in its own line.
        // 続けて何回ここに来たかを、自分の行の中で数える。
        if (n & 1) endOne();
        let count = status & 1 ? 0 : ((first >>> 4) + 1) & 0xffff;
        begin(() => {
          const met = compare(type, second & ~(second >>> 16) & 0xffff, count);
          if (met && n & 8) count = 0;
          return met;
        });
        memory.write(line, 4, (first & 0xfff0000f) | (count << 4));
      } else if (type === Type.Execute) {
        if (on) memory.call(data);
      } else if (type === Type.Insert) {
        if (!on) continue;
        // The last word is free for the way back, behind the replaced instruction.
        // 最後のワードは、置き換えた命令の次に戻るジャンプのために空けてある。
        memory.write(at - 4, 4, jump(at - 4, address + 4));
        this.replace(address, jump(address, data));
      } else if (type === Type.Branch) {
        if (on) memory.write(address, 4, jump(address, second));
      } else if (type === Type.Switch) {
        // Changes between on and off whenever the condition before it becomes
        // true, such as "a button is pressed". Both are noted in the line: bit 0,
        // is it on? Bit 1, was the condition true the last time?
        // 直前の条件（「ボタンが押されている」など）が成り立つようになるたびに、オンと
        // オフを切り替える。必要なことは行の中に記録する。ビット 0 はオンかどうか、ビッ
        // ト 1 は前回条件が成り立っていたかどうか。
        const active = (first ^ (on && !(first & 2) ? 1 : 0)) & 1;
        memory.write(line, 4, (first & ~3) | (on ? 2 : 0) | active);
        status = (status & ~1) | (active && !(status & 2) ? 0 : 1);
      } else if (type === Type.IfInRange) {
        if (n & 1) endOne();
        begin(() => origin >= second >>> 16 << 16 >>> 0 && origin < second << 16 >>> 0);
      } else {
        // E0 ends all conditions, E2 as many as it says. In both, new values for
        // the upper halves of base address and pointer can follow.
        // E0 はすべての条件を終わらせ、E2 は指定された数だけ終わらせる。どちらでも、ベース
        // アドレスとポインタの上位半分の新しい値を指定できる。
        if (type === Type.End) status = 0;
        else {
          status = (first & 0xff) > 31 ? 0 : status >>> (first & 0xff);
          // "Else": the opposite, unless the condition around it isn't met.
          // 「else」。逆にする。ただし、外側の条件が成り立っていなければ何もしない。
          if (t && !(status & 2)) status ^= 1;
        }
        if (second >>> 16) base = (second & 0xffff0000) >>> 0;
        if (second & 0xffff) pointer = (second << 16) >>> 0;
      }
    }
  }

  /** 00 to 08: write something. / 00〜08: 何かを書き込む。 */
  private write(type: number, address: number, second: number, data: number): void {
    const { memory } = this;
    switch (type) {
      case Type.Write8:
      case Type.Write16: {
        const size = type === Type.Write8 ? 1 : 2;
        this.count(second >>> 16);
        for (let i = 0; i <= second >>> 16; i++) memory.write(address + i * size, size, second);
        return;
      }
      case Type.Write32: return memory.write(address, 4, second);
      case Type.Text:
        this.count(second);
        for (let i = 0; i < second; i++) memory.write(address + i, 1, memory.read(data + i, 1));
        return;
      case Type.Row: {
        // The second line: size, how many more, how far apart, and what to add.
        // 2 行目は、大きさ、追加の個数、間隔、足していく値。
        const how = memory.read(data, 4);
        const size = sizeOf(how >>> 28);
        this.count((how >>> 16) & 0xfff);
        for (let i = 0; i <= ((how >>> 16) & 0xfff); i++) {
          memory.write(address + i * (how & 0xffff), size, second + Math.imul(i, memory.read(data + 4, 4)));
        }
      }
    }
  }

  /** 80 to 8C: registers. / 80〜8C: レジスタ。 */
  private calculate(type: number, first: number, second: number, origin: number): void {
    const { memory, registers } = this;
    const t = (first >>> 20) & 15;
    const y = (first >>> 16) & 15;
    const n = first & 15;
    const address = (second + (y ? origin : 0)) >>> 0;
    switch (type) {
      case Type.SetRegister: registers[n] = address + (t ? registers[n] : 0); return;
      case Type.Load: registers[n] = memory.read(address, sizeOf(t)); return;
      case Type.Store:
        this.count((first >>> 4) & 0xfff);
        for (let i = 0; i <= ((first >>> 4) & 0xfff); i++) memory.write(address + i * sizeOf(t), sizeOf(t), registers[n]);
        return;
      case Type.Calculate:
      case Type.CalculateTwo: {
        // Y: are the numbers themselves meant, or what is in memory at these
        // addresses? Bit 0 for the first one (and the result), bit 1 for the
        // second.
        // Y は、数そのものを使うか、それをアドレスとしてメモリの値を使うかを表す。ビット 0
        // は 1 つ目の数（と結果）、ビット 1 は 2 つ目の数について。
        const operand = type === Type.Calculate ? second : registers[second & 15];
        const a = y & 1 ? memory.read(registers[n], 4) : registers[n];
        const b = y & 2 ? memory.read(operand, 4) : operand;
        const result = combine(t, a, b);
        if (y & 1) memory.write(registers[n], 4, result);
        else registers[n] = result;
        return;
      }
      case Type.CopyTo:
      case Type.CopyFrom: {
        // N: from where, K: to where. Register 15 isn't one here, but stands for
        // the base address or the pointer.
        // N はコピー元、K はコピー先。15 は、ここではレジスタではなく、ベースアドレスか
        // ポインタを表す。
        const from = (first >>> 4) & 15;
        const plus = (which: number): number => second + (which === 15 ? origin : registers[which]);
        const source = type === Type.CopyTo ? registers[from] : plus(from);
        const target = type === Type.CopyTo ? plus(n) : registers[n];
        this.count((first >>> 8) & 0xffff);
        for (let i = 0; i < ((first >>> 8) & 0xffff); i++) memory.write((target + i) >>> 0, 1, memory.read((source + i) >>> 0, 1));
      }
    }
  }

  /** Put a jump where the game has another instruction.
   *  ゲームの命令があるところに、ジャンプを置く。 */
  private replace(address: number, jump: number): void {
    let was = this.memory.read(address, 4);
    if (was === jump) return;
    // If two codes want the same place, there is a jump already, and the game's instruction
    // is what that one has replaced. But it may also be a new one: some games load parts of
    // their program again and again.
    // 2 つのコードが同じ場所を使うときは、すでにジャンプがある。ゲームの命令は、そのジャンプ
    // が置き換えたもののほうになる。ただし、新しい命令が入っていることもある。プログラムの
    // 一部を何度も読み込むゲームがあるため。
    const before = this.replaced.find((r) => r.address === address);
    if (before?.jump === was) was = before.was;
    this.replaced = this.replaced.filter((r) => r !== before);
    this.replaced.push({ address, was, jump });
    this.memory.write(address, 4, jump);
  }

  /** Undo the jumps to lines between these addresses. The lines have to stay for a
   *  while: the game may be in the middle of them.
   *  この範囲の行へのジャンプを取り消す。行そのものは、しばらく残しておかなければならな
   *  い。ゲームがちょうどその途中を実行しているかもしれないため。 */
  undo(start: number, end: number): void {
    this.replaced = this.replaced.filter((r) => {
      const to = r.address + ((r.jump << 6) >> 6 & ~3);
      if (to < start || to >= end) return true;
      if (this.memory.read(r.address, 4) === r.jump) this.memory.write(r.address, 4, r.was);
      return false;
    });
  }

  saveState(w: StateWriter): void {
    w.array(this.registers);
    w.array(this.places);
    w.u32(this.replaced.length);
    for (const { address, was, jump } of this.replaced) {
      w.u32(address);
      w.u32(was);
      w.u32(jump);
    }
  }
  loadState(r: StateReader): void {
    r.array(this.registers);
    r.array(this.places);
    this.replaced = Array.from({ length: r.u32() }, () => ({ address: r.u32(), was: r.u32(), jump: r.u32() }));
  }
}

const sizeOf = (digit: number): Size => (digit === 0 ? 1 : digit === 1 ? 2 : 4);

/** Bits 2 and 1 of the type: =, !=, >, <. / 種類のビット 2 と 1: =、!=、>、<。 */
function compare(type: number, a: number, b: number): boolean {
  switch (type & 6) {
    case 0: return a === b;
    case 2: return a !== b;
    case 4: return a > b;
    default: return a < b;
  }
}

/** The operations of 86 and 88. Shifts are those of the processor: by 32 to 63
 *  bits, nothing is left (or only the sign).
 *  86 と 88 の演算。シフトはプロセッサのものと同じで、32〜63 ビットずらすと、何も（または
 *  符号しか）残らない。 */
function combine(operation: number, a: number, b: number): number {
  const by = b & 63;
  switch (operation) {
    case 0: return (a + b) >>> 0;
    case 1: return Math.imul(a, b) >>> 0;
    case 2: return (a | b) >>> 0;
    case 3: return (a & b) >>> 0;
    case 4: return (a ^ b) >>> 0;
    case 5: return by > 31 ? 0 : (a << by) >>> 0;
    case 6: return by > 31 ? 0 : a >>> by;
    case 7: return ((a << (b & 31)) | (a >>> (-b & 31))) >>> 0;
    case 8: return (a >> Math.min(by, 31)) >>> 0;
    case 9: return floatBits(bitsToFloat(a) + bitsToFloat(b));
    case 10: return floatBits(bitsToFloat(a) * bitsToFloat(b));
    default: return a;
  }
}
