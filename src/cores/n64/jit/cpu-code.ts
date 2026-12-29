/**
 * CPU recompiler, part 1: MIPS code → one WebAssembly function.
 *
 * jit/cpu.ts decides what to compile and when to run it. This file takes a few
 * addresses that execution arrives at and translates everything reachable from
 * them without calls or indirect jumps: roughly, one function of the game (a
 * "region").
 *
 * == Exactness ==
 *
 * The interpreter (../cpu/cpu.ts) defines what is correct, including when
 * things happen: events and interrupts are only looked at between basic blocks
 * (../cpu/blocks.ts). So the generated code
 *
 *  - subtracts each block's length from `left`, the cycles until the next
 *    event, at the block's end, and returns if none are left;
 *  - writes the exact `left` to memory before calling anything that could
 *    ask for the time, such as a hardware register;
 *  - never handles a rare case itself. Misaligned or unmapped addresses,
 *    overflow, FPU disabled, uncommon instructions: it "bails", which
 *    means it saves the registers as they were before the instruction
 *    and has the interpreter finish the block from there.
 *
 * == Shape ==
 *
 *   region(entry) → next pc
 *     load the registers it uses from memory into locals
 *     jump to `entry`
 *       ...segments, in address order...
 *     exit: store the registers it changes
 *           if bailing, call finish()
 *
 * A segment is code between two labels (places something jumps to). One block
 * can run through several: falling into a label is not a block boundary, so
 * nothing is checked there.
 *
 * == Control flow ==
 *
 * Wasm has no goto, only jumps out of a `block` and back to the top of an
 * enclosing `loop`. Keeping segments in address order, a forward jump leaves a
 * `block` that ends right before its target, and each backward jump makes a
 * `loop` from its target to its source. What that can't express is a jump into
 * the middle of a loop, most often returning from a call made there. Those go
 * to the top of the loop with the target's number in `entry`, and the loop
 * starts with a jump table on that.
 *
 * CPU 再コンパイラ、その 1: MIPS コード → 1 つの WebAssembly 関数。
 *
 * 何をコンパイルし、いつ実行するかは jit/cpu.ts が決める。このファイルは、実行
 * が到達するアドレスをいくつか受け取り、そこから関数呼び出しも間接ジャンプも使
 * わずに行ける範囲のコードをすべて翻訳する。おおよそゲームの関数 1 つ分
 * にあたり、これをリージョン（region）と呼ぶ。
 *
 * == 正確さ ==
 *
 * 何が正しい動作かは、インタプリタ（../cpu/cpu.ts）が決める。これには、いつ
 * 起きるかも含まれる。イベントと割り込みを調べるのは、基本ブロックとブロックの
 * 間だけ（../cpu/blocks.ts）。そのため、生成するコードは次のように動く。
 *
 * - 次のイベントまでのサイクル数を `left` に持ち、各ブロックの終わりでブロック
 *   の長さを引く。残りがなくなれば戻る。
 * - ハードウェアレジスタのように、時刻を知る必要があるかもしれないものを呼ぶ前
 *   に、正確な `left` をメモリに書く。
 * - まれな場合は、自分では処理しない。アラインメントの合わないアドレス、マップ
 *   されていないアドレス、オーバーフロー、FPU が無効のとき、あまり使われない
 *   命令がこれにあたる。このときは離脱（bail）する。つまり、その命令を実行する
 *   前のレジスタを保存し、ブロックの残りをインタプリタに実行させる。
 *
 * == 構成 ==
 *
 *   region(entry) → 次の PC
 *     使うレジスタをメモリからローカル変数に読み込む
 *     `entry` へジャンプする
 *       ...セグメントをアドレス順に並べたもの...
 *     exit: 変更したレジスタをメモリに書き戻す
 *           離脱する場合は finish() を呼ぶ
 *
 * セグメントは、ラベル（どこかからジャンプしてくる場所）で区切られたコード。1
 * つのブロックが、いくつかのセグメントにまたがることもある。前のセグメントから
 * 続けてラベルに入っても、そこはブロックの境目ではないので、何も調べない。
 *
 * == 制御フロー ==
 *
 * Wasm に goto はない。できるのは、`block` の外へ出るジャンプと、自分を囲む
 * `loop` の先頭へ戻るジャンプだけ。セグメントをアドレス順に並べておくと、前方へ
 * のジャンプは、飛び先の直前で終わる `block` から出るジャンプになる。後方への
 * ジャンプがあれば、飛び先からジャンプ元までを `loop` にする。これで表せないの
 * は、ループの途中へ外から飛び込むジャンプで、ループの中で呼び出した関数から
 * 戻ってくる場合がほとんど。そのときは、飛び先の番号を `entry` に入れてループの
 * 先頭へ行き、そこにあるジャンプテーブルで振り分ける。
 */

import { BLOCK_SPAN, cyclesOf, isIdleLoop } from "../cpu/blocks";
import { NOTHING } from "../cpu/cop1";
import {
  CPU_COP0,
  CPU_FCR31,
  CPU_FPR,
  CPU_FPU_DOUBLES,
  CPU_FPU_LAST,
  CPU_FPU_SINGLES,
  CPU_GPR,
  CPU_LEFT,
  CPU_LOAD_MAP,
  CPU_NEXT_PC,
  CPU_PC,
  CPU_STORE_MAP,
  CPU_VALUE,
  RDRAM_SIZE,
} from "../memory";
import { F32, F64, Func, I32, I64, type ImportedFunc, type Label, Mem, Op, type ValType } from "./wasm";

/** What generated code can call. read() and write() take an address and
 *  the MIPS opcode, and pass the data through CPU_VALUE.
 *  生成したコードから呼び出せる関数。read() と write() はアドレスと MIPS の
 *  オペコードを受け取り、データは CPU_VALUE を通して受け渡す。 */
export const IMPORTS: readonly ImportedFunc[] = [
  { name: "read", params: [I32, I32], results: [I32] }, //  0 done, 1 bail / 0 = 完了、1 = 離脱
  { name: "write", params: [I32, I32], results: [I32] }, // 0 done, 1 bail, 2 done but code changed
                                                         // 0 = 完了、1 = 離脱、2 = 完了したがコードが変わった
  { name: "mfc0", params: [I32], results: [I32] },
  { name: "finish", params: [I32], results: [] },
];
const READ = 0;
const WRITE = 1;
const MFC0 = 2;
const FINISH = 3;
/** Functions of our own that every module has (see oddTest()).
 *  すべてのモジュールに入れる、自前の関数（oddTest() を参照）。 */
const ODD_SINGLES = IMPORTS.length;
const ODD_DOUBLES = IMPORTS.length + 1;

/** finish(): complete the block with the interpreter, starting at CPU_PC.
 *  finish(): ブロックの残りを、CPU_PC からインタプリタで実行する。 */
export const BAIL = 0x400;
/** That instruction is in a delay slot, and CPU_NEXT_PC comes after it.
 *  その命令は遅延スロットにあり、次は CPU_NEXT_PC へ進む。 */
export const BAIL_SLOT = 0x100;
/** finish(): the idle loop at CPU_PC, (low byte) long, completed a pass.
 *  finish(): CPU_PC にある待ちループ（長さは下位バイト）が 1 周した。 */
export const IDLE = 0x200;

/** HI and LO follow the general registers in memory; number them so.
 *  HI と LO は、メモリ上で汎用レジスタの後に続いている。番号もそれに合わせる。 */
const HI = 32;
const LO = 33;

const CU1 = 1 << 29;
// In FCR31 (cpu/cop1.ts):
// FCR31 のビット（cpu/cop1.ts）:
const CONDITION = 1 << 23;
/** What decides if arithmetic can be compiled, and what it has to be:
 *  rounding to nearest, "inexact" not wanted as an exception, but reported
 *  before.
 *  算術演算をコンパイルしたコードで実行してよいかを決めるビットと、そのあるべき
 *  値。丸めは最近接で、「不正確」（inexact）は例外にしない設定だが、報告は
 *  すでに済んでいること。 */
const ARITHMETIC = 3 | (1 << 7) | (1 << 2);
const ORDINARY = 1 << 2;

/** How an instruction ends its block. / 命令がブロックをどのように終わらせるか。 */
const enum End {
  /** It doesn't. / 終わらせない。 */
  None,
  Branch,
  Jump,
  Call,
  JumpReg,
  CallReg,
  /** Afterwards, with execution going on behind it (MTC0).
   *  この命令の後で終わる。実行はその次から続く（MTC0）。 */
  After,
  /** With an exception, or a return from one. / 例外、または例外からの復帰で終わる。 */
  Stop,
}

/**
 * Decode only as far as control flow is concerned. MIPS instructions are all
 * 32 bits, with the major opcode in the top six; 0 (SPECIAL) and 1 (REGIMM)
 * have their real opcode elsewhere, and 0x10 and 0x11 are the coprocessors,
 * system control and FPU.
 *
 * 制御フローに関係する部分だけをデコードする。MIPS の命令はすべて 32 ビットで、
 * 上位 6 ビットが主オペコード。0（SPECIAL）と 1（REGIMM）では、本当のオペコード
 * が別の場所にある。0x10 と 0x11 はコプロセッサで、前者がシステム制御、後者が
 * FPU。
 */
function endOf(op: number): End {
  const rs = (op >>> 21) & 31;
  const fn = op & 0x3f;
  switch (op >>> 26) {
    case 0x00:
      if (fn === 0x08) return End.JumpReg;
      if (fn === 0x09) return End.CallReg;
      return fn === 0x0c || fn === 0x0d ? End.Stop : End.None;
    case 0x01: {
      const rt = (op >>> 16) & 31;
      return rt < 4 || (rt >= 0x10 && rt < 0x14) ? End.Branch : End.None;
    }
    case 0x02: return End.Jump;
    case 0x03: return End.Call;
    case 0x04: case 0x05: case 0x06: case 0x07:
    case 0x14: case 0x15: case 0x16: case 0x17: return End.Branch;
    case 0x10: return rs < 2 ? End.None : rs >= 0x10 && fn === 0x18 ? End.Stop : End.After;
    case 0x11: return rs === 0x08 && (op & 0x1c0000) === 0 ? End.Branch : End.None;
  }
  return End.None;
}

/**
 * "Branch likely": the delay slot is skipped if the branch isn't taken.
 * Compilers used them to move a loop's first instruction to its end.
 *
 * 「branch likely」: 分岐しないときは、遅延スロットを実行しない。コンパイラは
 * これを使って、ループの最初の命令をループの末尾に移していた。
 */
const isLikely = (op: number): boolean => {
  const major = op >>> 26;
  if (major === 0x01) return (op & 0x20000) !== 0;
  if (major === 0x11) return (op & 0x20000) !== 0;
  return major >= 0x14;
};

const set = (...ranges: [number, number][]): Set<number> => {
  const s = new Set<number>();
  for (const [a, b] of ranges) for (let i = a; i <= b; i++) s.add(i);
  return s;
};
/**
 * Opcodes we compile, as ranges: SPECIAL's functions, major opcodes, and the
 * FPU's functions.
 *
 * コンパイルできるオペコードの範囲。順に、SPECIAL の機能番号、主オペコード、FPU
 * の機能番号。
 */
const NATIVE_SPECIAL = set([0, 0], [2, 4], [6, 9], [0x0f, 0x14], [0x16, 0x1b], [0x20, 0x27], [0x2a, 0x2b],
  [0x2d, 0x2d], [0x2f, 0x2f], [0x38, 0x38], [0x3a, 0x3c], [0x3e, 0x3f]);
