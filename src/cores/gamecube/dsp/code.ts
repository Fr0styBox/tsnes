/**
 * Writes a program of the DSP as one WebAssembly function. What each instruction
 * does is defined in interpreter.ts; this has to come to the same result, bit for
 * bit. When programs are compiled, and how they are run: compiler.ts.
 *
 * == Shape ==
 *
 *   run(entry, budget) → n
 *     load all registers into local variables
 *     loop
 *       jump table on `entry`
 *       ...the program, in the order of its addresses...
 *     store them, and where we are, and why
 *
 * The program is cut into BLOCKS: pieces that are only entered at the top and only
 * left at the bottom. How jumps between them become WebAssembly is
 * explained in ../jit/flow.ts. Calls and returns, and jumps to an address that is only
 * known while it runs, go through the table at the top.
 *
 * == Numbers ==
 *
 * An accumulator has 40 bits, in three registers. WebAssembly has integers of 64 bits,
 * so here each is a single one, with its sign in all bits above. After an addition, two
 * shifts by 24 cut it to 40 bits again and repeat the sign. The same
 * goes for the product. Its middle is in two registers on the DSP; the sum is what
 * matters, so that is kept, and one of the two, in case a program wants to see them.
 *
 * == Flags ==
 *
 * Nearly every calculation sets six flags, and nearly all of them are
 * overwritten without having been looked at. So an instruction only leaves its result
 * in variables of their own (`Result`), and the flags are made from that when somebody
 * wants to know: a condition, a program reading `sr`, or the end of the function. The
 * browser's compiler removes variables that nobody uses.
 *
 * That is within a block. At its end, one must know if the next block looks
 * at the flags before it sets them, or the one after that. `flagsWanted` finds out by
 * going through all of them backwards until nothing changes any more: a "liveness
 * analysis".
 *
 * == Loops ==
 *
 * The DSP compares each address with the end of the innermost loop. Here, the ends
 * of all loops are known in advance, as they are in the instructions that start
 * them. So the comparison is only written behind those instructions.
 *
 * == Ports ==
 *
 * Addresses from ff00 on aren't memory. Functions of ports.ts deal with those, except
 * where a value just has to be read. After such a call, an exception may wait, and then
 * the function returns, so that the next instruction is that of its handler.
 *
 * DSP のプログラムを、1 つの WebAssembly 関数に書き換える。各命令の動作は
 * interpreter.ts で定義されていて、ここでは結果が 1 ビットも違わないようにする。プロ
 * グラムをいつコンパイルし、どう実行するかは compiler.ts にある。
 *
 * == 構成 ==
 *
 *   run(entry, budget) → n
 *     全レジスタをローカル変数にロードする
 *     loop
 *       `entry` によるジャンプテーブル
 *       ...プログラム本体。アドレス順...
 *     レジスタ、今の場所、終わった理由をストアする
 *
 * プログラムは「ブロック」に分ける。先頭からしか入れず、末尾からしか出られない断片
 * のこと。ブロックの間のジャンプを WebAssembly でどう表すかは ../jit/flow.ts で説明し
 * ている。呼び出し、リターン、実行するまで飛び先がわからないジャンプは、先頭のテーブ
 * ルを通る。
 *
 * == 数 ==
 *
 * アキュムレータは 40 ビットで、3 つのレジスタに分かれている。WebAssembly には 64
 * ビット整数があるので、ここでは 1 つの整数で表し、上位のビットはすべて符号で埋める。
 * 足し算の後は、24 ビットのシフトを 2 回行えば、40 ビットに切り詰めて符号を付け直せ
 * る。積も同じ。DSP では積の中央が 2 つのレジスタに分かれているが、意味があるのはその
 * 和なので、和を保持する。プログラムが個別に読む場合のために、片方の値も持っておく。
 *
 * == フラグ ==
 *
 * ほとんどの計算は 6 つのフラグをセットするが、その大半は、誰にも見られないまま上書き
 * される。そこで命令は、結果を専用の変数に残すだけにし（`Result`）、フラグは必要に
 * なったときに作る。条件判定、プログラムによる `sr` の読み出し、関数の終わりがそれに当
 * たる。使われない変数は、ブラウザのコンパイラが取り除く。
 *
 * これは 1 つのブロックの中での話。ブロックの終わりでは、次のブロックか、さらに先のブ
 * ロックが、フラグをセットする前に見るかどうかを知る必要がある。`flagsWanted` は、変
 * 化がなくなるまで全ブロックを後ろからたどって、これを調べる。「生存解析」と呼ばれる
 * 方法。
 *
 * == ループ ==
 *
 * DSP は、すべてのアドレスを、いちばん内側のループの終わりと比べる。ここでは、ループ
 * の終わりは前もってわかっている。ループを始める命令の中に書いてあるからだ。そのため、
 * 比較はその場所にある命令の後にだけ書く。
 *
 * == ポート ==
 *
 * ff00 からのアドレスはメモリではない。値を読むだけで済むもの以外は、ports.ts の関数
 * が処理する。その呼び出しの後は、例外が待っていることがある。そのときは関数を終え、
 * 次にハンドラの命令が実行されるようにする。
 */

import { Flow } from "../jit/flow";
import { Code, Op2 } from "../jit/ops";
import { buildModule, I32, I64, type ImportedFunc, type Label, Mem, Op } from "../../n64/jit/wasm";
import { isLong } from "./interpreter";
import { isActive } from "./ports";
import { At, LEVELS, PORTS, R, RAM_WORDS, Signal, Sr, SR_BITS, TABLE, TABLE_WORDS } from "./state";

/** Why the function has returned. / 関数が戻ってきた理由。 */
export const enum Reason {
  /** After a jump. That is where a slice may end. / ジャンプの後。区切りになれる場所。 */
  Jump,
  /** After any other instruction, or before one that isn't compiled.
   *  ほかの命令の後か、コンパイルされていない命令の前。 */
  Other,
}

/** Functions of ports.ts that are called from in here.
 *  ここから呼び出す、ports.ts の関数。 */
const IMPORTS: readonly ImportedFunc[] = [
  { name: "load", params: [I32], results: [I32] },
  { name: "store", params: [I32, I32], results: [] },
];
const enum Fn { Load, Store, Wrap, Run }

const FLAGS = Sr.Flags;
const ALWAYS = 15;
/** if, j, call, ret, rti: bits 4 to 7 say which, and the lowest four the condition.
 *  if、j、call、ret、rti。どれかはビット 4〜7、条件は最下位の 4 ビットで決まる。 */
const isConditional = (op: number): boolean => op >> 9 === 1 && (op & 0x10) !== 0 && (op & 0xf0) >= 0x70;
/** jr, callr. */
const isByRegister = (op: number): boolean => op >> 8 === 0x17;
/** loopi, bloopi, loop, bloop. */
const isLoop = (op: number): boolean => op >> 9 === 0x1000 >> 9 || (op >> 8 === 0 && (op & 0xc0) === 0x40);

/** Which register an instruction writes that isn't about calculating, or -1.
 *  計算以外の命令が書き込むレジスタ。なければ -1。 */
function written(op: number): number {
  if (op >> 8 === 0 && ((op & 0xe0) === 0x80 || (op & 0xe0) === 0xc0)) return op & 31; // lri, lr
  if (op >> 9 === 0x1800 >> 9) return op & 31; // lrr
  if (op >> 10 === 0x1c00 >> 10) return (op >> 5) & 31; // mrr
  return -1;
}
/** And which one it reads. / 同じく、読むレジスタ。 */
function readFrom(op: number): number {
  if (op >> 8 === 0 && (op & 0xc0) === 0x40) return op & 31; // loop, bloop
  if (op >> 8 === 0 && (op & 0xe0) === 0xe0) return op & 31; // sr
  if (op >> 9 === 0x1a00 >> 9) return op & 31; // srr
  if (op >> 10 === 0x1c00 >> 10) return op & 31; // mrr
  return -1;
}
/** Left to the interpreter: `halt`, and changing the end of a loop by hand, since the
 *  ends must be known in advance.
 *  インタプリタに任せるもの: `halt` と、ループの終わりを直接書き換える命令。ループの終
 *  わりは、前もってわかっていなければならない。 */
const isLeftOut = (op: number): boolean => op === 0x0021 || written(op) === R.LoopEnd;

/** What an instruction means for the flags, and whether the function may be left
 *  after it. See `flagsWanted`.
 *  命令がフラグをどう扱うか、その後で関数を抜けることがあるか。`flagsWanted` を参照。 */
function flagUse(op: number): { reads: boolean; sets: boolean; leaves: boolean } {
  const top = op >> 12;
  const conditional = isConditional(op) || isByRegister(op);
  const reads = conditional ? (op & 15) !== ALWAYS : readFrom(op) === R.Sr;
  let sets = written(op) === R.Sr;
  let leaves = sets || isLeftOut(op) || (conditional && (op & 0xf0) !== 0x70);
  switch (top) {
    case 0: // addis, cmpis; addi, xori, andi, ori, cmpi, lsrn, asrn; lr, sr
      sets ||= op >> 10 === 1 || (op >> 9 === 1 && ((op & 0x90) === 0 || (op & 0xf0) === 0x80 || (op & 0xfe) === 0xca));
      leaves ||= op >> 8 === 0 && (op & 0xc0) === 0xc0;
      break;
    case 1: // lsl, lsr, asl, asr; sbset, si, lrr, srr
      sets ||= op >> 9 === 0x1400 >> 9;
      leaves ||= op >> 8 === 0x13 || op >> 8 === 0x16 || op >> 10 === 0x1800 >> 10;
      break;
    case 2: leaves = true; break; // lrs, srs
    case 3: case 4: case 5: case 6: case 7: sets = true; break;
    case 8: sets = (op & 0x700) === 0x100 || [2, 5, 6, 7].includes((op >> 8) & 15); break; // clr; cmp, tstprod, tstaxh
    case 14: break; // maddx to msubc / maddx〜msubc
    case 15: sets = ((op >> 9) & 1) === 0 || ((op >> 10) & 3) > 1; break; // all but madd and msub / madd と msub 以外
    default: sets = (op & 0x700) !== 0; // products that are only multiplied have 0 here / 掛けるだけのものは、ここが 0
  }
  // A second instruction that loads or stores. / ロードかストアをする 2 つ目の命令。
  if (top >= 3) leaves ||= (op & (top === 3 ? 0x7f : 0xff)) >= 0x20;
  return { reads, sets, leaves };
}

