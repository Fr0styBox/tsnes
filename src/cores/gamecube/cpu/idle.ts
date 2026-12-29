/**
 * Loops that only wait.
 *
 * Half of the time and more, a game has nothing to do, and waits for the
 * next picture. The operating system's idle thread looks at a variable, over
 * and over, until an interrupt handler changes it:
 *
 *   again:  lwz    r0, 0(r3)
 *           cmpwi  r0, 0
 *           beq    again
 *
 * One time around such a loop changes nothing, so neither do a million. And
 * nothing else happens until the processor's turn is over (../gamecube.ts).
 * So when the jump back is taken, the rest of the turn can be skipped.
 *
 * That is true if the loop
 *
 *   - has no jumps but the last one, and only loads, compares and simple
 *     calculations;
 *   - doesn't use any register that it changed the last time around. Else it
 *     could be counting;
 *   - loads from RAM only. Hardware registers may depend on the time, or
 *     change when they are read. Which it is can only be seen when the load
 *     is executed: those that aren't from RAM leave their address in
 *     TOUCHED.
 *
 * This is part of what the processor does, not a trick of the compiler: the
 * interpreter and compiled code skip at exactly the same places.
 */

/**
 * Some games wait in loops of their own, too complicated for this: they call
 * functions, write to memory, turn interrupts off and on. By game (its ID and
 * version), the addresses of jumps back that mean "nothing to do yet".
 */
export const IDLE_JUMPS: Readonly<Record<string, readonly number[]>> = {
  // Melee, USA, 1.02: until the video interrupt has read the controllers.
  "GALE01-2": [0x801a4db4],
};

/** Longest loop to look at, in instructions. */
export const IDLE_LENGTH = 8;

/** Registers that an instruction reads and writes, as bits; null if it's not
 *  allowed in an idle loop. Those are stores, calls, anything with a carry, and
 *  loads that change their address ("with update"). */
function effect(op: number): { reads: number; writes: number } | null {
  const bit = (r: number): number => 1 << r;
  const d = bit((op >>> 21) & 31);
  const a = bit((op >>> 16) & 31);
  const b = bit((op >>> 11) & 31);
  const base = (op >>> 16) & 31 ? a : 0; // as a base address, 0 isn't a register
  switch (op >>> 26) {
    case 10: case 11: return { reads: a, writes: 0 }; // cmplwi, cmpwi
    case 14: case 15: return { reads: base, writes: d }; // addi, addis
    case 21: case 24: case 28: return { reads: d, writes: a }; // rlwinm, ori, andi.
    case 32: case 34: case 40: case 42: return { reads: base, writes: d }; // lwz, lbz, lhz, lha
    case 31:
      switch ((op >>> 1) & 0x3ff) {
        case 0: case 32: return { reads: a | b, writes: 0 }; // cmpw, cmplw
        case 28: case 444: return { reads: d | b, writes: a }; // and, or
        case 26: case 922: case 954: return { reads: d, writes: a }; // cntlzw, extsh, extsb
      }
  }
  return null;
}

/** Is the code from `start` to the jump at `end` an idle loop? */
export function isIdleLoop(start: number, end: number, fetch: (pc: number) => number): boolean {
  if (end < start || end - start >= 4 * IDLE_LENGTH) return false;
  const jump = fetch(end);
  // `b` (18) or `bc` (16). Not one that counts CTR down, or sets LR: the last
  // bit, and the one in BO that says "leave CTR alone".
  if (jump & 1 || !(jump >>> 26 === 18 || (jump >>> 26 === 16 && jump & 0x800000))) return false;
  let written = 0;
  let early = 0; // read before they were written
  for (let pc = start; pc < end; pc += 4) {
    const e = effect(fetch(pc));
    if (!e) return false;
    early |= e.reads & ~written;
    written |= e.writes;
  }
  // A register in both sets carries something from one time around to the next.
  return (early & written) === 0;
}
