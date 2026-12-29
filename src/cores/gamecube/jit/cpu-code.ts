/**
 * Gekko recompiler, part 1: PowerPC code → one WebAssembly function.
 *
 * It takes a few addresses that execution arrives at and translates what can
 * be reached from them without leaving the guest's function: a "region". The
 * general idea is that of the N64's (../../n64/jit/cpu-code.ts, a better
 * place to start reading). What differs, and why it is faster:
 *
 *  - Registers have 32 bits, like Wasm's i32. No widening, no narrowing.
 *  - "Is it RAM?" takes a mask and a comparison, not a table (../memory.ts).
 *  - Loads and stores don't plan for anything but RAM (see below).
 *  - Guest calls are Wasm calls. A region that calls a function waits for
 *    it to come back.
 *
 * "Guest" is the GameCube and its program; the "host" is the machine this
 * runs on. The WebAssembly side is explained in ../../n64/jit/wasm.ts: the
 * stack, blocks and loops, and how `f.get(0).i32(4).op(Op.i32_add)` writes
 * instructions. What each PowerPC instruction does is in ../cpu/gekko.ts,
 * under the same numbers. To read this file, begin with compileRegion(), then
 * RegionCompiler.compile(), segment() and instruction().
 *
 * == An example ==
 *
 * This adds up numbers in memory, as many as CTR says:
 *
 *     80004000   lwz   r5, 0(r3)
 *     80004004   add   r4, r4, r5
 *     80004008   addi  r3, r3, 4
 *     8000400c   bdnz  80004000
 *     80004010   blr
 *
 * It becomes the following. (Names instead of numbers for locals, some lines
 * joined, and without a test at the beginning, see ASLEEP.) `left` is the
 * time that remains, and $r3 a local that has register r3:
 *
 *     (i32.load offset=0xc (i32.const 0))      ;; load what will be read:
 *     local.set $r3                            ;; r3, r4, r5, LR and CTR
 *     ...
 *     loop
 *       (i32.xor $r3 0x80000000) local.tee $place
 *       (i32.and 0xfe000003)                   ;; not in RAM, or not aligned?
 *       if                                     ;; hardly ever: a side exit
 *         ...                                  ;;   store the registers
 *         return (0x80004000 | INTERPRET, left)
 *       end
 *       $r5 = i32.load ($place + RAM)
 *       $r4 = $r4 + $r5
 *       $r3 = $r3 + 4
 *       $left = $left - 4                      ;; four instructions
 *       $ctr = $ctr - 1
 *       if ($ctr != 0)
 *         if ($left <= 0)                      ;; a checkpoint, time is up
 *           ...                                ;;   store the registers
 *           return (0x80004000 | STOP, left)
 *         end
 *         br 1                                 ;; to the top of the loop
 *       end
 *     end
 *     $left = $left - 1
 *     ...                                      ;; store the registers
 *     return ($lr & ~3 | ($left <= 0), left)
 *
 * In the loop, no register is loaded or stored. The browser's compiler gives
 * each of these locals a register of the host, and what is left are about a
 * dozen of its instructions for four of the guest's. An interpreter needs more
 * than that for one.
 *
 * == The price of code that never runs ==
 *
 * An address could lead to a hardware register. The obvious thing is to test
 * for that and call a function if so. But then most of the machine code is
 * those calls, although they hardly ever happen: a call may change every
 * register of the host processor, so each is surrounded by instructions that
 * save all values in use and load them again. That takes room in the
 * instruction cache, the scarcest resource for programs as large as games, and
 * even the common path does some of the saving.
 *
 * So the region is left if an address isn't in RAM, and the interpreter does
 * the instruction. Leaving needs no way back, so there is nothing to keep.
 * (Compilers call this a "side exit".) It is slow, but the few instructions
 * that do access hardware give themselves away: CpuJit counts, and has them
 * compiled with a call after all. They are called "careful" here.
 *
 * There is another advantage. Behind the test, the address IS in RAM, and so
 * are its neighbors: one test does for all fields of an object.
 *
 * == Small functions ==
 *
 * Many functions only return a field of an object, or add two vectors. A
 * call costs more than that: the registers in use have to be stored before
 * and loaded after, and nothing is known any more of what was in them. So
 * small functions that don't call others become part of their caller. Each
 * call gets a copy of its own, whose return is just a jump to the instruction
 * behind the call. ("Inlining".)
 *
 * It must not be possible to tell the difference. LR is still set, and calls
 * and returns are still checkpoints. If time is up in the copy, execution
 * goes on in the original, which does return through LR.
 *
 * == Which registers to load and store ==
 *
 * Between regions, registers live in memory; inside, in locals. The guest's
 * functions are short, so loading and storing all that a function mentions
 * would cost more than its actual work. Two questions are answered first,
 * for each segment of code (that is, code without jumps in or out):
 *
 *   dirty   which registers may have changed since they were last stored?
 *           Only those are stored when leaving. Goes forwards along jumps.
 *   live    which registers are read before they are written? Only those are
 *           loaded when entering. Goes backwards. Storing counts as reading:
 *           where one path changed a register and another didn't, and both
 *           lead to the same exit, the local must hold the right value.
 *
 * This is the "data-flow analysis" of compiler textbooks. What a segment
 * reads and writes is found by translating it twice: the first time into
 * the void, only taking notes.
 *
 * Floating point registers have a third question: in what format? See
 * floats.ts.
 */

import { rotateMask } from "../cpu/gekko";
import { encodeHigh, encodeLow } from "../cpu/cr";
import { MSR_EE, MSR_FP, usesFloats } from "../cpu/gekko";
import { IDLE_LENGTH, isIdleLoop } from "../cpu/idle";
import {
  CODE, CR, CTR, FPR, GPR, LEFT, LR, MSR, PENDING, PIPE, PIPE_COUNT, PIPE_SIZE, RAM, RAM_BASE, RAM_MASK, RAM_TEST, SKIPPED, TOUCHED,
  XER_CA,
} from "../memory";
import { F32, F64, I32, I64, type ImportedFunc, Mem, Op, Simd, V128, type ValType } from "../../n64/jit/wasm";
import { Floats, type Forms, meetForms } from "./floats";
import { Flow } from "./flow";
import { REGION_PARAMS, REGION_RESULTS, REGION_TYPE } from "./module";
import { Code, Op2, Simd2 } from "./ops";

/** What generated code can call: TypeScript, and some shared WebAssembly. A
 *  module lists these as imports, and calls them by their place in the list. */
export const IMPORTS: readonly ImportedFunc[] = [
  { name: "read", params: [I32, I32], results: [I32] }, // address, size
  { name: "write", params: [I32, I32, I32], results: [] }, // address, size, value
  { name: "fres", params: [F64], results: [F64] },
  { name: "frsqrte", params: [F64], results: [F64] },
  { name: "callUntil", params: [I32, I32, I32, I32], results: [I32, I32] }, // cpu.ts
  { name: "tidy", params: [I32, I32], results: [] }, // same place
  { name: "singleBits", params: [F64], results: [I32] }, // cpu/single.ts
  { name: "drain", params: [], results: [] }, // the graphics pipe is nearly full
  { name: "interruptible", params: [], results: [] }, // interrupts are allowed again, and there is one
];
const READ = 0;
const WRITE = 1;
const FRES = 2;
const FRSQRTE = 3;
const CALL_UNTIL = 4;
const TIDY = 5;
const SINGLE_BITS = 6;
/** Where graphics commands are written to: ../hw/pi.ts. */
const GRAPHICS_PIPE = 0xcc008000;
/** Among what is known about registers: floating point is switched on. */
const FLOATS_ON = -1;
const DRAIN = 7;
const INTERRUPTIBLE = 8;

/**
 * A region is a function (entry, depth, left) → (pc, left), see module.ts.
 * `pc` is where to go on. Instructions are at multiples of 4, which leaves
 * two bits to say how:
 */
// (In compiled code, comparing `left` with 0 gives 1 or 0, which is this flag.)
export const STOP = 1; // at a checkpoint, and the time is up
export const INTERPRET = 2; // the instruction there can't be compiled
/** Not an address: a function that was called isn't compiled. */
export const NOWHERE = -4;
/** The `entry` for the address that a region was made for. */
export const TOP = 1;
/** And for doing nothing at all: see CpuJit.wake(). */
export const ASLEEP = 0;

/** A word of CODE has the number of a function in the table, and in its lowest
 *  bits the entry. This is how many those are. */
export const ENTRY_BITS = 10;
/** Nested guest calls, at most: a browser's stack isn't endless. */
export const MAX_DEPTH = 100;

export interface Options {
  /** Compile guest calls to Wasm calls. Otherwise: leave, and be found. */
  nested: boolean;
  /** Make sure that NaNs are the same on all processors. */
  exactNaN: boolean;
  /** Tell the browser which paths are rare. */
  hints: boolean;
  /** Leave the region if an address isn't in RAM. Otherwise: be careful
   *  everywhere. */
  sideExits: boolean;
  /** Instructions per region, roughly at most. */
  limit: number;
  /** Functions up to this size become part of those that call them. */
  inline: number;
}

export interface Region {
  /** The address it was made for, where it starts if `entry` is TOP. */
  readonly root: number;
  readonly func: Code;
  readonly entries: readonly { pc: number; entry: number }[];
  /** Every instruction it was made from. */
  readonly code: ReadonlyMap<number, number>;
  /** GQRs whose contents it takes for granted. */
  readonly gqrs: ReadonlySet<number>;
  /** Calls that became part of it. */
  readonly inlined: number;
}

// Everything held in locals gets a number: general registers 0-31, then
const CRS = 32; //  the 8 fields of CR
const CA = 40; //   carry
const LINK = 41;
const COUNT = 42;
const FPRS = 43; // floating point registers
const ALL = FPRS + 32;

/** Condition fields are 64-bit numbers (../cpu/cr.ts), and a floating point
 *  register is a vector of two doubles. */
const typeOf = (r: number): ValType => (r < CRS ? I32 : r < CA ? I64 : r < FPRS ? I32 : V128);
/** Where they are in memory between regions. */
const placeOf = (r: number): number =>
  r < CRS ? GPR + 4 * r : r < CA ? CR + 8 * (r - CRS) : r === CA ? XER_CA : r === LINK ? LR : r === COUNT ? CTR
    : FPR + 16 * (r - FPRS);

/** A set of those numbers, a bit for each. There are 75, so it takes three
 *  words, and joining two sets is three operations. */
class RegSet {
  readonly bits = new Int32Array(3);
  has(r: number): boolean {
    return ((this.bits[r >> 5] >>> (r & 31)) & 1) !== 0;
  }
  add(r: number): void {
    this.bits[r >> 5] |= 1 << (r & 31);
  }
  /** Add all of `other` that isn't in `except`. True if that changed it. */
  merge(other: RegSet, except?: RegSet): boolean {
    let changed = false;
    for (let i = 0; i < 3; i++) {
      const v = this.bits[i] | (except ? other.bits[i] & ~except.bits[i] : other.bits[i]);
      if (v !== this.bits[i]) changed = true;
      this.bits[i] = v;
    }
    return changed;
  }
  forEach(f: (r: number) => void): void {
    for (let r = 0; r < ALL; r++) if (this.has(r)) f(r);
  }
}

/** How a segment ends. The first three are jumps to a known address. */
const enum End {
  /** It runs into the next one. */
  Fall,
  Branch,
  /** A call or return where the other function is part of this region. */
  Inline,
  Call,
  /** Through LR or CTR; and the same as a call. */
  Register,
  CallRegister,
  /** With an instruction for the interpreter. */
  Interpret,
}

/**
 * A place in the region: an address, plus COPY times a number if it's in a
 * copy of a small function (see "Small functions" above). Same address and
 * different number: same code, but it returns to somewhere else.
 */
type Place = number;
const COPY = 2 ** 32;
const addressOf = (p: Place): number => p % COPY;