/** The blocks of a program, and what is known about them.
 *  プログラムのブロックと、それについてわかっていること。 */
interface Block {
  readonly from: number;
  /** Addresses of its instructions. / 中の命令のアドレス。 */
  readonly at: number[];
  /** Blocks that it goes on to, by address. / 続きのブロック。アドレスで表す。 */
  readonly next: number[];
}

/** Everything that the function needs to know about a program before it's written.
 *  関数を書き出す前に知っておくべき、プログラムについての情報。 */
export class Outline {
  readonly blocks: Block[] = [];
  readonly numbers = new Map<number, number>(); // address → which block / アドレス → 何番目のブロックか
  /** For the end of each loop, where it may begin. / ループの終わりごとの、始まりの候補。 */
  readonly loops = new Map<number, Set<number>>();
  /** Places where the function can be entered, or where a call returns.
   *  関数に入れる場所と、呼び出しから戻る場所。 */
  readonly entries = new Set<number>();
  /** Blocks that look at the flags before they set them.
   *  フラグをセットする前に見るブロック。 */
  readonly flagsWanted = new Set<number>();

  /**
   * Find all code: from the given places on, along all jumps. Behind a return or a
   * jump, there's usually the next routine, even if it's only reached through a
   * table of addresses. So that is taken for code, too, up to `size`. If it's data, it
   * makes a few strange blocks that never run.
   *
   * すべてのコードを見つける。渡された場所から、ジャンプをたどっていく。リターンや
   * ジャンプの後ろには、普通は次のルーチンがある。アドレスの表を通してしか呼ばれない
   * 場合もそうだ。そこで、`size` までは、それもコードとみなす。もしデータなら、実行さ
   * れることのない奇妙なブロックがいくつかできるだけ。
   */
  constructor(private readonly code: Uint16Array, size: number, from: Iterable<number>) {
    const work = [...from].filter((a) => a < size);
    for (const a of work) this.entries.add(a);
    const starts = new Set<number>(work);
    const seen = new Set<number>();
    const start = (a: number): void => {
      if (a >= RAM_WORDS) return;
      starts.add(a);
      if (!seen.has(a)) work.push(a);
    };
    while (work.length) {
      for (let a = work.pop()!; a < RAM_WORDS && !seen.has(a); a += this.length(a)) {
        seen.add(a);
        const op = code[a];
        const after = a + this.length(a);
        for (const to of this.targets(a)) start(to);
        if (isLoop(op)) {
          const end = this.loopEnd(a);
          const loop = this.loops.get(end) ?? new Set();
          this.loops.set(end, loop.add(after));
          start(after);
          start(end + 1);
          start(this.behind(a));
        }
        const stops = this.isEnd(op) || this.returnsHere(op) || isLeftOut(op);
        // After reading a sample, the handler for its end may run, and return here.
        // サンプルを読んだ後は、終わりのハンドラが実行され、ここに戻ってくることがある。
        const canBeEntered = stops ? after < size : this.readsActive(a);
        if (canBeEntered) this.entries.add(after);
        if (canBeEntered || (!stops && this.turns(op))) start(after);
        if (stops) break;
      }
    }
    // Blocks go from one start to the next. / ブロックは、開始位置から次の開始位置まで。
    for (const at of [...starts].filter((a) => seen.has(a)).sort((a, b) => a - b)) {
      const block: Block = { from: at, at: [], next: [] };
      for (let a = at; ; ) {
        block.at.push(a);
        const targets = this.targets(a);
        const after = a + this.length(a);
        if (!this.turns(code[a]) && !starts.has(after) && after < RAM_WORDS) {
          a = after;
          continue;
        }
        const ends = this.isEnd(code[a]) || this.returnsHere(code[a]) || isLeftOut(code[a]);
        const next = targets.filter((to) => !this.isFar(a, to));
        for (const to of targets) if (this.isFar(a, to)) this.entries.add(to);
        if (!ends) next.push(after);
        if (isLoop(code[a])) next.push(this.behind(a));
        for (const to of [...next]) if (this.loops.has(to - 1)) next.push(...this.loops.get(to - 1)!);
        block.next.push(...new Set(next));
        break;
      }
      this.numbers.set(at, this.blocks.length);
      this.blocks.push(block);
    }
    for (const a of [...this.entries]) if (!this.numbers.has(a)) this.entries.delete(a);
    for (const { next } of this.blocks) for (let i = next.length - 1; i >= 0; i--) if (!this.numbers.has(next[i])) next.splice(i, 1);
    this.findFlags();
  }

  length(a: number): number {
    return isLong(this.code[a]) ? 2 : 1;
  }
  /** The last instruction of a loop. `loop` and `loopi` repeat only the next one.
   *  ループの最後の命令。`loop` と `loopi` は、次の 1 命令だけを繰り返す。 */
  loopEnd(a: number): number {
    return this.length(a) === 2 ? this.code[a + 1] : a + 1;
  }
  /** Where to go on if the count is 0: behind that. / 回数が 0 のときの続きの場所。その後ろ。 */
  behind(a: number): number {
    const end = this.loopEnd(a);
    return end + 1 + (end < RAM_WORDS && isLong(this.code[end]) ? 1 : 0);
  }
  /** Does it use a port that needs a function? (`lrs` may mean another page. Then
   *  there's an entry too many.)
   *  関数の必要なポートを読むか。（`lrs` は別のページを指すこともある。その場合は、余分
   *  な入り口が 1 つできるだけ。） */
  private readsActive(a: number): boolean {
    const op = this.code[a];
    if (op >> 11 === 0x2000 >> 11) return isActive(op & 0xff);
    return op >> 5 === 0xc0 >> 5 && this.code[a + 1] >= PORTS && isActive(this.code[a + 1] & 0xff);
  }
  /** Places in the instruction itself where it may go, other than the next one: of `j`,
   *  `call` and `if`.
   *  命令自体に書かれた、次の命令以外の行き先。`j`、`call`、`if` のもの。 */
  targets(a: number): number[] {
    const op = this.code[a];
    if (!isConditional(op)) return [];
    const kind = op & 0xf0;
    if (kind === 0x70) return [a + 1 + this.length(a + 1)];
    return kind === 0x90 || kind === 0xb0 ? [this.code[a + 1]] : [];
  }
  /** It may go on in another place, so a block ends here.
   *  別の場所へ進むかもしれないので、ブロックはここで終わる。 */
  private turns(op: number): boolean {
    return isConditional(op) || isByRegister(op) || isLoop(op) || isLeftOut(op);
  }
  /** It never goes on with the next one. / 次の命令には進まない。 */
  isEnd(op: number): boolean {
    if (op === 0x0021) return true;
    return (op & 15) === ALWAYS && ((isConditional(op) && (op & 0xf0) !== 0x70) || isByRegister(op));
  }
  /** A call. / 呼び出し命令。 */
  returnsHere(op: number): boolean {
    return (isConditional(op) && (op & 0xf0) === 0xb0) || (isByRegister(op) && (op & 0x10) !== 0);
  }
  /** Calls, and jumps to other routines, take the way through the table: if they were
   *  part of the flow, all routines in between would become one large loop.
   *  呼び出しと、ほかのルーチンへのジャンプは、テーブルを通す。通常の流れとして扱うと、
   *  間にあるルーチンがすべて、1 つの大きなループになってしまう。 */
  isFar(a: number, to: number): boolean {
    const op = this.code[a];
    return this.returnsHere(op) || (isConditional(op) && (op & 0xf0) === 0x90 && Math.abs(to - a) >= 0x100);
  }

  private findFlags(): void {
    const { blocks, code, flagsWanted } = this;
    for (let again = true; again; ) {
      again = false;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const { from, at, next } = blocks[i];
        if (flagsWanted.has(from)) continue;
        let wanted: boolean | null = null;
        for (const a of at) {
          const { reads, sets, leaves } = flagUse(code[a]);
          if (reads) wanted = true;
          else if (sets) wanted = false;
          else if (leaves) wanted = true;
          if (wanted !== null) break;
        }
        if (wanted ?? (next.length === 0 || next.some((to) => flagsWanted.has(to)))) {
          flagsWanted.add(from);
          again = true;
        }
      }
    }
  }
}

/** Where the flags come from that haven't been made yet. The numbers are in local
 *  variables of their own.
 *  まだ作っていないフラグの元になるもの。数値は専用のローカル変数にある。 */
interface Result {
  /** The result is all 40 bits (`result`), or 16 of them (`half`).
   *  結果は 40 ビット全体（`result`）か、そのうち 16 ビット（`half`）。 */
  readonly half: boolean;
  /** How to find Carry: compare the result with what was there before (`first`).
   *  Carry の求め方。結果を、元の値（`first`）と比べる。 */
  readonly carry: "none" | "add" | "subtract";
  /** `over` has it in its sign. / `over` の符号に入っている。 */
  readonly overflow: boolean;
  /** Only for `half`: is the accumulator looked at for Large?
   *  `half` のときだけ使う。Large のためにアキュムレータを見るか。 */
  readonly large: boolean;
}
const PLAIN: Result = { half: false, carry: "none", overflow: false, large: true };