const NATIVE_MAJOR = set([2, 0x0f], [0x14, 0x17], [0x19, 0x19], [0x20, 0x2b], [0x2e, 0x2f], [0x31, 0x31],
  [0x35, 0x35], [0x37, 0x37], [0x39, 0x39], [0x3d, 0x3d], [0x3f, 0x3f]);
const NATIVE_FLOAT = set([0, 7], [0x0c, 0x0f], [0x24, 0x24], [0x30, 0x3f]);

/** Can this be compiled? Everything else is left to the interpreter. For
 *  instance, reading and writing FCR31: few do, and they need all of it.
 *  コンパイルできる命令か。それ以外はすべてインタプリタに任せる。たとえば FCR31
 *  の読み書きがそうで、使うコードは少ないうえに、FCR31 のすべてのビットが必要に
 *  なる。 */
function isNative(op: number): boolean {
  const rs = (op >>> 21) & 31;
  const fn = op & 0x3f;
  switch (op >>> 26) {
    case 0x00: return NATIVE_SPECIAL.has(fn);
    case 0x01: return ((op >>> 16) & 31) < 4;
    case 0x10: return rs === 0; // MFC0
    case 0x11:
      if (rs === 0x10) return NATIVE_FLOAT.has(fn) || fn === 0x21;
      if (rs === 0x11) return NATIVE_FLOAT.has(fn) || fn === 0x20;
      if (rs === 0x14) return fn === 0x20 || fn === 0x21;
      return endOf(op) === End.Branch || (rs < 6 && rs !== 2 && rs !== 3);
  }
  return NATIVE_MAJOR.has(op >>> 26);
}

/** The register an integer instruction without side effects writes; -1
 *  for any instruction that can bail or does more than that.
 *  副作用のない整数命令が書き込むレジスタ。離脱する可能性のある命令や、ほかの
 *  こともする命令なら -1。 */
function simpleTarget(op: number): number {
  const major = op >>> 26;
  if (major === 0) {
    const fn = op & 0x3f;
    if (fn === 0x20 || fn === 0x22 || (fn >= 0x08 && fn <= 0x1b && fn !== 0x10 && fn !== 0x12 && fn !== 0x14 && fn !== 0x16 && fn !== 0x17)) return -1;
    return NATIVE_SPECIAL.has(fn) ? (op >>> 11) & 31 : -1;
  }
  if ((major >= 0x09 && major <= 0x0f) || major === 0x19) return (op >>> 16) & 31;
  return -1;
}

/**
 * A stretch of code that is entered only at the top and left only at the end:
 * what compiler books call a basic block. (Our "block" is something else: the
 * unit in which the interpreter checks for events.)
 *
 * 先頭からしか入らず、末尾からしか出ないひと続きのコード。コンパイラの教科書
 * では基本ブロックと呼ばれる。（このコアで「ブロック」と呼ぶのは別のもので、
 * インタプリタがイベントを調べる単位を指す。）
 */
interface Segment {
  readonly pc: number;
  /** Up to and including a delay slot. / 遅延スロットまで含む。 */
  readonly ops: number[];
  readonly end: End;
  /** Position in `ops` of the branch or jump it ends with, or -1.
   *  末尾の分岐やジャンプが `ops` の何番目か。なければ -1。 */
  readonly branch: number;
  /** Runs on into the next segment, in the same block.
   *  同じブロックのまま、次のセグメントに続く。 */
  readonly soft: boolean;
  readonly target: number;
}

/** A stretch of segments that is entered from the top; `loop` if jumps
 *  from inside it go back there.
 *  先頭から入る、ひと続きのセグメント。中から先頭へ戻るジャンプがあれば、`loop`
 *  が true になる。 */
interface Group {
  readonly first: number;
  readonly last: number;
  readonly loop: boolean;
  readonly parts: (number | Group)[];
  /** While it is being written: its top, and the start of each part.
   *  書き出している間だけ使う: グループの先頭と、各部分の始まり。 */
  top: Label | null;
  starts: Label[];
}
const firstOf = (p: number | Group): number => (typeof p === "number" ? p : p.first);
const lastOf = (p: number | Group): number => (typeof p === "number" ? p : p.last);

export interface Region {
  readonly func: Func;
  /** Where execution can enter, and the parameter that says so.
   *  外から入れる場所と、それを指定する引数の値。 */
  readonly entries: readonly { pc: number; entry: number }[];
  /** Every instruction it was made from. / 元になった命令のすべて。 */
  readonly code: ReadonlyMap<number, number>;
}

/**
 * Compile what can be reached from `roots`. `fetch` returns the
 * instruction at an address, or -1 if there is none to be had. `limit`
 * is roughly the number of instructions to stop at. `fr` is Status.FR,
 * which changes what the FPU's register numbers mean.
 *
 * `roots` から到達できるコードをコンパイルする。`fetch` は、アドレスにある命令
 * を返す。得られなければ -1。`limit` は、そこで打ち切る命令数の目安。`fr` は
 * Status.FR で、FPU のレジスタ番号の意味がこれで変わる。
 */
export function compileRegion(
  roots: readonly number[],
  fetch: (pc: number) => number,
  limit: number,
  fr: boolean,
): Region | null {
  const code = new Map<number, number>();
  const labels = new Set<number>();
  const outside = new Set<number>(roots); // entered from outside / 外から入ってくる場所
  // Find all the code, by following it: every place that can be jumped to
  // goes on the list, and is read up to the next branch. This has to be done
  // before anything is written, because Wasm wants to know at a loop's start
  // that it is one.
  // コードをたどって、すべて見つける。ジャンプ先になる場所をリストに加え、
  // それぞれ次の分岐まで読む。Wasm では、ループはその先頭でループだと示す必要が
  // あるので、この作業は何かを書き出す前に終わらせる。
  const work = [...roots];
  while (work.length) {
    const start = work.pop()!;
    if (labels.has(start) || fetch(start) < 0 || (code.size >= limit && !roots.includes(start))) continue;
    labels.add(start);
    let interpreted = false;
    const ops: number[] = [];
    const next = (pc: number, fromOutside = interpreted): void => {
      work.push(pc >>> 0);
      if (fromOutside) outside.add(pc >>> 0);
    };
    for (let pc = start; ; pc += 4) {
      const op = fetch(pc);
      code.set(pc, op);
      ops.push(op);
      const end = endOf(op);
      if (end === End.None) {
        if (!isNative(op)) interpreted = true;
        if ((pc + 4) % BLOCK_SPAN) continue;
        next(pc + 4);
        break;
      }
      if (end === End.Stop) break;
      if (end === End.After) {
        next(pc + 4, true);
        break;
      }
      const slot = fetch(pc + 4);
      if (slot >= 0) code.set(pc + 4, slot);
      ops.push(slot);
      if (!isNative(op) || !compilableSlot(slot)) interpreted = true;
      if (end === End.Branch || end === End.Jump) {
        const target = targetOf(op, pc);
        // An idle loop leaves on each pass (see finish()).
        // 待ちループは、1 周ごとに外へ出る（finish() を参照）。
        next(target, interpreted || (target === start && isIdleLoop(ops)));
      }
      if (end === End.Branch) next(pc + 8);
      if (end === End.Call || end === End.CallReg) next(pc + 8, true);
      break;
    }
  }
  if (labels.size === 0) return null;

  // Now that all labels are known, cut the code at them.
  // ラベルがすべてわかったので、そこでコードを区切る。
  const segments = [...labels].sort((a, b) => a - b).map((start): Segment => {
    const ops: number[] = [];
    for (let pc = start; ; pc += 4) {
      if (pc !== start && labels.has(pc)) {
        // At a boundary the block really ends; it's an ordinary jump then.
        // 境界ではブロックが本当に終わる。その場合は普通のジャンプになる。
        return { pc: start, ops, end: End.None, branch: -1, soft: pc % BLOCK_SPAN !== 0, target: pc };
      }
      const op = code.get(pc)!;
      ops.push(op);
      const end = endOf(op);
      if (end !== End.None) {
        const branch = end === End.Stop || end === End.After ? -1 : ops.length - 1;
        if (branch >= 0 && code.has(pc + 4)) ops.push(code.get(pc + 4)!);
        const target = end === End.Branch || end === End.Jump || end === End.Call ? targetOf(op, pc) : 0;
        return { pc: start, ops, end, branch, soft: false, target };
      }
      if ((pc + 4) % BLOCK_SPAN === 0) return { pc: start, ops, end, branch: -1, soft: false, target: pc + 4 };
    }
  });
  const compiler = new RegionCompiler(segments, outside, fr);
  return { func: compiler.compile(), entries: compiler.entries(), code };
}

function targetOf(op: number, pc: number): number {
  const major = op >>> 26;
  if (major === 2 || major === 3) return (((pc + 4) & 0xf0000000) | ((op & 0x3ffffff) << 2)) >>> 0;
  return (pc + 4 + (((op << 16) >> 16) << 2)) >>> 0;
}

/** An FPU instruction that calculates or compares. / 計算や比較をする FPU 命令。 */
const isArithmetic = (op: number): boolean => op >>> 26 === 0x11 && ((op >>> 21) & 31) >= 0x10;

/** A branch goes to the interpreter together with its slot.
 *  分岐は、遅延スロットと一緒にインタプリタに任せる。 */
const compilableSlot = (op: number): boolean => op >= 0 && endOf(op) === End.None && isNative(op);

type Emit = () => void;

/**
 * Writes one region. As an example, this loop adds up a list of numbers that
 * ends with a zero (`bne` branches if not equal, and the instruction behind
 * it is its delay slot):
 *
 *   loop:  lw    t0, 0(a0)
 *          addiu a0, a0, 4
 *          bne   t0, zero, loop
 *          addu  v0, v0, t0
 *
 * It becomes, with the MIPS names standing for the locals that hold those
 * registers:
 *
 *   loop $top
 *     ;; lw t0, 0(a0): the page's map entry, 0 if it isn't plain memory
 *     (local.set $addr (i32.wrap_i64 (local.get $a0)))
 *     (if (result i64)
 *       (i32.and
 *         (i32.ne (local.tee $map (i32.load offset=LOAD_MAP
 *           (i32.shl (i32.shr_u (local.get $addr) (i32.const 12)) (i32.const 2)))) (i32.const 0))
 *         (i32.eqz (i32.and (local.get $addr) (i32.const 3))))
 *       (then (i64.load32_s (i32.add (local.get $addr) (local.get $map))))
 *       (else ...call read(), or bail...))
 *     local.set $t0
 *     ;; addiu a0, a0, 4: 32-bit arithmetic, sign-extended to 64
 *     (local.set $a0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $a0)) (i32.const 4))))
 *     ;; the delay slot, first, as it doesn't change what bne tests
 *     (local.set $v0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $v0)) ...)))
 *     ;; the block took 4 cycles
 *     (local.set $left (i32.sub (local.get $left) (i32.const 4)))
 *     (if (i32.eqz (i64.eqz (local.get $t0)))
 *       (then
 *         (if (i32.le_s (local.get $left) (i32.const 0))
 *           (then ...pc = loop, leave...))
 *         (br $top)))
 *     ...
 *   end
 *
 * The registers stay in locals all the while, which the browser's compiler
 * can keep in the processor's own registers. The interpreter fetches and
 * decodes each instruction every time, and goes through memory for every
 * operand.
 *
 * リージョンを 1 つ書き出す。例として、0 で終わる数の並びを合計するループを見て
 * みる（`bne` は等しくなければ分岐する命令で、その次の命令が遅延スロットに
 * 入る）。
 *
 *   loop:  lw    t0, 0(a0)
 *          addiu a0, a0, 4
 *          bne   t0, zero, loop
 *          addu  v0, v0, t0
 *
 * これは次のコードになる。MIPS のレジスタ名は、そのレジスタの値を持つローカル
 * 変数を表す。
 *
 *   loop $top
 *     ;; lw t0, 0(a0): ページのマップの値。普通のメモリでなければ 0
 *     (local.set $addr (i32.wrap_i64 (local.get $a0)))
 *     (if (result i64)
 *       (i32.and
 *         (i32.ne (local.tee $map (i32.load offset=LOAD_MAP
 *           (i32.shl (i32.shr_u (local.get $addr) (i32.const 12)) (i32.const 2)))) (i32.const 0))
 *         (i32.eqz (i32.and (local.get $addr) (i32.const 3))))
 *       (then (i64.load32_s (i32.add (local.get $addr) (local.get $map))))
 *       (else ...read() を呼ぶか、離脱する...))
 *     local.set $t0
 *     ;; addiu a0, a0, 4: 32 ビットで計算し、64 ビットに符号拡張する
 *     (local.set $a0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $a0)) (i32.const 4))))
 *     ;; 遅延スロット。bne が調べる値を変えないので、先に実行する
 *     (local.set $v0 (i64.extend_i32_s (i32.add (i32.wrap_i64 (local.get $v0)) ...)))
 *     ;; このブロックにかかったのは 4 サイクル
 *     (local.set $left (i32.sub (local.get $left) (i32.const 4)))
 *     (if (i32.eqz (i64.eqz (local.get $t0)))
 *       (then
 *         (if (i32.le_s (local.get $left) (i32.const 0))
 *           (then ...pc = loop にして、外へ出る...))
 *         (br $top)))
 *     ...
 *   end
 *
 * レジスタの値はずっとローカル変数に入ったままなので、ブラウザのコンパイラは
 * それをプロセッサのレジスタに置いておける。インタプリタの場合は、同じ命令を
 * 毎回フェッチしてデコードし、オペランドのたびにメモリを読み書きする。
 */
