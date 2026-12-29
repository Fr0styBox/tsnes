/**
 * Basic blocks: the unit of CPU scheduling.
 *
 * Interrupts and machine events (VI, AI, RSP slices, the Count timer) are only
 * looked at between blocks. Real hardware checks on every instruction. Compiled
 * code can't afford to, and what matters is that the interpreter and the
 * recompiler agree, so both follow the rule defined here. A block starts
 * wherever execution arrives and runs up to and including the first of:
 *
 * - a branch or jump plus its delay slot (or just the branch, when a
 *   branch-likely annuls the slot);
 * - an instruction that changes how later ones execute: MTC0, ERET, TLB writes,
 *   SYSCALL/BREAK;
 * - any instruction that raises an exception;
 * - the last instruction before a multiple of BLOCK_SPAN. This keeps blocks
 *   short, and inside one 4KB page (the next page may be mapped elsewhere). It
 *   goes by address and not by length, so that where a block ends doesn't
 *   depend on where it began: compiled code can then share the end of a block
 *   between all the ways into it.
 *
 * This also means that an interrupt can never land between a branch and its
 * delay slot, so only genuine faults have to deal with Cause.BD.
 *
 * 基本ブロック: CPU の実行を区切る単位。
 *
 * 割り込みや本体のイベント（VI、AI、RSP の 1 回分の実行、Count タイマー）は、
 * ブロックの間でだけ調べる。実機は命令ごとに調べるが、コンパイルされたコードで
 * それをすると遅くなりすぎる。大事なのはインタプリタと再コンパイラの結果が一致
 * することなので、両方ともここで決めた規則に従う。ブロックは実行が到達した場所
 * から始まり、次のどれかが最初に現れたところで、それを含めて終わる。
 *
 * - 分岐やジャンプと、その遅延スロット（branch-likely 命令がスロットを無効に
 *   するときは、分岐命令だけ）。
 * - 後の命令の動作を変える命令: MTC0、ERET、TLB への書き込み、SYSCALL/BREAK。
 * - 例外を起こした命令。
 * - BLOCK_SPAN の倍数の直前にある命令。これでブロックは短くなり、1 つの 4KB
 *   ページに収まる（次のページは別の場所に割り当てられているかもしれない）。長
 *   さではなくアドレスで決めるので、ブロックの終わりは開始位置に左右されない。
 *   そのため、コンパイルされたコードでは、どこから入ってもブロックの終わりの
 *   部分を共有できる。
 *
 * この規則では、分岐とその遅延スロットの間に割り込みが入ることはない。Cause.BD
 * を考える必要があるのは、命令自体が例外を起こしたときだけになる。
 */

export const BLOCK_SPAN = 512;

/** Branches sitting in each other's delay slots (undefined on hardware)
 *  could go on forever: end the block after this many.
 *  互いの遅延スロットに入った分岐（ハードウェアでは未定義）は、いつまでも続く
 *  可能性がある。この数に達したらブロックを終える。 */
export const MAX_CHAIN = 1024;

/** Longest loop worth testing for idleness; real ones are 2-6 long.
 *  待ちループかどうかを調べる、最大の長さ。実際の待ちループは 2〜6 命令。 */
const MAX_IDLE = 12;

/**
 * Is this block a loop that does nothing but wait?
 *
 * `ops` is a whole block whose final branch targets its own first instruction.
 * It is idle if running it again cannot change anything: no stores or system
 * instructions, and no register carries a value from one pass into the next
 * (every register it writes is written before it is read). After one pass such
 * a loop has reached a fixed point: it repeats identically until something it
 * loads changes, and only events and interrupts change memory. So time can jump
 * straight to the next event, with the same outcome.
 *
 * Covers both the OS idle thread (`b self; nop`) and polling loops (`lw; beq
 * back; nop`). Whether the polled address really is constant between events is
 * for the bus to say (N64Bus.constantUntil).
 *
 * このブロックは、待っているだけのループか。
 *
 * `ops` はブロック全体の命令で、最後の分岐がブロック自身の先頭に戻るもの。
 * もう一度実行しても何も変わらないなら、待ちループとみなす。条件は、ストアや
 * システム命令がなく、前の周回の値を次の周回に持ち越すレジスタもないこと
 * （書き込むレジスタは、どれも読む前に書いている）。このようなループは、1 周す
 * れば不動点に達する。ロードする値が変わるまで、まったく同じ動作を繰り返す。
 * メモリが変わるのはイベントか割り込みのときだけなので、次のイベントまで時間を
 * 一気に進めても、結果は同じになる。
 *
 * OS のアイドルスレッド（`b self; nop`）も、ポーリングのループ（`lw; beq back;
 * nop`）も対象になる。ポーリングしているアドレスの値が、イベントの間で本当に変
 * わらないかどうかは、バスが判断する（N64Bus.constantUntil）。
 */