export class Writer {
  private readonly f = new Code([I32, I32], [I32]);
  private readonly flow: Flow;

  // Parameters and local variables. An "a" in a comment means that it's an address.
  // 引数とローカル変数。
  private readonly entry = 0;
  private readonly budget = 1;
  private readonly i32 = (n: number): number[] => Array.from({ length: n }, () => this.f.local(I32));
  private readonly i64 = (n: number): number[] => Array.from({ length: n }, () => this.f.local(I64));
  /** ar, ix, wr and the tops of the stacks, as in R: numbers from 0 to ffff.
   *  ar、ix、wr、スタックの一番上。R と同じ順。0〜ffff の数。 */
  private readonly low = this.i32(16);
  /** ax0.l, ax1.l, ax0.h, ax1.h, with their signs. / 符号付き。 */
  private readonly ax = this.i32(4);
  private readonly ac = this.i64(2);
  private readonly prod = this.i64(1)[0];
  private readonly m2 = this.i32(1)[0];
  private readonly page = this.i32(1)[0];
  private readonly sr = this.i32(1)[0];
  /** Its sign says that there was an Overflow since it was last looked at.
   *  前に見たとき以後に Overflow があれば、負の数になる。 */
  private readonly overflowed = this.i64(1)[0];
  private readonly n = this.i32(1)[0];
  private readonly pc = this.i32(1)[0];
  private readonly reason = this.i32(1)[0];
  private readonly changed = this.i32(1)[0];
  /** An exception waits. / 例外が待っている。 */
  private readonly leave = this.i32(1)[0];
  /** What the second instruction has loaded. / 2 つ目の命令がロードした値。 */
  private readonly late = this.i32(2);
  /** For short use. / 一時的に使うもの。 */
  private readonly t = this.i32(2);
  private readonly w = this.i64(2);
  // For the flags: see Result. / フラグ用。Result を参照。
  private readonly result = this.i64(1)[0];
  private readonly first = this.i64(1)[0];
  private readonly over = this.i64(1)[0];
  private readonly half = this.i32(1)[0];

  private pending: Result | null = null;
  /** Instructions of the block that aren't in `n` yet.
   *  ブロックの中の、まだ `n` に足していない命令の数。 */
  private count = 0;
  /** The current instruction may have called something of ports.ts.
   *  今の命令が、ports.ts の関数を呼んだかもしれない。 */
  private mayLeave = false;
  private out!: Label;
  private top!: Label;

  private constructor(private readonly outline: Outline, private readonly code: Uint16Array) {
    const { blocks, numbers, entries } = outline;
    this.flow = new Flow(blocks.map(({ next }) => next.map((a) => numbers.get(a)!)), new Set([...entries].map((a) => numbers.get(a)!)), 0);
  }

  /** Make a module of a program. `entries`: for each address, what to pass as `entry`,
   *  0 if that isn't possible.
   *  プログラムのモジュールを作る。`entries`: アドレスごとの、`entry` として渡す値。入
   *  れないアドレスは 0。 */
  static write(outline: Outline, code: Uint16Array): { bytes: Uint8Array<ArrayBuffer>; entries: Uint16Array } {
    const w = new Writer(outline, code);
    const entries = new Uint16Array(RAM_WORDS);
    for (const a of outline.entries) entries[a] = w.flow.numbers.get(outline.numbers.get(a)!)!;
    w.whole();
    return { bytes: buildModule(IMPORTS, { wrap: wrapping(), run: w.f }, { pages: 1, shared: false }), entries };
  }

  private whole(): void {
    const { f, outline } = this;
    this.registers(true);
    this.out = f.block();
    this.top = f.loop();
    this.flow.write(f, this.entry, (i) => this.block(outline.blocks[i], i));
    f.end().op(Op.unreachable);
    f.end();
    this.gatherOverflow();
    this.registers(false);
    f.i32(0).get(this.pc).mem(Mem.i32_store, At.Signals + 4 * Signal.Pc);
    f.i32(0).get(this.reason).mem(Mem.i32_store, At.Signals + 4 * Signal.Reason);
    f.get(this.changed).if_();
    f.i32(0).i32(1).mem(Mem.i32_store, At.Signals + 4 * Signal.Changed);
    f.end();
    f.get(this.n);
  }

  /** Load or store all registers. / 全レジスタをロードまたはストアする。 */
  private registers(load: boolean): void {
    const { f } = this;
    const at = (n: number): number => At.Registers + 2 * n;
    const simple = (local: number, n: number, signed = false): void => {
      if (load) f.i32(0).mem(signed ? Mem.i32_load16_s : Mem.i32_load16_u, at(n)).set(local);
      else f.i32(0).get(local).mem(Mem.i32_store16, at(n));
    };
    this.low.forEach((local, i) => simple(local, i));
    this.ax.forEach((local, i) => simple(local, R.AxL + i, true));
    simple(this.page, R.Page);
    simple(this.m2, R.ProdM2);
    simple(this.sr, R.Sr);
    /** Three registers that make up a number of 40 bits. / 40 ビットの数を作る 3 つのレジスタ。 */
    const long = (local: number, h: number, m: number, l: number): void => {
      if (load) {
        f.i32(0).mem(Mem.i64_load8_s, at(h)).i64(32).op(Op.i64_shl);
        f.i32(0).mem(Mem.i64_load16_u, at(m)).i64(16).op(Op.i64_shl, Op.i64_add);
        f.i32(0).mem(Mem.i64_load16_u, at(l)).op(Op.i64_add).set(local);
      } else {
        f.i32(0).get(local).mem(Mem.i64_store16, at(l));
        f.i32(0).get(local).i64(16).op(Op.i64_shr_u).mem(Mem.i64_store16, at(m));
        f.i32(0).get(local).i64(32).op(Op.i64_shr_u).mem(Mem.i64_store16, at(h));
      }
    };
    for (const d of [0, 1]) long(this.ac[d], R.AcH + d, R.AcM + d, R.AcL + d);
    const { prod, m2 } = this;
    if (load) {
      long(prod, R.ProdH, R.ProdM, R.ProdL);
      f.get(prod).get(m2).op(Op.i64_extend_i32_u).i64(16).op(Op.i64_shl, Op.i64_add).set(prod);
    } else {
      f.get(prod).get(m2).op(Op.i64_extend_i32_u).i64(16).op(Op.i64_shl, Op.i64_sub).set(prod);
      f.i32(0).get(prod).mem(Mem.i64_store16, at(R.ProdL));
      f.i32(0).get(prod).i64(16).op(Op.i64_shr_u).mem(Mem.i64_store16, at(R.ProdM));
      f.i32(0).get(prod).i64(32).op(Op.i64_shr_u).i64(0xff).op(Op.i64_and).mem(Mem.i64_store16, at(R.ProdH));
    }
  }

  // ---- blocks, and ways between them / ブロックと、その間の移動 -------------------------

  private block({ at }: Block, index: number): void {
    const { code, outline } = this;
    this.pending = null;
    this.count = 0;
    at.forEach((a, i) => {
      const op = code[a];
      this.mayLeave = false;
      if (isLeftOut(op)) {
        this.exit(a, Reason.Other);
        return;
      }
      this.count++;
      const after = a + outline.length(a);
      if (i < at.length - 1) {
        this.instruction(op, after - 1);
        if (this.mayLeave) this.leaveIf(after);
        return;
      }
      if (this.jump(a, op, after, index)) return;
      this.instruction(op, after - 1);
      this.goOn(after, false, index);
    });
  }

  /** Instructions that decide what comes next. False if it's none.
   *  次にどこへ行くかを決める命令。そうでなければ false を返す。 */
  private jump(a: number, op: number, after: number, index: number): boolean {
    const { f, low } = this;
    const operand = this.code[after - 1];
    if (isLoop(op)) {
      const immediate = op >> 12 === 1;
      if (immediate) f.i32(op & 0xff);
      else this.readRegister(op & 31);
      const count = this.t[0];
      f.set(count);
      if (!immediate || op & 0xff) {
        f.get(count).if_();
        this.push(R.Calls, () => f.i32(after));
        this.push(R.LoopEnd, () => f.i32(this.outline.loopEnd(a)));
        this.push(R.LoopCount, () => f.get(count));
        this.path(() => this.goOn(after, false, -1));
        f.end();
      }
      this.goOn(this.outline.behind(a), false, -1);
      return true;
    }
    const byRegister = isByRegister(op);
    if (!byRegister && !isConditional(op)) return false;
    const always = (op & 15) === ALWAYS;
    const kind = byRegister ? (op & 0x10 ? 0xb0 : 0x90) : op & 0xf0;
    if (kind === 0x70) { // if
      if (!always) {
        this.condition(op & 15);
        f.op(Op.i32_eqz).if_();
        this.path(() => this.goOn(after + this.outline.length(after), false, -1));
        f.end();
      }
      this.goOn(after, false, index);
      return true;
    }
    if (!always) {
      this.condition(op & 15);
      f.if_();
    }
    this.path(() => {
      const { pc } = this;
      if (byRegister) f.get(low[(op >> 5) & 7]).set(pc);
      if (kind === 0xb0) this.push(R.Calls, () => f.i32(after));
      if (kind >= 0xd0) {
        if (kind === 0xf0) { // rti
          this.pop(R.Data);
          this.setStatus();
          this.mayLeave = true;
          this.checkWaiting();
        }
        this.pop(R.Calls);
        f.set(pc);
      }
      if (byRegister || kind >= 0xd0) this.goAnywhere(true, true);
      else this.goOn(operand, true, -1, this.outline.isFar(a, operand));
    });
    if (!always) {
      f.end();
      this.goOn(after, false, index);
    }
    return true;
  }

