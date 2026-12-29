/**
 * Basic blocks: the unit of CPU scheduling.
 *
 * Interrupts and machine events (VI, AI, RSP slices, the Count timer)
 * are only looked at BETWEEN blocks. Real hardware checks on every
 * instruction; we can't afford to in compiled code, and what matters is
 * that the interpreter and the recompiler agree, so both follow the one
 * rule defined here. A block starts wherever execution arrives and runs
 * up to and including the first of:
 *
 *  - a branch or jump plus its delay slot (or just the branch, when a
 *    branch-likely annuls the slot);
 *  - an instruction that changes how later ones execute: MTC0, ERET,
 *    TLB writes, SYSCALL/BREAK;
 *  - any instruction that raises an exception;
 *  - the last instruction before a multiple of BLOCK_SPAN. This keeps
 *    blocks short, and inside one 4KB page (the next page may be mapped
 *    elsewhere). It goes by address, not by length, so that where a
 *    block ends doesn't depend on where it began: compiled code can then
 *    share the end of a block between all the ways into it.
 *
 * A pleasant consequence: an interrupt can never land between a branch
 * and its delay slot, so only genuine faults have to deal with Cause.BD.
 */

export const BLOCK_SPAN = 512;

/** Branches sitting in each other's delay slots (undefined on hardware)
 *  could go on forever: end the block after this many. */
export const MAX_CHAIN = 1024;

/** Longest loop worth testing for idleness; real ones are 2-6 long. */
const MAX_IDLE = 12;

/**
 * Is this block a loop that does nothing but wait?
 *
 * `ops` is a whole block whose final branch targets its own first
 * instruction. It is idle if running it again cannot change anything:
 * no stores or system instructions, and no register carries a value
 * from one pass into the next (every register it writes is written
 * before it is read). After one pass such a loop has reached a fixed
 * point — it repeats identically until something it LOADS changes, and
 * only events and interrupts change memory. So time can jump straight
 * to the next event with exactly the same outcome.
 *
 * Covers both the OS idle thread (`b self; nop`) and polling loops
 * (`lw; beq back; nop`). Whether the polled address really is constant
 * between events is the bus's call (N64Bus.constantUntil).
 */
export function isIdleLoop(ops: readonly number[]): boolean {
  if (ops.length > MAX_IDLE) return false;
  let written = 0; // bit per GPR: already written on this pass
  let readFirst = 0; // bit per GPR: read before any write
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
        if (rt > 3) return false;
        read(rs);
        break;
      case 0x02: break; // J
      case 0x04: case 0x05: case 0x14: case 0x15: read(rs); read(rt); break; // BEQ/BNE(L)
      case 0x06: case 0x07: case 0x16: case 0x17: read(rs); break; // BLEZ/BGTZ(L)
      case 0x09: case 0x0a: case 0x0b: case 0x0c: case 0x0d: case 0x0e: read(rs); write(rt); break; // ADDIU..XORI
      case 0x0f: write(rt); break; // LUI
      case 0x20: case 0x21: case 0x23: case 0x24: case 0x25: case 0x27: read(rs); write(rt); break; // loads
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
 */
export function cyclesOf(op: number): number {
  const major = op >>> 26;
  if (major === 0x00) return SPECIAL_CYCLES[op & 0x3f];
  if (major !== 0x11) return 1;
  const format = (op >>> 21) & 31;
  if (format === 0x10) return SINGLE_CYCLES[op & 0x3f];
  if (format === 0x11) return DOUBLE_CYCLES[op & 0x3f];
  return format === 0x14 || format === 0x15 ? 5 : 1; // from an integer
}

/** By the low six bits of the instruction, 1 unless listed. */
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
/** Rounding to an integer: ROUND, TRUNC, CEIL, FLOOR (.L, .W), CVT.W/L. */
const TO_INTEGER = {
  0x08: 5, 0x09: 5, 0x0a: 5, 0x0b: 5, 0x0c: 5, 0x0d: 5, 0x0e: 5, 0x0f: 5, 0x24: 5, 0x25: 5,
};
/** ADD, SUB, MUL, DIV, SQRT, then CVT.S or CVT.D. */
const SINGLE_CYCLES = cycles({ 0: 3, 1: 3, 2: 5, 3: 29, 4: 29, 0x21: 1, ...TO_INTEGER });
const DOUBLE_CYCLES = cycles({ 0: 3, 1: 3, 2: 8, 3: 58, 4: 58, 0x20: 2, ...TO_INTEGER });