class RegionCompiler {
  private readonly f = new Func([I32], [I32]);
  // Locals. `entry` is the parameter: see "Control flow" above.
  // ローカル変数。`entry` は引数（上の「制御フロー」を参照）。
  private readonly entry = 0;
  private readonly left = this.f.local(I32);
  private readonly pc = this.f.local(I32);
  private readonly next = this.f.local(I32);
  private readonly info = this.f.local(I32);
  /** Not 0: the FPU is on; and set up for arithmetic.
   *  0 でなければ FPU が有効。もう 1 つは、さらに算術演算をする設定になっている
   *  ことを示す。 */
  private readonly cu1 = this.f.local(I32);
  private readonly arithmetic = this.f.local(I32);
  /** The last calculation, for CPU_FPU_LAST: the instruction, 0 if there
   *  was none yet, and its operands.
   *  CPU_FPU_LAST のために覚えておく、最後の計算。命令（まだなければ 0）と、
   *  そのオペランド。 */
  private readonly last = this.f.local(I32);
  private readonly operands = {
    [F32]: [this.f.local(F32), this.f.local(F32)],
    [F64]: [this.f.local(F64), this.f.local(F64)],
  } as Record<ValType, [number, number]>;
  /** Temporaries: address, its map entry, others.
   *  一時変数: アドレス、そのマップの値、その他。 */
  private readonly addr = this.f.local(I32);
  private readonly map = this.f.local(I32);
  private readonly a = this.f.local(I32);
  private readonly b = this.f.local(I32);
  private readonly taken = this.f.local(I32);
  private readonly condition = this.f.local(I32);
  private readonly wide = this.f.local(I64);

  /** Local for each register in use, HI and LO included.
   *  使っている各レジスタのローカル変数。HI と LO も含む。 */
  private readonly regs = new Map<number, number>();
  private readonly changed = new Set<number>();

  private readonly index = new Map<number, number>();
  private readonly groups: Group[] = [];
  /** Number in `entry`, for the segments that need one.
   *  番号が必要なセグメントに付けた、`entry` に入れる番号。 */
  private readonly numbers = new Map<number, number>();
  private exit!: Label;

  // About the segment being written:
  // 書き出し中のセグメントについての情報:
  /** Registers whose value is known: sign-extended 32-bit constants.
   *  値がわかっているレジスタ。値は、符号拡張した 32 ビットの定数。 */
  private readonly known = new Map<number, number>();
  /** Registers known to be `offset` past a multiple of `size`.
   *  `size` の倍数に `offset` を足した値だとわかっているレジスタ。 */
  private readonly aligned = new Map<number, { size: number; offset: number }>();
  /** FPU registers also held in locals. Key: 32-bit half (0-63). `good`: it
   *  is zero or an ordinary number (see "FPU" below).
   *  ローカル変数にも値を持っている FPU レジスタ。キーは 32 ビット単位の番号
   *  （0〜63）。`good` は、値が 0 か普通の数だという意味（下の「FPU」を参照）。 */
  private readonly cells = new Map<number, { type: ValType; local: number; good: boolean }>();
  private readonly cellLocals = new Map<string, number>();
  private fpuChecked = false;
  private arithmeticChecked = false;
  private conditionHeld = false;
  /** The instruction being written: address, how long it takes, cycles
   *  since the segment began, and for a delay slot, code that pushes the
   *  address that comes after it.
   *  書き出し中の命令の情報: アドレス、かかるサイクル数、セグメントの先頭から
   *  そこまでのサイクル数。遅延スロットなら、その次に行くアドレスをプッシュする
   *  コードも。 */
  private at = 0;
  private cycles = 0;
  private spent = 0;
  private slotNext: Emit | null = null;

  constructor(
    private readonly segments: readonly Segment[],
    private readonly outside: ReadonlySet<number>,
    private readonly fr: boolean,
  ) {
    segments.forEach((s, i) => this.index.set(s.pc, i));
  }

  entries(): { pc: number; entry: number }[] {
    return this.segments.flatMap(({ pc }, i) =>
      this.outside.has(pc) ? [{ pc, entry: this.numbers.get(i)! }] : []);
  }

  compile(): Func {
    const { f, segments } = this;
    // Which registers a region uses is known before any code is written, so
    // only those are loaded, and only those it changes are stored. Constant
    // address 0 plus an offset is how to get at a fixed address in Wasm.
    // リージョンが使うレジスタは、コードを書き出す前にわかる。そこで、使うもの
    // だけを読み込み、変更するものだけを書き戻す。Wasm で固定アドレスを読み書き
    // するときは、定数のアドレス 0 にオフセットを付ける。
    const root = this.arrange();
    for (const s of segments) for (const op of s.ops) this.noteRegisters(op);
    for (const [r, local] of this.regs) f.i32(0).mem(Mem.i64_load, CPU_GPR + 8 * r).set(local);
    f.i32(0).mem(Mem.i32_load, CPU_LEFT).set(this.left);
    f.i32(0).mem(Mem.i32_load, CPU_COP0 + 4 * 12).i32(CU1).op(Op.i32_and).set(this.cu1);
    const calculates = segments.some((s) => s.ops.some(isArithmetic));
    if (calculates) {
      f.i32(0).mem(Mem.i32_load, CPU_FCR31).i32(ARITHMETIC).op(Op.i32_and).i32(ORDINARY).op(Op.i32_eq);
      f.get(this.cu1).i32(0).op(Op.i32_ne, Op.i32_and).set(this.arithmetic);
    }
    this.exit = f.block();
    this.writeGroup(root);
    f.op(Op.unreachable).end();
    for (const r of this.changed) f.i32(0).get(this.regs.get(r)!).mem(Mem.i64_store, CPU_GPR + 8 * r);
    f.i32(0).get(this.left).mem(Mem.i32_store, CPU_LEFT);
    if (calculates) {
      f.get(this.last).if_();
      f.i32(0).get(this.last).mem(Mem.i32_store, CPU_FPU_LAST);
      for (const i of [0, 1]) {
        f.i32(0).get(this.operands[F32][i]).mem(Mem.f32_store, CPU_FPU_SINGLES + 4 * i);
        f.i32(0).get(this.operands[F64][i]).mem(Mem.f64_store, CPU_FPU_DOUBLES + 8 * i);
      }
      f.end();
    }
    // `info` is zero unless something is left to do for the interpreter.
    // インタプリタに任せる仕事が残っていなければ、`info` は 0。
    f.get(this.info).if_(I32);
    f.i32(0).get(this.pc).mem(Mem.i32_store, CPU_PC);
    f.i32(0).get(this.next).mem(Mem.i32_store, CPU_NEXT_PC);
    f.get(this.info).call(FINISH);
    f.i32(0).mem(Mem.i32_load, CPU_PC);
    f.else_().get(this.pc).end();
    return f;
  }

  // ---- control flow / 制御フロー -----------------------------------------------

  /** Where segment i can go inside the region, by index.
   *  セグメント i から、リージョンの中でどこへ行けるか。セグメントの番号で
   *  返す。 */
  private successors(i: number): number[] {
    const s = this.segments[i];
    const out: number[] = [];
    const add = (pc: number): void => {
      const j = this.index.get(pc);
      if (j !== undefined) out.push(j);
    };
    if (s.end === End.None || s.end === End.Branch || s.end === End.Jump) add(s.target);
    if (s.end === End.Branch) add(this.after(s));
    return out;
  }

  /** Address behind a branch and its slot. / 分岐とその遅延スロットの次のアドレス。 */
  private after(s: Segment): number {
    return s.pc + 4 * s.ops.length;
  }