  /** Write something that ends in another place. What was known here is still
   *  true behind it.
   *  別の場所へ行って終わる部分を書く。その後ろでは、ここでわかっていたことがそのまま成
   *  り立つ。 */
  private path(write: () => void): void {
    const { pending, count, mayLeave } = this;
    write();
    Object.assign(this, { pending, count, mayLeave });
  }

  /** The instruction is done, and the next one is at `to`. `index`: the block that ends
   *  here, if this is its very end; then the next one follows by itself.
   *  命令が終わり、次の命令は `to` にある。`index`: ここがブロックの本当の末尾なら、その番
   *  号。その場合、次のブロックには自然に進む。 */
  private goOn(to: number, jumped: boolean, index: number, far = false): void {
    const { f, low, outline, n } = this;
    f.get(n).i32(this.count).op(Op.i32_add).set(n);
    this.count = 0;
    const loop = outline.loops.get(to - 1);
    if (loop) {
      // Is this the end of the innermost loop, and does it go on?
      // いちばん内側のループの終わりか。続きがあるか。
      const [calls, end, count] = [low[R.Calls], low[R.LoopEnd], low[R.LoopCount]];
      f.get(count).i32(0).op(Op.i32_ne).get(end).i32(to - 1).op(Op.i32_eq, Op.i32_and).if_();
      f.get(count).i32(1).op(Op.i32_sub).tee(count).if_();
      this.path(() => {
        f.get(calls).set(this.pc);
        if (jumped) this.stopIf(null);
        if (this.mayLeave) this.leaveIf(null);
        for (const start of loop) {
          if (!outline.numbers.has(start)) continue;
          f.get(calls).i32(start).op(Op.i32_eq).if_();
          this.path(() => this.goTo(start, false));
          f.end();
        }
        this.goAnywhere(false, false);
      });
      f.end();
      this.endLoop();
      f.end();
    }
    if (jumped) this.stopIf(to);
    if (this.mayLeave) this.leaveIf(to);
    this.goTo(to, index >= 0 && outline.numbers.get(to) === index + 1, far);
  }
  private endLoop(): void {
    for (const stack of [R.Calls, R.LoopEnd, R.LoopCount]) {
      this.pop(stack);
      this.f.op(Op.drop);
    }
  }

  /** Go to a block. If there is none at this address, leave the function.
   *  ブロックへ行く。そのアドレスにブロックがなければ、関数を抜ける。 */
  private goTo(to: number, behind: boolean, far = false): void {
    const { f, flow, outline } = this;
    const number = outline.numbers.get(to);
    if (number === undefined) return this.exit(to, Reason.Other);
    if (outline.flagsWanted.has(to)) this.makeFlags();
    if (far) f.i32(flow.numbers.get(number)!).set(this.entry).br(this.top);
    else flow.goto(f, this.entry, number, behind);
  }

  /** Go to the address in `pc`. `check`: a loop may end there.
   *  `pc` のアドレスへ行く。`check`: そこがループの終わりかもしれない。 */
  private goAnywhere(jumped: boolean, check: boolean): void {
    const { f, low, n, pc } = this;
    if (this.count) f.get(n).i32(this.count).op(Op.i32_add).set(n);
    this.count = 0;
    this.makeFlags();
    if (check) {
      const count = low[R.LoopCount];
      f.get(count).i32(0).op(Op.i32_ne).get(low[R.LoopEnd]).get(pc).i32(1).op(Op.i32_sub, Op.i32_eq, Op.i32_and).unlikely().if_();
      f.get(count).i32(1).op(Op.i32_sub).tee(count).if_();
      f.get(low[R.Calls]).set(pc);
      f.else_();
      this.endLoop();
      f.end();
      f.end();
    }
    if (jumped) this.stopIf(null);
    if (this.mayLeave) this.leaveIf(null);
    f.get(pc).i32(RAM_WORDS).op(Op.i32_lt_u).if_();
    f.get(pc).i32(1).op(Op.i32_shl).mem(Mem.i32_load16_u, At.Entries).tee(this.entry).brIf(this.top);
    f.end();
    this.exit(null, Reason.Other);
  }

  /** Leave the function; the next instruction is at `to`, or at `pc` if that is null.
   *  関数を抜ける。次の命令は `to` にある。null なら `pc` のアドレス。 */
  private exit(to: number | null, reason: Reason): void {
    const { f, n } = this;
    this.path(() => {
      this.makeFlags();
      if (this.count) f.get(n).i32(this.count).op(Op.i32_add).set(n);
      if (to !== null) f.i32(to).set(this.pc);
      f.i32(reason).set(this.reason);
      f.br(this.out);
    });
  }
  private leaveIf(to: number | null): void {
    this.f.get(this.leave).unlikely().if_();
    this.exit(to, Reason.Other);
    this.f.end();
  }
  /** After a jump: is it enough? / ジャンプの後。もう十分に実行したか。 */
  private stopIf(to: number | null): void {
    this.f.get(this.n).get(this.budget).op(Op.i32_ge_s).unlikely().if_();
    this.exit(to, Reason.Jump);
    this.f.end();
  }
  private checkWaiting(): void {
    this.f.i32(0).mem(Mem.i32_load, At.Signals + 4 * Signal.Waiting).set(this.leave);
  }

  // ---- registers / レジスタ ----------------------------------------------------------

  private push(stack: number, value: () => void): void {
    const { f, low } = this;
    const i = stack - R.Calls;
    this.level(i);
    f.get(low[stack]).mem(Mem.i32_store16, At.Stacks + 2 * LEVELS * i);
    this.changeDepth(i, 1);
    value();
    f.set(low[stack]);
  }
  /** Leaves the value on WebAssembly's stack. / 値を WebAssembly のスタックに残す。 */
  private pop(stack: number): void {
    const { f, low } = this;
    const i = stack - R.Calls;
    f.get(low[stack]);
    this.changeDepth(i, -1);
    this.level(i);
    f.mem(Mem.i32_load16_u, At.Stacks + 2 * LEVELS * i).set(low[stack]);
  }
  /** Push where the next value of stack `i` goes, in bytes from its beginning.
   *  スタック `i` で次に値を置く場所を積む。先頭からのバイト数。 */
  private level(i: number): void {
    this.f.i32(0).mem(Mem.i32_load8_u, At.Depths + i).i32(LEVELS - 1).op(Op.i32_and).i32(1).op(Op.i32_shl);
  }
  private changeDepth(i: number, by: number): void {
    this.f.i32(0).i32(0).mem(Mem.i32_load8_u, At.Depths + i).i32(by).op(Op.i32_add).mem(Mem.i32_store8, At.Depths + i);
  }

  /** Push a register as readRegister() in state.ts reads it: from 0 to ffff.
   *  state.ts の readRegister()と同じ読み方で、レジスタの値を積む。0〜ffff。 */
  private readRegister(n: number): void {
    const { f, ac, prod, m2 } = this;
    const [t] = this.t;
    if (n >= R.AcM) {
      // Bits 16 to 39, as a number with a sign. In 40-bit mode, it's limited to 16 bits.
      // ビット 16〜39 を符号付きの数として見る。40 ビットモードでは、16 ビットに収める。
      f.get(ac[n - R.AcM]).i64(16).op(Op.i64_shr_s, Op.i32_wrap_i64).tee(t);
      f.i32(0x7fff).i32(0x8000).get(t).i32(0).op(Op.i32_ge_s, Op.select);
      f.get(t).get(t).op(Op2.i32_extend16_s, Op.i32_eq).get(this.sr).i32(Sr.Wide).op(Op.i32_and, Op.i32_eqz, Op.i32_or, Op.select);
      f.i32(0xffff).op(Op.i32_and);
    } else if (n >= R.AcL) f.get(ac[n - R.AcL]).op(Op.i32_wrap_i64).i32(0xffff).op(Op.i32_and);
    else if (n >= R.AxL) f.get(this.ax[n - R.AxL]).i32(0xffff).op(Op.i32_and);
    else if (n < R.Calls) f.get(this.low[n]);
    else if (n < R.AcH) this.pop(n);
    else if (n < R.Page) f.get(ac[n - R.AcH]).i64(32).op(Op.i64_shr_s, Op.i32_wrap_i64).i32(0xffff).op(Op.i32_and);
    else if (n === R.Page) f.get(this.page);
    else if (n === R.Sr) {
      this.makeFlags();
      this.pending = null;
      this.gatherOverflow();
      f.get(this.sr);
    } else if (n === R.ProdL) f.get(prod).op(Op.i32_wrap_i64).i32(0xffff).op(Op.i32_and);
    else if (n === R.ProdM2) f.get(m2);
    else {
      f.get(prod).i64(16).op(Op.i64_shr_s, Op.i32_wrap_i64).get(m2).op(Op.i32_sub);
      if (n === R.ProdH) f.i32(16).op(Op.i32_shr_u).i32(0xff).op(Op.i32_and);
      else f.i32(0xffff).op(Op.i32_and);
    }
  }