interface Segment {
  readonly place: Place;
  readonly pc: number;
  readonly ops: number[];
  readonly end: End;
  /** Where a jump leads, and what comes behind this segment. */
  readonly target: Place;
  readonly after: Place;
  /** The jump is conditional. */
  readonly conditional: boolean;
  /** The jump is a checkpoint: it's made only if there is time left. */
  readonly check: boolean;
  /** It's a call, which sets LR to this. */
  readonly link: number | null;
}

/** Does this instruction end a segment, and how? */
function endOf(op: number): End {
  const x = (op >>> 1) & 0x3ff;
  switch (op >>> 26) {
    // Calls that are also conditional don't occur in practice.
    case 16: return op & 1 ? End.Interpret : End.Branch;
    case 18: return op & 1 ? End.Call : End.Branch;
    case 19:
      if (x !== 16 && x !== 528) break;
      if (op & 1) return isAlways(op) ? End.CallRegister : End.Interpret;
      return End.Register;
  }
  return isNative(op) ? End.Fall : End.Interpret;
}

/** Is this jump always taken? BO (see Gekko.condition()) says: neither a
 *  condition, 16, nor CTR, 4. */
const isAlways = (op: number): boolean => op >>> 26 === 18 || (op & 0x02800000) === 0x02800000;

// What can be compiled, by second opcode. The rest is left to the interpreter,
// as it is rare: string instructions, lwarx, byte-reversed loads, FPSCR. For
// some, it's also necessary. mtspr to a GQR, mtxer, the arithmetic that reports
// overflow, icbi and rfi all change something that compiled code takes for
// granted, and while the interpreter works, no compiled code is running.
const NATIVE_31 = new Set([
  0, 32, 8, 10, 136, 138, 200, 202, 232, 234, 40, 266, 104, 75, 11, 235, 491, 459, // compare, arithmetic
  24, 536, 792, 824, 26, 28, 60, 124, 284, 316, 412, 444, 476, 922, 954, // logic
  54, 86, 246, 278, 470, 598, 854, // cache: nothing to do
  1014, 983, // dcbz, stfiwx
  83, 146, // mfmsr, mtmsr
]);
const NATIVE_19 = new Set([0, 33, 129, 193, 225, 257, 289, 417, 449]); // logic on condition bits
const NATIVE_4 = new Set([0, 32, 64, 96, 72, 40, 136, 264, 528, 560, 592, 624]);
const NATIVE_63 = new Set([0, 32, 12, 14, 15, 72, 40, 136, 264]);

/** Can it be compiled? Jumps are not among these: see endOf(). */
export function isNative(op: number): boolean {
  const major = op >>> 26;
  const x = (op >>> 1) & 0x3ff;
  const low = x & 31;
  switch (major) {
    case 4:
      return NATIVE_4.has(x) || (low >= 10 && low <= 15) || low === 18 || low === 20 || low === 21 || low >= 23 ||
        low === 6 || low === 7;
    case 19: return NATIVE_19.has(x);
    case 31:
      if (low === 23) return x >> 5 < 24 || x === 983;
      if (x === 339 || x === 467) { // mfspr, mtspr
        const n = (op >>> 16) & 31;
        return ((op >>> 11) & 31) === 0 && (n === 8 || n === 9);
      }
      return NATIVE_31.has(x);
    case 59: return low === 18 || low === 20 || low === 21 || low === 24 || low === 25 || low >= 28;
    case 63: return NATIVE_63.has(x) || low === 18 || low === 20 || low === 21 || low === 23 || low >= 25 && low !== 27;
  }
  return (major >= 7 && major <= 15 && major !== 9) || major === 20 || major === 21 || (major >= 23 && major <= 29) ||
    (major >= 32 && major <= 57) || major === 60 || major === 61;
}

/** Where b or bc goes. The constant is relative, unless the last bit but one
 *  ("absolute") is set. */
const targetOf = (op: number, pc: number): number => {
  const offset = op >>> 26 === 18 ? ((op << 6) >> 6) & ~3 : ((op << 16) >> 16) & ~3;
  return (op & 2 ? offset : pc + offset) >>> 0;
};

/** Can the function at `start` be inlined? Only if it's small, doesn't call
 *  others or change LR, has no loops, and returns in the usual way. Follows all
 *  its paths: `work` has those that are still to be looked at. */
function isSmall(start: number, fetch: (pc: number) => number, limit: number): boolean {
  const seen = new Set<number>();
  const work = [start];
  while (work.length) {
    let pc = work.pop()!;
    while (!seen.has(pc)) {
      const op = fetch(pc);
      if (op < 0 || seen.size >= limit) return false;
      seen.add(pc);
      if (op >>> 26 === 31 && ((op >>> 1) & 0x3ff) === 467) return false; // mtlr, mtctr
      const end = endOf(op);
      if (end === End.Branch) {
        const target = targetOf(op, pc);
        if (target <= pc) return false;
        work.push(target);
      } else if (end === End.Register) {
        if (((op >>> 1) & 0x3ff) !== 16) return false; // through CTR
      } else if (end !== End.Fall) return false;
      if (end !== End.Fall && isAlways(op)) break;
      pc += 4;
    }
  }
  return true;
}

/**
 * Compile what can be reached from `roots`. `fetch` returns the instruction
 * at an address, or -1 if there is none. `gqr` reads a quantization register.
 * `careful` says if the instruction at an address is known to use hardware.
 * `slotOf` is the place in the table of functions where code for an address
 * is or will be, or 0. `idleJumps`: see ../cpu/idle.ts.
 *
 * Three steps: find the code, cut it into segments, and have a RegionCompiler
 * translate them.
 */
export function compileRegion(
  roots: readonly number[],
  fetch: (pc: number) => number,
  gqr: (n: number) => number,
  options: Options,
  careful: (pc: number) => boolean,
  slotOf: (pc: number) => number,
  idleJumps: ReadonlySet<number>,
): Region | null {
  // Step 1. Start at the roots and follow the code. Each jump ends a path, and
  // the places it can lead to are put on the list `work`, to be looked at later.
  // Those become `labels`: something jumps there, so a segment begins. Machine
  // code and data are mixed in memory, and this way only what is executed is
  // ever taken for code.
  const code = new Map<number, number>();
  const labels = new Set<Place>();
  /** Where the region can be entered. Those behind calls are for coming back
   *  when something interrupted the call. */
  const outside = new Set<Place>(roots);
  const work: Place[] = [...roots].reverse();
  /** Calls that are inlined, and the number of the copy. */
  const inlined = new Map<Place, number>();
  /** By number, where each copy returns to. There is no copy 0. */
  const returns: Place[] = [0];
  let size = 0;
  while (work.length) {
    const start = work.pop()!;
    if (labels.has(start) || fetch(addressOf(start)) < 0 || (size >= options.limit && !roots.includes(start))) continue;
    labels.add(start);
    for (let at = start; ; at += 4) {
      const pc = addressOf(at);
      const op = fetch(pc);
      if (op < 0 || (at !== start && labels.has(at))) break;
      code.set(pc, op);
      size++;
      const end = endOf(op);
      if (end === End.Fall) continue;
      const after = at + 4;
      if (end === End.Call && size < options.limit && isSmall(targetOf(op, pc), fetch, options.inline)) {
        inlined.set(at, returns.length);
        work.push(after, COPY * returns.length + targetOf(op, pc));
        returns.push(after);
        break;
      }
      if (end === End.Call || end === End.CallRegister || end === End.Interpret) {
        work.push(after);
        outside.add(after);
        break;
      }
      if (!isAlways(op)) work.push(after);
      if (end === End.Branch) {
        const target = at - pc + targetOf(op, pc); // in the same copy
        work.push(target);
        // When time runs out in a loop, this is where it goes on later.
        if (target <= at) outside.add(target);
      }
      break;
    }
  }
  if (labels.size === 0) return null;

  // Step 2. In the order of addresses, with copies right behind the call. So
  // most jumps go forwards, past a few segments, and only loops go back. Flow
  // needs that order to make blocks and loops of them.
  const calls = [0, ...inlined.keys()];
  const order = (p: Place): number => (p < COPY ? p : calls[Math.floor(p / COPY)] + 1);
  const segments = [...labels].sort((a, b) => order(a) - order(b) || a - b).map((place): Segment => {
    const ops: number[] = [];
    const segment = { place, pc: addressOf(place), ops, conditional: false, check: false, link: null };
    for (let at = place; ; at += 4) {
      const pc = addressOf(at);
      const op = code.get(pc);
      if (op === undefined || (at !== place && labels.has(at))) return { ...segment, end: End.Fall, target: at, after: at };
      ops.push(op);
      const end = endOf(op);
      if (end === End.Fall) continue;
      const after = at + 4;
      const copy = inlined.get(at);
      if (copy) return { ...segment, end: End.Inline, target: COPY * copy + targetOf(op, pc), after, check: true, link: pc + 4 };
      const conditional = end !== End.Interpret && !isAlways(op);
      if (end === End.Register && at >= COPY) {
        return { ...segment, end: End.Inline, target: returns[Math.floor(at / COPY)], after, conditional, check: true };
      }
      const target = end === End.Branch || end === End.Call ? at - pc + targetOf(op, pc) : 0;
      return { ...segment, end, target, after, conditional, check: end === End.Branch && target <= at };
    }
  });
  // Step 3. Loops that only wait: by the address of the jump, where they start.
  const idle = new Map<number, number>();
  for (const s of segments) {
    if (!s.check || s.end !== End.Branch) continue;
    const jump = s.pc + 4 * (s.ops.length - 1);
    const start = addressOf(s.target);
    if (idleJumps.has(jump)) idle.set(jump, jump); // whatever is in that loop
    else if (jump - start < 4 * IDLE_LENGTH && isIdleLoop(start, jump, (pc) => code.get(pc) ?? 0)) idle.set(jump, start);
  }
  const compiler = new RegionCompiler(segments, roots[0], outside, gqr, options, careful, slotOf, idle);
  const func = compiler.compile();
  return { root: roots[0], func, entries: compiler.entries(), code, gqrs: compiler.gqrs, inlined: inlined.size };
}

/** A function that writes some instructions. Methods here take them where they
 *  need, for instance, "whatever pushes the address". */
type Emit = () => void;

/** A condition field in its 64-bit form. */
const encoded = (v: number): bigint => (BigInt(encodeHigh(v) >>> 0) << 32n) | BigInt(encodeLow(v));

/** A compare whose operands are still around: a branch can do it over, in
 *  one instruction, instead of looking at the condition register. */
interface Compare {
  readonly type: "signed" | "unsigned" | "single" | "double";
  readonly a: Operand;
  readonly b: Operand;
}
/** A general register, a local of the function, or a constant. */
type Operand = { readonly reg: number } | { readonly local: number } | { readonly constant: number };

/** Less, greater, equal, in the order of the bits in a condition field. */
const COMPARE = {
  signed: [Op.i32_lt_s, Op.i32_gt_s, Op.i32_eq],
  unsigned: [Op.i32_lt_u, Op.i32_gt_u, Op.i32_eq],
  single: [Op.f32_lt, Op2.f32_gt, Op.f32_eq],
  double: [Op.f64_lt, Op2.f64_gt, Op.f64_eq],
} as const;

/** What is known at some point of the program, besides where it is. It allows
 *  shorter code, and it must be true however one got there. */
interface Knowledge {
  /** Registers with constants. */
  readonly known: ReadonlyMap<number, number>;
  /** What was last compared into each condition field. */
  readonly compares: ReadonlyMap<number, Compare>;
  /** Registers known to point into RAM, and at a multiple of what. */
  readonly bases: ReadonlyMap<number, number>;
  /** Formats of floating point registers. */
  readonly floats: Forms;
}

/** What is still known where several paths meet: that which is true on all. For
 *  pointers, that is the smaller of two alignments. */
