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
 *  - the last instruction of a 4KB page (the next page may be mapped
 *    elsewhere), or MAX_BLOCK instructions.
 *
 * A pleasant consequence: an interrupt can never land between a branch
 * and its delay slot, so only genuine faults have to deal with Cause.BD.
 */

export const MAX_BLOCK = 128;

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