  /** Write what is on WebAssembly's stack to a register, as writeRegister() does.
   *  WebAssembly のスタックにある値を、writeRegister()と同じようにレジスタに書く。 */
  private writeRegister(n: number, wide: "now" | "before" = "now"): void {
    const { f, ac, prod, m2 } = this;
    const [t] = this.t;
    const [w] = this.w;
    /** Change bits of a long number, those in `mask`. / 長い数の、`mask` のビットを変える。 */
    const part = (local: number, mask: bigint, shift: number, signed: boolean): void => {
      f.set(t).get(local).i64(~mask).op(Op.i64_and);
      f.get(t).op(signed ? Op.i64_extend_i32_s : Op.i64_extend_i32_u);
      if (shift) f.i64(shift).op(Op.i64_shl);
      f.op(Op.i64_or).set(local);
    };
    if (n >= R.AcM) {
      const a = ac[n - R.AcM];
      f.set(t);
      f.get(t).op(Op2.i32_extend16_s, Op.i64_extend_i32_s).i64(16).op(Op.i64_shl);
      f.get(a).i64(~0xffff0000n).op(Op.i64_and).get(t).i32(0xffff).op(Op.i32_and, Op.i64_extend_i32_u).i64(16).op(Op.i64_shl, Op.i64_or);
      f.get(wide === "before" ? this.wideBefore : this.sr).i32(Sr.Wide).op(Op.i32_and, Op.select).set(a);
    } else if (n >= R.AcL) {
      f.i32(0xffff).op(Op.i32_and);
      part(ac[n - R.AcL], 0xffffn, 0, false);
    } else if (n >= R.AxL) f.op(Op2.i32_extend16_s).set(this.ax[n - R.AxL]);
    else if (n < R.Calls) f.i32(0xffff).op(Op.i32_and).set(this.low[n]);
    else if (n < R.AcH) {
      f.set(this.t[1]);
      this.push(n, () => f.get(this.t[1]).i32(0xffff).op(Op.i32_and));
    } else if (n < R.Page) {
      f.op(Op2.i32_extend8_s);
      part(ac[n - R.AcH], ~0xffffffffn, 32, true);
    } else if (n === R.Page) f.i32(0xff).op(Op.i32_and).set(this.page);
    else if (n === R.Sr) {
      f.i32(SR_BITS).op(Op.i32_and);
      this.setStatus();
      this.checkWaiting();
      this.mayLeave = true;
    } else {
      // The product is one number here: add the difference to what the register had.
      // ここでは積は 1 つの数なので、レジスタの元の値との差を足す。
      f.i32(n === R.ProdH ? 0xff : 0xffff).op(Op.i32_and).set(t);
      this.readRegister(n);
      f.set(this.t[1]);
      const sign = (local: number): Code => (n === R.ProdH ? f.get(local).op(Op2.i32_extend8_s) : f.get(local));
      sign(t).op(Op.i64_extend_i32_s);
      sign(this.t[1]).op(Op.i64_extend_i32_s, Op.i64_sub).i64(n === R.ProdH ? 32 : n === R.ProdL ? 0 : 16).op(Op.i64_shl);
      f.set(w).get(prod).get(w).op(Op.i64_add).set(prod);
      if (n === R.ProdM2) f.get(t).set(m2);
    }
  }
  /** `sr` as it was before the instruction, if that changes it.
   *  命令が `sr` を変える場合の、実行前の `sr`。 */
  private readonly wideBefore = this.i32(1)[0];

  /** Set all of `sr`. / `sr` 全体をセットする。 */
  private setStatus(): void {
    this.f.set(this.sr).i64(0).set(this.overflowed);
    this.pending = null;
  }
  private gatherOverflow(): void {
    const { f, sr, overflowed } = this;
    f.get(sr).get(overflowed).i64(63).op(Op.i64_shr_u, Op.i32_wrap_i64).i32(7).op(Op.i32_shl, Op.i32_or).set(sr);
    f.i64(0).set(overflowed);
  }

  /** Move address `n` as move() in interpreter.ts does: 1 down, 2 up, 3 by ix.
   *  interpreter.ts の move()と同じようにアドレス `n` を動かす。1 減らす、2 増やす、3 ix
   *  の分だけ。 */
  private move(n: number, how: number, step = n): void {
    if (!how) return;
    const { f, low } = this;
    const [a, last] = [low[R.Ar + n], low[R.Wr + n]];
    const [moved] = this.t;
    if (how === 2) {
      // Past the end, all lower bits change from 1 to 0, and the one above them.
      // 末尾を越えると、下位ビットがすべて 1 から 0 に変わり、すぐ上のビットも変わる。
      f.get(a).i32(1).op(Op.i32_add).tee(moved);
      f.get(last).i32(1).op(Op.i32_add).i32(0);
      f.get(a).get(moved).op(Op.i32_xor).get(last).i32(1).op(Op.i32_or).i32(1).op(Op.i32_shl, Op.i32_gt_u, Op.select);
      f.op(Op.i32_sub).i32(0xffff).op(Op.i32_and).set(a);
      return;
    }
    const by = (): Code => (how === 1 ? f.i32(-1) : f.get(low[R.Ix + step]).op(Op2.i32_extend16_s));
    // Usually there is no ring buffer. / たいていはリングバッファではない。
    f.get(last).i32(0xffff).op(Op.i32_eq).if_(I32);
    f.get(a);
    by().op(Op.i32_add).i32(0xffff).op(Op.i32_and);
    f.else_();
    f.get(a);
    by().get(last).call(Fn.Wrap);
    f.end();
    f.set(a);
  }

  // ---- memory / メモリ ------------------------------------------------------------------

  /** Load from the address in `a` into `to`. / `a` のアドレスから `to` にロードする。 */
  private load(a: number, to: number): void {
    const { f } = this;
    f.get(a).i32(TABLE + TABLE_WORDS).op(Op.i32_ge_u).unlikely().if_();
    f.get(a).call(Fn.Load).set(to);
    this.checkWaiting();
    f.else_();
    f.get(a).i32(1).op(Op.i32_shl).mem(Mem.i32_load16_u, At.Data).set(to);
    f.end();
    this.mayLeave = true;
  }
  /** Store `value` to the address in `a`. / `a` のアドレスに `value` をストアする。 */
  private store(a: number, value: number): void {
    const { f } = this;
    f.i32(1).set(this.changed);
    f.get(a).i32(RAM_WORDS).op(Op.i32_ge_u).unlikely().if_();
    f.get(a).get(value).call(Fn.Store);
    this.checkWaiting();
    f.else_();
    f.get(a).i32(1).op(Op.i32_shl).get(value).mem(Mem.i32_store16, At.Data);
    f.end();
    this.mayLeave = true;
  }
  /** The same with an address that is known now. / アドレスがすでにわかっている場合。 */
  private loadFrom(address: number): void {
    const { f } = this;
    if (address < TABLE + TABLE_WORDS) f.i32(0).mem(Mem.i32_load16_u, At.Data + 2 * address);
    else if (address < PORTS) f.i32(0);
    else if (!isActive(address & 0xff)) f.i32(0).mem(Mem.i32_load16_u, At.Ports + 2 * (address & 0xff));
    else {
      f.i32(address).call(Fn.Load);
      this.checkWaiting();
      this.mayLeave = true;
    }
  }
  private storeTo(address: number, value: number): void {
    const { f } = this;
    f.i32(1).set(this.changed);
    if (address < RAM_WORDS) f.i32(0).get(value).mem(Mem.i32_store16, At.Data + 2 * address);
    else if (address >= PORTS) {
      f.i32(address).get(value).call(Fn.Store);
      this.checkWaiting();
      this.mayLeave = true;
    }
  }

  // ---- flags / フラグ -------------------------------------------------------------------

  /** Leave the result of an instruction for the flags. `local` has it.
   *  命令の結果を、フラグのために残す。値は `local` にある。 */
  private flags(local: number, result: Result = PLAIN): void {
    this.f.get(local).set(this.result);
    this.pending = result;
  }

  /** Put the flags of the last result into `sr`. / 最後の結果のフラグを `sr` に入れる。 */
  private makeFlags(): void {
    const { f, pending, sr, result, first, over, half } = this;
    if (!pending) return;
    f.get(sr).i32(~FLAGS).op(Op.i32_and);
    const bit = (b: number): void => { f.i32(31 - Math.clz32(b)).op(Op.i32_shl, Op.i32_or); };
    const low = (): Code => f.get(result).op(Op.i32_wrap_i64);
    if (pending.half) {
      f.get(half).op(Op.i32_eqz);
      bit(Sr.Zero);
      f.get(half).i32(15).op(Op.i32_shr_u);
      bit(Sr.Negative);
      f.get(half).get(half).i32(1).op(Op.i32_shl, Op.i32_xor).i32(15).op(Op.i32_shr_u).i32(1).op(Op.i32_and, Op.i32_eqz);
      bit(Sr.Small);
    } else {
      f.get(result).op(Op.i64_eqz);
      bit(Sr.Zero);
      f.get(result).i64(0).op(Op.i64_lt_s);
      bit(Sr.Negative);
      low();
      low().i32(1).op(Op.i32_shl, Op.i32_xor).i32(0).op(Op.i32_ge_s);
      bit(Sr.Small);
    }
    if (pending.large) {
      low().op(Op.i64_extend_i32_s).get(result).op(Op.i64_ne);
      bit(Sr.Large);
    }
    // Both have their sign repeated up to bit 63, so that comparing without a sign works
    // as it would with 40 bits.
    // どちらも符号がビット 63 まで続いているので、符号なしの比較は、40 ビットの数として
    // 比べるのと同じ結果になる。
    if (pending.carry === "add") {
      f.get(first).get(result).op(Op2.i64_gt_u);
      bit(Sr.Carry);
    } else if (pending.carry === "subtract") {
      f.get(first).get(result).op(Op2.i64_lt_u, Op.i32_eqz);
      bit(Sr.Carry);
    }
    if (pending.overflow) {
      f.get(over).i64(63).op(Op.i64_shr_u, Op.i32_wrap_i64);
      bit(Sr.Overflow);
    }
    f.set(sr);
  }