function meet(paths: readonly Knowledge[]): Knowledge {
  const [first, ...others] = paths;
  const same = <T>(of: (k: Knowledge) => ReadonlyMap<number, T>, both: (a: T, b: T) => T | undefined): Map<number, T> => {
    const out = new Map<number, T>();
    for (const [r, v] of of(first)) {
      let all: T | undefined = v;
      for (const k of others) {
        const other = of(k).get(r);
        all = all === undefined || other === undefined ? undefined : both(all, other);
      }
      if (all !== undefined) out.set(r, all);
    }
    return out;
  };
  const equal = <T>(a: T, b: T): T | undefined => (a === b ? a : undefined);
  return {
    known: same((k) => k.known, equal),
    compares: same((k) => k.compares, equal),
    bases: same((k) => k.bases, Math.min),
    floats: same((k) => k.floats, meetForms),
  };
}

/**
 * Step 4: write the function.
 *
 * All values are in locals of the function, WebAssembly's variables: they are
 * typed, belong to one call, and have no address. That's why they are fast,
 * the browser's compiler can put them in registers, and also why nobody else
 * can see them: before anything outside runs, they have to be stored.
 */
class RegionCompiler {
  /** Where instructions are written to: `main`, or nowhere. */
  f = new Code(REGION_PARAMS, REGION_RESULTS);
  // The parameters are the first locals. See REGION_PARAMS.
  private readonly entry = 0;
  private readonly depth = 1;
  private readonly left = 2;
  // Then some for a moment, within one instruction. `addr` is the address of a
  // load or store.
  private readonly addr = this.f.local(I32);
  private readonly place = this.f.local(I32); // the same, in RAM
  private readonly t = this.f.local(I32);
  private readonly u = this.f.local(I32);
  private readonly t2 = this.f.local(I32);
  private readonly w = this.f.local(I64);
  private readonly d = this.f.local(F64);
  private readonly x = this.f.local(F64); // operands of the last fcmp
  private readonly y = this.f.local(F64);
  private readonly xs = this.f.local(F32); // the same, if they are singles
  private readonly ys = this.f.local(F32);
  private readonly v = this.f.local(V128);
  readonly main = this.f;

  /** The local for each register that is used, or -1. */
  private readonly locals = new Int32Array(ALL).fill(-1);
  /** The segment that begins at a place. */
  private readonly index = new Map<Place, number>();
  private flow!: Flow;
  readonly gqrs = new Set<number>();
  private readonly idleStarts: ReadonlySet<number>;

  /** Per segment: read before written; written; and the results. */
  private readonly reads: RegSet[] = [];
  private readonly writes: RegSet[] = [];
  private readonly dirty: RegSet[] = []; // at the end
  private readonly live: RegSet[] = []; //  at the start
  private readonly dirtyIn: RegSet[] = []; // at the start
  /** What had been written before the first side exit, if there is one. */
  private readonly beforeExit: (RegSet | null)[] = [];
  /** Not null while segments are translated into the void, for taking notes. */
  private noting: { reads: RegSet; writes: RegSet; beforeExit: RegSet | null } | null = null;
  /** The segment being translated. */
  private i = 0;

  /** See Knowledge. */
  private known = new Map<number, number>();
  private compares = new Map<number, Compare>();
  private bases = new Map<number, number>();
  private readonly floats: Floats;
  /** Where in linear memory `bases` point to is in a local for each. */
  private readonly places = new Map<number, number>();
  /** What is known at the end of each segment, and at the start of those
   *  that can only be reached from earlier ones. */
  private readonly atEnd: Knowledge[] = [];
  private readonly atStart: (Knowledge | undefined)[] = [];

  /** The instruction being translated: its address, how many came before it
   *  in this segment, and what those have written. (`left` is only counted down
   *  at the end of a segment. In the middle of it, `spent` is missing.) */
  private at = 0;
  private spent = 0;
  private written = new RegSet();
  /** For a load or store: the register that has the base address, or -1, and
   *  the constant added to it. */
  private baseReg = -1;
  private baseOffset = 0;

  constructor(
    private readonly segments: readonly Segment[],
    private readonly root: number,
    private readonly outside: ReadonlySet<number>,
    private readonly gqr: (n: number) => number,
    private readonly options: Options,
    private readonly careful: (pc: number) => boolean,
    private readonly slotOf: (pc: number) => number,
    /** Loops that only wait: address of the jump, and where they start. */
    private readonly idle: ReadonlyMap<number, number>,
  ) {
    segments.forEach((s, i) => this.index.set(s.place, i));
    this.idleStarts = new Set(idle.values());
    this.floats = new Floats(this, FPRS, TIDY, SINGLE_BITS, options.exactNaN);
  }

  /** Where the region can be entered, and with which number. */
  entries(): { pc: number; entry: number }[] {
    return this.segments.flatMap(({ place }, i) => (this.outside.has(place) ? [{ pc: place, entry: this.flow.numbers.get(i)! }] : []));
  }

  // ---- the plan --------------------------------------------------------------------

  /** Jumps inside the region, without calls. */
  private jumps(s: Segment): number[] {
    const out: number[] = [];
    const add = (p: Place): void => {
      const j = this.index.get(p);
      if (j !== undefined) out.push(j);
    };
    if (s.end <= End.Inline) add(s.target);
    if (s.conditional) add(s.after);
    return out;
  }

  /** Where a call comes back to. */
  private returnsTo(s: Segment): number | undefined {
    const calls = s.end === End.Call || s.end === End.CallRegister;
    return calls && this.options.nested ? this.index.get(s.after) : undefined;
  }