  /** Find the loops, make them nest, and number what needs numbers.
   *  ループを見つけて正しく入れ子にし、必要なものに番号を付ける。 */
  private arrange(): Group {
    const n = this.segments.length;
    const ends = new Int32Array(n).fill(-1); // last segment of the loop starting here
                                             // ここで始まるループの最後のセグメント
    for (let i = 0; i < n; i++) for (const j of this.successors(i)) if (j <= i) ends[j] = Math.max(ends[j], i);
    // Where loops overlap, the earlier one grows to contain the later.
    // ループどうしが重なっていたら、先に始まるほうを広げて、後のほうを中に
    // 入れる。
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j <= ends[i]; j++) {
          if (ends[j] > ends[i]) {
            ends[i] = ends[j];
            again = true;
          }
        }
      }
    }
    const group = (first: number, last: number, loop: boolean): Group => {
      const parts: (number | Group)[] = [];
      for (let i = first; i <= last; i++) {
        if (ends[i] < 0 || (loop && i === first)) parts.push(i);
        else {
          parts.push(group(i, ends[i], true));
          i = ends[i];
        }
      }
      return { first, last, loop, parts, top: null, starts: [] };
    };
    const number = (i: number): void => {
      if (!this.numbers.has(i)) this.numbers.set(i, this.numbers.size + 1);
    };
    // Which segments need a number? The ones reached from outside the region,
    // and those in a loop that something outside the loop jumps to.
    // 番号が必要なのはどのセグメントか。リージョンの外から入ってくるものと、
    // ループの中にあって、そのループの外からジャンプしてくるもの。
    for (let i = 0; i < n; i++) {
      if (this.outside.has(this.segments[i].pc)) number(i);
      for (const j of this.successors(i)) {
        for (let h = 0; h < j; h++) if (ends[h] >= j && (i < h || i > ends[h])) number(j);
      }
    }
    return group(0, n - 1, false);
  }

  /**
   * The code of a group: a `block` for each part, opened in reverse so that
   * each ends right before its part begins. It is the same trick as the jump
   * table in jit/rsp.ts, where there is a drawing of it. Loops are parts too,
   * with blocks of their own inside.
   *
   * グループのコード。部分ごとに `block` を 1 つ、逆順に開く。そうすると、
   * それぞれが対応する部分の直前で終わる。jit/rsp.ts のジャンプテーブルと同じ
   * やり方で、そちらに図がある。ループも部分の 1 つで、中にまた自分の `block`
   * を持つ。
   */
  private writeGroup(g: Group): void {
    const { f, entry } = this;
    this.groups.push(g);
    g.top = g.loop ? f.loop() : null;
    g.starts = [];
    for (let p = g.parts.length - 1; p >= 0; p--) g.starts[p] = f.block();
    // Which part holds each number? (0 and strangers: just go on.)
    // それぞれの番号はどの部分に入っているか。（0 と、ここにない番号なら、
    // そのまま先へ進む。）
    const table: Label[] = [g.starts[0]];
    let needed = false;
    for (const [i, no] of this.numbers) {
      const p = g.parts.findIndex((part) => i >= firstOf(part) && i <= lastOf(part));
      table[no] = g.starts[Math.max(p, 0)];
      if (p > 0) needed = true;
      // An inner loop at the very top may still have to look at it.
      // 先頭にある内側のループが、この番号をまだ使うかもしれない。
    }
    if (needed) {
      if (g.loop) f.get(entry).op(Op.i32_eqz).brIf(g.starts[0]);
      f.get(entry).brTable(table, g.starts[0]);
    }
    for (const part of g.parts) {
      f.end();
      if (typeof part === "number") this.writeSegment(part);
      else this.writeGroup(part);
    }
    if (g.loop) f.end();
    this.groups.pop();
  }

  /** Jump to segment j from segment i, which must not be needed further.
   *  セグメント i からセグメント j へジャンプする。i にはもう書き出すものが
   *  残っていないこと。 */
  private goto(i: number, j: number): void {
    const { f } = this;
    if (j === i + 1 && this.depthOk) return; // it's right behind / すぐ後ろにある
    for (let d = this.groups.length - 1; ; d--) {
      const g = this.groups[d];
      if (j < g.first || j > g.last) continue;
      if (g.loop && j === g.first) {
        f.br(g.top!);
        return;
      }
      const p = g.parts.findIndex((part) => j <= lastOf(part));
      if (j !== firstOf(g.parts[p])) f.i32(this.numbers.get(j)!).set(this.entry);
      f.br(g.starts[p]);
      return;
    }
  }
  /** False inside an `if`, where what is "right behind" is its end.
   *  `if` の中では false。そこでは、すぐ後ろにあるのが `if` の終わりになる。 */
  private depthOk = true;

  private inside(body: Emit): void {
    const was = this.depthOk;
    this.depthOk = false;
    this.f.if_();
    body();
    this.f.end();
    this.depthOk = was;
  }

  /** Return from the function, with the address to go on at.
   *  次に実行するアドレスを持って、関数から戻る。 */
  private leave(pc: number): void {
    this.f.i32(pc).set(this.pc).br(this.exit);
  }

  /** End of a block: go to an address, or return if time is up.
   *  ブロックの終わり。指定のアドレスへ進むか、時間切れなら関数から戻る。 */
  private jump(i: number, target: number): void {
    const { f } = this;
    const j = this.index.get(target >>> 0);
    if (j === undefined) {
      this.leave(target);
      return;
    }
    f.get(this.left).i32(0).op(Op.i32_le_s);
    this.inside(() => this.leave(target));
    this.goto(i, j);
  }

  /**
   * Time passes. All of the machine's timing depends on this one counter: when
   * it reaches zero, something is due (see N64Bus.runUntil).
   *
   * 時間を進める。本体のタイミングは、すべてこの 1 つのカウンタで決まる。0 に
   * なったら、何かが起きる時刻になっている（N64Bus.runUntil を参照）。
   */
  private charge(n: number): void {
    this.f.get(this.left).i32(n).op(Op.i32_sub).set(this.left);
  }

  /** Hand over to the interpreter: from this instruction on or, if it is
   *  `done`, from the next.
   *  インタプリタに引き継ぐ。この命令から、`done` が true なら次の命令から実行
   *  させる。 */
  private bail(done = false): void {
    const { f, at } = this;
    const n = this.spent + (done ? this.cycles : 0);
    if (n) this.charge(n);
    if (this.slotNext) {
      if (done) {
        this.slotNext();
        f.set(this.pc);
      } else {
        this.slotNext();
        f.set(this.next).i32(at).set(this.pc).i32(BAIL | BAIL_SLOT).set(this.info);
      }
    } else {
      f.i32(at + (done ? 4 : 0)).set(this.pc);
      if (!done || (at + 4) % BLOCK_SPAN) f.i32(BAIL).set(this.info);
    }
    f.br(this.exit);
  }

  /**
   * Translate one segment, instruction by instruction. What is known about
   * registers and FPU values starts from nothing here, because code can
   * arrive from several places that know different things.
   *
   * セグメントを 1 命令ずつ翻訳する。レジスタや FPU の値についてわかっている
   * ことは、ここで一度すべて捨てる。このコードには複数の場所から入ってくること
   * があり、わかっている内容が場所によって違うため。
   */
  private writeSegment(i: number): void {
    const { f } = this;
    const s = this.segments[i];
    this.known.clear();
    this.aligned.clear();
    this.cells.clear();
    this.fpuChecked = this.arithmeticChecked = this.conditionHeld = false;
    this.slotNext = null;
    if (this.numbers.has(i)) f.i32(0).set(this.entry);

    const n = s.ops.length;
    const straight = s.branch < 0 ? n : s.branch;
    /** Move on to instruction k. / 命令 k に進む。 */
    const locate = (k: number): void => {
      this.spent = k === 0 ? 0 : this.spent + this.cycles;
      this.at = s.pc + 4 * k;
      this.cycles = cyclesOf(s.ops[k]);
    };
    /** All of it, which is what a completed block is charged for.
     *  全命令の合計。最後まで実行したブロックには、これだけのサイクル数が
     *  かかる。 */
    const total = s.ops.reduce((sum, op) => sum + cyclesOf(op), 0);
    for (let k = 0; k < straight; k++) {
      locate(k);
      if (!isNative(s.ops[k])) {
        this.bail();
        return;
      }
      this.instruction(s.ops[k]);
    }
    if (s.branch < 0) {
      this.charge(total);
      if (s.soft) this.goto(i, i + 1);
      else this.jump(i, s.target);
      return;
    }
    locate(straight);
    const op = s.ops[straight];
    const slot = straight + 1 < n ? s.ops[straight + 1] : -1;
    if (!isNative(op) || !compilableSlot(slot)) {
      this.bail();
      return;
    }
    const link = (r: number): void => {
      if (r) this.setConstant(r, (s.pc + 4 * straight + 8) | 0);
    };
    /** The delay slot; `next` pushes the address execution goes on at.
     *  遅延スロット。`next` は、その次に実行するアドレスをプッシュする。 */
    const doSlot = (next: Emit): void => {
      locate(straight + 1);
      this.slotNext = next;
      this.instruction(slot);
      this.slotNext = null;
    };
    const rs = (op >>> 21) & 31;
    switch (s.end) {
      case End.Jump:
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.jumpOrIdle(i, s);
        return;
      case End.Call:
        link(31);
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.leave(s.target);
        return;
      case End.JumpReg: case End.CallReg:
        if (rs && !this.known.has(rs)) {
          // An address that isn't sign-extended is for the interpreter (see
          // jumpTo() in cpu.ts). It never is, but this costs next to nothing.
          // 符号拡張されていないアドレスは、インタプリタに任せる（cpu.ts の
          // jumpTo() を参照）。実際に来ることはないが、調べてもほとんど時間はか
          // からない。
          this.push(rs);
          this.low(rs);
          f.op(Op.i64_extend_i32_s, Op.i64_ne).if_();
          this.bail();
          f.end();
        }
        this.low(rs);
        f.set(this.next);
        if (s.end === End.CallReg) link((op >>> 11) & 31);
        doSlot(() => f.get(this.next));
        this.charge(total);
        f.get(this.next).set(this.pc).br(this.exit);
        return;
    }
    // A conditional branch.
    // 条件分岐。
    const fall = this.after(s);
    if (op >>> 26 === 0x11) {
      this.checkFpu();
    }
    if (isLikely(op)) {
      // The slot belongs to the taken path only.
      // 遅延スロットを実行するのは、分岐したときだけ。
      this.test(op);
      this.inside(() => {
        doSlot(() => f.i32(s.target));
        this.charge(total);
        this.jumpOrIdle(i, s);
      });
      this.charge(total - cyclesOf(slot));
      this.jump(i, fall);
      return;
    }
    // Test after the slot if that makes no difference: the comparison and
    // the jump then become one instruction.
    // 結果が同じなら、遅延スロットの後で条件を調べる。そうすると、比較と
    // ジャンプが 1 つの命令にまとまる。
    const wrote = simpleTarget(slot);
    const late = wrote >= 0 && (op >>> 26 === 0x11 || wrote === 0 || (wrote !== rs && wrote !== ((op >>> 16) & 31)));
    if (!late) {
      this.test(op);
      f.set(this.taken);
    }
    doSlot(() => f.i32(s.target).i32(fall).get(this.taken).op(Op.select));
    this.charge(total);
    if (late) this.test(op);
    else f.get(this.taken);
    this.inside(() => this.jumpOrIdle(i, s));
    this.jump(i, fall);
  }

  /** A taken branch. Idle loops go through finish(), which skips time.
   *  分岐したときの処理。待ちループは finish() に渡し、そこで時間を飛ばす。 */
  private jumpOrIdle(i: number, s: Segment): void {
    if (s.target === s.pc && isIdleLoop(s.ops)) {
      this.f.i32(IDLE | s.ops.length).set(this.info);
      this.leave(s.target);
    } else this.jump(i, s.target);
  }

  /** Push a branch's condition. / 分岐の条件をプッシュする。 */
  private test(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const zero = (compare: number, equal: number): void => {
      this.push(rs);
      if (equal) f.op(equal);
      else f.i64(0).op(compare);
    };
    switch (op >>> 26) {
      case 0x01: zero(rt & 1 ? Op.i64_ge_s : Op.i64_lt_s, 0); return;
      case 0x06: case 0x16: zero(Op.i64_le_s, 0); return;
      case 0x07: case 0x17: zero(Op.i64_gt_s, 0); return;
      case 0x11: // BC1F, BC1T
        if (this.conditionHeld) f.get(this.condition);
        else f.i32(0).mem(Mem.i32_load, CPU_FCR31).i32(CONDITION).op(Op.i32_and);
        if (!(op & 0x10000)) f.op(Op.i32_eqz);
        return;
    }
    const equal = !((op >>> 26) & 1);
    if (rt === 0 || rs === 0) {
      this.push(rs || rt);
      f.op(Op.i64_eqz);
      if (!equal) f.op(Op.i32_eqz);
    } else {
      this.push(rs);
      this.push(rt);
      f.op(equal ? Op.i64_eq : Op.i64_ne);
    }
  }

  // ---- registers / レジスタ ------------------------------------------------------

  /** Give the registers an instruction names a local each. A few more
   *  than it uses (LUI's rs) does no harm.
   *  命令に書かれているレジスタに、それぞれローカル変数を割り当てる。実際には使
   *  わないもの（LUI の rs）も少し入るが、害はない。 */
  private noteRegisters(op: number): void {
    const major = op >>> 26;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const use = (r: number, write = false): void => {
      if (r === 0) return;
      if (!this.regs.has(r)) this.regs.set(r, this.f.local(I64));
      if (write) this.changed.add(r);
    };
    if (!isNative(op)) return;
    switch (major) {
      case 0x00: {
        const fn = op & 0x3f;
        if (rs) use(rs);
        use(rt);
        use(rd, true);
        if (fn >= 0x10 && fn <= 0x1b) {
          const moves = fn < 0x14;
          if (!moves || fn < 0x12) use(HI, !moves || fn === 0x11);
          if (!moves || fn >= 0x12) use(LO, !moves || fn === 0x13);
        }
        return;
      }
      case 0x02: return;
      case 0x03: use(31, true); return;
      case 0x10: use(rt, true); return;
      case 0x11: if (rs < 8) use(rt, rs < 4); return;
      case 0x31: case 0x35: case 0x39: case 0x3d: use(rs); return;
    }
    use(rs);
    const writes = (major >= 0x08 && major <= 0x0f) || major === 0x19 || (major >= 0x20 && major <= 0x27) || major === 0x37;
    if (major !== 0x01 && major !== 0x2f) use(rt, writes);
  }

  /** Push a register, all 64 bits. / レジスタの 64 ビットすべてをプッシュする。 */
  private push(r: number): void {
    const constant = r === 0 ? 0 : this.known.get(r);
    if (constant !== undefined) this.f.i64(constant);
    else this.f.get(this.regs.get(r)!);
  }

  /** Push the low 32 bits. / 下位 32 ビットをプッシュする。 */
  private low(r: number): void {
    const constant = r === 0 ? 0 : this.known.get(r);
    if (constant !== undefined) this.f.i32(constant);
    else this.f.get(this.regs.get(r)!).op(Op.i32_wrap_i64);
  }

  /** Pop into a register. / ポップした値をレジスタに入れる。 */
  private pop(r: number): void {
    if (r === 0) {
      this.f.op(Op.drop);
      return;
    }
    this.known.delete(r);
    this.aligned.delete(r);
    this.f.set(this.regs.get(r)!);
  }

  /** Pop a 32-bit result: registers hold those sign-extended.
   *  32 ビットの結果をポップする。レジスタには符号拡張した値を入れる。 */
  private pop32(r: number): void {
    this.f.op(Op.i64_extend_i32_s);
    this.pop(r);
  }

  /**
   * A register whose value is known while compiling. Addresses are built from
   * two instructions, LUI for the upper half and ADDIU or the load itself for
   * the lower, so this finds out where many loads go, and an access to a
   * known place in RDRAM needs no map and no checks.
   *
   * コンパイル時に値がわかるレジスタ。アドレスは 2 つの命令で作られる。上位半分
   * は LUI、下位半分は ADDIU か、ロード命令そのものが受け持つ。値を追っておけば
   * 多くのロードの行き先がわかり、RDRAM の決まった場所へのアクセスなら、マップ
   * も検査も要らなくなる。
   */
  private setConstant(r: number, v: number): void {
    this.f.i64(v | 0);
    this.pop(r);
    if (r) this.known.set(r, v | 0);
  }

  // ---- memory / メモリ -----------------------------------------------------------

  /** Write the current time to memory, where the rest of the machine looks for
   *  it.
   *  現在の時刻をメモリに書く。本体のほかの部分はそこを見る。 */
  private syncTime(): void {
    const { f, spent } = this;
    f.i32(0).get(this.left);
    if (spent) f.i32(spent).op(Op.i32_sub);
    f.mem(Mem.i32_store, CPU_LEFT);
  }
  /** Read it back afterwards, as the next event may have moved.
   *  後で読み直す。次のイベントの時刻が変わっているかもしれない。 */
  private resyncTime(): void {
    const { f, spent } = this;
    f.i32(0).mem(Mem.i32_load, CPU_LEFT);
    if (spent) f.i32(spent).op(Op.i32_add);
    f.set(this.left);
  }

  /** Put rs + imm in `addr`, or return it if it is known already.
   *  rs + imm を `addr` に入れる。値がすでにわかっていれば、それを返す。 */
  private address(rs: number, imm: number): number | null {
    const base = rs === 0 ? 0 : this.known.get(rs);
    if (base !== undefined) {
      this.f.i32(base + imm).set(this.addr);
      return (base + imm) >>> 0;
    }
    this.low(rs);
    if (imm) this.f.i32(imm).op(Op.i32_add);
    this.f.set(this.addr);
    return null;
  }

  /** Is rs + imm certain to be a multiple of `size`?
   *  rs + imm が `size` の倍数だと確実に言えるか。 */
  private isAligned(rs: number, imm: number, size: number): boolean {
    const known = this.aligned.get(rs);
    return size === 1 || (known !== undefined && known.size >= size && (known.offset + imm) % size === 0);
  }

  /**
   * The common part of loads and stores: `fast`, which finds the offset in
   * linear memory on the stack, or `slow`. Both leave a `type`, if given.
   *
   * The map has an entry for every page: 0 for one with anything special
   * about it, otherwise what to add to the address.
   *
   * ロードとストアに共通の部分。`fast` か `slow` のどちらかを実行する。`fast`
   * は、線形メモリでのオフセットがスタックにある状態で始まる。`type` を指定
   * すると、どちらもその型の値を残す。
   *
   * マップにはページごとの値が入っている。特別な扱いが要るページは 0、それ以外
   * はアドレスに足す数。
   */
  private access(
    rs: number, imm: number, size: number, flip: number, map: number, type: ValType | undefined,
    fast: Emit, slow: Emit,
  ): void {
    const { f } = this;
    const constant = this.address(rs, imm);
    const direct = constant !== null && constant >= 0x80000000 && constant < 0xc0000000;
    if (constant !== null && (constant % size || (direct && (constant & 0x1fffffff) >= RDRAM_SIZE))) {
      slow(); // a hardware register, as a rule / たいていはハードウェアレジスタ
      return;
    }
    if (direct && map === CPU_LOAD_MAP) { // RDRAM can always be read / RDRAM はいつでも読める
      f.i32((constant & 0x1fffffff) ^ flip);
      fast();
      return;
    }
    if (constant !== null) f.i32(0).mem(Mem.i32_load, map + (constant >>> 12) * 4);
    else f.get(this.addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, map);
    f.tee(this.map);
    if (constant === null && !this.isAligned(rs, imm, size)) {
      f.i32(0).op(Op.i32_ne).get(this.addr).i32(size - 1).op(Op.i32_and, Op.i32_eqz, Op.i32_and);
      // Past this point it is, or we have bailed.
      // ここまで来たら倍数になっている。違えば離脱している。
      if (rs) this.aligned.set(rs, { size, offset: ((-imm % size) + size) % size });
    }
    f.if_(type);
    f.get(this.addr).get(this.map).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    fast();
    f.else_();
    slow();
    f.end();
  }

  /** `flip` finds a part of a word (see memory.ts, "Byte order").
   *  `flip` で、ワードの中の一部分の位置を求める（memory.ts の「バイト順」を
   *  参照）。 */
  private load(op: number, size: number, flip: number, type: ValType, code: readonly [number, number]): void {
    const { f } = this;
    this.access((op >>> 21) & 31, (op << 16) >> 16, size, flip, CPU_LOAD_MAP, type,
      () => {
        f.mem(code, 0);
        if (size === 8) f.i64(32).op(Op.i64_rotl); // high word comes first / 上位ワードが先に来る
      },
      () => this.slowLoad(op >>> 26, type));
  }

  private slowLoad(major: number, type: ValType): void {
    const { f } = this;
    this.syncTime();
    f.get(this.addr).i32(major).call(READ).if_();
    this.bail();
    f.end();
    this.resyncTime();
    f.i32(0).mem(type === F32 ? Mem.f32_load : type === I32 ? Mem.i32_load : Mem.i64_load, CPU_VALUE);
  }

  /** `value` pushes what to store, of a kind that fits `code`.
   *  `value` は、格納する値を `code` に合う型でプッシュする。 */
  private store(op: number, size: number, flip: number, code: readonly [number, number], value: Emit): void {
    const { f } = this;
    const float = code === Mem.f32_store;
    this.access((op >>> 21) & 31, (op << 16) >> 16, size, flip, CPU_STORE_MAP, undefined,
      () => {
        value();
        if (size === 8) f.i64(32).op(Op.i64_rotl);
        f.mem(code, 0);
      },
      () => {
        f.i32(0);
        value();
        f.mem(float ? Mem.f32_store : Mem.i64_store, CPU_VALUE);
        this.syncTime();
        f.get(this.addr).i32(op >>> 26).call(WRITE).tee(this.a).if_();
        f.get(this.a).i32(1).op(Op.i32_eq).if_();
        this.bail();
        f.end();
        // It may have overwritten this very code (see write() in cpu.ts).
        // このコード自体を上書きした可能性がある（cpu.ts の write() を参照）。
        this.resyncTime();
        this.bail(true);
        f.end();
        this.resyncTime();
      });
  }

  /** LWL and LWR: merge part of a word into a register. Only a part with the
   *  sign bit (LWL's always, LWR's if it is the whole word) changes the
   *  register's upper half.
   *  LWL と LWR: ワードの一部をレジスタに組み込む。レジスタの上位半分が変わるの
   *  は、符号ビットを含む部分を読んだときだけ（LWL では毎回、LWR ではワード全体
   *  を読んだとき）。 */
  private loadSide(op: number, right: boolean): void {
    const { f, a, b, addr } = this;
    const rt = (op >>> 16) & 31;
    this.sideAddress(op, right);
    f.get(addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, CPU_LOAD_MAP).tee(this.map);
    f.if_(I32);
    f.get(addr).get(this.map).op(Op.i32_add).mem(Mem.i32_load, 0);
    f.else_();
    this.slowLoad(0x23, I32);
    f.end();
    f.set(b);
    const shift = right ? Op.i32_shr_u : Op.i32_shl;
    f.get(b).get(a).op(shift);
    this.low(rt);
    f.i32(-1).get(a).op(shift).i32(-1).op(Op.i32_xor, Op.i32_and, Op.i32_or);
    if (!right) {
      this.pop32(rt);
      return;
    }
    f.tee(b).op(Op.i64_extend_i32_s);
    f.get(b).op(Op.i64_extend_i32_u);
    this.push(rt);
    f.i64(32).op(Op.i64_shr_u).i64(32).op(Op.i64_shl, Op.i64_or);
    f.get(a).op(Op.i32_eqz, Op.select);
    this.pop(rt);
  }

  /** SWL and SWR. Anything out of the ordinary is the interpreter's.
   *  SWL と SWR。普通でない場合は、すべてインタプリタに任せる。 */
  private storeSide(op: number, right: boolean): void {
    const { f, a, addr } = this;
    this.sideAddress(op, right);
    f.get(addr).i32(12).op(Op.i32_shr_u).i32(2).op(Op.i32_shl).mem(Mem.i32_load, CPU_STORE_MAP).tee(this.map);
    f.op(Op.i32_eqz).if_();
    this.bail();
    f.end();
    const shift = right ? Op.i32_shl : Op.i32_shr_u;
    f.get(addr).get(this.map).op(Op.i32_add).tee(addr);
    f.get(addr).mem(Mem.i32_load, 0);
    f.i32(-1).get(a).op(shift).i32(-1).op(Op.i32_xor, Op.i32_and);
    this.low((op >>> 16) & 31);
    f.get(a).op(shift, Op.i32_or).mem(Mem.i32_store, 0);
  }

  /** The word's address in `addr`, how far to shift it in `a`.
   *  ワードのアドレスを `addr` に、シフトする量を `a` に入れる。 */
  private sideAddress(op: number, right: boolean): void {
    const { f, a, addr } = this;
    this.address((op >>> 21) & 31, (op << 16) >> 16);
    f.get(addr).i32(3).op(Op.i32_and).i32(3).op(Op.i32_shl).set(a);
    if (right) f.i32(24).get(a).op(Op.i32_sub).set(a);
    f.get(addr).i32(-4).op(Op.i32_and).set(addr);
  }

  // ---- instructions / 命令 -------------------------------------------------------

  /**
   * One instruction. Registers have 64 bits, but nearly all code is 32-bit
   * code: those instructions take the low half and leave a result that is
   * sign-extended to 64, which is why wrap and extend are everywhere. They
   * are cheap: on ARM and x86 the low half of a register can be used
   * directly, and extending is one simple instruction at most.
   *
   * 1 つの命令。レジスタは 64 ビットだが、コードはほとんどが 32 ビット用。32
   * ビットの命令は、レジスタの下位半分を使い、結果を 64 ビットに符号拡張して
   * 入れる。wrap と extend が至る所に出てくるのはそのため。どちらも軽い処理で、
   * ARM でも x86 でもレジスタの下位半分はそのまま使えるし、拡張は多くても単純な
   * 命令 1 つで済む。
   */
  private instruction(op: number): void {
    const { f } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;
    switch (op >>> 26) {
      case 0x00: this.special(op); return;
      case 0x08: this.addChecked(rs, () => f.i32(imm), rt, false); return; // ADDI
      case 0x09: { // ADDIU
        if (!rt) return;
        const base = rs === 0 ? 0 : this.known.get(rs);
        if (base !== undefined) {
          this.setConstant(rt, base + imm);
          return;
        }
        const known = this.aligned.get(rs);
        this.low(rs);
        if (imm) f.i32(imm).op(Op.i32_add);
        this.pop32(rt);
        if (known) this.aligned.set(rt, { size: known.size, offset: (((known.offset + imm) % known.size) + known.size) % known.size });
        return;
      }
      case 0x0a: case 0x0b: // SLTI, SLTIU
        this.push(rs);
        f.i64(imm).op(op >>> 26 === 0x0a ? Op.i64_lt_s : Op.i64_lt_u, Op.i64_extend_i32_u);
        this.pop(rt);
        return;
      case 0x0c: case 0x0d: case 0x0e: { // ANDI, ORI, XORI
        const base = rs === 0 ? 0 : this.known.get(rs);
        if (base !== undefined) {
          this.setConstant(rt, op >>> 26 === 0x0c ? base & immU : op >>> 26 === 0x0d ? base | immU : base ^ immU);
          return;
        }
        this.push(rs);
        f.i64(immU).op(op >>> 26 === 0x0c ? Op.i64_and : op >>> 26 === 0x0d ? Op.i64_or : Op.i64_xor);
        this.pop(rt);
        return;
      }
      case 0x0f: this.setConstant(rt, imm << 16); return; // LUI
      case 0x10: { // MFC0
        const reg = (op >>> 11) & 31;
        if (reg === 9 || reg === 1) { // Count and Random depend on the time / Count と Random は時刻で変わる
          this.syncTime();
          f.i32(reg).call(MFC0);
        } else f.i32(0).mem(Mem.i32_load, CPU_COP0 + 4 * reg);
        this.pop32(rt);
        return;
      }
      case 0x11: this.cop1(op); return;
      case 0x19: this.push(rs); f.i64(imm).op(Op.i64_add); this.pop(rt); return; // DADDIU
      case 0x20: this.load(op, 1, 3, I64, Mem.i64_load8_s); this.pop(rt); return; // LB
      case 0x21: this.load(op, 2, 2, I64, Mem.i64_load16_s); this.pop(rt); return; // LH
      case 0x22: this.loadSide(op, false); return; // LWL
      case 0x23: this.load(op, 4, 0, I64, Mem.i64_load32_s); this.pop(rt); return; // LW
      case 0x24: this.load(op, 1, 3, I64, Mem.i64_load8_u); this.pop(rt); return; // LBU
      case 0x25: this.load(op, 2, 2, I64, Mem.i64_load16_u); this.pop(rt); return; // LHU
      case 0x26: this.loadSide(op, true); return; // LWR
      case 0x27: this.load(op, 4, 0, I64, Mem.i64_load32_u); this.pop(rt); return; // LWU
      case 0x28: this.store(op, 1, 3, Mem.i64_store8, () => this.push(rt)); return; // SB
      case 0x29: this.store(op, 2, 2, Mem.i64_store16, () => this.push(rt)); return; // SH
      case 0x2a: this.storeSide(op, false); return; // SWL
      case 0x2b: this.store(op, 4, 0, Mem.i64_store32, () => this.push(rt)); return; // SW
      case 0x2e: this.storeSide(op, true); return; // SWR
      case 0x2f: { // CACHE: there are none, but a misaligned address is still wrong
                   // CACHE: キャッシュはないが、アラインメントの合わないアドレスはここでも誤り
        if (this.isAligned(rs, imm, 4)) return;
        const constant = this.address(rs, imm);
        if (constant !== null && constant % 4 === 0) return;
        f.get(this.addr).i32(3).op(Op.i32_and).if_();
        this.bail();
        f.end();
        if (rs) this.aligned.set(rs, { size: 4, offset: -imm & 3 });
        return;
      }
      case 0x31: // LWC1
        this.checkFpu();
        this.load(op, 4, 0, F32, Mem.f32_load);
        this.writeCell(this.word(rt), F32);
        return;
      case 0x35: // LDC1
        this.checkFpu();
        this.load(op, 8, 0, I64, Mem.i64_load);
        f.op(Op.f64_reinterpret_i64);
        this.writeCell(this.double(rt), F64);
        return;
      case 0x37: this.load(op, 8, 0, I64, Mem.i64_load); this.pop(rt); return; // LD
      case 0x39: // SWC1
        this.checkFpu();
        this.holdCell(this.word(rt), F32);
        this.store(op, 4, 0, Mem.f32_store, () => this.readCell(this.word(rt), F32));
        return;
      case 0x3d: // SDC1
        this.checkFpu();
        this.holdCell(this.double(rt), F64);
        this.store(op, 8, 0, Mem.i64_store, () => {
          this.readCell(this.double(rt), F64);
          f.op(Op.i64_reinterpret_f64);
        });
        return;
      case 0x3f: this.store(op, 8, 0, Mem.i64_store, () => this.push(rt)); return; // SD
    }
    throw new Error(`cpu compiler: unexpected instruction ${op.toString(16)}`);
  }

  /** ADD, ADDI, SUB: signed overflow is an exception.
   *  ADD、ADDI、SUB: 符号付きオーバーフローは例外になる。 */
  private addChecked(rs: number, other: Emit, rd: number, subtract: boolean): void {
    const { f, a, b } = this;
    this.low(rs);
    f.set(a);
    other();
    f.set(b);
    // Overflow: the operands' signs (dis)agree, and the result's differs.
    // オーバーフローの条件: オペランドの符号が同じ（減算なら逆）で、結果の符号
    // が違う。
    f.get(a).get(b).op(subtract ? Op.i32_sub : Op.i32_add).tee(this.addr);
    f.get(a).op(Op.i32_xor).get(a).get(b).op(Op.i32_xor);
    if (!subtract) f.i32(-1).op(Op.i32_xor);
    f.op(Op.i32_and).i32(0).op(Op.i32_lt_s).if_();
    this.bail();
    f.end();
    f.get(this.addr);
    this.pop32(rd);
  }

  /** Major opcode 0: register to register. / 主オペコード 0: レジスタどうしの演算。 */
  private special(op: number): void {
    const { f, a, b } = this;
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    const sa = (op >>> 6) & 31;
    const fn = op & 0x3f;
    const three = (code: number): void => { // 64-bit rd = rs op rt / 64 ビットの rd = rs op rt
      this.push(rs);
      this.push(rt);
      f.op(code);
      this.pop(rd);
    };
    const shift = (code: number, amount: number): void => {
      this.push(rt);
      f.i64(amount).op(code);
      this.pop(rd);
    };
    if (rd === 0 && !(fn >= 0x10 && fn <= 0x1b) && fn !== 0x20 && fn !== 0x22) return; // NOP and relatives
                                                                                       // NOP など
    switch (fn) {
      case 0x03: // SRA. It shifts all 64 bits, then takes the lower half.
                 // SRA。64 ビット全体をシフトしてから、下位半分を取る。
        this.push(rt);
        if (sa) f.i64(sa).op(Op.i64_shr_s);
        f.op(Op.i32_wrap_i64);
        this.pop32(rd);
        return;
      case 0x07: // SRAV
        this.push(rt);
        this.push(rs);
        f.i64(31).op(Op.i64_and, Op.i64_shr_s, Op.i32_wrap_i64);
        this.pop32(rd);
        return;
      case 0x00: case 0x02: // SLL, SRL
        this.low(rt);
        if (sa) f.i32(sa).op(fn === 0x00 ? Op.i32_shl : Op.i32_shr_u);
        this.pop32(rd);
        return;
      case 0x04: case 0x06: // SLLV, SRLV
        this.low(rt);
        this.low(rs);
        f.op(fn === 0x04 ? Op.i32_shl : Op.i32_shr_u);
        this.pop32(rd);
        return;
      case 0x0f: return; // SYNC
      case 0x10: this.push(HI); this.pop(rd); return; // MFHI
      case 0x11: this.push(rs); this.pop(HI); return; // MTHI
      case 0x12: this.push(LO); this.pop(rd); return; // MFLO
      case 0x13: this.push(rs); this.pop(LO); return; // MTLO
      case 0x14: case 0x16: case 0x17: // DSLLV, DSRLV, DSRAV
        this.push(rt);
        this.push(rs);
        f.op(fn === 0x14 ? Op.i64_shl : fn === 0x16 ? Op.i64_shr_u : Op.i64_shr_s);
        this.pop(rd);
        return;
      // The product has 64 bits and doesn't fit in a register that 32-bit
      // code can read, so MIPS has HI and LO for its halves.
      // 積は 64 ビットになり、32 ビットのコードが読めるレジスタ 1 つには収まら
      // ない。そこで MIPS には、上位と下位の半分ずつを入れる HI と LO がある。
      case 0x18: case 0x19: { // MULT, MULTU
        if (fn === 0x18) { // see mult() in cpu.ts: 64 bits by 35
                           // cpu.ts の mult() を参照: 64 ビット×35 ビット
          this.push(rs);
          this.push(rt);
          f.i64(29).op(Op.i64_shl).i64(29).op(Op.i64_shr_s);
        } else {
          this.low(rs);
          f.op(Op.i64_extend_i32_u);
          this.low(rt);
          f.op(Op.i64_extend_i32_u);
        }
        f.op(Op.i64_mul).tee(this.wide);
        f.op(Op.i32_wrap_i64);
        this.pop32(LO);
        f.get(this.wide).i64(32).op(Op.i64_shr_s);
        this.pop(HI);
        return;
      }
      case 0x1a: case 0x1b: { // DIV, DIVU
        const signed = fn === 0x1a;
        this.low(rs);
        f.set(a);
        this.low(rt);
        f.set(b);
        f.get(b).op(Op.i32_eqz).if_(); // no exception, but defined results / 例外は起きず、結果も決まっている
        if (signed) f.i32(1).i32(-1).get(a).i32(0).op(Op.i32_lt_s, Op.select);
        else f.i32(-1);
        this.pop32(LO);
        f.get(a);
        this.pop32(HI);
        f.else_();
        if (signed) { // Wasm traps on the one quotient that overflows
                      // 商がオーバーフローするただ 1 つの場合、Wasm ではトラップになる
          f.get(b).i32(-1).op(Op.i32_eq).if_();
          f.i32(0).get(a).op(Op.i32_sub);
          this.pop32(LO);
          f.i32(0);
          this.pop32(HI);
          f.else_();
        }
        f.get(a).get(b).op(signed ? Op.i32_div_s : Op.i32_div_u);
        this.pop32(LO);
        f.get(a).get(b).op(signed ? Op.i32_rem_s : Op.i32_rem_u);
        this.pop32(HI);
        if (signed) f.end();
        f.end();
        return;
      }
      case 0x20: this.addChecked(rs, () => this.low(rt), rd, false); return; // ADD
      case 0x22: this.addChecked(rs, () => this.low(rt), rd, true); return; // SUB
      case 0x21: case 0x23: // ADDU, SUBU
        this.low(rs);
        this.low(rt);
        f.op(fn === 0x21 ? Op.i32_add : Op.i32_sub);
        this.pop32(rd);
        return;
      case 0x24: three(Op.i64_and); return; // AND
      case 0x25: // OR, usually just a move / OR。たいていはただのコピー
        if (rt === 0 || rs === 0) {
          this.push(rs || rt);
          this.pop(rd);
        } else three(Op.i64_or);
        return;
      case 0x26: three(Op.i64_xor); return; // XOR
      case 0x27: // NOR
        this.push(rs);
        this.push(rt);
        f.op(Op.i64_or).i64(-1).op(Op.i64_xor);
        this.pop(rd);
        return;
      case 0x2a: case 0x2b: // SLT, SLTU
        this.push(rs);
        this.push(rt);
        f.op(fn === 0x2a ? Op.i64_lt_s : Op.i64_lt_u, Op.i64_extend_i32_u);
        this.pop(rd);
        return;
      case 0x2d: three(Op.i64_add); return; // DADDU
      case 0x2f: three(Op.i64_sub); return; // DSUBU
      case 0x38: shift(Op.i64_shl, sa); return; // DSLL
      case 0x3a: shift(Op.i64_shr_u, sa); return; // DSRL
      case 0x3b: shift(Op.i64_shr_s, sa); return; // DSRA
      case 0x3c: shift(Op.i64_shl, sa + 32); return; // DSLL32
      case 0x3e: shift(Op.i64_shr_u, sa + 32); return; // DSRL32
      case 0x3f: shift(Op.i64_shr_s, sa + 32); return; // DSRA32
    }
  }

  // ---- FPU -----------------------------------------------------------------------
  // Wasm's float arithmetic is IEEE 754 like the VR4300's, down to the last
  // bit, when rounding to nearest, which is what everybody uses. But that is
  // all it does. It can't round another way, doesn't say if it had to round,
  // and has its own rules for NaN and denormals, where the VR4300 has an
  // exception. cpu/float.ts can do all that, but is slower.
  //
  // So compiled code only does ordinary calculations: rounding to nearest, with
  // operands and results that are normal numbers or zero. Anything else it
  // leaves to the interpreter. All that remains to report is whether the result
  // was exact. That is put off until somebody asks: `last` has the instruction
  // and `operands` its operands, to do it again (Cop1.catchUp). FCR31 also
  // collects these reports, but if one of them has said "inexact" already,
  // another makes no difference; hence ORDINARY.
  //
  // FPU registers stay in memory: how they overlap depends on FR and on the
  // format each instruction uses. Values that were just read or written are
  // also kept in locals, until the segment ends.
  //
  // Wasm の浮動小数点演算は VR4300 と同じ IEEE 754 で、最近接への丸めなら最後の
  // 1 ビットまで一致する。どのプログラムも、普通はこの丸めを使う。ただし、Wasm
  // にできるのはそこまで。ほかの丸め方はできず、丸めが起きたかどうかもわから
  // ない。VR4300 なら例外になる NaN や非正規化数も、独自の規則で扱う。
  // cpu/float.ts はこれらをすべて処理できるが、遅い。
  //
  // そこで、コンパイルしたコードは普通の計算だけを受け持つ。最近接への丸めで、
  // オペランドも結果も正規化数か 0 の場合である。それ以外はインタプリタに
  // 任せる。すると、報告することは結果が正確だったかどうかしか残らない。
  // それも、報告を求められるまで後回しにする。`last` に命令、`operands` にその
  // オペランドを残しておき、必要になったら計算し直す（Cop1.catchUp）。FCR31 は
  // この報告をためてもいくが、すでに「不正確」が記録されていれば、もう 1 回増え
  // ても何も変わらない。ORDINARY はそのためにある。
  //
  // FPU レジスタはメモリに置いたままにする。レジスタの重なり方が、FR と、各命令
  // が使う形式によって変わるため。読んだり書いたりしたばかりの値は、セグメント
  // が終わるまでローカル変数にも残しておく。

  /** Status.CU1 can only change where a region is left.
   *  Status.CU1 が変わりうるのは、リージョンから出る場所だけ。 */
  private checkFpu(): void {
    if (this.fpuChecked) return;
    this.fpuChecked = true;
    this.f.get(this.cu1).op(Op.i32_eqz).if_();
    this.bail();
    this.f.end();
  }

  /** And so can FCR31, apart from the condition.
   *  FCR31 も同じ。ただし、条件ビットは別。 */
  private checkArithmetic(): void {
    if (this.arithmeticChecked) return;
    this.fpuChecked = this.arithmeticChecked = true;
    this.f.get(this.arithmetic).op(Op.i32_eqz).if_();
    this.bail();
    this.f.end();
  }

  /** Which 32-bit half a register number means to loads, stores and moves
   *  of 32 and 64 bits (see the same functions in ../cpu/cop1.ts).
   *  32 ビットと 64 ビットのロード、ストア、転送で、レジスタ番号がどの 32
   *  ビット部分を指すか（../cpu/cop1.ts にある同じ名前の関数を参照）。 */
  private word(i: number): number {
    return this.fr ? 2 * i : 2 * (i & ~1) + (i & 1);
  }
  private double(i: number): number {
    return this.fr ? 2 * i : 2 * (i & ~1);
  }

  private cellLocal(cell: number, type: ValType): number {
    const key = `${cell}:${type}`;
    let local = this.cellLocals.get(key);
    if (local === undefined) this.cellLocals.set(key, (local = this.f.local(type)));
    return local;
  }

  /** Push an FPU register as F32, F64 or I32.
   *  FPU レジスタの値を、F32、F64、I32 のどれかとしてプッシュする。 */
  private readCell(cell: number, type: ValType): void {
    const { f } = this;
    const held = this.cells.get(cell);
    if (held && held.type === type) {
      f.get(held.local);
      return;
    }
    if (held && type !== F64 && held.type !== F64) {
      f.get(held.local).op(type === F32 ? Op.f32_reinterpret_i32 : Op.i32_reinterpret_f32);
      return;
    }
    f.i32(0).mem(type === F32 ? Mem.f32_load : type === F64 ? Mem.f64_load : Mem.i32_load, CPU_FPR + 4 * cell);
    if (held) return;
    const local = this.cellLocal(cell, type);
    f.tee(local);
    this.cells.set(cell, { type, local, good: false });
  }

  /** Read an FPU register ahead of code that may be skipped.
   *  実行されないかもしれないコードの前で、FPU レジスタを読んでおく。 */
  private holdCell(cell: number, type: ValType): void {
    if (this.cells.has(cell)) return;
    this.readCell(cell, type);
    this.f.op(Op.drop);
  }

  /** A register was written: the local has its value now.
   *  レジスタに書き込んだので、今の値はローカル変数にある。 */
  private setCell(cell: number, type: ValType, local: number, good: boolean): void {
    // A double also covers the next half; a half may be part of a double.
    // 倍精度の値は、次の 32 ビット部分にもまたがる。逆に、書いた 32 ビット部分
    // が倍精度の値の一部だったこともある。
    if (type === F64) this.cells.delete(cell + 1);
    else if (cell & 1 && this.cells.get(cell - 1)?.type === F64) this.cells.delete(cell - 1);
    this.cells.set(cell, { type, local, good });
  }

  /** Pop into an FPU register, or half of one.
   *  ポップした値を、FPU レジスタかその半分に入れる。 */
  private writeCell(cell: number, type: ValType, good = false): void {
    const { f } = this;
    const local = this.cellLocal(cell, type);
    f.set(local).i32(0).get(local);
    f.mem(type === F32 ? Mem.f32_store : type === F64 ? Mem.f64_store : Mem.i32_store, CPU_FPR + 4 * cell);
    this.setCell(cell, type, local, good);
  }

  /** Pop the result of a calculation. If it has 32 bits, the other half of
   *  the register becomes zero.
   *  計算の結果をポップする。結果が 32 ビットなら、レジスタの残り半分は 0 に
   *  なる。 */
  private writeResult(cell: number, type: ValType, good = true): void {
    const { f } = this;
    if (type === F64) {
      this.writeCell(cell, type, good);
      return;
    }
    const local = this.cellLocal(cell, type);
    f.set(local).i32(0).get(local);
    if (type === F32) f.op(Op.i32_reinterpret_f32);
    f.op(Op.i64_extend_i32_u).mem(Mem.i64_store, CPU_FPR + 4 * cell);
    this.cells.delete(cell + 1);
    this.setCell(cell, type, local, good);
  }

  /** Is it known already that a register has an ordinary value, or zero?
   *  レジスタの値が普通の数か 0 だと、もうわかっているか。 */
  private isGood(cell: number, type: ValType): boolean {
    const held = this.cells.get(cell);
    return held !== undefined && (held.type === F64) === (type === F64) && held.good;
  }

  /** Bail unless it has. / そうでなければ離脱する。 */
  private checkCell(cell: number, type: ValType): void {
    const { f } = this;
    if (this.isGood(cell, type)) return;
    const read = (): void => this.readCell(cell, type);
    suspicious(f, type, read);
    f.if_();
    read();
    if (type === F64) f.f64(0).op(Op.f64_ne);
    else f.f32(0).op(Op.f32_ne);
    f.if_();
    this.bail();
    f.end().end();
    this.markGood(cell, type);
  }

  private markGood(cell: number, type: ValType): void {
    const held = this.cells.get(cell);
    if (held && (held.type === F64) === (type === F64)) held.good = true;
  }

  /** What to put in CPU_FPU_LAST. / CPU_FPU_LAST に入れるもの。 */
  private note(op: number): void {
    this.f.i32(op).set(this.last);
  }

  private cop1(op: number): void {
    const { f } = this;
    const fmt = (op >>> 21) & 31;
    const ft = (op >>> 16) & 31;
    const fs = (op >>> 11) & 31;
    const fd = (op >>> 6) & 31;
    const fn = op & 0x3f;
    if (fmt < 0x10) this.checkFpu();
    switch (fmt) {
      case 0x00: this.readCell(this.word(fs), I32); this.pop32(ft); return; // MFC1
      case 0x01: // DMFC1
        this.readCell(this.double(fs), F64);
        f.op(Op.i64_reinterpret_f64);
        this.pop(ft);
        return;
      case 0x04: { // MTC1
        // Usually a constant: that is how 1.0 gets into the FPU.
        // たいていは定数。1.0 などはこうして FPU に入る。
        const known = ft === 0 ? 0 : this.known.get(ft);
        this.low(ft);
        this.writeCell(this.word(fs), I32, known !== undefined && isOrdinary(known));
        return;
      }
      case 0x05: // DMTC1
        this.push(ft);
        f.op(Op.f64_reinterpret_i64);
        this.writeCell(this.double(fs), F64);
        return;
    }
    // Arithmetic. The first operand follows the rules above, but the others
    // count the 64-bit registers whatever FR says.
    // 算術演算。1 つ目のオペランドは上の規則に従うが、ほかは FR に関係なく 64
    // ビットレジスタの番号になる。
    const type = fmt === 0x11 ? F64 : F32;
    const a = this.double(fs);
    const b = 2 * ft;
    const d = 2 * fd;
    if (fn === 0x06) { // MOV: all 64 bits, whatever they are / MOV: 中身が何でも 64 ビットすべて
      this.checkFpu();
      this.move(a, d, type);
      return;
    }
    this.checkArithmetic();
    const pick = (single: number, wide: number): number => (type === F64 ? wide : single);
    if (fmt === 0x14) { // CVT.S or CVT.D from a 32-bit integer / 32 ビット整数からの CVT.S と CVT.D
      this.readCell(a, I32);
      if (fn === 0x21) {
        f.op(Op.f64_convert_i32_s);
        this.note(NOTHING); // a double can hold them all / 倍精度ならすべて表せる
      } else {
        f.op(Op.f32_reinterpret_i32).set(this.operands[F32][0]);
        this.note(op);
        this.readCell(a, I32);
        f.op(Op.f32_convert_i32_s);
      }
      this.writeResult(d, fn === 0x20 ? F32 : F64);
      return;
    }
    switch (fn) {
      case 0x00: this.calculate(op, type, a, b, d, pick(Op.f32_add, Op.f64_add), Zero.Exact); return;
      case 0x01: this.calculate(op, type, a, b, d, pick(Op.f32_sub, Op.f64_sub), Zero.Exact); return;
      case 0x02: this.calculate(op, type, a, b, d, pick(Op.f32_mul, Op.f64_mul), Zero.Either); return;
      case 0x03: this.calculate(op, type, a, b, d, pick(Op.f32_div, Op.f64_div), Zero.First); return;
      case 0x04: // SQRT
        this.calculate(op, type, a, -1, d, pick(Op.f32_sqrt, Op.f64_sqrt), Zero.Exact);
        return;
      case 0x05: case 0x07: // ABS, NEG
        this.checkCell(a, type);
        this.readCell(a, type);
        f.op(fn === 0x05 ? pick(Op.f32_abs, Op.f64_abs) : pick(Op.f32_neg, Op.f64_neg));
        this.writeResult(d, type);
        this.note(NOTHING);
        return;
      case 0x0c: this.toInteger(op, a, d, type, pick(Op.f32_nearest, Op.f64_nearest)); return; // ROUND.W
      case 0x0d: this.toInteger(op, a, d, type, pick(Op.f32_trunc, Op.f64_trunc)); return; // TRUNC.W
      case 0x0e: this.toInteger(op, a, d, type, pick(Op.f32_ceil, Op.f64_ceil)); return; // CEIL.W
      case 0x0f: this.toInteger(op, a, d, type, pick(Op.f32_floor, Op.f64_floor)); return; // FLOOR.W
      case 0x24: this.toInteger(op, a, d, type, pick(Op.f32_nearest, Op.f64_nearest)); return; // CVT.W
      case 0x20: this.toSingle(op, a, d); return; // CVT.S from a double / 倍精度からの CVT.S
      case 0x21: // CVT.D from a single: always exact / 単精度からの CVT.D: 常に正確
        this.checkCell(a, F32);
        this.readCell(a, F32);
        f.op(Op.f64_promote_f32);
        this.writeResult(d, F64);
        this.note(NOTHING);
        return;
    }
    // C.cond: any of "less", "equal" and "unordered", by the low three bits.
    // Unordered means NaN, and we have none here.
    // C.cond: 「小さい」、「等しい」、「順序なし」を下位 3 ビットで
    // 組み合わせる。「順序なし」は NaN がある場合のことで、ここに NaN は来
    // ない。
    this.checkCell(a, type);
    this.checkCell(b, type);
    if (fn & 6) {
      this.readCell(a, type);
      this.readCell(b, type);
      f.op(fn & 4 ? (fn & 2 ? pick(Op.f32_le, Op.f64_le) : pick(Op.f32_lt, Op.f64_lt)) : pick(Op.f32_eq, Op.f64_eq));
    } else f.i32(0);
    f.set(this.condition);
    f.i32(0).i32(0).mem(Mem.i32_load, CPU_FCR31).i32(~CONDITION).op(Op.i32_and);
    f.get(this.condition).i32(23).op(Op.i32_shl, Op.i32_or).mem(Mem.i32_store, CPU_FCR31);
    this.conditionHeld = true;
    this.note(NOTHING);
  }

  /** d = a op b, or op a. `zero` says when a result of zero is right.
   *  d = a op b、または op a。`zero` は、結果が 0 で正しいのはどんな場合かを
   *  示す。 */
  private calculate(op: number, type: ValType, a: number, b: number, d: number, code: number, zero: Zero): void {
    const { f } = this;
    const [x, y] = this.operands[type];
    const result = this.cellLocal(-1, type);
    // `last` and `operands` don't agree for a moment. If we bail here, it
    // doesn't matter: the interpreter does this instruction again.
    // ここでは一時的に、`last` と `operands` が食い違う。その間に離脱しても問題
    // はない。この命令はインタプリタがやり直す。
    this.readCell(a, type);
    f.tee(x);
    if (b >= 0) {
      this.readCell(b, type);
      f.tee(y);
    }
    f.op(code).set(result);
    // One test for everything. It finds zero suspicious too, so there is
    // a second one behind it.
    // 1 つの検査で全部を調べる。0 も疑わしいと判定されるので、後にもう 1 つ検査
    // がある。
    suspicious(f, type, () => f.get(result));
    for (const [cell, local] of [[a, x], [b, y]]) {
      if (cell < 0 || this.isGood(cell, type)) continue;
      suspicious(f, type, () => f.get(local));
      f.op(Op.i32_or);
    }
    f.if_();
    f.get(x).get(b < 0 ? x : y).get(result).i32(zero).call(type === F64 ? ODD_DOUBLES : ODD_SINGLES).if_();
    this.bail();
    f.end().end();
    this.markGood(a, type);
    if (b >= 0) this.markGood(b, type);
    f.get(result);
    this.writeResult(d, type);
    this.note(op);
  }

  private toSingle(op: number, a: number, d: number): void {
    const { f } = this;
    const [x] = this.operands[F64];
    const result = this.cellLocal(-1, F32);
    this.readCell(a, F64);
    f.tee(x).op(Op.f32_demote_f64).set(result);
    suspicious(f, F32, () => f.get(result));
    if (!this.isGood(a, F64)) {
      suspicious(f, F64, () => f.get(x));
      f.op(Op.i32_or);
    }
    // Suspicious and not zero: too small, too big, infinity or NaN.
    // 疑わしくて、しかも 0 ではない: 小さすぎる、大きすぎる、無限大、NaN のどれ
    // か。
    f.if_();
    f.get(x).f64(0).op(Op.f64_ne).if_();
    this.bail();
    f.end().end();
    this.markGood(a, F64);
    f.get(result);
    this.writeResult(d, F32);
    this.note(op);
  }

  /** Float to 32-bit integer, rounded by `round`.
   *  浮動小数点数を 32 ビット整数にする。丸め方は `round` で決める。 */
  private toInteger(op: number, a: number, d: number, type: ValType, round: number): void {
    const { f } = this;
    const value = this.cellLocal(-1, type);
    this.checkCell(a, type);
    this.readCell(a, type);
    f.tee(this.operands[type][0]).op(round).set(value);
    // Out of range is an exception.
    // 範囲外なら例外になる。
    f.get(value).op(type === F64 ? Op.f64_abs : Op.f32_abs);
    if (type === F64) f.f64(2 ** 31).op(Op.f64_lt);
    else f.f32(2 ** 31).op(Op.f32_lt);
    f.op(Op.i32_eqz).if_();
    this.bail();
    f.end();
    f.get(value).truncToI32(type === F64);
    this.writeResult(d, I32, false);
    this.note(op);
  }

  /** MOV.S or MOV.D: they do the same, but the value is held as what it is.
   *  MOV.S か MOV.D。動作は同じだが、値はもとの型のままローカル変数に持つ。 */
  private move(a: number, d: number, type: ValType): void {
    if (a === d) return;
    const good = this.isGood(a, type);
    this.readCell(a, type);
    this.writeCell(d, type, good);
    if (type === F64) return;
    this.readCell(a + 1, I32);
    this.writeCell(d + 1, I32);
  }
}