  /** Push whether a condition is true (condition() in interpreter.ts).
   *  条件が成り立つかどうかを積む（interpreter.ts の condition()）。 */
  private condition(cc: number): void {
    const { f, sr, result, over, half } = this;
    const { pending } = this;
    const simple = pending !== null && cc >> 1 < 3;
    if (!simple && cc >> 1 !== 6 && cc !== ALWAYS) {
      this.makeFlags();
      this.pending = null;
    }
    const flag = (b: number): Code => f.get(sr).i32(b).op(Op.i32_and);
    const zero = (): void => {
      if (!simple) flag(Sr.Zero);
      else if (pending!.half) f.get(half).op(Op.i32_eqz);
      else f.get(result).op(Op.i64_eqz);
    };
    /** Negative or Overflow, but not both: less than 0 if there were more bits.
     *  Negative か Overflow の片方だけ: ビット数に限りがなければ 0 より小さい。 */
    const less = (): void => {
      if (!simple) f.get(sr).get(sr).i32(2).op(Op.i32_shr_u, Op.i32_xor).i32(Sr.Overflow).op(Op.i32_and);
      else if (pending!.half) f.get(half).i32(15).op(Op.i32_shr_u);
      else {
        f.get(result);
        if (pending!.overflow) f.get(over).op(Op.i64_xor);
        f.i64(0).op(Op.i64_lt_s);
      }
    };
    /** With the last bit, a condition is the opposite. / 最後のビットが 1 なら、逆の条件になる。 */
    let opposite = (cc & 1) === 0;
    switch (cc >> 1) {
      case 0: less(); break;
      case 1: less(); zero(); f.op(Op.i32_or); break;
      case 2: zero(); break;
      case 3: flag(Sr.Carry); break;
      case 4: flag(Sr.Large); break;
      case 5:
        flag(Sr.Large | Sr.Small).op(Op.i32_eqz);
        flag(Sr.Zero).op(Op.i32_or);
        break;
      case 6: flag(Sr.Matches); break;
      default:
        opposite = false;
        if (cc === ALWAYS) f.i32(1);
        else flag(Sr.Overflow);
    }
    if (opposite) f.op(Op.i32_eqz);
  }

  // ---- calculating / 計算 ------------------------------------------------------------------

  /** Cut to 40 bits, and repeat the sign. / 40 ビットに切り詰め、符号を上に広げる。 */
  private cut(): void {
    this.f.i64(24).op(Op.i64_shl).i64(24).op(Op.i64_shr_s);
  }
  /** Set an accumulator to what is on the stack, and the flags for it.
   *  スタックの値をアキュムレータに入れ、そのフラグをセットする。 */
  private set(d: number): void {
    this.cut();
    this.f.set(this.ac[d]);
    this.flags(this.ac[d]);
  }
  /** Add what is on the stack to an accumulator, or subtract it. `keep`: only set the
   *  flags, to compare.
   *  スタックの値をアキュムレータに足す、または引く。`keep`: 比較用。フラグだけをセットす
   *  る。 */
  private add(d: number, subtract = false, keep = false): void {
    const { f, first, over, overflowed, result } = this;
    const [, b] = this.w;
    f.set(b).get(this.ac[d]).tee(first).get(b).op(subtract ? Op.i64_sub : Op.i64_add);
    this.cut();
    f.set(result);
    // Overflow. Adding: the result's sign is that of neither. Subtracting: the signs were
    // different, and the result's isn't that of the first.
    // Overflow。足し算: 結果の符号が、どちらの符号とも違う。引き算: 2 つの符号が違い、結果
    // の符号が 1 つ目と違う。
    f.get(first).get(result).op(Op.i64_xor);
    f.get(b).get(subtract ? first : result).op(Op.i64_xor, Op.i64_and).tee(over);
    f.get(overflowed).op(Op.i64_or).set(overflowed);
    if (!keep) f.get(result).set(this.ac[d]);
    this.pending = { half: false, carry: subtract ? "subtract" : "add", overflow: true, large: true };
  }
  /** Shift the number in `ac[d]`, by one that is on the stack: shiftBy() in
   *  interpreter.ts.
   *  `ac[d]` の数を、スタックにある数だけシフトする。interpreter.ts の shiftBy()。 */
  private shiftBy(d: number, withSign: boolean): void {
    const { f, ac } = this;
    const [by] = this.t;
    f.set(by);
    // 7 bits with a sign, and -64 is 0. / 符号付き 7 ビット。-64 は 0 とみなす。
    f.get(by).i32(25).op(Op.i32_shl).i32(25).op(Op.i32_shr_s).i32(0).get(by).i32(63).op(Op.i32_and, Op.select).tee(by);
    f.i32(0).op(Op.i32_gt_s).if_(I64);
    f.get(ac[d]).get(by).op(Op.i64_extend_i32_u, Op.i64_shl);
    f.else_();
    this.unsigned(d, withSign);
    f.i32(0).get(by).op(Op.i32_sub, Op.i64_extend_i32_u, withSign ? Op.i64_shr_s : Op.i64_shr_u);
    f.end();
    this.set(d);
  }
  private unsigned(d: number, withSign: boolean): void {
    this.f.get(this.ac[d]);
    if (!withSign) this.f.i64(0xffffffffffn).op(Op.i64_and);
  }
  /** Set the middle of an accumulator to the number on the stack, which has 16 bits.
   *  アキュムレータの中央を、スタックにある 16 ビットの数にする。 */
  private setMiddle(d: number): void {
    const { f, ac, half } = this;
    f.set(half);
    f.get(ac[d]).i64(~0xffff0000n).op(Op.i64_and).get(half).op(Op.i64_extend_i32_u).i64(16).op(Op.i64_shl, Op.i64_or).set(ac[d]);
    this.flags(ac[d], { half: true, carry: "none", overflow: false, large: true });
  }
  /** As it is, never limited. / 制限せず、そのままの値。 */
  private middle(d: number): void {
    this.f.get(this.ac[d]).i64(16).op(Op.i64_shr_u, Op.i32_wrap_i64).i32(0xffff).op(Op.i32_and);
  }
  /** The same as a factor, with its sign. / 同じものを、符号付きの因数として積む。 */
  private middleSigned(d: number): void {
    this.f.get(this.ac[d]).i64(16).op(Op.i64_shr_u, Op.i32_wrap_i64, Op2.i32_extend16_s);
  }
  /** A number that belongs into the middle: times 10000. / 中央に入る数。10000 倍する。 */
  private toMiddle(): void {
    this.f.op(Op.i64_extend_i32_s).i64(16).op(Op.i64_shl);
  }
  /** ax0 or ax1 as a number of 32 bits. / 32 ビットの数として見た ax0 か ax1。 */
  private wholeAx(s: number): void {
    this.f.get(this.ax[2 + s]).i32(16).op(Op.i32_shl).get(this.ax[s]).i32(0xffff).op(Op.i32_and, Op.i32_or, Op.i64_extend_i32_s);
  }
  /** Double a product, unless the mode says no. / モードで止められていなければ、積を 2 倍にする。 */
  private doubled(): void {
    this.f.get(this.sr).i32(13).op(Op.i32_shr_u).i32(1).op(Op.i32_and).i32(1).op(Op.i32_xor, Op.i64_extend_i32_u, Op.i64_shl);
  }
  /** Multiply two numbers of 16 bits, with signs. / 符号付き 16 ビットの数を 2 つ掛ける。 */
  private times(): void {
    this.f.op(Op.i32_mul, Op.i64_extend_i32_s);
    this.doubled();
  }
  private rounded(): void {
    const { f } = this;
    const [w] = this.w;
    f.set(w).get(w).get(w).i64(16).op(Op.i64_shr_u).i64(1).op(Op.i64_and).i64(0x7fff).op(Op.i64_add, Op.i64_add).i64(~0xffff).op(Op.i64_and);
  }
  private setProduct(): void {
    this.f.set(this.prod).i32(0).set(this.m2);
  }
  /** Add what is on the stack to the product, or subtract it.
   *  スタックの値を積に足す、または引く。 */
  private accumulate(subtract: boolean): void {
    const { f, prod } = this;
    const [w] = this.w;
    f.set(w).get(prod).get(w).op(subtract ? Op.i64_sub : Op.i64_add);
    this.cut();
    this.setProduct();
  }
  /** 0 nothing, 1 mvz, 2 ac, 3 mv: see interpreter.ts. / interpreter.ts を参照。 */
  private withProduct(how: number, d: number): void {
    const { f, prod } = this;
    if (!how) return;
    f.get(prod);
    if (how === 1) this.rounded();
    else if (how === 2) f.get(this.ac[d]).op(Op.i64_add);
    this.set(d);
  }

  // ---- instructions / 命令 ------------------------------------------------------------------
  // In the same order as in interpreter.ts, and with the same names in comments.
  // interpreter.ts と同じ順序で、コメントの命令名も同じ。