  /**
   * "dirty" and "live" for every segment, as explained at the top. `jumps` says
   * which segments follow each one.
   *
   * Both are found by repetition: begin with what each segment does by itself,
   * pass that on along all jumps, and do so again until nothing changes any
   * more. That happens, as sets only grow, and there are only so many registers.
   */
  private analyse(jumps: number[][]): void {
    const { segments } = this;
    const n = segments.length;
    const from = segments.map((): number[] => []);
    jumps.forEach((to, i) => to.forEach((j) => from[j].push(i)));
    for (let i = 0; i < n; i++) {
      // If all ways to get here are known by now, so is what they have in
      // common. Not at the top of a loop, which is reached from below, too.
      const closed = from[i].length > 0 && from[i].every((j) => j < i) && !this.outside.has(segments[i].place);
      this.atStart.push(closed ? meet(from[i].map((j) => this.atEnd[j])) : undefined);
      this.noting = { reads: new RegSet(), writes: new RegSet(), beforeExit: null };
      this.f = new Code([], []);
      this.segment(i);
      this.reads.push(this.noting.reads);
      this.writes.push(this.noting.writes);
      this.beforeExit.push(this.noting.beforeExit);
      this.dirtyIn.push(new RegSet());
      this.dirty.push(new RegSet());
      this.live.push(new RegSet());
      this.dirty[i].merge(this.writes[i]);
    }
    this.noting = null;
    this.f = this.main;
    // Forwards: what is dirty here is dirty in the ones that follow.
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < n; i++) for (const j of jumps[i]) if (this.dirty[j].merge(this.dirty[i])) again = true;
    }
    // A segment stores what is dirty unless all its jumps stay inside, and
    // even then if one is a checkpoint, as the time may be up.
    jumps.forEach((to, i) => to.forEach((j) => this.dirtyIn[j].merge(this.dirty[i])));
    const stores = segments.map((s, i) => {
      if (s.end > End.Inline || s.check || !this.index.has(s.target)) return true;
      return (s.conditional && !this.index.has(s.after)) || jumps[i].length === 0;
    });
    for (let i = 0; i < n; i++) {
      this.live[i].merge(this.reads[i]);
      // A side exit stores what is dirty at that point.
      const before = this.beforeExit[i];
      if (before) this.live[i].merge(this.dirtyIn[i], before);
    }
    // Backwards: what the ones that follow need has to be there now, unless this
    // one writes it.
    for (let again = true; again; ) {
      again = false;
      for (let i = n - 1; i >= 0; i--) {
        if (stores[i] && this.live[i].merge(this.dirty[i], this.writes[i])) again = true;
        for (const j of jumps[i]) if (this.live[i].merge(this.live[j], this.writes[i])) again = true;
      }
    }
  }

  /** The whole function: load registers, then all segments in the right blocks
   *  and loops (Flow). */
  compile(): Code {
    const { segments } = this;
    const jumps = segments.map((s) => this.jumps(s));
    this.analyse(jumps);
    const all = segments.map((s, i) => {
      const back = this.returnsTo(s);
      return back === undefined ? jumps[i] : [...jumps[i], back];
    });
    const ways = new Set([...this.outside].map((pc) => this.index.get(pc)).filter((i) => i !== undefined));
    const top = this.index.get(this.root)!;
    this.flow = new Flow(all, ways, top);
    const { f } = this;

    // Most of the time it is entered at the top. The other entrances are for
    // coming back after an interruption, and share one list of registers.
    const rest = new RegSet();
    for (const i of ways) if (i !== top) rest.merge(this.live[i]);
    const sleepers = (): void => {
      f.get(this.entry).i32(ASLEEP).op(Op.i32_eq).unlikely().if_();
      f.i32(NOWHERE).get(this.left).op(Op.return_).end();
    };
    if (ways.size > 1) {
      f.get(this.entry).i32(TOP).op(Op.i32_eq).if_();
      this.load(this.live[top]);
      f.else_();
      sleepers();
      this.load(rest);
      f.end();
    } else {
      sleepers();
      this.load(this.live[top]);
    }
    this.flow.write(f, this.entry, (i) => this.segment(i));
    // Each segment ends with a jump or a return, so nothing gets here. But a
    // function has to end with its results on the stack. After `unreachable`,
    // which would stop the program, any stack is accepted.
    f.op(Op.unreachable);
    return f;
  }

  // ---- registers -------------------------------------------------------------------

  /** The local for a register. It's made when it is first asked for. */
  local(r: number): number {
    if (this.locals[r] < 0) this.locals[r] = this.main.local(typeOf(r));
    return this.locals[r];
  }

  /** From memory to locals. A load adds a constant to an address from the
   *  stack. Here the constant is all of it, and the address is 0. */
  private load(set: RegSet): void {
    const { f } = this;
    set.forEach((r) => {
      f.i32(0);
      const type = typeOf(r);
      if (type === V128) f.vmem(Simd.v128_load, 4, placeOf(r));
      else f.mem(type === I64 ? Mem.i64_load : Mem.i32_load, placeOf(r));
      f.set(this.local(r));
    });
  }

  /** And back. `rare`: this is a path that is hardly ever taken. */
  private store(set: RegSet, rare = false): void {
    const { f } = this;
    const floats: number[] = [];
    set.forEach((r) => {
      if (r >= FPRS) {
        floats.push(r);
        return;
      }
      f.i32(0).get(this.local(r)).mem(typeOf(r) === I64 ? Mem.i64_store : Mem.i32_store, placeOf(r));
    });
    this.floats.store(floats, rare);
  }

  // Every translation of an instruction tells these two what it reads and
  // writes. A register that is written first doesn't have to be loaded.
  used(r: number): void {
    if (this.noting && !this.noting.writes.has(r)) this.noting.reads.add(r);
  }
  changed(r: number): void {
    this.noting?.writes.add(r);
    this.written.add(r);
  }

  /** Push what a register holds. For floating point there is `floats`. */
  private get(r: number): void {
    this.used(r);
    const constant = this.known.get(r);
    if (constant !== undefined) this.f.i32(constant);
    else this.f.get(this.local(r));
  }

  /** Pop into a register. What was known about its old value is no longer true,
   *  nor are compares that would have to be done over with it. */
  private set(r: number): void {
    this.changed(r);
    this.bases.delete(r);
    this.known.delete(r);
    if (r < CRS) {
      for (const [field, { a, b }] of this.compares) {
        if (("reg" in a && a.reg === r) || ("reg" in b && b.reg === r)) this.compares.delete(field);
      }
    } else if (r < CA) this.compares.delete(r - CRS);
    this.f.set(this.local(r));
  }

  /** Put a constant into a register, and remember it. Programs make addresses
   *  in two steps, lis and addi, so that the second is known here as well. */
  private constant(r: number, v: number): void {
    this.f.i32(v);
    this.set(r);
    this.known.set(r, v | 0);
  }

  /** Push register A of an address or addi, where 0 means zero. */
  private base(a: number): void {
    if (a) this.get(a);
    else this.f.i32(0);
  }

  // ---- leaving, and going elsewhere ---------------------------------------------------

  /** Return from the region: store what has changed, then push both results.
   *  `pc` pushes the address, with flags. */
  private leave(pc: Emit, rare = false): void {
    const { f } = this;
    if (!this.noting) this.store(this.dirty[this.i], rare);
    pc();
    f.get(this.left).op(Op.return_);
  }

  /** Add the STOP flag if the time is up. */
  private orStop(): void {
    this.f.get(this.left).i32(0).op(Op.i32_le_s, Op.i32_or);
  }

  /** Go to another place, by a jump that is at the end of the segment.
   *  `check`: only if there is time left. */
  private jump(target: Place, behind: boolean, check = false): void {
    const { f } = this;
    const j = this.index.get(target);
    const pc = addressOf(target);
    if (j === undefined) {
      this.leave(() => {
        f.i32(pc);
        if (check) this.orStop();
      });
      return;
    }
    if (check) {
      f.get(this.left).i32(0).op(Op.i32_le_s).unlikely().if_();
      this.leave(() => f.i32(pc | STOP), true);
      f.end();
    }
    if (this.noting) return;
    // Registers have to be in the format expected there, or in their real
    // places. That is for this jump only: on the other path, if any, nothing
    // has changed.
    const before = this.floats.snapshot();
    const expected = this.atStart[j]?.floats;
    const needed: number[] = [];
    this.live[j].forEach((r) => r >= FPRS && !expected?.has(r) && needed.push(r));
    this.floats.settle(needed);
    this.flow.goto(f, this.entry, j, behind && j === this.i + 1);
    this.floats.restore(before);
  }

  /**
   * A guest call. The dispatcher in jit/cpu.ts could take us there and back,
   * but this way the host processor sees a call and a return, and predicts
   * both. If the callee doesn't come straight back, because it isn't compiled
   * or the time is up, it doesn't matter: all registers are in memory, so
   * we return too, and the region is entered again in the middle later.
   *
   * `call_indirect` calls a function by its number in the table (module.ts).
   * Its parameters are pushed first, (entry, depth, left), and then the number.
   * It leaves two results, the lower one being where the callee wants to go on.
   * `target` pushes the address, which is `constant` if it's always the same.
   */
  private call(target: Emit, constant: number | null, after: number): void {
    const { f, t, u } = this;
    const back = this.returnsTo(this.segments[this.i]);
    if (back === undefined) {
      this.leave(() => {
        target();
        this.orStop();
      });
      return;
    }
    if (this.noting) return;
    target();
    f.set(t);
    // The callee loads its registers from memory, and will change some.
    this.store(this.dirty[this.i]);
    // Out of time, or too deep?
    f.get(this.left).i32(0).op(Op.i32_le_s).unlikely().if_();
    f.get(t).i32(STOP).op(Op.i32_or).get(this.left).op(Op.return_).end();
    f.get(this.depth).i32(MAX_DEPTH).op(Op.i32_ge_s).unlikely().if_();
    f.get(t).get(this.left).op(Op.return_).end();
    const slot = constant === null ? 0 : this.slotOf(constant);
    if (slot) {
      // Always the same function: its place in the table is known.
      f.i32(TOP).get(this.depth).i32(1).op(Op.i32_add).get(this.left);
      f.i32(slot).callIndirect(REGION_TYPE);
    } else {
      // Look it up in CODE, as the dispatcher does. 0: not compiled.
      if (constant !== null) f.i32(constant & RAM_MASK);
      else f.get(t).i32(RAM_MASK).op(Op.i32_and);
      f.mem(Mem.i32_load, CODE).tee(u).op(Op.i32_eqz).unlikely().if_();
      f.get(t).get(this.left).op(Op.return_).end();
      f.get(u).i32((1 << ENTRY_BITS) - 1).op(Op.i32_and).get(this.depth).i32(1).op(Op.i32_add).get(this.left);
      f.get(u).i32(ENTRY_BITS).op(Op.i32_shr_u).callIndirect(REGION_TYPE);
    }
    // Is it back where it was called from?
    f.set(this.left).tee(t).i32(after | 0).op(Op.i32_ne).unlikely().if_();
    if (slot) f.i32(constant! | 0).get(t).get(t).i32(NOWHERE).op(Op.i32_eq, Op.select).set(t);
    // Perhaps it went on to another function that will return here.
    f.get(t).i32(after | 0).get(this.depth).get(this.left).call(CALL_UNTIL);
    f.set(this.left).tee(t).i32(after | 0).op(Op.i32_ne).unlikely().if_();
    f.get(t).get(this.left).op(Op.return_).end();
    f.end();
    this.load(this.live[back]);
    this.flow.goto(f, this.entry, back, back === this.i + 1);
  }

  /** Translate one segment: its instructions, the time they take, and the jump
   *  at its end. Done twice, see analyse(). */
  private segment(i: number): void {
    const { f } = this;
    const s = this.segments[i];
    this.i = i;
    const n = s.ops.length;
    const plain = s.end === End.Fall ? n : n - 1; // without the jump
    this.written = new RegSet();
    const start = this.atStart[i];
    this.known = new Map(start?.known);
    this.compares = new Map(start?.compares);
    this.bases = new Map(start?.bases);
    this.floats.restore(start?.floats);
    if (this.idleStarts.has(s.pc)) f.i32(0).i32(0).mem(Mem.i32_store, TOUCHED);
    for (let k = 0; k < plain; k++) {
      this.at = s.pc + 4 * k;
      this.spent = k;
      this.instruction(s.ops[k]);
    }
    // The interpreter counts the instruction it does.
    const time = s.end === End.Interpret ? n - 1 : n;
    if (time) f.get(this.left).i32(time).op(Op.i32_sub).set(this.left);
    const op = s.ops[n - 1];
    if (s.link !== null) this.constant(LINK, s.link);
    if (s.conditional) this.condition(op); // may change CTR
    this.atEnd[i] = {
      known: new Map(this.known), compares: new Map(this.compares), bases: new Map(this.bases), floats: this.floats.snapshot(),
    };
    switch (s.end) {
      case End.Interpret: this.leave(() => f.i32((s.after - 4) | INTERPRET)); return;
      case End.Fall: this.jump(s.target, true); return;
      case End.Call:
        this.constant(LINK, s.after);
        this.call(() => f.i32(s.target), s.target, s.after);
        return;
      case End.CallRegister: {
        const from = ((op >>> 1) & 0x3ff) === 16 ? LINK : COUNT;
        // Through the stack, as LR may be both the target and what we set.
        this.get(from);
        f.i32(~3).op(Op.i32_and).set(this.addr);
        this.constant(LINK, s.after);
        this.call(() => f.get(this.addr), null, s.after);
        return;
      }
      case End.Branch: case End.Inline:
        if (s.conditional) {
          f.if_();
          this.skipIfIdle(s);
          this.jump(s.target, false, s.check);
          f.end();
          this.jump(s.after, true);
        } else {
          this.skipIfIdle(s);
          this.jump(s.target, true, s.check);
        }
        return;
      case End.Register: {
        const from = ((op >>> 1) & 0x3ff) === 16 ? LINK : COUNT;
        const go = (): void => this.leave(() => {
          this.get(from);
          f.i32(~3).op(Op.i32_and);
          this.orStop();
        });
        if (s.conditional) {
          f.if_();
          go();
          f.end();
          this.jump(s.after, true);
        } else go();
      }
    }
  }

  /** The jump back of a loop that only waits: nothing will change before the
   *  time is up, so it is up now. See ../cpu/idle.ts. */
  private skipIfIdle(s: Segment): void {
    const { f, left } = this;
    const jump = s.pc + 4 * (s.ops.length - 1);
    const start = this.idle.get(jump);
    if (start === undefined || s.end !== End.Branch) return;
    f.get(left).i32(0).op(Op.i32_gt_s);
    // Unless a load wasn't from RAM. Then TOUCHED has its address, somewhere
    // from `start` to `jump`. As unsigned numbers, everything in front of
    // `start` becomes huge by the subtraction, so one comparison is enough.
    if (start < jump) {
      f.i32(0).mem(Mem.i32_load, TOUCHED).i32(start | 0).op(Op.i32_sub).i32(jump - start).op(Op.i32_ge_u, Op.i32_and);
    }
    f.if_();
    f.i32(0).i32(0).mem(Mem.i32_load, SKIPPED).get(left).op(Op.i32_add).mem(Mem.i32_store, SKIPPED);
    f.i32(0).set(left).end();
  }

  /** Is this in a loop that only waits? slowRead() has to know. */
  private isInIdleLoop(pc: number): boolean {
    for (const [jump, start] of this.idle) if (pc >= start && pc < jump) return true;
    return false;
  }

  /**
   * Floating point can be switched off (see "Exceptions" in ../cpu/gekko.ts).
   * Then the interpreter takes over, to make an exception of it. Once it's
   * known to be on, it stays on until something else gets to run.
   */
  private needFloats(): void {
    if (this.bases.has(FLOATS_ON)) return;
    this.f.i32(0).mem(Mem.i32_load, MSR).i32(MSR_FP).op(Op.i32_and, Op.i32_eqz);
    this.exitIf();
    this.bases.set(FLOATS_ON, 1);
  }

  // ---- conditions ------------------------------------------------------------------

  /** Push the condition of a branch. See Gekko.condition(), which has the bits
   *  of BO. `i32.eqz` is WebAssembly's "not": 1 for zero, and 0 for all else. */
  private condition(op: number): void {
    const { f } = this;
    const bo = (op >>> 21) & 31;
    if (!(bo & 4)) {
      this.get(COUNT);
      f.i32(1).op(Op.i32_sub).tee(this.t);
      this.set(COUNT);
      f.get(this.t).op(Op.i32_eqz);
      if (!(bo & 2)) f.op(Op.i32_eqz);
    }
    if (!(bo & 16)) {
      this.bit((op >>> 16) & 31);
      if (!(bo & 8)) f.op(Op.i32_eqz);
      if (!(bo & 4)) f.op(Op.i32_and);
    }
  }

  /** Push one bit of the condition register, as 0 or 1. */
  private bit(n: number): void {
    const { f } = this;
    const field = n >> 2;
    const which = n & 3;
    const c = this.compares.get(field);
    if (c) {
      // The operands are still there: compare them directly.
      if (which === 3) {
        if (c.type === "signed" || c.type === "unsigned") f.i32(0); // see CpuJit.run() about XER.SO
        else {
          const ne = c.type === "single" ? Op.f32_ne : Op.f64_ne;
          this.push(c.a);
          this.push(c.a);
          f.op(ne);
          this.push(c.b);
          this.push(c.b);
          f.op(ne, Op.i32_or);
        }
        return;
      }
      this.push(c.a);
      this.push(c.b);
      f.op(COMPARE[c.type][which]);
      return;
    }
    // From the 64-bit form: see ../cpu/cr.ts.
    this.get(CRS + field);
    switch (which) {
      case 0: f.i64(62).op(Op.i64_shr_u, Op.i32_wrap_i64).i32(1).op(Op.i32_and); return;
      case 1: f.i64(0).op(Op.i64_gt_s); return;
      case 2: f.op(Op.i32_wrap_i64, Op.i32_eqz); return;
      case 3:
        f.i64(61).op(Op.i64_shr_u, Op.i32_wrap_i64).tee(this.u).get(this.u).i32(1).op(Op.i32_shr_u, Op.i32_xor);
        f.i32(1).op(Op.i32_and);
    }
  }

  /** Replace a bit of the condition register by `value`. The other three are
   *  taken out of the 64-bit form, and all four are put in again. */
  private setBit(n: number, value: Emit): void {
    const { f, w } = this;
    const field = n >> 2;
    value();
    f.set(this.t);
    const now = (which: number): void => {
      if ((n & 3) === which) f.get(this.t);
      else this.bit(4 * field + which);
      f.op(Op.i64_extend_i32_u);
    };
    // Put together a number that has these four properties: the low half is 0
    // if it's "equal", bit 63 is set if it isn't "greater", bit 62 is "less",
    // and bit 61 is that too, unless there is an overflow. Bit 40 is as in
    // encodeHigh().
    now(2);
    f.i64(1).op(Op.i64_xor);
    now(1);
    f.op(Op.i64_eqz, Op.i64_extend_i32_u).i64(63).op(Op.i64_shl, Op.i64_or);
    now(0);
    f.tee(w).i64(62).op(Op.i64_shl, Op.i64_or);
    now(3);
    f.get(w).op(Op.i64_xor).i64(61).op(Op.i64_shl, Op.i64_or);
    f.i64(1n << 40n).op(Op.i64_or);
    this.set(CRS + field);
  }

  /** Push an operand of a compare. */
  private push(o: Operand): void {
    if ("reg" in o) this.get(o.reg);
    else if ("local" in o) this.f.get(o.local);
    else this.f.i32(o.constant);
  }

  /** Set a condition field to the difference of both, in 64 bits, and remember
   *  what was compared. */
  private compare(field: number, type: "signed" | "unsigned", a: Operand, b: Operand): void {
    const { f } = this;
    // The branch won't need this, as a rule. If nobody else does, the
    // browser's compiler leaves it out.
    const widen = type === "signed" ? Op.i64_extend_i32_s : Op.i64_extend_i32_u;
    this.push(a);
    f.op(widen);
    this.push(b);
    f.op(widen, Op.i64_sub);
    this.set(CRS + field);
    this.compares.set(field, { type, a, b });
  }

  /** What instructions with a dot do: compare the result with zero. */
  private record(r: number): void {
    this.get(r);
    this.f.op(Op.i64_extend_i32_s);
    this.set(CRS);
    this.compares.set(0, { type: "signed", a: { reg: r }, b: { constant: 0 } });
  }

  /** Compare one half of A with the same of B. There is no difference to take
   *  here, because of NaN and infinity, so one of four constants is chosen.
   *  `select` pops a condition and two values, and pushes the first of these if
   *  the condition is true: a choice without a jump. */
  private compareFloat(field: number, A: number, B: number, lane: number): void {
    const { f, floats } = this;
    const type = floats.isSingle(A, lane) && floats.isSingle(B, lane) ? "single" : "double";
    const [x, y] = type === "single" ? [this.xs, this.ys] : [this.x, this.y];
    for (const [i, c] of this.compares) if (c.type === type) this.compares.delete(i); // x and y are reused
    floats[type](A, lane);
    f.set(x);
    floats[type](B, lane);
    f.set(y);
    const [lt, gt, eq] = COMPARE[type];
    // Equal, or else unordered; greater, or else that; less, or else that.
    f.i64(encoded(8)).i64(encoded(4)).i64(encoded(2)).i64(encoded(1));
    f.get(x).get(y).op(eq, Op.select);
    f.get(x).get(y).op(gt, Op.select);
    f.get(x).get(y).op(lt, Op.select);
    this.set(CRS + field);
    this.compares.set(field, { type, a: { local: x }, b: { local: y } });
  }

  // ---- memory ----------------------------------------------------------------------

  /** Side exit: pops a condition, and if it's true, this instruction and
   *  what follows are the interpreter's. It must come before the instruction
   *  has changed anything, as that will be done again from its beginning. */
  private exitIf(): void {
    const { f } = this;
    if (this.noting) {
      if (!this.noting.beforeExit) {
        this.noting.beforeExit = new RegSet();
        this.noting.beforeExit.merge(this.noting.writes);
      }
      return;
    }
    f.unlikely().if_();
    const dirty = new RegSet();
    dirty.merge(this.dirtyIn[this.i]);
    dirty.merge(this.written);
    this.store(dirty, true);
    f.i32(this.at | INTERPRET).get(this.left);
    if (this.spent) f.i32(this.spent).op(Op.i32_sub);
    f.op(Op.return_).end();
  }

  /** Leave if this address isn't in RAM? Otherwise, be careful. */
  private sideExits(): boolean {
    return this.options.sideExits && !this.careful(this.at);
  }

  /** The local for where register `a` points to: its address in linear memory,
   *  not the guest's. */
  private placeOfBase(a: number): number {
    let p = this.places.get(a);
    if (p === undefined) this.places.set(a, (p = this.main.local(I32)));
    return p;
  }

  /**
   * Push an address in linear memory, having made sure that it is in RAM and
   * a multiple of `size`. Returns a constant to add to it: loads and stores
   * have room for one, so it costs nothing. `flip` finds the right part of a
   * word (../memory.ts, "Byte order"), and `extra` is added to the address.
   *
   * What is tested is the register, not the sum. The constant is less than
   * 32 KB, so from a pointer into RAM it can't lead anywhere but RAM, or
   * past the end of it, where the real machine has nothing at all. In front
   * of RAM is something else, so negative constants get a test of their own.
   */
  private inRam(size: number, flip: number, extra: number): number {
    const { f } = this;
    const { baseReg: a } = this;
    const o = this.baseOffset + extra;
    // address ^ RAM_BASE is the place in RAM, if none of the bits of RAM_TEST
    // are in it, nor one of the lowest, which would mean "not aligned".
    if (a > 0 && o >= 0 && o % size === 0) {
      const p = this.placeOfBase(a);
      const known = this.bases.get(a) ?? 0;
      if (known < size) {
        this.get(a);
        f.i32(RAM_BASE).op(Op.i32_xor).tee(p).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
        this.exitIf();
        f.get(p).i32(RAM).op(Op.i32_add).set(p);
        this.bases.set(a, size);
      }
      f.get(p);
      // From an aligned base, which byte of its word it is is known now.
      if (!flip || known >= 4) {
        return o ^ flip;
      }
      if (o) f.i32(o).op(Op.i32_add);
      f.i32(flip).op(Op.i32_xor);
      return 0;
    }
    f.get(this.addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
    this.exitIf();
    f.get(this.place);
    if (extra) f.i32(extra).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    return RAM;
  }

  /**
   * A load or store at `addr`. `fast` is for RAM: it finds an address on the
   * stack and is given a constant to go with it. `slow` calls TypeScript, and
   * only careful instructions have it. Both leave a `type`, if given.
   */
  private access(
    size: number, type: ValType | undefined, fast: (offset: number) => void, slow: Emit, flip = 0, extra = 0,
  ): void {
    const { f, addr } = this;
    if (this.sideExits()) {
      fast(this.inRam(size, flip, extra));
      return;
    }
    f.get(addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | (size - 1)).op(Op.i32_and);
    f.unlikely().if_(type);
    slow();
    f.else_();
    f.get(this.place);
    if (extra) f.i32(extra).op(Op.i32_add);
    if (flip) f.i32(flip).op(Op.i32_xor);
    fast(RAM);
    f.end();
  }

  /** Call the hardware. It may want to know what time it is, and may end
   *  this turn earlier than planned, so LEFT has to be right before and is
   *  read again after. */
  private callHardware(which: number): void {
    const { f, left, spent } = this;
    f.i32(0).get(left);
    if (spent) f.i32(spent).op(Op.i32_sub);
    f.mem(Mem.i32_store, LEFT).call(which).i32(0).mem(Mem.i32_load, LEFT);
    if (spent) f.i32(spent).op(Op.i32_add);
    f.set(left);
  }

  /** Read `addr` by calling TypeScript. In a loop that only waits, leave a note
   *  that it wasn't RAM. */
  private slowRead(size: number, offset = 0): void {
    const { f } = this;
    if (this.isInIdleLoop(this.at)) f.i32(0).i32(this.at | 0).mem(Mem.i32_store, TOUCHED);
    f.get(this.addr);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.i32(size);
    this.callHardware(READ);
  }

  /** `value` is needed twice, so it must be simple. */
  private slowWrite(size: number, value: Emit, offset = 0): void {
    const { f, u } = this;
    // Most of these write graphics commands, always to the same address, and
    // so many that a call for each would be too slow. Do what
    // GameCubeMemory.pushPipe() does: add it to the bytes that are waiting.
    f.get(this.addr).i32(GRAPHICS_PIPE | 0).op(Op.i32_eq).if_();
    f.i32(0).mem(Mem.i32_load, PIPE_COUNT).tee(u);
    value();
    this.swapBytes(size);
    f.mem(size === 4 ? Mem.i32_store : size === 2 ? Mem.i32_store16 : Mem.i32_store8, PIPE);
    f.i32(0).get(u).i32(size).op(Op.i32_add).tee(u).mem(Mem.i32_store, PIPE_COUNT);
    f.get(u).i32(PIPE_SIZE - 64).op(Op.i32_gt_s).unlikely().if_();
    this.callHardware(DRAIN);
    f.end();
    f.else_();
    f.get(this.addr);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.i32(size);
    value();
    this.callHardware(WRITE);
    f.end();
  }

  /** Reverse the bytes of the number on the stack: there is no instruction
   *  for that. Two rotations have two bytes each in the right place. */
  private swapBytes(size: number): void {
    const { f, t2 } = this;
    if (size === 1) return;
    f.tee(t2);
    if (size === 2) {
      f.i32(8).op(Op.i32_shl).get(t2).i32(8).op(Op.i32_shr_u).i32(255).op(Op.i32_and, Op.i32_or);
      return;
    }
    f.i32(8).op(Op.i32_rotl).i32(0x00ff00ff).op(Op.i32_and);
    f.get(t2).i32(24).op(Op.i32_rotl).i32(0xff00ff00 | 0).op(Op.i32_and, Op.i32_or);
  }

  /**
   * Numbered like Gekko.loadStore(). The address is in `addr`.
   *
   * WebAssembly has loads for all sizes, which also extend the number to 32
   * bits, with zeros (_u) or its sign (_s). Its memory is little-endian, and RAM
   * is kept as words in that order, hence the 3 for bytes and the 2 for halves:
   * see `flip`. A double is two words, the upper one first, and gets its halves
   * swapped by a rotation. "reinterpret" looks at the same bits as another type,
   * so an integer load can bring a double that must not be touched.
   */
  private loadStore(kind: number, d: number): void {
    const { f, floats } = this;
    const F = FPRS + d;
    switch (kind) {
      case 0: this.access(4, I32, (at) => f.mem(Mem.i32_load, at), () => this.slowRead(4)); this.set(d); return;
      case 1: this.access(1, I32, (at) => f.mem(Mem.i32_load8_u, at), () => this.slowRead(1), 3); this.set(d); return;
      case 2: this.access(4, undefined, (at) => { this.get(d); f.mem(Mem.i32_store, at); }, () => this.slowWrite(4, () => this.get(d))); return;
      case 3: this.access(1, undefined, (at) => { this.get(d); f.mem(Mem.i32_store8, at); }, () => this.slowWrite(1, () => this.get(d)), 3); return;
      case 4: this.access(2, I32, (at) => f.mem(Mem.i32_load16_u, at), () => this.slowRead(2), 2); this.set(d); return;
      case 5:
        this.access(2, I32, (at) => f.mem(Mem.i32_load16_s, at), () => { this.slowRead(2); f.op(Op2.i32_extend16_s); }, 2);
        this.set(d);
        return;
      case 6: this.access(2, undefined, (at) => { this.get(d); f.mem(Mem.i32_store16, at); }, () => this.slowWrite(2, () => this.get(d)), 2); return;
      case 8: // lfs
        this.access(4, F32, (at) => f.mem(Mem.f32_load, at), () => { this.slowRead(4); f.op(Op.f32_reinterpret_i32); });
        floats.setSingle(F);
        return;
      case 9: // lfd: the first word is the upper half
        floats.keepSecond(F);
        this.access(4, I64, (at) => f.mem(Mem.i64_load, at).i64(32).op(Op.i64_rotl), () => {
          this.slowRead(4);
          f.op(Op.i64_extend_i32_u).i64(32).op(Op.i64_shl);
          this.slowRead(4, 4);
          f.op(Op.i64_extend_i32_u, Op.i64_or);
        });
        f.op(Op.f64_reinterpret_i64);
        floats.setFirst(F, false);
        return;
      case 10: // stfs
        if (this.sideExits()) {
          const at = this.inRam(4, 0, 0);
          f.set(this.place);
          floats.storeFirst(this.place, at, F);
          return;
        }
        floats.firstBits(F);
        f.set(this.t);
        this.access(4, undefined, (at) => f.get(this.t).mem(Mem.i32_store, at), () => this.slowWrite(4, () => f.get(this.t)));
        return;
      case 11: // stfd
        floats.bits(F);
        f.op(Op.i64_reinterpret_f64).set(this.w);
        this.access(4, undefined, (at) => f.get(this.w).i64(32).op(Op.i64_rotl).mem(Mem.i64_store, at), () => {
          this.slowWrite(4, () => f.get(this.w).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64));
          this.slowWrite(4, () => f.get(this.w).op(Op.i32_wrap_i64), 4);
        });
    }
  }

  /** stfiwx: the lower half of a floating point register, as it is. After
   *  fctiwz, that's where the integer is. */
  private storeInteger(d: number): void {
    const { f, t } = this;
    this.floats.bits(FPRS + d);
    f.op(Op.i64_reinterpret_f64, Op.i32_wrap_i64).set(t);
    this.access(4, undefined, (at) => f.get(t).mem(Mem.i32_store, at), () => this.slowWrite(4, () => f.get(t)));
  }

  /**
   * dcbz: a line of the data cache, 32 bytes, becomes zero. Meant for memory
   * that is going to be written anyway: the cache needn't read it from RAM
   * first. For us, it's a fast way to clear something. Movies do that with
   * each picture before they decode the next one into it.
   */
  private clearLine(): void {
    const { f, place } = this;
    this.access(32, undefined, (at) => {
      f.set(place);
      for (let i = 0; i < 32; i += 8) f.get(place).i64(0).mem(Mem.i64_store, at + i);
    }, () => {
      for (let i = 0; i < 32; i += 4) this.slowWrite(4, () => f.i32(0), i);
    });
  }

  /** lmw, stmw: all registers from D up. One test is enough for them, and then
   *  each is one instruction. */
  private multiple(d: number, isStore: boolean): void {
    const { f } = this;
    const each = (body: (r: number, offset: number) => void): void => {
      for (let r = d; r < 32; r++) body(r, 4 * (r - d));
    };
    if (this.sideExits()) {
      const at = this.inRam(4, 0, 0);
      f.set(this.place);
      each((r, offset) => {
        f.get(this.place);
        if (isStore) {
          this.get(r);
          f.mem(Mem.i32_store, at + offset);
        } else {
          f.mem(Mem.i32_load, at + offset);
          this.set(r);
        }
      });
      return;
    }
    f.get(this.addr).i32(RAM_BASE).op(Op.i32_xor).tee(this.place).i32(RAM_TEST | 3).op(Op.i32_and);
    f.unlikely().if_();
    each((r, offset) => {
      if (isStore) this.slowWrite(4, () => this.get(r), offset);
      else {
        this.slowRead(4, offset);
        this.set(r);
      }
    });
    f.else_();
    each((r, offset) => {
      f.get(this.place);
      if (isStore) {
        this.get(r);
        f.mem(Mem.i32_store, RAM + offset);
      } else {
        f.mem(Mem.i32_load, RAM + offset);
        this.set(r);
      }
    });
    f.end();
  }

  /**
   * psq_l and psq_st. The number format is in a register, which programs set
   * up once and leave alone. So the code is made for what is in there now.
   * If it changes, CpuJit takes this region out of use.
   *
   * A pair of singles is one load of 64 bits: v128.load64_zero puts it in the
   * lower half of a vector. Integers are loaded one by one and converted.
   */
  private quantized(isStore: boolean, d: number, gqr: number, one: boolean): void {
    const { f, floats } = this;
    this.gqrs.add(gqr);
    const format = isStore ? this.gqr(gqr) : this.gqr(gqr) >>> 16;
    const type = format & 7;
    const power = (((format >>> 8) & 0x3f) << 26) >> 26;
    const scale = 2 ** (isStore ? power : -power);
    const F = FPRS + d;
    if (type < 4) {
      if (isStore) {
        if (this.sideExits()) {
          const at = this.inRam(4, 0, 0);
          f.set(this.place);
          if (one) floats.storeFirst(this.place, at, F);
          else floats.storeBoth(this.place, at, F);
          return;
        }
        floats.bothBits(F);
        f.set(this.v);
        const word = (lane: number): void => {
          f.get(this.v).lane(Simd.i32x4_extract_lane, lane);
        };
        this.access(4, undefined, (at) => {
          if (one) {
            word(0);
            f.mem(Mem.i32_store, at);
          } else f.get(this.v).vmem(Simd.v128_store64_lane, 2, at).byte(0);
        }, () => {
          this.slowWrite(4, () => word(0));
          if (!one) this.slowWrite(4, () => word(1), 4);
        });
        return;
      }
      this.access(4, V128, (at) => f.vmem(one ? Simd2.v128_load32_zero : Simd.v128_load64_zero, 2, at), () => {
        this.slowRead(4);
        f.simd(Simd.i32x4_splat);
        if (!one) {
          this.slowRead(4, 4);
          f.lane(Simd.i32x4_replace_lane, 1);
        }
      });
      if (one) f.float(1).lane(Simd2.f32x4_replace_lane, 1);
      floats.setSingles(F);
      return;
    }
    // Integers of 8 or 16 bits, unsigned (4, 5) or signed (6, 7).
    const size = type & 1 ? 2 : 1;
    const flip = size === 1 ? 3 : 2;
    if (isStore) {
      const [low, high] = [[0, 255], [0, 65535], [-128, 127], [-32768, 32767]][type - 4];
      for (const lane of one ? [0] : [0, 1]) {
        // min and max return NaN if one operand is NaN. The conversion makes 0
        // of that. It's the "saturating" one: the plain one would trap.
        floats.rounded(F, lane);
        f.op(Op.f64_promote_f32).double(scale).op(Op.f64_mul);
        f.double(low).op(Op2.f64_max).double(high).op(Op2.f64_min).truncToI32(true).set(this.t);
        this.access(size, undefined, (at) => f.get(this.t).mem(size === 1 ? Mem.i32_store8 : Mem.i32_store16, at),
          () => this.slowWrite(size, () => f.get(this.t), lane * size), flip, lane * size);
      }
      return;
    }
    const code = [Mem.i32_load8_u, Mem.i32_load16_u, Mem.i32_load8_s, Mem.i32_load16_s][type - 4];
    const extend = [0, 0, Op2.i32_extend8_s, Op2.i32_extend16_s][type - 4];
    for (const lane of one ? [0] : [0, 1]) {
      if (lane) f.get(this.v);
      this.access(size, I32, (at) => f.mem(code, at), () => {
        this.slowRead(size, lane * size);
        if (extend) f.op(extend);
      }, flip, lane * size);
      // 16 bits and a power of two: a single holds that exactly.
      f.op(Op.f32_convert_i32_s).float(scale).op(Op.f32_mul);
      if (lane) f.lane(Simd2.f32x4_replace_lane, 1);
      else f.simd(Simd2.f32x4_splat);
      f.set(this.v);
    }
    f.get(this.v);
    if (one) f.float(1).lane(Simd2.f32x4_replace_lane, 1);
    floats.setSingles(F, false);
  }

  // ---- instructions ----------------------------------------------------------------

  /** Translate one instruction that isn't a jump. In the order of Gekko.step(). */
  private instruction(op: number): void {
    const { f } = this;
    if (usesFloats(op)) this.needFloats();
    const major = op >>> 26;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const imm = (op << 16) >> 16;
    const immU = op & 0xffff;
    /** D = A + constant, which is done here and now if A is known. */
    const add = (v: number): void => {
      const from = a ? this.known.get(a) : 0;
      if (from !== undefined) {
        this.constant(d, from + v);
        return;
      }
      this.get(a);
      if (v) f.i32(v).op(Op.i32_add);
      this.set(d);
    };
    /** A = D op constant. The same: `change` does it here. */
    const logic = (code: number, v: number, change: (x: number) => number): void => {
      const from = this.known.get(d);
      if (from !== undefined) this.constant(a, change(from));
      else {
        this.get(d);
        if (v || code === Op.i32_and) f.i32(v).op(code);
        this.set(a);
      }
    };
    switch (major) {
      case 4: this.paired(op); return;
      case 7: this.get(a); f.i32(imm).op(Op.i32_mul); this.set(d); return; // mulli
      case 8: // subfic
        this.get(a);
        f.set(this.t);
        f.i32(imm).get(this.t).op(Op.i32_ge_u);
        this.set(CA);
        f.i32(imm).get(this.t).op(Op.i32_sub);
        this.set(d);
        return;
      case 10: this.compare(d >> 2, "unsigned", { reg: a }, { constant: immU }); return;
      case 11: this.compare(d >> 2, "signed", { reg: a }, { constant: imm }); return;
      case 12: case 13: // addic
        this.get(a);
        f.tee(this.t).i32(imm).op(Op.i32_add).tee(this.u).get(this.t).op(Op.i32_lt_u);
        this.set(CA);
        f.get(this.u);
        this.set(d);
        if (major === 13) this.record(d);
        return;
      case 14: add(imm); return;
      case 15: add(imm << 16); return;
      case 19: this.conditionLogic(op); return;
      case 20: case 21: case 23: { // rlwimi, rlwinm, rlwnm
        const mask = rotateMask((op >>> 6) & 31, (op >>> 1) & 31) | 0;
        const n = b;
        this.get(d);
        if (major === 23) {
          this.get(b);
          f.op(Op.i32_rotl);
        } else if (n) {
          // Most are really shifts, with or without cutting something off. If
          // the mask has exactly the bits that a shift by n leaves, going left
          // or going right, one instruction will do.
          if (major === 21 && mask === -1 << n) {
            f.i32(n).op(Op.i32_shl);
            this.set(a);
            if (op & 1) this.record(a);
            return;
          }
          if (major === 21 && mask === -1 >>> (32 - n)) {
            f.i32(32 - n).op(Op.i32_shr_u);
            this.set(a);
            if (op & 1) this.record(a);
            return;
          }
          f.i32(n).op(Op.i32_rotl);
        }
        if (mask !== -1) f.i32(mask).op(Op.i32_and);
        if (major === 20) { // the rest of A stays
          this.get(a);
          f.i32(~mask).op(Op.i32_and, Op.i32_or);
        }
        this.set(a);
        if (op & 1) this.record(a);
        return;
      }
      case 24: if (op !== 0x60000000) logic(Op.i32_or, immU, (x) => x | immU); return;
      case 25: logic(Op.i32_or, imm << 16, (x) => x | (imm << 16)); return;
      case 26: logic(Op.i32_xor, immU, (x) => x ^ immU); return;
      case 27: logic(Op.i32_xor, imm << 16, (x) => x ^ (imm << 16)); return;
      case 28: logic(Op.i32_and, immU, (x) => x & immU); this.record(a); return;
      case 29: logic(Op.i32_and, imm << 16, (x) => x & (imm << 16)); this.record(a); return;
      case 31: this.group31(op); return;
      case 59: this.single(op); return;
      case 63: this.double(op); return;
    }
    // Loads and stores. If the address isn't in RAM, the interpreter does the
    // whole instruction, so A ("with update") is only changed at the end.
    const isPair = major >= 56;
    const offset = isPair ? (op << 20) >> 20 : imm;
    this.base(a);
    if (offset) f.i32(offset).op(Op.i32_add);
    f.set(this.addr);
    this.baseReg = a || -1;
    this.baseOffset = offset;
    if (isPair) this.quantized(major >= 60, d, (op >>> 12) & 7, (op & 0x8000) !== 0);
    else if (major >= 46 && major < 48) this.multiple(d, major === 47);
    else this.loadStore((major - 32) >> 1, d);
    if (major & 1 && major !== 47) this.update(a);
  }

  /** The "u" versions leave the address in A. */
  private update(a: number): void {
    this.f.get(this.addr);
    this.set(a);
  }

  /** Group 19 without its jumps. */
  private conditionLogic(op: number): void {
    const { f } = this;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    if (x === 0) { // mcrf
      this.get(CRS + (a >> 2));
      this.set(CRS + (d >> 2));
      return;
    }
    this.setBit(d, () => {
      this.bit(a);
      this.bit(b);
      const not = (): void => void f.i32(1).op(Op.i32_xor);
      switch (x) {
        case 33: f.op(Op.i32_or); not(); return;
        case 129: not(); f.op(Op.i32_and); return;
        case 193: f.op(Op.i32_xor); return;
        case 225: f.op(Op.i32_and); not(); return;
        case 257: f.op(Op.i32_and); return;
        case 289: f.op(Op.i32_xor); not(); return;
        case 417: not(); f.op(Op.i32_or); return;
        case 449: f.op(Op.i32_or); return;
      }
    });
  }

  /** Group 31: register to register, and memory with two registers. */
  private group31(op: number): void {
    const { f, t, u, w } = this;
    const d = (op >>> 21) & 31;
    const a = (op >>> 16) & 31;
    const b = (op >>> 11) & 31;
    const x = (op >>> 1) & 0x3ff;
    if ((x & 31) === 23 || x === 1014) {
      this.base(a);
      this.get(b);
      f.op(Op.i32_add);
      if (x === 1014) f.i32(-32).op(Op.i32_and);
      f.set(this.addr);
      this.baseReg = -1;
      this.baseOffset = 0;
      if (x === 1014) return this.clearLine();
      if (x === 983) return this.storeInteger(d);
      this.loadStore(x >> 6, d);
      if (x & 32) this.update(a);
      return;
    }
    const A = (): void => this.get(a);
    const B = (): void => this.get(b);
    const notA = (): void => {
      this.get(a);
      f.i32(-1).op(Op.i32_xor);
    };
    /** p + q + carry, in 64 bits, where the carry is easy to see. */
    const carry = (p: Emit, q: Emit, c: Emit): void => {
      p();
      f.op(Op.i64_extend_i32_u);
      q();
      f.op(Op.i64_extend_i32_u, Op.i64_add);
      c();
      f.op(Op.i64_extend_i32_u, Op.i64_add).tee(w).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64);
      this.set(CA);
      f.get(w).op(Op.i32_wrap_i64);
      this.set(d);
    };
    const inCarry = (): void => this.get(CA);
    const number = (n: number) => (): void => void f.i32(n);
    switch (x) {
      case 0: this.compare(d >> 2, "signed", { reg: a }, { reg: b }); return;
      case 32: this.compare(d >> 2, "unsigned", { reg: a }, { reg: b }); return;
      case 339: this.get(a === 8 ? LINK : COUNT); this.set(d); return; // mflr, mfctr
      case 467: this.get(d); this.set(a === 8 ? LINK : COUNT); return; // mtlr, mtctr
      case 54: case 86: case 246: case 278: case 470: case 598: case 854: return;
      case 83: f.i32(0).mem(Mem.i32_load, MSR); this.set(d); return; // mfmsr
      case 146: // mtmsr: like Gekko.setMsr(). Interrupts on, and one is waiting?
        this.get(d);
        f.set(this.t).i32(0).get(this.t).mem(Mem.i32_store, MSR);
        this.bases.delete(FLOATS_ON);
        f.get(this.t).i32(MSR_EE).op(Op.i32_and, Op.i32_eqz).i32(0).mem(Mem.i32_load, PENDING).op(Op.i32_eqz, Op.i32_or, Op.i32_eqz);
        f.unlikely().if_();
        this.callHardware(INTERRUPTIBLE);
        f.end();
        return;
      case 8: carry(notA, B, number(1)); break; // subfc
      case 10: carry(A, B, number(0)); break; // addc
      case 136: carry(notA, B, inCarry); break; // subfe
      case 138: carry(A, B, inCarry); break; // adde
      case 200: carry(notA, number(0), inCarry); break; // subfze
      case 202: carry(A, number(0), inCarry); break; // addze
      case 232: carry(notA, number(-1), inCarry); break; // subfme
      case 234: carry(A, number(-1), inCarry); break; // addme
      case 40: B(); A(); f.op(Op.i32_sub); this.set(d); break; // subf
      case 266: A(); B(); f.op(Op.i32_add); this.set(d); break; // add
      case 104: f.i32(0); A(); f.op(Op.i32_sub); this.set(d); break; // neg
      case 235: A(); B(); f.op(Op.i32_mul); this.set(d); break; // mullw
      case 75: case 11: { // mulhw, mulhwu
        const widen = x === 75 ? Op.i64_extend_i32_s : Op.i64_extend_i32_u;
        A();
        f.op(widen);
        B();
        f.op(widen, Op.i64_mul).i64(32).op(Op.i64_shr_u, Op.i32_wrap_i64);
        this.set(d);
        break;
      }
      // divw. WebAssembly traps where there is no result, for x / 0 and
      // -2^31 / -1: the program would end. Gekko goes on, with all sign bits. An
      // `if` can have a result: each side leaves one value on the stack.
      case 491:
        A();
        f.set(t);
        B();
        f.set(u);
        f.get(u).op(Op.i32_eqz).get(t).i32(-0x80000000).op(Op.i32_eq).get(u).i32(-1).op(Op.i32_eq, Op.i32_and, Op.i32_or);
        f.if_(I32);
        f.get(t).i32(31).op(Op.i32_shr_s).else_().get(t).get(u).op(Op.i32_div_s).end();
        this.set(d);
        break;
      case 459: // divwu
        A();
        f.set(t);
        B();
        f.tee(u).op(Op.i32_eqz).if_(I32);
        f.i32(0).else_().get(t).get(u).op(Op.i32_div_u).end();
        this.set(d);
        break;
      default: this.logic(x, d, a, b); if (op & 1) this.record(a); return;
    }
    if (op & 1) this.record(d);
  }

  /** The rest of group 31: A = S op B. */
  private logic(x: number, s: number, a: number, b: number): void {
    const { f, t, u } = this;
    const S = (): void => this.get(s);
    const B = (): void => this.get(b);
    const not = (): void => void f.i32(-1).op(Op.i32_xor);
    switch (x) {
      case 24: case 536: // slw, srw: Wasm uses 5 bits of the count, this 6
        S();
        B();
        f.tee(t).op(x === 24 ? Op.i32_shl : Op.i32_shr_u);
        f.i32(0).get(t).i32(32).op(Op.i32_and, Op.i32_eqz, Op.select);
        break;
      case 792: { // sraw
        S();
        f.set(t);
        B();
        f.i32(63).op(Op.i32_and).tee(u).i32(31).get(u).i32(31).op(Op.i32_lt_u, Op.select).set(u);
        // Shift back and see if it's the same. By 32 or more nothing but the
        // sign is left, which was lost bits if it is negative.
        f.get(t).get(u).op(Op.i32_shr_s).get(u).op(Op.i32_shl).get(t).op(Op.i32_ne);
        B();
        f.i32(32).op(Op.i32_and).i32(0).op(Op.i32_ne, Op.i32_or);
        f.get(t).i32(0).op(Op.i32_lt_s, Op.i32_and);
        this.set(CA);
        f.get(t).get(u).op(Op.i32_shr_s);
        break;
      }
      case 824: // srawi
        S();
        f.set(t);
        if (b) f.get(t).i32((1 << b) - 1).op(Op.i32_and).i32(0).op(Op.i32_ne).get(t).i32(0).op(Op.i32_lt_s, Op.i32_and);
        else f.i32(0);
        this.set(CA);
        f.get(t).i32(b).op(Op.i32_shr_s);
        break;
      case 26: S(); f.op(Op.i32_clz); break;
      case 28: S(); B(); f.op(Op.i32_and); break;
      case 60: S(); B(); not(); f.op(Op.i32_and); break;
      case 124: S(); B(); f.op(Op.i32_or); not(); break;
      case 284: S(); B(); f.op(Op.i32_xor); not(); break;
      case 316: S(); B(); f.op(Op.i32_xor); break;
      case 412: S(); B(); not(); f.op(Op.i32_or); break;
      case 444: S(); if (s !== b) { B(); f.op(Op.i32_or); } break;
      case 476: S(); B(); f.op(Op.i32_and); not(); break;
      case 922: S(); f.op(Op2.i32_extend16_s); break;
      case 954: S(); f.op(Op2.i32_extend8_s); break;
    }
    this.set(a);
    // A copy (mr) points to the same place.
    if (x === 444 && s === b && s !== a && this.bases.has(s)) {
      f.get(this.placeOfBase(s)).set(this.placeOfBase(a));
      this.bases.set(a, this.bases.get(s)!);
    }
  }

  // ---- floating point --------------------------------------------------------------
  //
  // Which local has a value, and what to do about NaN, is up to `floats`.
  // Here: which instruction to use. It's one for singles where all operands
  // are known to be singles, and one for doubles otherwise, with the result
  // rounded. "demote" makes a single of a double by rounding, "promote" a
  // double of a single, exactly.
  //
  // For paired singles there is SIMD, "single instruction, multiple data": a
  // v128 holds two doubles (f64x2) or four singles (f32x4, of which only the
  // first two are used), its "lanes", and an operation works on all at once.
  // "splat" fills all lanes with one value, "extract_lane" and "replace_lane"
  // read and write one, "shuffle" picks 16 bytes from two vectors, and
  // "bitselect" takes each bit from the first or the second operand, as the
  // third says.

  /** A op B for singles; pushes an f32. The operands are ps0. */
  private singly(A: number, B: number, short: number, long: number): void {
    const { f, floats } = this;
    if (floats.isSingle(A, 0) && floats.isSingle(B, 0)) {
      floats.single(A, 0);
      floats.single(B, 0);
      f.op(short);
    } else {
      floats.double(A, 0);
      floats.double(B, 0);
      f.op(long, Op.f32_demote_f64);
    }
  }

  /** ±(A * C ± B), as Gekko numbers them, without the minus in front. */
  private multiplyAdd(low: number, A: number, C: number, B: number): void {
    const { f, floats } = this;
    floats.double(A, 0);
    floats.double(C, 0);
    f.op(Op.f64_mul);
    floats.double(B, 0);
    f.op(low & 1 ? Op.f64_add : Op.f64_sub);
  }

  /** Group 59. The result, an f32, stands for both halves. */
  private single(op: number): void {
    const { f, floats } = this;
    const low = (op >>> 1) & 31;
    const [D, A, B, C] = [21, 16, 11, 6].map((n) => FPRS + ((op >>> n) & 31));
    switch (low) {
      case 18: this.singly(A, B, Op.f32_div, Op.f64_div); break;
      case 20: this.singly(A, B, Op.f32_sub, Op.f64_sub); break;
      case 21: this.singly(A, B, Op.f32_add, Op.f64_add); break;
      case 24: floats.double(B, 0); f.call(FRES).op(Op.f32_demote_f64); break;
      case 25: this.singly(A, C, Op.f32_mul, Op.f64_mul); break;
      default:
        this.multiplyAdd(low, A, C, B);
        f.op(Op.f32_demote_f64);
        if (low >= 30) f.op(Op.f32_neg);
    }
    floats.setSingle(D);
  }

  /** Group 63: doubles, conversions and copies. */
  private double(op: number): void {
    const { f, floats } = this;
    const low = (op >>> 1) & 31;
    const x = (op >>> 1) & 0x3ff;
    const [D, A, B, C] = [21, 16, 11, 6].map((n) => FPRS + ((op >>> n) & 31));
    if (x === 0 || x === 32) {
      this.compareFloat((op >>> 23) & 7, A, B, 0);
      return;
    }
    if (x === 12) { // frsp
      floats.rounded(B, 0);
      floats.setSingle(D);
      return;
    }
    // All others leave ps1 as it is.
    floats.keepSecond(D);
    switch (x) {
      case 14: case 15: // fctiw, fctiwz
        floats.double(B, 0);
        // The saturating conversion does what Gekko does, but makes 0 of NaN.
        // That should be the smallest number: only NaN isn't equal to itself.
        if (x === 14) f.op(Op.f64_nearest);
        f.tee(this.d).truncToI32(true).i32(-0x80000000).get(this.d).get(this.d).op(Op.f64_eq, Op.select);
        f.op(Op.i64_extend_i32_u).i64(0xfff80000n << 32n).op(Op.i64_or, Op.f64_reinterpret_i64);
        floats.setFirst(D, false);
        return;
      case 72: case 40: case 136: case 264: this.sign(x, D, B); return;
    }
    switch (low) {
      case 18: floats.double(A, 0); floats.double(B, 0); f.op(Op.f64_div); break;
      case 20: floats.double(A, 0); floats.double(B, 0); f.op(Op.f64_sub); break;
      case 21: floats.double(A, 0); floats.double(B, 0); f.op(Op.f64_add); break;
      case 23: { // fsel: copies C or B, bit by bit
        /** Is A >= 0? Then the first of the two on the stack, else the second. */
        const zero = (): void => {
          if (floats.isSingle(A, 0)) {
            floats.single(A, 0);
            f.float(0).op(Op2.f32_ge, Op.select);
          } else {
            floats.double(A, 0);
            f.double(0).op(Op2.f64_ge, Op.select);
          }
        };
        const nan = floats.mayBeNaN(B) || floats.mayBeNaN(C);
        if (floats.isSingle(B, 0) && floats.isSingle(C, 0)) {
          floats.single(C, 0);
          floats.single(B, 0);
          zero();
          floats.setFirstSingle(D, nan);
        } else if (floats.isNumber(B) && floats.isNumber(C)) {
          floats.double(C, 0);
          floats.double(B, 0);
          zero();
          floats.setFirst(D, nan);
        } else {
          floats.bits(C);
          floats.bits(B);
          zero();
          floats.setFirst(D, false);
        }
        return;
      }
      case 25: floats.double(A, 0); floats.double(C, 0); f.op(Op.f64_mul); break;
      case 26: floats.double(B, 0); f.call(FRSQRTE); break;
      default: this.multiplyAdd(low, A, C, B);
    }
    if (low >= 30) f.op(Op.f64_neg);
    floats.setFirst(D);
  }

  /** fmr, fneg, fnabs, fabs (72, 40, 136, 264): these copy bits and change
   *  at most the sign, even if it's a NaN. */
  private sign(x: number, D: number, B: number): void {
    const { f, floats } = this;
    if (x === 72 && floats.isNumber(B)) {
      // It stays what it is, a calculated NaN included.
      const nan = floats.mayBeNaN(B);
      if (floats.isSingle(B, 0)) {
        floats.single(B, 0);
        floats.setFirstSingle(D, nan);
      } else {
        floats.double(B, 0);
        floats.setFirst(D, nan);
      }
      return;
    }
    const isSingle = this.withoutNaN(B, false);
    if (isSingle) floats.single(B, 0);
    else floats.bits(B);
    if (x === 136 || x === 264) f.op(isSingle ? Op.f32_abs : Op.f64_abs);
    if (x === 136 || x === 40) f.op(isSingle ? Op.f32_neg : Op.f64_neg);
    if (isSingle) floats.setFirstSingle(D, false);
    else floats.setFirst(D, false);
  }

  /**
   * The sign of a NaN depends on whether it's the right one. If this is a
   * calculated number, leave in case it's NaN, as with addresses that aren't
   * in RAM: the interpreter gets it right. True if this is a single now, or
   * two of them (`both`), and not NaN.
   */
  private withoutNaN(B: number, both: boolean): boolean {
    const { floats } = this;
    if (!floats.isSingle(B, 0) || (both && !floats.isSingle(B, 1))) return false;
    if (!floats.mayBeNaN(B)) return true;
    if (!this.sideExits()) return false;
    floats.anyNaN([B]);
    this.exitIf();
    floats.notNaN(B);
    return true;
  }

  /** Group 4: see Gekko.paired(). */
  private paired(op: number): void {
    const { f, floats } = this;
    const low = (op >>> 1) & 31;
    const x = (op >>> 1) & 0x3ff;
    const [D, A, B, C] = [21, 16, 11, 6].map((n) => FPRS + ((op >>> n) & 31));
    /** A op B, for both halves at once. */
    const two = (Y: number, short: number, long: number): void => {
      if (floats.areSingles(A, Y)) {
        floats.singles(A);
        floats.singles(Y);
        f.simd(short);
      } else {
        floats.doubles(A);
        floats.doubles(Y);
        f.simd(long).simd(Simd2.f32x4_demote_f64x2_zero);
      }
      floats.setSingles(D);
    };
    /** ±(A * C ± B) for both halves, always with doubles: see floats.ts. */
    const madd = (c: Emit): void => {
      floats.doubles(A);
      c();
      f.simd(Simd2.f64x2_mul);
      floats.doubles(B);
      f.simd(low === 28 || low === 30 ? Simd2.f64x2_sub : Simd2.f64x2_add).simd(Simd2.f32x4_demote_f64x2_zero);
      if (low >= 30) f.simd(Simd2.f32x4_neg);
      floats.setSingles(D);
    };
    switch (low) {
      case 6: case 7: { // psq_lx, psq_stx
        const a = A - FPRS;
        this.base(a);
        this.get(B - FPRS);
        f.op(Op.i32_add).set(this.addr);
        this.baseReg = -1;
        this.baseOffset = 0;
        this.quantized(low === 7, D - FPRS, (op >>> 7) & 7, (op & 0x400) !== 0);
        if (op & 0x40) this.update(a);
        return;
      }
      case 10: case 11: // ps_sum0: (a0 + b1, c1), ps_sum1: (c0, a0 + b1)
        floats.bothRounded(C);
        if (floats.isSingle(A, 0) && floats.isSingle(B, 1)) {
          floats.single(A, 0);
          floats.single(B, 1);
          f.op(Op.f32_add);
        } else {
          floats.double(A, 0);
          floats.double(B, 1);
          f.op(Op.f64_add, Op.f32_demote_f64);
        }
        f.lane(Simd2.f32x4_replace_lane, low - 10);
        floats.setSingles(D);
        return;
      case 12: case 13: // ps_muls: one half of C for both
        if (floats.areSingles(A) && floats.isSingle(C, low - 12)) {
          floats.singles(A);
          floats.single(C, low - 12);
          f.simd(Simd2.f32x4_splat).simd(Simd2.f32x4_mul);
        } else {
          floats.doubles(A);
          floats.double(C, low - 12);
          f.simd(Simd2.f64x2_splat).simd(Simd2.f64x2_mul).simd(Simd2.f32x4_demote_f64x2_zero);
        }
        floats.setSingles(D);
        return;
      case 14: case 15: // ps_madds
        madd(() => {
          floats.double(C, low - 14);
          f.simd(Simd2.f64x2_splat);
        });
        return;
      case 18: two(B, Simd2.f32x4_div, Simd2.f64x2_div); return;
      case 20: two(B, Simd2.f32x4_sub, Simd2.f64x2_sub); return;
      case 21: two(B, Simd2.f32x4_add, Simd2.f64x2_add); return;
      case 25: two(C, Simd2.f32x4_mul, Simd2.f64x2_mul); return;
      case 23: // ps_sel
        if (floats.areSingles(A, B, C)) {
          const nan = floats.mayBeNaN(B) || floats.mayBeNaN(C);
          floats.singles(C);
          floats.singles(B);
          floats.singles(A);
          // A comparison of vectors gives lanes of all ones or all zeros.
          f.float(0).simd(Simd2.f32x4_splat).simd(Simd2.f32x4_ge).simd(Simd.v128_bitselect);
          floats.setSingles(D, nan);
          return;
        }
        floats.exact(C);
        floats.exact(B);
        floats.doubles(A);
        f.double(0).simd(Simd2.f64x2_splat).simd(Simd2.f64x2_ge).simd(Simd.v128_bitselect);
        floats.setExact(D);
        return;
      case 24: case 26: // ps_res, ps_rsqrte
        for (const lane of [0, 1]) {
          floats.double(B, lane);
          f.call(low === 24 ? FRES : FRSQRTE).op(Op.f32_demote_f64);
          if (lane) f.lane(Simd2.f32x4_replace_lane, 1);
          else f.simd(Simd2.f32x4_splat);
        }
        floats.setSingles(D);
        return;
      case 28: case 29: case 30: case 31: madd(() => floats.doubles(C)); return;
    }
    switch (x) {
      case 0: case 32: case 64: case 96: this.compareFloat((op >>> 23) & 7, A, B, x >> 6); return;
      case 72: // ps_mr
        if (floats.isOne(B)) {
          const nan = floats.mayBeNaN(B);
          floats.single(B, 0);
          floats.setSingle(D, nan);
        } else if (floats.areSingles(B)) {
          const nan = floats.mayBeNaN(B);
          floats.singles(B);
          floats.setSingles(D, nan);
        } else {
          floats.exact(B);
          floats.setExact(D);
        }
        return;
      case 40: case 136: case 264: { // ps_neg, ps_nabs, ps_abs
        const singles = this.withoutNaN(B, true);
        if (singles) floats.singles(B);
        else floats.exact(B);
        if (x !== 40) f.simd(singles ? Simd2.f32x4_abs : Simd2.f64x2_abs);
        if (x !== 264) f.simd(singles ? Simd2.f32x4_neg : Simd2.f64x2_neg);
        if (singles) floats.setSingles(D, false);
        else floats.setExact(D);
        return;
      }
    }
    // ps_merge00 to 11: one half of A, one of B. 528, 560, 592 and 624.
    const n = (x - 528) >> 5;
    const [p, q] = [n >> 1, n & 1];
    if (!floats.isSingle(A, p) || !floats.isSingle(B, q)) {
      floats.exact(A);
      floats.exact(B);
      f.shuffle([p, 2 + q].flatMap((k) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 8 * k + i)));
      floats.setExact(D);
      return;
    }
    const nan = floats.mayBeNaN(A) || floats.mayBeNaN(B);
    if (p === q && floats.areSingles(A, B)) {
      // There are instructions for taking the same place of each. The upper
      // half isn't used, but has to be what those do.
      floats.singles(A);
      floats.singles(B);
      f.shuffle((p ? [1, 5, 3, 7] : [0, 4, 1, 5]).flatMap((k) => [0, 1, 2, 3].map((i) => 4 * k + i)));
    } else {
      floats.single(A, p);
      f.simd(Simd2.f32x4_splat);
      floats.single(B, q);
      f.lane(Simd2.f32x4_replace_lane, 1);
    }
    floats.setSingles(D, nan);
  }
}