/** When is a result of zero really zero, and not just too small?
 *  結果の 0 が、小さすぎて 0 になったのではなく、本当の 0 だと言えるのはどんな
 *  ときか。 */
const enum Zero {
  /** Always: a sum that is too small still has all its digits.
   *  いつでも。和なら、小さすぎても桁は失われない。 */
  Exact,
  /** If one of the operands is. / オペランドのどちらかが 0 のとき。 */
  Either,
  /** If the first one is. / 1 つ目のオペランドが 0 のとき。 */
  First,
}

/**
 * Push whether a value is anything but an ordinary number, or perhaps one of
 * the smallest, which too small results can be rounded to.
 *
 * Without its sign, a float is an exponent followed by digits. Exponent 0
 * means zero or a denormal; all ones, infinity or NaN. Adding 1 to the
 * exponent makes all of these the smallest numbers, so one comparison finds
 * them. Shifting left by one gets rid of the sign and lets the exponent
 * overflow. For a double, the upper 32 bits will do.
 *
 * 値が普通の数以外なら真をプッシュする。いちばん小さい部類の数でも真になること
 * がある。小さすぎる結果が、そこに丸められている場合があるため。
 *
 * 符号を除くと、浮動小数点数は指数と、それに続く桁でできている。指数が 0 なら 0
 * か非正規化数、すべて 1 なら無限大か NaN を表す。指数に 1 を足すと、これらは
 * どれも最も小さい数になるので、1 回の比較で見つかる。先に 1 ビット左へシフト
 * するのは、符号を捨て、指数があふれるようにするため。倍精度なら上位 32 ビット
 * だけで足りる。
 */