  /** Any that isn't a jump. `operand`: where its second word is.
   *  ジャンプ以外の命令。`operand`: 2 ワード目の場所。 */
  private instruction(op: number, operand: number): void {
    const { f } = this;
    const top = op >> 12;
    if (top === 0) return this.control(op, this.code[operand]);
    if (top === 1) return this.immediate(op, this.code[operand]);
    if (top === 2) return this.short(op);
    const second = op & (top === 3 ? 0x7f : 0xff);
    // Only these two change what the loads depend on.
    // ロードの動作を決めるモードを変えるのは、この 2 つだけ。
    const changes = op >> 9 === 0x8e00 >> 9;
    if (changes) f.get(this.sr).set(this.wideBefore);
    const late = this.second(second);
    if (top === 3) this.logic(op);
    else if (top < 8) this.sum(op);
    else this.multiply(op);
    late.forEach((n, i) => {
      f.get(this.late[i]);
      this.writeRegister(n, changes ? "before" : "now");
    });
  }

  private control(op: number, operand: number): void {
    const { f, low } = this;
    const byte = op & 0xff;
    const small = (byte << 24) >> 24;
    if (op >= 0x0800) { // lris
      f.i32(small);
      return this.writeRegister(R.AxL + ((op >> 8) & 7));
    }
    const d = (op >> 8) & 1;
    const long = (v: number): Code => f.i64(((v << 16) >> 16) * 0x10000);
    switch (op >> 9) {
      case 2: long(small); return this.add(d); // addis
      case 3: long(small); return this.add(d, true, true); // cmpis
      case 0: {
        if (d) return;
        const n = op & 31;
        switch (byte >> 5) {
          case 0:
            if (byte >= 0x10) this.move(op & 3, 3, (op >> 2) & 3); // addarn
            else if (byte >= 0x0c) { // subarn
              const [a, by] = [low[R.Ar + (op & 3)], low[R.Ix + (op & 3)]];
              f.get(a).get(by).op(Op2.i32_extend16_s).get(low[R.Wr + (op & 3)]).i32(0x10000).op(Op.i32_or).call(Fn.Wrap).set(a);
            } else if (byte >= 0x04) this.move(op & 3, byte >> 2); // dar, iar
            return;
          case 4: f.i32(operand); return this.writeRegister(n); // lri
          case 6: this.loadFrom(operand); return this.writeRegister(n); // lr
          case 7: { // sr
            const value = this.t[1];
            this.readRegister(n);
            f.set(value);
            return this.storeTo(operand, value);
          }
        }
        return;
      }
    }
    switch (byte >> 4) {
      case 0x0: long(operand); return this.add(d); // addi
      case 0x2: this.middle(d); f.i32(operand).op(Op.i32_xor); return this.setMiddle(d); // xori
      case 0x4: this.middle(d); f.i32(operand).op(Op.i32_and); return this.setMiddle(d); // andi
      case 0x6: this.middle(d); f.i32(operand).op(Op.i32_or); return this.setMiddle(d); // ori
      case 0x8: long(operand); return this.add(d, true, true); // cmpi
      case 0xa: case 0xc: { // andf, andcf, lsrn, asrn
        if ((byte & 0xfe) === 0xca) {
          f.i32(0);
          this.middle(1);
          f.op(Op.i32_sub);
          return this.shiftBy(0, byte === 0xcb);
        }
        const { sr } = this;
        f.get(sr).i32(~Sr.Matches).op(Op.i32_and);
        this.middle(d);
        f.i32(operand).op(Op.i32_and).i32(byte < 0xc0 ? 0 : operand).op(Op.i32_eq).i32(6).op(Op.i32_shl, Op.i32_or).set(sr);
        return;
      }
      case 0x1: { // ilrr
        const a = low[op & 3];
        f.get(a).i32(RAM_WORDS).op(Op.i32_lt_u).if_(I32);
        f.get(a).i32(1).op(Op.i32_shl).mem(Mem.i32_load16_u, At.Code);
        f.else_().i32(0).end();
        this.writeRegister(R.AcM + d);
        return this.move(op & 3, (op >> 2) & 3);
      }
    }
  }

  private immediate(op: number, operand: number): void {
    const { f, ac, low, sr } = this;
    const byte = op & 0xff;
    const [, value] = this.t;
    switch ((op >> 8) & 15) {
      case 0x2: case 0x3: { // sbclr, sbset
        const bit = 1 << ((op & 7) + 6);
        const set = op & 0x100;
        if (bit === Sr.Overflowed) f.i64(0).set(this.overflowed);
        f.get(sr).i32(set ? bit : ~bit).op(set ? Op.i32_or : Op.i32_and).set(sr);
        if (set && bit & (Sr.Interrupts | Sr.Nudges)) {
          this.checkWaiting();
          this.mayLeave = true;
        }
        return;
      }
      case 0x4: case 0x5: { // lsl, lsr, asl, asr
        const d = (op >> 8) & 1;
        const by = op & 63;
        if (byte & 0x40) {
          this.unsigned(d, byte >= 0xc0);
          f.i64((64 - by) & 63).op(byte >= 0xc0 ? Op.i64_shr_s : Op.i64_shr_u);
        } else f.get(ac[d]).i64(by).op(Op.i64_shl);
        return this.set(d);
      }
      case 0x6: // si
        f.i32(operand).set(value);
        return this.storeTo(PORTS | byte, value);
      case 0x8: case 0x9: { // lrr
        const n = (op >> 5) & 3;
        this.load(low[n], this.late[0]);
        f.get(this.late[0]);
        this.writeRegister(op & 31);
        return this.move(n, (op >> 7) & 3);
      }
      case 0xa: case 0xb: { // srr
        const n = (op >> 5) & 3;
        this.readRegister(op & 31);
        f.set(value);
        this.store(low[n], value);
        return this.move(n, (op >> 7) & 3);
      }
      default: // mrr
        this.readRegister(op & 31);
        this.writeRegister((op >> 5) & 31);
    }
  }

  private short(op: number): void {
    const { f, page } = this;
    const n = (op >> 8) & 7;
    const [, value] = this.t;
    const near = op & 0xff;
    const isLoad = op < 0x2800;
    const [to] = this.late;
    if (!isLoad) {
      if (op >= 0x2c00) this.readRegister(R.AcL + (n & 3)); // srs
      else if (n < 2) this.readRegister(R.AcH + n); // srsh
      else return;
      f.set(value);
    }
    // Nearly always it's the page with the ports. / ほとんどの場合、ポートのあるページ。
    f.get(page).i32(PORTS >> 8).op(Op.i32_eq).if_();
    if (isLoad) {
      this.loadFrom(PORTS | near);
      f.set(to);
    } else this.storeTo(PORTS | near, value);
    f.else_();
    const [address] = this.t;
    f.get(page).i32(8).op(Op.i32_shl).i32(near).op(Op.i32_or).set(address);
    if (isLoad) this.load(address, to);
    else this.store(address, value);
    f.end();
    if (isLoad) { // lrs
      f.get(to);
      this.writeRegister(R.AxL + n);
    }
  }

  private logic(op: number): void {
    const { f, ax } = this;
    const d = (op >> 8) & 1;
    const factor = (): Code => f.get(ax[2 + ((op >> 9) & 1)]);
    const which = ((op >> 9) & 7) | ((op & 0x80) >> 4);
    if (which >= 0xa) { // lsrnrx, asrnrx, lsrnr, asrnr
      if (which < 0xe) factor();
      else this.middle(1 - d);
      return this.shiftBy(d, which === 0xc || which === 0xd || which === 0xf);
    }
    this.middle(d);
    if (which === 9) f.i32(0xffff).op(Op.i32_xor); // not
    else {
      if (which < 6) factor().i32(0xffff).op(Op.i32_and); // xorr, andr, orr
      else this.middle(1 - d); // andc, orc, xorc
      f.op([Op.i32_xor, Op.i32_xor, Op.i32_and, Op.i32_and, Op.i32_or, Op.i32_or, Op.i32_and, Op.i32_or, Op.i32_xor][which]);
    }
    this.setMiddle(d);
  }

  private sum(op: number): void {
    const { f, ac, ax, prod } = this;
    const d = (op >> 8) & 1;
    const s = (op >> 9) & 3;
    const group = op >> 11;
    /** ax0, ax1, the other accumulator, or the product.
     *  ax0、ax1、もう 1 つのアキュムレータ、積のどれか。 */
    const long = (): void => {
      if (s < 2) this.wholeAx(s);
      else f.get(s === 2 ? ac[1 - d] : prod);
    };
    switch (group) {
      case 0x8: case 0xa: case 0xc: f.get(ax[s]); this.toMiddle(); break; // addr, subr, movr
      case 0x9: case 0xb: case 0xd: long(); break; // addax, add, addp, subax, sub, subp, movax, mov, movp
      case 0xe:
        if (s < 2) f.get(ax[s]).i32(0xffff).op(Op.i32_and, Op.i64_extend_i32_u); // addaxl
        else f.i64(s === 2 ? 0x10000 : 1); // incm, inc
        break;
      default:
        if (s < 2) f.i64(s === 0 ? 0x10000 : 1); // decm, dec
        else if (s === 2) { // neg: 0 - ac
          const { first, over, overflowed, result } = this;
          const [, b] = this.w;
          f.i64(0).set(first).get(ac[d]).set(b).i64(0).get(b).op(Op.i64_sub);
          this.cut();
          f.tee(result).get(b).op(Op.i64_and).tee(over).get(overflowed).op(Op.i64_or).set(overflowed);
          f.get(result).set(ac[d]);
          this.pending = { half: false, carry: "subtract", overflow: true, large: true };
          return;
        } else f.i64(0).get(prod).op(Op.i64_sub); // movnp
    }
    if (group === 0xc || group === 0xd || (group === 0xf && s === 3)) this.set(d);
    else this.add(d, group === 0xa || group === 0xb || group === 0xf);
  }