export function isIdleLoop(ops: readonly number[]): boolean {
  if (ops.length > MAX_IDLE) return false;
  let written = 0; // bit per GPR: already written on this pass / GPR ごとに 1 ビット: この周回で書き込み済み
  let readFirst = 0; // bit per GPR: read before any write / GPR ごとに 1 ビット: 書き込む前に読んだ
  const read = (r: number): void => {
    if (!((written >>> r) & 1)) readFirst |= 1 << r;
  };
  const write = (r: number): void => {
    if (r !== 0) written |= 1 << r;
  };
  for (const op of ops) {
    const rs = (op >>> 21) & 31;
    const rt = (op >>> 16) & 31;
    const rd = (op >>> 11) & 31;
    switch (op >>> 26) {
      case 0x00: {
        const fn = op & 0x3f;
        // Shifts by constant, then register ALU ops without traps.
        // 定数によるシフト。その次は、例外を起こさないレジスタ間の演算。
        if (fn === 0x00 || fn === 0x02 || fn === 0x03) {
          read(rt);
          write(rd);
        } else if (fn === 0x21 || fn === 0x23 || (fn >= 0x24 && fn <= 0x27) || fn === 0x2a || fn === 0x2b) {
          read(rs);
          read(rt);
          write(rd);
        } else return false;
        break;
      }
      case 0x01: // BLTZ/BGEZ (and likely forms), not the linking ones
                 // BLTZ/BGEZ（likely 形も含む）。リンクするものは除く
        if (rt > 3) return false;
        read(rs);
        break;
      case 0x02: break; // J
      case 0x04: case 0x05: case 0x14: case 0x15: read(rs); read(rt); break; // BEQ/BNE(L)
      case 0x06: case 0x07: case 0x16: case 0x17: read(rs); break; // BLEZ/BGTZ(L)
      case 0x09: case 0x0a: case 0x0b: case 0x0c: case 0x0d: case 0x0e: read(rs); write(rt); break; // ADDIU..XORI
      case 0x0f: write(rt); break; // LUI
      case 0x20: case 0x21: case 0x23: case 0x24: case 0x25: case 0x27: read(rs); write(rt); break; // loads
                                                                                                    // ロード
      default: return false;
    }
  }
  return (readFirst & written) === 0;
}

/**
 * How long an instruction takes, in PCLK cycles.
 *
 * The VR4300 has a five-stage pipeline: five instructions are in flight
 * at once, each a stage further than the next, and one finishes every
 * cycle. That holds as long as each can do its work in one cycle.
 * Multiplying, dividing and most floating point can't, and as there is
 * only one execution unit, everything behind waits (the manual calls it a
 * "multi-cycle interlock"). So these simply cost their full length,
 * whatever surrounds them.
 *
 * Numbers from the VR4300 user's manual (table 3-12 for integers, 7-14
 * for the FPU). What we leave out depends on context: a cycle when an
 * instruction uses the result of the load right before it, and cache
 * misses, which take 40 cycles or more. Real programs therefore run
 * somewhat slower than ours.
 *
 * 命令にかかる時間（PCLK のサイクル数）。
 *
 * VR4300 は 5 段のパイプラインを持つ。5 つの命令が 1 段ずつずれて同時に進み、毎
 * サイクル 1 つずつ完了する。これが成り立つのは、どの命令も各段の仕事を 1
 * サイクルで終えられる間だけだ。乗算、除算と、ほとんどの浮動小数点演算は、1
 * サイクルでは終わらない。実行ユニットは 1 つしかないので、後ろの命令は全部待つ
 * ことになる（マニュアルでの呼び名は"multi-cycle interlock"）。そのため、
 * こうした命令には、前後に何があっても、いつも本来の長さの時間がかかる。
 *
 * 数値は VR4300 のユーザーズマニュアルから取った（整数は表 3-12、FPU は表
 * 7-14）。前後の状況で変わるものは省いている。直前のロードの結果を使う命令が
 * 待つ 1 サイクルと、40 サイクル以上かかるキャッシュミスだ。そのため、実機の
 * プログラムの動作は、このエミュレーターより少し遅い。
 */
export function cyclesOf(op: number): number {
  const major = op >>> 26;
  if (major === 0x00) return SPECIAL_CYCLES[op & 0x3f];
  if (major !== 0x11) return 1;
  const format = (op >>> 21) & 31;
  if (format === 0x10) return SINGLE_CYCLES[op & 0x3f];
  if (format === 0x11) return DOUBLE_CYCLES[op & 0x3f];
  return format === 0x14 || format === 0x15 ? 5 : 1; // from an integer / 整数からの変換
}

/** By the low six bits of the instruction, 1 unless listed.
 *  命令の下位 6 ビットで引く。載っていないものは 1。 */
const cycles = (list: Readonly<Record<number, number>>): Uint8Array => {
  const table = new Uint8Array(64).fill(1);
  for (const fn of Object.keys(list)) table[+fn] = list[+fn];
  return table;
};
const SPECIAL_CYCLES = cycles({
  0x18: 5, 0x19: 5, //    MULT, MULTU
  0x1a: 37, 0x1b: 37, //  DIV, DIVU
  0x1c: 8, 0x1d: 8, //    DMULT, DMULTU
  0x1e: 69, 0x1f: 69, //  DDIV, DDIVU
});
/** Rounding to an integer: ROUND, TRUNC, CEIL, FLOOR (.L, .W), CVT.W/L.
 *  整数への丸め: ROUND、TRUNC、CEIL、FLOOR（.L、.W）、CVT.W/L。 */
const TO_INTEGER = {
  0x08: 5, 0x09: 5, 0x0a: 5, 0x0b: 5, 0x0c: 5, 0x0d: 5, 0x0e: 5, 0x0f: 5, 0x24: 5, 0x25: 5,
};
/** ADD, SUB, MUL, DIV, SQRT, then CVT.S or CVT.D.
 *  ADD、SUB、MUL、DIV、SQRT、その後は CVT.S か CVT.D。 */
const SINGLE_CYCLES = cycles({ 0: 3, 1: 3, 2: 5, 3: 29, 4: 29, 0x21: 1, ...TO_INTEGER });
const DOUBLE_CYCLES = cycles({ 0: 3, 1: 3, 2: 8, 3: 58, 4: 58, 0x20: 2, ...TO_INTEGER });