function suspicious(f: Func, type: ValType, value: Emit): void {
  value();
  if (type === F64) f.op(Op.i64_reinterpret_f64).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64);
  else f.op(Op.i32_reinterpret_f32);
  const one = type === F64 ? 0x200000 : 0x1000000;
  f.i32(1).op(Op.i32_shl).i32(one).op(Op.i32_add).i32(2 * one).op(Op.i32_le_u);
}

/**
 * A function (a, b, result, zero) for calculations that look suspicious: 1 if
 * the interpreter should do them, 0 if there was only a zero. Being the same
 * for all, it is one function per module instead of a piece of every
 * calculation.
 *
 * 疑わしい計算を調べる関数(a, b, result, zero)。インタプリタに任せるべきなら
 * 1、0 があっただけなら 0 を返す。どの計算でも同じ処理なので、計算ごとに埋め込
 * まず、モジュールに 1 つだけ置く。
 */
export function oddTest(type: ValType): Func {
  const f = new Func([type, type, type, I32], [I32]);
  const [a, b, result, zero] = [0, 1, 2, 3];
  const notZero = (local: number): void => {
    if (type === F64) f.get(local).f64(0).op(Op.f64_ne);
    else f.get(local).f32(0).op(Op.f32_ne); // true for NaN / NaN でも真
  };
  for (const operand of [a, b]) {
    suspicious(f, type, () => f.get(operand));
    notZero(operand);
    f.op(Op.i32_and).if_();
    f.i32(1).op(Op.return_).end();
  }
  suspicious(f, type, () => f.get(result));
  f.op(Op.i32_eqz).if_();
  f.i32(0).op(Op.return_).end();
  notZero(result);
  f.if_();
  f.i32(1).op(Op.return_).end();
  // It is zero. Should it be?
  // 結果は 0。それで正しいか。
  f.get(zero).i32(Zero.Exact).op(Op.i32_ne);
  notZero(a);
  notZero(b);
  f.get(zero).i32(Zero.First).op(Op.i32_eq, Op.i32_or, Op.i32_and, Op.i32_and);
  return f;
}

/** The same question about a constant, a single.
 *  同じことを、単精度の定数について調べる。 */
function isOrdinary(bits: number): boolean {
  const exponent = (bits >>> 23) & 0xff;
  return bits << 1 === 0 || (exponent > 1 && exponent < 0xff);
}