  private multiply(op: number): void {
    const { f, ac, ax, prod } = this;
    const d = (op >> 8) & 1;
    const s = (op >> 12) & 1;
    const t = (op >> 11) & 1;
    const [product] = this.w;
    if (op < 0xe000 && (op & 0x0700) === 0x0100) {
      switch (op >> 12) {
        case 0x8: f.i64(0); return this.set(t); // clr
        case 0x9: f.get(ac[t]).i64(16).op(Op.i64_shr_s); return this.set(t); // asr16
        case 0xa: { // abs: (v xor sign) - sign / abs: (v xor 符号) - 符号
          f.get(ac[t]).get(ac[t]).i64(63).op(Op.i64_shr_s).tee(product).op(Op.i64_xor).get(product).op(Op.i64_sub);
          return this.set(t);
        }
        case 0xb: return this.flags(ac[t]); // tst
        default: // cmpaxh
          f.get(ax[2 + s]);
          this.toMiddle();
          return this.add(t, true, true);
      }
    }
    switch (op >> 13) {
      case 4: // 8..., 9...
        if (op < 0x9000) return this.special((op >> 8) & 15);
        this.withProduct((op >> 9) & 3, d); // mul
        f.get(ax[t]).get(ax[2 + t]);
        this.times();
        return this.setProduct();
      case 5: { // mulx. Lower halves have no sign, if the mode says so.
                // mulx。モードによっては、下位半分を符号なしとして扱う
        this.withProduct((op >> 9) & 3, d);
        const factor = (local: number, lower: boolean): void => {
          f.get(local);
          if (lower) f.i32(0xffff).op(Op.i32_and).get(local).get(this.sr).i32(Sr.Unsigned).op(Op.i32_and, Op.select);
          f.op(Op.i64_extend_i32_s);
        };
        factor(ax[2 * s], !s);
        factor(ax[1 + 2 * t], !t);
        f.op(Op.i64_mul);
        this.doubled();
        return this.setProduct();
      }
      case 6: // mulc. Its factor is from before the accumulator changes.
              // mulc。因数には、アキュムレータが変わる前の値を使う
        this.middleSigned(s);
        f.get(ax[2 + t]);
        this.times();
        f.set(this.w[1]);
        this.withProduct((op >> 9) & 3, d);
        f.get(this.w[1]);
        return this.setProduct();
    }
    const a = (op >> 9) & 1;
    switch ((op >> 10) & 7) {
      case 0: case 1: // maddx, msubx
        f.get(ax[2 * a]).get(ax[1 + 2 * d]);
        this.times();
        return this.accumulate((op & 0x400) !== 0);
      case 2: case 3: // maddc, msubc
        this.middleSigned(a);
        f.get(ax[2 + d]);
        this.times();
        return this.accumulate((op & 0x400) !== 0);
      case 4: case 5:
        if (a) { // madd, msub
          f.get(ax[d]).get(ax[2 + d]);
          this.times();
          return this.accumulate((op & 0x400) !== 0);
        }
        if (op & 0x400) { // lsr16
          this.unsigned(d, false);
          f.i64(16).op(Op.i64_shr_u);
        } else f.get(ac[d]).i64(16).op(Op.i64_shl); // lsl16
        return this.set(d);
      case 6: { // addpaxz
        const { first, result } = this;
        f.get(prod);
        this.cut();
        f.set(first).get(prod);
        this.rounded();
        f.get(ax[2 + a]);
        this.toMiddle();
        f.op(Op.i64_add);
        this.cut();
        f.tee(ac[d]).set(result);
        this.pending = { half: false, carry: "add", overflow: false, large: true };
        return;
      }
      default: // clrl, movpz
        f.get(a ? prod : ac[d]);
        this.rounded();
        this.set(d);
    }
  }

  private special(which: number): void {
    const { f, ac, ax, prod, sr } = this;
    const mode = (bit: number, on: boolean): void => {
      f.get(sr).i32(on ? bit : ~bit).op(on ? Op.i32_or : Op.i32_and).set(sr);
    };
    switch (which) {
      case 0x2: f.get(ac[1]); return this.add(0, true, true); // cmp
      case 0x3: // mulaxh
        f.get(ax[2]).get(ax[2]);
        this.times();
        return this.setProduct();
      case 0x4: f.i64(0).set(prod).i32(0x10).set(this.m2); return; // clrp
      case 0x5: return this.flags(prod); // tstprod
      case 0x6: case 0x7: // tstaxh
        f.get(ax[2 + (which & 1)]).i32(0xffff).op(Op.i32_and).set(this.half);
        this.pending = { half: true, carry: "none", overflow: false, large: false };
        return;
      case 0xa: return mode(Sr.Single, false); // m2
      case 0xb: return mode(Sr.Single, true); // m0
      case 0xc: return mode(Sr.Unsigned, false); // clr15
      case 0xd: return mode(Sr.Unsigned, true); // set15
      case 0xe: return mode(Sr.Wide, false); // set16
      case 0xf: return mode(Sr.Wide, true); // set40
    }
  }

  /** The second instruction. Returns the registers that `late` has to go to.
   *  2 つ目の命令。`late` の値を入れるレジスタを返す。 */
  private second(op: number): number[] {
    const { f, low, late } = this;
    const n = op & 3;
    const [, value] = this.t;
    if (op >= 0xc0) { // 'ldax, 'ld
      const one = n === 3 ? (op >> 5) & 1 : n;
      this.load(low[one], late[0]);
      // Both in the same part of the RAM: both get the first.
      // RAM の同じ部分にあれば、両方とも 1 つ目の値になる。
      f.get(low[one]).get(low[3]).op(Op.i32_xor).i32(0x400).op(Op.i32_lt_u).unlikely().if_();
      f.get(late[0]).set(late[1]);
      f.else_();
      this.load(low[3], late[1]);
      f.end();
      this.move(one, op & 4 ? 3 : 2);
      this.move(3, op & 8 ? 3 : 2);
      if (n === 3) return [R.AxH + ((op >> 4) & 1), R.AxL + ((op >> 4) & 1)];
      return [op & 0x20 ? R.AxH : R.AxL, (op & 0x10 ? R.AxH : R.AxL) + 1];
    }
    if (op >= 0x80) { // 'ls, 'sl
      const from = op & 2 ? 3 : 0;
      this.readRegister(R.AcM + (op & 1));
      f.set(value);
      this.store(low[3 - from], value);
      this.load(low[from], late[0]);
      this.move(0, op & 4 ? 3 : 2);
      this.move(3, op & 8 ? 3 : 2);
      return [R.AxL + ((op >> 4) & 3)];
    }
    if (op >= 0x40) { // 'l
      this.load(low[n], late[0]);
      this.move(n, op & 4 ? 3 : 2);
      return [R.AxL + ((op >> 3) & 7)];
    }
    if (op >= 0x20) { // 's
      this.readRegister(R.AcL + ((op >> 3) & 3));
      f.set(value);
      this.store(low[n], value);
      this.move(n, op & 4 ? 3 : 2);
    } else if (op >= 0x10) { // 'mv
      this.readRegister(R.AcL + (op & 3));
      f.set(late[0]);
      return [R.AxL + ((op >> 2) & 3)];
    } else this.move(n, op >> 2); // 'dr, 'ir, 'nr
    return [];
  }
}

/** The function wrapped() of state.ts: (address, step, last) → address. Bit 16 of
 *  `last`: subtract.
 *  state.ts の wrapped()と同じ関数: (address, step, last) → address。`last` のビット 16:
 *  引き算。 */
function wrapping(): Code {
  const f = new Code([I32, I32, I32], [I32]);
  const [address, step, last] = [0, 1, 2];
  const [added, moved, size, above, longer] = [f.local(I32), f.local(I32), f.local(I32), f.local(I32), f.local(I32)];
  const up = f.local(I32);
  const subtract = f.local(I32);
  f.get(last).i32(16).op(Op.i32_shr_u).set(subtract);
  f.get(last).i32(0xffff).op(Op.i32_and).tee(last).i32(1).op(Op.i32_add).set(size);
  f.i32(2).i32(31).get(last).i32(1).op(Op.i32_or, Op.i32_clz, Op.i32_sub, Op.i32_shl).set(above);
  // `added` is ~step, if it's to be subtracted: step xor -1. / 引くときの `added` は ~step、つまり step xor -1。
  f.get(step).i32(0).get(subtract).op(Op.i32_sub, Op.i32_xor).set(added);
  f.get(address).get(added).op(Op.i32_add).get(subtract).op(Op.i32_add).set(moved);
  // Up: step >= 0, or when subtracting, -8000 < step < 0.
  // 増やす場合: step >= 0。引き算なら -8000 < step < 0。
  f.get(step).i32(0).op(Op.i32_lt_s).get(step).i32(-0x8000).op(Op.i32_gt_s, Op.i32_and);
  f.get(step).i32(0).op(Op.i32_ge_s).get(subtract).op(Op.select).set(up);
  // From here on, `above` is 0 if there was no carry into that bit.
  // ここからの `above` は、そのビットへの桁上がりがなければ 0。
  f.get(address).get(added).op(Op.i32_xor).get(moved).op(Op.i32_xor).get(above).op(Op.i32_and).set(above);
  f.get(up).if_();
  f.get(moved).get(size).i32(0).get(above).op(Op.select, Op.i32_sub).i32(0xffff).op(Op.i32_and, Op.return_);
  f.end();
  f.get(moved).get(size).op(Op.i32_add).set(longer);
  f.get(moved).get(longer).get(longer).get(moved).op(Op.i32_xor).get(above).op(Op.i32_and, Op.select).i32(0xffff).op(Op.i32_and);
  return f;
}
